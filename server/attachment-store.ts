import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  getWorkspaceMediaMimeByExt,
  isSafeInlineMediaMime,
  type AttachmentMeta,
  type FilePreviewResponse,
} from '../shared/protocol.js';

export const MAX_ATTACHMENT_BYTES = 15 * 1024 * 1024; // 15 MB per file
export const INLINE_TEXT_MAX_BYTES = 256 * 1024; // 256 KB threshold for inline embeddedContext
const MAX_STORE_ITEMS = 500;
const MAX_STORE_BYTES = 200 * 1024 * 1024; // 200 MB total owned temp storage cap
const MAX_READONLY_MEDIA_BYTES = 100 * 1024 * 1024; // 100 MB cap for read-only historical media references
const STALE_FILE_AGE_MS = 24 * 60 * 60 * 1000; // 24h orphaned temp file sweep
const STALE_SWEEP_INTERVAL_MS = 6 * 60 * 60 * 1000; // 6h low-frequency orphan sweep
const PDF_MAGIC_BUF = Buffer.from('%PDF-', 'ascii');
const QUICKTIME_ATOM_TYPES = new Set(['ftyp', 'moov', 'mdat', 'wide', 'free', 'skip', 'pnot']);

// Only raster image MIME types are ever served with Content-Disposition: inline (never SVG/HTML)
const SAFE_INLINE_IMAGE_MIMES = new Set([
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/gif',
  'image/avif',
]);

const EXT_TO_SAFE_IMAGE_MIME: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.avif': 'image/avif',
};

const KNOWN_TEXT_EXTENSIONS = new Set([
  '.txt',
  '.md',
  '.markdown',
  '.mdx',
  '.log',
  '.json',
  '.jsonc',
  '.jsonl',
  '.yaml',
  '.yml',
  '.toml',
  '.ini',
  '.cfg',
  '.conf',
  '.csv',
  '.tsv',
  '.xml',
  '.svg',
  '.html',
  '.htm',
  '.css',
  '.scss',
  '.sass',
  '.less',
  '.js',
  '.jsx',
  '.mjs',
  '.cjs',
  '.ts',
  '.tsx',
  '.py',
  '.java',
  '.kt',
  '.kts',
  '.go',
  '.rs',
  '.c',
  '.h',
  '.cpp',
  '.cc',
  '.hpp',
  '.cs',
  '.rb',
  '.php',
  '.swift',
  '.sh',
  '.bash',
  '.zsh',
  '.ps1',
  '.bat',
  '.cmd',
  '.sql',
  '.graphql',
  '.gql',
  '.dockerfile',
  '.gitignore',
  '.gitattributes',
  '.editorconfig',
  '.diff',
  '.patch',
  '.properties',
  '.gradle',
  '.env',
  '.example',
]);

const KNOWN_TEXT_MIMES = new Set([
  'application/json',
  'application/ld+json',
  'application/xml',
  'application/javascript',
  'application/x-javascript',
  'application/typescript',
  'application/x-yaml',
  'application/yaml',
  'application/toml',
  'application/sql',
  'application/x-sh',
  'application/x-httpd-php',
  'image/svg+xml',
]);

const MIME_TO_EXT: Record<string, string> = {
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/webp': '.webp',
  'image/gif': '.gif',
  'image/avif': '.avif',
  'audio/mpeg': '.mp3',
  'audio/wav': '.wav',
  'audio/ogg': '.ogg',
  'audio/mp4': '.m4a',
  'audio/aac': '.aac',
  'audio/flac': '.flac',
  'audio/opus': '.opus',
  'audio/webm': '.weba',
  'video/mp4': '.mp4',
  'video/webm': '.webm',
  'video/quicktime': '.mov',
  'video/ogg': '.ogv',
  'application/pdf': '.pdf',
  'application/json': '.json',
  'text/plain': '.txt',
  'text/markdown': '.md',
  'text/csv': '.csv',
};

export interface AttachmentOwnerOptions {
  workspacePath?: string;
  sessionId?: string;
  dedupeKey?: string;
}

export interface StoredAttachment extends AttachmentMeta {
  diskPath: string;
  owned: boolean; // Only temp files created by AttachmentStore may be unlinked on eviction/shutdown
  createdAt: number;
  workspacePath?: string; // Workspace trust boundary for session-scoped/historical read-only references (R12-07)
  sessionId?: string;
  sessionIds?: Set<string>;
  dedupeKey?: string;
}

