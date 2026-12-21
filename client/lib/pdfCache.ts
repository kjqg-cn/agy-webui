export interface PdfByteCacheOptions {
  maxEntries?: number;
  maxTotalBytes?: number;
}

export interface PdfCacheEntry {
  data: Uint8Array;
  etag?: string;
}

interface CacheEntry {
  bytes: Uint8Array;
  size: number;
  etag?: string;
}

const DEFAULT_MAX_ENTRIES = 8;
const DEFAULT_MAX_TOTAL_BYTES = 32 * 1024 * 1024; // 32 MB bounded in-memory LRU cap

/**
 * Bounded in-memory LRU cache for fetched PDF documents.
 * Always returns a fresh Uint8Array copy so transferring the buffer into a PDF.js Web Worker
 * never detaches or corrupts the cached copy.
 */
export class PdfByteCache {
  private readonly maxEntries: number;
  private readonly maxTotalBytes: number;
  private readonly map = new Map<string, CacheEntry>();
  private totalBytes = 0;

  constructor(options?: PdfByteCacheOptions) {
    this.maxEntries = Math.max(1, options?.maxEntries ?? DEFAULT_MAX_ENTRIES);
    this.maxTotalBytes = Math.max(1024, options?.maxTotalBytes ?? DEFAULT_MAX_TOTAL_BYTES);
  }

  getEntry(key: string): PdfCacheEntry | null {
    const entry = this.map.get(key);
    if (!entry) return null;
    // Refresh LRU recency
    this.map.delete(key);
    this.map.set(key, entry);
    return { data: entry.bytes.slice(), etag: entry.etag };
  }

  get(key: string): Uint8Array | null {
    return this.getEntry(key)?.data ?? null;
  }

  set(key: string, bytes: Uint8Array, etag?: string): boolean {
    if (!key) return false;
    if (bytes.byteLength === 0 || bytes.byteLength > this.maxTotalBytes) {
      // Never retain an outdated cached version when the replacement exceeds cache limits or is empty
      this.delete(key);
      return false;
    }
    const existing = this.map.get(key);
    if (existing) {
      this.totalBytes = Math.max(0, this.totalBytes - existing.size);
      this.map.delete(key);
    }
    const copy = bytes.slice();
    const normalizedEtag = etag && etag.trim() ? etag.trim() : undefined;
    this.map.set(key, { bytes: copy, size: copy.byteLength, etag: normalizedEtag });
    this.totalBytes += copy.byteLength;
    this.evictIfNeeded();
    return true;
  }

  delete(key: string): boolean {
    const existing = this.map.get(key);
    if (!existing) return false;
    this.totalBytes = Math.max(0, this.totalBytes - existing.size);
    return this.map.delete(key);
  }

  clear(): void {
    this.map.clear();
    this.totalBytes = 0;
  }

  stats(): { count: number; totalBytes: number } {
    return { count: this.map.size, totalBytes: this.totalBytes };
  }

  private evictIfNeeded(): void {
    while (this.map.size > this.maxEntries || this.totalBytes > this.maxTotalBytes) {
      const oldestKey = this.map.keys().next().value;
      if (oldestKey === undefined) break;
      this.delete(oldestKey);
    }
  }
}

export const pdfByteCache = new PdfByteCache();

export function clearPdfBytesCache(): void {
  pdfByteCache.clear();
}

/**
 * Rewrites API PDF URLs to request raw `application/octet-stream` bytes without `Content-Disposition`,
 * preventing desktop download managers (e.g. IDM) from hijacking in-app Canvas `fetch()` requests into HTTP 204
 * while keeping HTTP caches cleanly isolated from `<iframe>` / new-tab `application/pdf` responses.
 */
export function toRawPdfFetchUrl(src: string): string {
  if (!src || src.startsWith('blob:') || src.startsWith('data:')) return src;
  const hashIdx = src.indexOf('#');
  const hash = hashIdx >= 0 ? src.slice(hashIdx) : '';
  const baseAndQuery = hashIdx >= 0 ? src.slice(0, hashIdx) : src;
  const qIdx = baseAndQuery.indexOf('?');
  const basePath = qIdx >= 0 ? baseAndQuery.slice(0, qIdx) : baseAndQuery;
  const params = new URLSearchParams(qIdx >= 0 ? baseAndQuery.slice(qIdx + 1) : '');
  if (params.has('download')) return src;
  params.set('raw', '1');
  return `${basePath}?${params.toString()}${hash}`;
}

export async function fetchPdfBytesWithCache(
  src: string,
  opts?: { signal?: AbortSignal; forceRefresh?: boolean }
): Promise<{ data: Uint8Array; fromMemoryCache: boolean }> {
  const isLocalUrl = src.startsWith('blob:') || src.startsWith('data:');
  if (isLocalUrl) {
    const res = await fetch(src, { signal: opts?.signal });
    if (!res.ok) {
      throw new Error(`PDF 加载失败（HTTP ${res.status}）`);
    }
    const bytes = new Uint8Array(await res.arrayBuffer());
    if (bytes.byteLength === 0) {
      throw new Error('PDF 文件内容为空');
    }
    return { data: bytes, fromMemoryCache: false };
  }

  const cached = !opts?.forceRefresh ? pdfByteCache.getEntry(src) : null;
  const fetchUrl = toRawPdfFetchUrl(src);
  const headers: Record<string, string> = {
    Accept: 'application/octet-stream',
  };
  if (cached?.etag) {
    headers['If-None-Match'] = cached.etag;
  }

  // Always revalidate against the server so workspace trust revocation, deletions, and disk edits take effect immediately.
  // When cached?.etag is present, bypass browser disk cache (no-store) so our explicit If-None-Match returns 304 directly
  // with zero body transfer and full live auth/trust enforcement; otherwise use no-cache (or reload on manual refresh).
  const res = await fetch(fetchUrl, {
    credentials: 'same-origin',
    signal: opts?.signal,
    headers,
    cache: opts?.forceRefresh ? 'reload' : cached?.etag ? 'no-store' : 'no-cache',
  });

  if (res.status === 304) {
    if (cached) {
      const nextEtag = res.headers.get('etag') || cached.etag;
      if (nextEtag && nextEtag !== cached.etag) {
        pdfByteCache.set(src, cached.data, nextEtag);
      }
      return { data: cached.data, fromMemoryCache: true };
    }
    pdfByteCache.delete(src);
    throw new Error('PDF 缓存校验异常，请点击重试重新加载');
  }

  if (res.status === 204) {
    pdfByteCache.delete(src);
    throw new Error('PDF 请求返回空响应（HTTP 204，可能被浏览器扩展或下载管理器拦截），可尝试在新标签页打开或下载查看');
  }

  if (!res.ok) {
    if (res.status === 401) {
      clearPdfBytesCache();
      throw new Error('登录状态已失效，请重新登录后查看 PDF');
    }
    if (res.status === 403 || res.status === 404 || res.status === 413) {
      pdfByteCache.delete(src);
    }
    if (res.status === 403) throw new Error('无权限读取此 PDF（工作区可能已移出信任列表）');
    if (res.status === 404) throw new Error('PDF 文件不存在或已过期清理');
    if (res.status === 413) throw new Error('PDF 体积超出预览上限，请直接下载查看');
    throw new Error(`PDF 加载失败（HTTP ${res.status}）`);
  }

  const bytes = new Uint8Array(await res.arrayBuffer());
  if (bytes.byteLength === 0) {
    pdfByteCache.delete(src);
    throw new Error('PDF 文件内容为空');
  }
  const etag = res.headers.get('etag') || undefined;
  if (etag) {
    pdfByteCache.set(src, bytes, etag);
  } else {
    // Only cache responses that carry an ETag so future opens can always revalidate conditionally
    pdfByteCache.delete(src);
  }
  // pdfByteCache.set already stored an isolated copy, so we can return `bytes` directly without a 3rd allocation
  return { data: bytes, fromMemoryCache: false };
}