function normalizeScopeWorkspacePath(raw: string): string {
  const resolved = path.resolve(raw).replace(/\\/g, '/').replace(/\/+$/, '');
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function asciiAt(buf: Buffer, offset: number, len: number): string {
  if (offset < 0 || offset + len > buf.length) return '';
  return buf.toString('ascii', offset, offset + len);
}

/**
 * Verifies file header magic bytes for MIME types eligible for inline serving (`SAFE_INLINE_IMAGE_MIMES`
 * and `SAFE_INLINE_MEDIA_MIMES`). Prevents spoofed `X-File-Mime` uploads (e.g. HTML disguised as PDF/PNG)
 * from receiving inline Content-Disposition or relaxed PDF CSP headers.
 */
export function matchesSafeInlineMagic(buf: Buffer, mimeType: string): boolean {
  if (!Buffer.isBuffer(buf) || buf.length < 2) return false;
  switch (mimeType) {
    case 'image/png':
      return (
        buf.length >= 8 &&
        buf[0] === 0x89 &&
        buf[1] === 0x50 &&
        buf[2] === 0x4e &&
        buf[3] === 0x47 &&
        buf[4] === 0x0d &&
        buf[5] === 0x0a &&
        buf[6] === 0x1a &&
        buf[7] === 0x0a
      );
    case 'image/jpeg':
      return buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff;
    case 'image/gif':
      return buf.length >= 6 && (asciiAt(buf, 0, 6) === 'GIF87a' || asciiAt(buf, 0, 6) === 'GIF89a');
    case 'image/webp':
      return buf.length >= 12 && asciiAt(buf, 0, 4) === 'RIFF' && asciiAt(buf, 8, 4) === 'WEBP';
    case 'image/avif': {
      if (buf.length < 12 || asciiAt(buf, 4, 4) !== 'ftyp') return false;
      const major = asciiAt(buf, 8, 4);
      if (major === 'avif' || major === 'avis') return true;
      const declaredSize = buf.readUInt32BE(0);
      const boxEnd =
        declaredSize >= 16 && declaredSize <= buf.length ? Math.min(declaredSize, 512) : Math.min(buf.length, 512);
      for (let off = 16; off + 4 <= boxEnd; off += 4) {
        const brand = asciiAt(buf, off, 4);
        if (brand === 'avif' || brand === 'avis') return true;
      }
      return false;
    }
    case 'application/pdf':
      return buf.length >= 5 && buf.subarray(0, Math.min(buf.length, 1024)).includes(PDF_MAGIC_BUF);
    case 'audio/wav': {
      if (buf.length < 12) return false;
      const head = asciiAt(buf, 0, 4);
      return (head === 'RIFF' || head === 'RF64') && asciiAt(buf, 8, 4) === 'WAVE';
    }
    case 'audio/ogg':
    case 'video/ogg':
      return buf.length >= 4 && asciiAt(buf, 0, 4) === 'OggS';
    case 'audio/flac':
      return (
        (buf.length >= 4 && asciiAt(buf, 0, 4) === 'fLaC') ||
        (buf.length >= 3 && asciiAt(buf, 0, 3) === 'ID3')
      );
    case 'audio/opus':
      return (
        (buf.length >= 4 && asciiAt(buf, 0, 4) === 'OggS') ||
        (buf.length >= 4 && buf[0] === 0x1a && buf[1] === 0x45 && buf[2] === 0xdf && buf[3] === 0xa3)
      );
    case 'audio/webm':
    case 'video/webm':
      return buf.length >= 4 && buf[0] === 0x1a && buf[1] === 0x45 && buf[2] === 0xdf && buf[3] === 0xa3;
    case 'audio/mp4':
    case 'video/mp4':
      return buf.length >= 8 && asciiAt(buf, 4, 4) === 'ftyp';
    case 'video/quicktime':
      return buf.length >= 8 && QUICKTIME_ATOM_TYPES.has(asciiAt(buf, 4, 4));
    case 'audio/mpeg': {
      if (buf.length >= 3 && asciiAt(buf, 0, 3) === 'ID3') return true;
      const scanCap = Math.min(buf.length - 1, 256);
      let off = 0;
      while (off < scanCap && buf[off] === 0x00) off += 1;
      if (off + 1 >= buf.length) return false;
      const b0 = buf[off];
      const b1 = buf[off + 1];
      // Valid MPEG audio frame sync: 11 sync bits, MPEG version != reserved (01), layer != reserved (00)
      return b0 === 0xff && (b1 & 0xe0) === 0xe0 && (b1 & 0x18) !== 0x08 && (b1 & 0x06) !== 0x00;
    }
    case 'audio/aac':
      return (
        (buf.length >= 4 && asciiAt(buf, 0, 4) === 'ADIF') ||
        (buf.length >= 2 && buf[0] === 0xff && (buf[1] & 0xf6) === 0xf0) ||
        (buf.length >= 2 && buf[0] === 0x56 && (buf[1] & 0xe0) === 0xe0) ||
        (buf.length >= 8 && asciiAt(buf, 4, 4) === 'ftyp')
      );
    default:
      return true;
  }
}

function resolveVerifiedAttachmentMime(buf: Buffer, rawMimeType: string | undefined, rawName: string | undefined): string {
  const resolved = resolveAttachmentMime(rawMimeType, rawName);
  if (SAFE_INLINE_IMAGE_MIMES.has(resolved) || isSafeInlineMediaMime(resolved)) {
    if (!matchesSafeInlineMagic(buf, resolved)) {
      return 'application/octet-stream';
    }
  }
  return resolved;
}

export class AttachmentError extends Error {
  readonly statusCode: number;
  constructor(message: string, statusCode = 400) {
    super(message);
    this.statusCode = statusCode;
  }
}

export function isValidAttachmentId(id: string | undefined): id is string {
  return typeof id === 'string' && /^[a-f0-9]{24}$/.test(id);
}

export function isSafeInlineImageMime(mimeType: string | undefined): boolean {
  if (!mimeType) return false;
  return SAFE_INLINE_IMAGE_MIMES.has(normalizeMimeType(mimeType));
}

export function normalizeMimeType(raw: string | undefined): string {
  if (!raw || typeof raw !== 'string') return 'application/octet-stream';
  const base = raw.split(';')[0]?.trim().toLowerCase() || '';
  if (base === 'image/jpg') return 'image/jpeg';
  if (base === 'audio/mp3') return 'audio/mpeg';
  if (base === 'audio/x-wav' || base === 'audio/wave') return 'audio/wav';
  if (base === 'audio/x-m4a') return 'audio/mp4';
  if (base === 'audio/x-flac') return 'audio/flac';
  if (!/^[a-z0-9][a-z0-9!#$&^_.+-]*\/[a-z0-9][a-z0-9!#$&^_.+-]*$/.test(base)) {
    return 'application/octet-stream';
  }
  return base;
}

/**
 * Resolves attachment MIME type with safe raster image & media/PDF extension fallback when browsers/mobile
 * file pickers omit `file.type` (resulting in `application/octet-stream`). Never falls back to SVG/HTML.
 */
export function resolveAttachmentMime(rawMimeType: string | undefined, rawName: string | undefined): string {
  const normalized = normalizeMimeType(rawMimeType);
  if (normalized !== 'application/octet-stream') return normalized;
  const ext = path.extname(rawName || '').toLowerCase();
  return EXT_TO_SAFE_IMAGE_MIME[ext] || getWorkspaceMediaMimeByExt(rawName) || normalized;
}

function getDefaultUploadsDir(): string {
  const uidSuffix = typeof process.getuid === 'function' ? `-${process.getuid()}` : '';
  return path.join(os.tmpdir(), `agy-webui-uploads${uidSuffix}`);
}

export function sanitizeAttachmentName(rawName: string | undefined, mimeType: string): string {
  const base = (rawName || '').replace(/\\/g, '/').split('/').pop() || '';
  let cleaned = '';
  for (let i = 0; i < base.length; i++) {
    const code = base.charCodeAt(i);
    const ch = base[i];
    if (code < 32 || code === 127 || '<>:"|?*'.includes(ch)) {
      cleaned += '_';
    } else {
      cleaned += ch;
    }
  }
  cleaned = cleaned.trim();
  if (cleaned && cleaned !== '.' && cleaned !== '..') {
    return cleaned.slice(0, 120);
  }
  const ext = MIME_TO_EXT[mimeType] || '';
  return `attachment${ext}`;
}

function toSafeDiskName(displayName: string): string {
  const ascii = displayName
    .replace(/[^a-zA-Z0-9._-]/g, '_')
    .replace(/\.{2,}/g, '.')
    .replace(/^[._-]+/, '')
    .slice(0, 64);
  return ascii || 'file.bin';
}

export function isLikelyTextBuffer(buf: Buffer, mimeType: string, fileName: string): boolean {
  if (SAFE_INLINE_IMAGE_MIMES.has(mimeType)) return false;
  if (isSafeInlineMediaMime(mimeType)) return false;

  const sample = buf.subarray(0, Math.min(buf.length, 8192));
  if (sample.includes(0)) return false;

  const ext = path.extname(fileName).toLowerCase();
  const baseLower = path.basename(fileName).toLowerCase();
  const looksTextByMeta =
    mimeType.startsWith('text/') ||
    KNOWN_TEXT_MIMES.has(mimeType) ||
    KNOWN_TEXT_EXTENSIONS.has(ext) ||
    baseLower === 'dockerfile' ||
    baseLower === 'makefile' ||
    baseLower === 'readme' ||
    baseLower === 'license';

  if (looksTextByMeta) return true;
  if (mimeType !== 'application/octet-stream') return false;

  // For untyped uploads, check valid UTF-8 with low control-character ratio
  try {
    const decoded = new TextDecoder('utf-8', { fatal: true }).decode(sample);
    let controlCount = 0;
    for (let i = 0; i < decoded.length; i++) {
      const code = decoded.charCodeAt(i);
      if (code < 32 && code !== 9 && code !== 10 && code !== 13) {
        controlCount += 1;
      }
    }
    return decoded.length === 0 || controlCount / decoded.length < 0.02;
  } catch {
    return false;
  }
}

/**
 * Manages uploaded and ACP-replayed attachments in an isolated OS temp directory
 * (never writing into user Git workspaces) so chat snapshots stay tiny and attachments
 * load lazily only when clicked.
 */
export interface AttachmentStoreLimits {
  maxItems?: number;
  maxBytes?: number;
}

export class AttachmentStore {
  private readonly baseDir: string;
  private readonly maxItems: number;
  private readonly maxBytes: number;
  private readonly items = new Map<string, StoredAttachment>();
  private readonly pinnedCounts = new Map<string, number>();
  private readonly dedupeIndex = new Map<string, string>();
  private readonly inFlightPaths = new Set<string>();
  private totalBytes = 0;
  private pendingOwnedBytes = 0;
  private pendingOwnedItems = 0;
  private sweepTimer: NodeJS.Timeout | null = null;

  constructor(baseDir: string = getDefaultUploadsDir(), limits?: AttachmentStoreLimits) {
    this.baseDir = baseDir;
    this.maxItems = Math.max(1, limits?.maxItems ?? MAX_STORE_ITEMS);
    this.maxBytes = Math.max(1, limits?.maxBytes ?? MAX_STORE_BYTES);
    void this.sweepStaleTempFiles();
    this.sweepTimer = setInterval(() => {
      void this.sweepStaleTempFiles();
    }, STALE_SWEEP_INTERVAL_MS);
    this.sweepTimer.unref();
  }

  private ensureDirSync(): void {
    try {
      const lst = fs.lstatSync(this.baseDir);
      if (lst.isSymbolicLink() || !lst.isDirectory()) {
        throw new AttachmentError('附件临时目录异常，拒绝写入', 500);
      }
      if (typeof process.getuid === 'function' && lst.uid !== process.getuid()) {
        throw new AttachmentError('附件临时目录属主异常，拒绝写入', 500);
      }
      return;
    } catch (err) {
      if (err instanceof AttachmentError) throw err;
      const code = (err as NodeJS.ErrnoException | undefined)?.code;
      if (code && code !== 'ENOENT') throw err;
    }
    fs.mkdirSync(this.baseDir, { recursive: true, mode: 0o700 });
    try {
      fs.chmodSync(this.baseDir, 0o700);
    } catch {
      // Best-effort on Windows / restricted filesystems
    }
  }

  private async sweepStaleTempFiles(): Promise<void> {
    try {
      const entries = await fsp.readdir(this.baseDir, { withFileTypes: true });
      const cutoff = Date.now() - STALE_FILE_AGE_MS;
      const activePaths = new Set<string>();
      for (const item of this.items.values()) {
        if (item.owned) activePaths.add(item.diskPath);
      }
      for (const entry of entries) {
        if (!entry.isFile()) continue;
        const full = path.join(this.baseDir, entry.name);
        if (activePaths.has(full) || this.inFlightPaths.has(full)) continue;
        try {
          const st = await fsp.stat(full);
          if (st.mtimeMs < cutoff && !this.inFlightPaths.has(full)) {
            await fsp.unlink(full).catch(() => {});
          }
        } catch {
          // ignore per-file stat errors
        }
      }
    } catch {
      // baseDir may not exist yet
    }
  }

  private applyOwnerToRecord(record: StoredAttachment, owner?: { workspacePath?: string; sessionId?: string }): void {
    if (!owner) return;
    const rawWorkspace = owner.workspacePath?.trim();
    if (rawWorkspace) {
      if (record.workspacePath) {
        if (normalizeScopeWorkspacePath(record.workspacePath) !== normalizeScopeWorkspacePath(rawWorkspace)) {
          throw new AttachmentError('该附件归属其他工作区，禁止跨工作区引用', 403);
        }
      } else {
        record.workspacePath = rawWorkspace;
      }
    }
    const rawSessionId = owner.sessionId?.trim();
    if (rawSessionId) {
      if (!record.sessionIds) {
        record.sessionIds = new Set<string>();
        if (record.sessionId) record.sessionIds.add(record.sessionId);
      }
      record.sessionIds.add(rawSessionId);
      record.sessionId = rawSessionId;
    }
  }

  private findReusableByDedupeKey(owner?: AttachmentOwnerOptions): StoredAttachment | null {
    const key = owner?.dedupeKey?.trim();
    if (!key) return null;
    const existingId = this.dedupeIndex.get(key);
    if (!existingId) return null;
    const existing = this.items.get(existingId);
    if (!existing || !existing.owned) {
      this.dedupeIndex.delete(key);
      return null;
    }
    if (!fs.existsSync(existing.diskPath)) {
      this.revoke(existingId);
      return null;
    }
    this.applyOwnerToRecord(existing, owner);
    // Refresh LRU order
    this.items.delete(existingId);
    this.items.set(existingId, existing);
    return existing;
  }

  bindOwner(id: string, owner: { workspacePath?: string; sessionId?: string }): StoredAttachment | null {
    if (!isValidAttachmentId(id)) return null;
    const item = this.items.get(id);
    if (!item) return null;
    this.applyOwnerToRecord(item, owner);
    return item;
  }

  saveBufferSync(
    buf: Buffer,
    rawName?: string,
    rawMimeType?: string,
    owner?: AttachmentOwnerOptions
  ): StoredAttachment {
    if (!Buffer.isBuffer(buf) || buf.length === 0) {
      throw new AttachmentError('上传文件不能为空', 400);
    }
    if (buf.length > MAX_ATTACHMENT_BYTES) {
      throw new AttachmentError(`单文件大小不能超过 ${Math.round(MAX_ATTACHMENT_BYTES / (1024 * 1024))} MB`, 413);
    }
    const reused = this.findReusableByDedupeKey(owner);
    if (reused) return reused;

    this.assertOwnedCapacity(buf.length);

    const mimeType = resolveVerifiedAttachmentMime(buf, rawMimeType, rawName);
    const name = sanitizeAttachmentName(rawName, mimeType);
    const kind: 'image' | 'file' = SAFE_INLINE_IMAGE_MIMES.has(mimeType) ? 'image' : 'file';
    const isText = kind === 'file' && isLikelyTextBuffer(buf, mimeType, name);
    const id = crypto.randomBytes(12).toString('hex');
    const diskPath = path.join(this.baseDir, `${id}-${toSafeDiskName(name)}`);

    this.ensureDirSync();
    try {
      fs.writeFileSync(diskPath, buf, { mode: 0o600 });
    } catch (err) {
      // Recover automatically if OS temp cleanup removed baseDir between ensureDirSync and writeFileSync
      if ((err as NodeJS.ErrnoException | undefined)?.code === 'ENOENT') {
        this.ensureDirSync();
        fs.writeFileSync(diskPath, buf, { mode: 0o600 });
      } else {
        throw err;
      }
    }

    const record: StoredAttachment = {
      attachmentId: id,
      kind,
      name,
      mimeType,
      size: buf.length,
      isText,
      diskPath,
      owned: true,
      createdAt: Date.now(),
      ...(owner?.dedupeKey?.trim() ? { dedupeKey: owner.dedupeKey.trim() } : {}),
    };
    this.applyOwnerToRecord(record, owner);
    this.registerRecord(record);
    return record;
  }

  async saveBuffer(
    buf: Buffer,
    rawName?: string,
    rawMimeType?: string,
    owner?: AttachmentOwnerOptions
  ): Promise<StoredAttachment> {
    if (!Buffer.isBuffer(buf) || buf.length === 0) {
      throw new AttachmentError('上传文件不能为空', 400);
    }
    if (buf.length > MAX_ATTACHMENT_BYTES) {
      throw new AttachmentError(`单文件大小不能超过 ${Math.round(MAX_ATTACHMENT_BYTES / (1024 * 1024))} MB`, 413);
    }
    const reused = this.findReusableByDedupeKey(owner);
    if (reused) return reused;

    this.assertOwnedCapacity(buf.length);

    const mimeType = resolveVerifiedAttachmentMime(buf, rawMimeType, rawName);
    const name = sanitizeAttachmentName(rawName, mimeType);
    const kind: 'image' | 'file' = SAFE_INLINE_IMAGE_MIMES.has(mimeType) ? 'image' : 'file';
    const isText = kind === 'file' && isLikelyTextBuffer(buf, mimeType, name);
    const id = crypto.randomBytes(12).toString('hex');
    const diskPath = path.join(this.baseDir, `${id}-${toSafeDiskName(name)}`);

    this.pendingOwnedBytes += buf.length;
    this.pendingOwnedItems += 1;
    this.inFlightPaths.add(diskPath);
    try {
      this.ensureDirSync();
      try {
        await fsp.writeFile(diskPath, buf, { mode: 0o600 });
      } catch (err) {
        // Recover automatically if OS temp cleanup removed baseDir between ensureDirSync and writeFile
        if ((err as NodeJS.ErrnoException | undefined)?.code === 'ENOENT') {
          this.ensureDirSync();
          await fsp.writeFile(diskPath, buf, { mode: 0o600 });
        } else {
          throw err;
        }
      }
    } catch (err) {
      void fsp.unlink(diskPath).catch(() => {});
      throw err;
    } finally {
      this.pendingOwnedBytes = Math.max(0, this.pendingOwnedBytes - buf.length);
      this.pendingOwnedItems = Math.max(0, this.pendingOwnedItems - 1);
      this.inFlightPaths.delete(diskPath);
    }

    const record: StoredAttachment = {
      attachmentId: id,
      kind,
      name,
      mimeType,
      size: buf.length,
      isText,
      diskPath,
      owned: true,
      createdAt: Date.now(),
      ...(owner?.dedupeKey?.trim() ? { dedupeKey: owner.dedupeKey.trim() } : {}),
    };
    this.applyOwnerToRecord(record, owner);
    this.registerRecord(record);
    return record;
  }

  /**
   * Registers an existing read-only image file on disk (e.g. historical Antigravity `.user_uploaded/` media)
   * without copying or reading its bytes until lazily requested. Marked `owned: false` so eviction/shutdown
   * NEVER unlinks the original file. Records workspace/session ownership so trust revocation can invalidate
   * and block future reads (R12-07).
   */
  registerReadOnlyImage(
    realDiskPath: string,
    size: number,
    rawName?: string,
    owner?: { workspacePath?: string; sessionId?: string }
  ): StoredAttachment | null {
    if (!realDiskPath || size <= 0 || size > MAX_ATTACHMENT_BYTES) return null;
    const ext = path.extname(realDiskPath).toLowerCase();
    const mimeType = EXT_TO_SAFE_IMAGE_MIME[ext];
    if (!mimeType) return null;

    const id = crypto.createHash('sha256').update(`ro-img:${realDiskPath}`).digest('hex').slice(0, 24);
    const existing = this.items.get(id);
    if (existing) {
      if (owner?.workspacePath) {
        existing.workspacePath = owner.workspacePath;
      }
      if (owner?.sessionId) {
        if (!existing.sessionIds) {
          existing.sessionIds = new Set<string>();
          if (existing.sessionId) existing.sessionIds.add(existing.sessionId);
        }
        existing.sessionIds.add(owner.sessionId);
        existing.sessionId = owner.sessionId;
      }
      this.items.delete(id);
      this.items.set(id, existing);
      return existing;
    }

    const { pinnedItems } = this.getPinnedUsage();
    if (pinnedItems + 1 > this.maxItems) {
      return null;
    }

    const name = sanitizeAttachmentName(rawName || path.basename(realDiskPath), mimeType);
    const record: StoredAttachment = {
      attachmentId: id,
      kind: 'image',
      name,
      mimeType,
      size,
      isText: false,
      diskPath: realDiskPath,
      owned: false,
      createdAt: Date.now(),
      workspacePath: owner?.workspacePath,
      sessionId: owner?.sessionId,
      ...(owner?.sessionId ? { sessionIds: new Set([owner.sessionId]) } : {}),
    };
    this.registerRecord(record);
    return record;
  }

  /**
   * Registers an existing read-only historical uploaded media file (safe raster image, audio, video, or PDF)
   * without copying bytes. Always derives the served MIME type strictly from the disk extension allowlist and
   * rejects spoofed declared MIME types (e.g. HTML/SVG).
   */
  registerReadOnlyMedia(
    realDiskPath: string,
    size: number,
    rawName?: string,
    owner?: { workspacePath?: string; sessionId?: string; declaredMimeType?: string }
  ): StoredAttachment | null {
    if (!realDiskPath || size <= 0) return null;
    const ext = path.extname(realDiskPath).toLowerCase();
    const declaredNorm = owner?.declaredMimeType ? normalizeMimeType(owner.declaredMimeType) : null;

    if (EXT_TO_SAFE_IMAGE_MIME[ext]) {
      if (declaredNorm && declaredNorm !== 'application/octet-stream' && !SAFE_INLINE_IMAGE_MIMES.has(declaredNorm)) {
        return null;
      }
      return this.registerReadOnlyImage(realDiskPath, size, rawName, owner);
    }

    const mediaMime = getWorkspaceMediaMimeByExt(realDiskPath);
    if (!mediaMime || size > MAX_READONLY_MEDIA_BYTES) return null;
    if (declaredNorm && declaredNorm !== 'application/octet-stream' && !isSafeInlineMediaMime(declaredNorm)) {
      return null;
    }

    const id = crypto.createHash('sha256').update(`ro-media:${realDiskPath}`).digest('hex').slice(0, 24);
    const existing = this.items.get(id);
    if (existing) {
      if (owner?.workspacePath) existing.workspacePath = owner.workspacePath;
      if (owner?.sessionId) {
        if (!existing.sessionIds) {
          existing.sessionIds = new Set<string>();
          if (existing.sessionId) existing.sessionIds.add(existing.sessionId);
        }
        existing.sessionIds.add(owner.sessionId);
        existing.sessionId = owner.sessionId;
      }
      this.items.delete(id);
      this.items.set(id, existing);
      return existing;
    }

    const { pinnedItems } = this.getPinnedUsage();
    if (pinnedItems + 1 > this.maxItems) {
      return null;
    }

    const name = sanitizeAttachmentName(rawName || path.basename(realDiskPath), mediaMime);
    const record: StoredAttachment = {
      attachmentId: id,
      kind: 'file',
      name,
      mimeType: mediaMime,
      size,
      isText: false,
      diskPath: realDiskPath,
      owned: false,
      createdAt: Date.now(),
      workspacePath: owner?.workspacePath,
      sessionId: owner?.sessionId,
      ...(owner?.sessionId ? { sessionIds: new Set([owner.sessionId]) } : {}),
    };
    this.registerRecord(record);
    return record;
  }

  saveBase64Sync(
    base64: string,
    rawName?: string,
    rawMimeType?: string,
    owner?: AttachmentOwnerOptions
  ): StoredAttachment | null {
    if (!base64 || typeof base64 !== 'string') return null;
    try {
      const buf = Buffer.from(base64, 'base64');
      if (buf.length === 0 || buf.length > MAX_ATTACHMENT_BYTES) return null;
      return this.saveBufferSync(buf, rawName, rawMimeType, owner);
    } catch {
      return null;
    }
  }

  saveTextSync(
    text: string,
    rawName?: string,
    rawMimeType = 'text/plain',
    owner?: AttachmentOwnerOptions
  ): StoredAttachment | null {
    if (typeof text !== 'string') return null;
    try {
      const buf = Buffer.from(text, 'utf8');
      if (buf.length === 0 || buf.length > MAX_ATTACHMENT_BYTES) return null;
      return this.saveBufferSync(buf, rawName || 'context.txt', rawMimeType, owner);
    } catch {
      return null;
    }
  }

  pin(id: string): boolean {
    if (!isValidAttachmentId(id) || !this.items.has(id)) return false;
    this.pinnedCounts.set(id, (this.pinnedCounts.get(id) ?? 0) + 1);
    return true;
  }

  unpin(id: string): void {
    const cur = this.pinnedCounts.get(id);
    if (!cur) return;
    if (cur <= 1) {
      this.pinnedCounts.delete(id);
    } else {
      this.pinnedCounts.set(id, cur - 1);
    }
    this.evictIfNeeded();
  }

  isPinned(id: string): boolean {
    return (this.pinnedCounts.get(id) ?? 0) > 0;
  }

  private getPinnedUsage(): { pinnedItems: number; pinnedOwnedBytes: number } {
    let pinnedItems = 0;
    let pinnedOwnedBytes = 0;
    for (const [id, count] of this.pinnedCounts.entries()) {
      if (count <= 0) continue;
      const item = this.items.get(id);
      if (!item) continue;
      pinnedItems += 1;
      if (item.owned) {
        pinnedOwnedBytes += item.size;
      }
    }
    return { pinnedItems, pinnedOwnedBytes };
  }

  private assertOwnedCapacity(newSize: number): void {
    const { pinnedItems, pinnedOwnedBytes } = this.getPinnedUsage();
    if (
      pinnedItems + this.pendingOwnedItems + 1 > this.maxItems ||
      pinnedOwnedBytes + this.pendingOwnedBytes + newSize > this.maxBytes
    ) {
      throw new AttachmentError('当前运行中回合占用的附件临时存储已达上限，请等待回合完成后重试', 507);
    }
  }

  private removeRecordEntry(id: string, item: StoredAttachment): void {
    this.items.delete(id);
    this.pinnedCounts.delete(id);
    if (item.dedupeKey && this.dedupeIndex.get(item.dedupeKey) === id) {
      this.dedupeIndex.delete(item.dedupeKey);
    }
    if (item.owned) {
      this.totalBytes = Math.max(0, this.totalBytes - item.size);
      void fsp.unlink(item.diskPath).catch(() => {});
    }
  }

  private registerRecord(record: StoredAttachment): void {
    if (record.owned) {
      try {
        this.assertOwnedCapacity(record.size);
      } catch (err) {
        void fsp.unlink(record.diskPath).catch(() => {});
        throw err;
      }
    }
    this.items.set(record.attachmentId, record);
    if (record.owned && record.dedupeKey) {
      this.dedupeIndex.set(record.dedupeKey, record.attachmentId);
    }
    if (record.owned) {
      this.totalBytes += record.size;
    }
    this.evictIfNeeded();
  }

  private evictIfNeeded(): void {
    while (this.items.size > this.maxItems || this.totalBytes > this.maxBytes) {
      let victimKey: string | undefined;
      if (this.totalBytes > this.maxBytes) {
        // When over owned byte budget, prefer evicting oldest unpinned owned temp file
        for (const [k, v] of this.items.entries()) {
          if (v.owned && !this.isPinned(k)) {
            victimKey = k;
            break;
          }
        }
      }
      if (!victimKey && this.items.size > this.maxItems) {
        for (const k of this.items.keys()) {
          if (!this.isPinned(k)) {
            victimKey = k;
            break;
          }
        }
      }
      if (!victimKey) break;
      const victim = this.items.get(victimKey);
      if (victim) {
        this.removeRecordEntry(victimKey, victim);
      }
    }
  }

  /**
   * Revokes a registered attachment by ID. Only unlinks disk files when `owned === true`.
   */
  revoke(id: string): boolean {
    if (!isValidAttachmentId(id)) return false;
    const item = this.items.get(id);
    if (!item) return false;
    this.removeRecordEntry(id, item);
    return true;
  }

  /**
   * Revokes all registered attachments owned by a specific session (e.g. after workspace trust revocation
   * or session closure). Shared attachments remain active until all owning sessions are revoked.
   * Never unlinks `owned: false` read-only historical disk files (R12-07).
   */
  revokeBySession(sessionId: string): number {
    if (!sessionId) return 0;
    let removed = 0;
    for (const [id, item] of Array.from(this.items.entries())) {
      const hasInSet = item.sessionIds?.has(sessionId) === true;
      if (!hasInSet && item.sessionId !== sessionId) continue;
      if (item.sessionIds) {
        item.sessionIds.delete(sessionId);
        if (item.sessionIds.size > 0) {
          item.sessionId = item.sessionIds.values().next().value;
          continue;
        }
      }
      this.removeRecordEntry(id, item);
      removed += 1;
    }
    return removed;
  }

  get(id: string): StoredAttachment | undefined {
    if (!isValidAttachmentId(id)) return undefined;
    const item = this.items.get(id);
    if (!item) return undefined;
    // Refresh LRU order on access
    this.items.delete(id);
    this.items.set(id, item);
    return item;
  }

  async readBuffer(id: string): Promise<Buffer | null> {
    const item = this.get(id);
    if (!item) return null;
    try {
      return await fsp.readFile(item.diskPath);
    } catch {
      return null;
    }
  }

  async openReadableTarget(
    id: string
  ): Promise<{ diskPath: string; size: number; mtimeMs: number; meta: StoredAttachment } | null> {
    const item = this.get(id);
    if (!item) return null;
    try {
      const stat = await fsp.stat(item.diskPath);
      if (!stat.isFile()) return null;
      return { diskPath: item.diskPath, size: stat.size, mtimeMs: stat.mtimeMs, meta: item };
    } catch {
      return null;
    }
  }

  async readTextPreview(id: string, maxBytes = 512 * 1024): Promise<FilePreviewResponse | null> {
    const item = this.get(id);
    if (!item) return null;
    if (!item.isText) {
      throw new AttachmentError('该附件为二进制文件，暂不支持文本预览，请直接下载查看', 415);
    }

    let handle: fsp.FileHandle;
    try {
      handle = await fsp.open(item.diskPath, 'r');
    } catch {
      return null;
    }

    let buf: Buffer;
    let totalSize: number;
    try {
      const stat = await handle.stat();
      totalSize = stat.size;
      const readLen = Math.min(stat.size, maxBytes);
      buf = Buffer.alloc(readLen);
      if (readLen > 0) {
        await handle.read(buf, 0, readLen, 0);
      }
    } finally {
      await handle.close();
    }

    const content = buf.toString('utf8');
    const totalLines = content.length === 0 ? 0 : content.split(/\r?\n/).length;
    const ext = path.extname(item.name).toLowerCase();

    return {
      path: item.diskPath,
      displayPath: item.name,
      workspaceName: '附件预览',
      content,
      totalLines,
      truncated: totalSize > maxBytes,
      isMarkdown: ext === '.md' || ext === '.markdown' || ext === '.mdx',
    };
  }

  toPublicMeta(item: StoredAttachment): AttachmentMeta {
    return {
      attachmentId: item.attachmentId,
      kind: item.kind,
      name: item.name,
      mimeType: item.mimeType,
      size: item.size,
      isText: item.isText,
    };
  }

  dispose(): void {
    if (this.sweepTimer) {
      clearInterval(this.sweepTimer);
      this.sweepTimer = null;
    }
    for (const item of this.items.values()) {
      if (!item.owned) continue;
      try {
        fs.unlinkSync(item.diskPath);
      } catch {
        // ignore cleanup errors on shutdown
      }
    }
    this.items.clear();
    this.pinnedCounts.clear();
    this.dedupeIndex.clear();
    this.inFlightPaths.clear();
    this.totalBytes = 0;
    this.pendingOwnedBytes = 0;
    this.pendingOwnedItems = 0;
  }
}
