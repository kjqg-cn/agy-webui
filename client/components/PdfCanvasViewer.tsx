import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ChevronLeft,
  ChevronRight,
  Download,
  ExternalLink,
  FileText,
  Loader2,
  RefreshCw,
  RotateCcw,
  ZoomIn,
  ZoomOut,
} from 'lucide-react';
import * as pdfjsLib from 'pdfjs-dist/legacy/build/pdf.mjs';
import pdfWorkerUrl from 'pdfjs-dist/legacy/build/pdf.worker.min.mjs?url';
import type {
  PDFDocumentLoadingTask,
  PDFDocumentProxy,
  PDFPageProxy,
  RenderTask,
} from 'pdfjs-dist/types/src/display/api';
import { computePdfCanvasDimensions } from '../lib/mediaPreview';
import { fetchPdfBytesWithCache } from '../lib/pdfCache';

pdfjsLib.GlobalWorkerOptions.workerSrc = pdfWorkerUrl;

const RAW_PDFJS_ASSET_REL =
  typeof __PDFJS_ASSET_BASE__ === 'string' ? __PDFJS_ASSET_BASE__.replace(/^\/+/, '') : '';
const VITE_BASE = (import.meta.env.BASE_URL || '/').replace(/\/+$/, '');
const PDFJS_ASSET_BASE = RAW_PDFJS_ASSET_REL ? `${VITE_BASE}/${RAW_PDFJS_ASSET_REL}` : '';
const CMAP_URL = PDFJS_ASSET_BASE ? `${PDFJS_ASSET_BASE}/cmaps/` : undefined;
const STANDARD_FONT_URL = PDFJS_ASSET_BASE ? `${PDFJS_ASSET_BASE}/standard_fonts/` : undefined;
const WASM_URL = PDFJS_ASSET_BASE ? `${PDFJS_ASSET_BASE}/wasm/` : undefined;

const MIN_ZOOM = 0.6;
const MAX_ZOOM = 2.4;
const ZOOM_STEP = 0.2;

export interface PdfCanvasViewerProps {
  src: string;
  name?: string;
  openTabHref?: string;
  downloadHref: string;
}

interface PdfPageCanvasProps {
  doc: PDFDocumentProxy;
  pageNumber: number;
  targetWidth: number;
  fallbackRatio: number;
  scrollRoot: HTMLDivElement | null;
  onBecomeVisible: (pageNumber: number, ratio: number) => void;
  registerPageEl: (pageNumber: number, el: HTMLDivElement | null) => void;
}

const PdfPageCanvas = React.memo(function PdfPageCanvas({
  doc,
  pageNumber,
  targetWidth,
  fallbackRatio,
  scrollRoot,
  onBecomeVisible,
  registerPageEl,
}: PdfPageCanvasProps) {
  const wrapperRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const renderChainRef = useRef<Promise<void>>(Promise.resolve());
  const renderSeqRef = useRef(0);
  const activeTaskRef = useRef<RenderTask | null>(null);
  const pageProxyRef = useRef<PDFPageProxy | null>(null);
  const renderedDocRef = useRef<PDFDocumentProxy | null>(null);
  const mountedRef = useRef(true);
  const [inRenderWindow, setInRenderWindow] = useState(pageNumber <= 2);
  const [pageRatio, setPageRatio] = useState(fallbackRatio);
  const [rendered, setRendered] = useState(false);
  const [renderError, setRenderError] = useState(false);
  const [pageRetryToken, setPageRetryToken] = useState(0);

  const releasePageResources = useCallback(() => {
    const canvas = canvasRef.current;
    if (canvas && (canvas.width > 0 || canvas.height > 0)) {
      canvas.width = 0;
      canvas.height = 0;
    }
    try {
      pageProxyRef.current?.cleanup();
    } catch {
      // ignore cleanup errors on destroyed doc
    }
    pageProxyRef.current = null;
    renderedDocRef.current = null;
  }, []);

  const setRefs = useCallback(
    (el: HTMLDivElement | null) => {
      wrapperRef.current = el;
      registerPageEl(pageNumber, el);
    },
    [pageNumber, registerPageEl]
  );

  useEffect(() => {
    const el = wrapperRef.current;
    if (!el || typeof IntersectionObserver === 'undefined') {
      setInRenderWindow(true);
      return;
    }

    const renderObserver = new IntersectionObserver(
      (entries) => {
        const entry = entries[0];
        if (!entry) return;
        setInRenderWindow(entry.isIntersecting);
      },
      { root: scrollRoot, rootMargin: '500px 0px', threshold: 0 }
    );

    const activeObserver = new IntersectionObserver(
      (entries) => {
        const entry = entries[0];
        if (!entry) return;
        if (!entry.isIntersecting || entry.intersectionRatio <= 0) {
          onBecomeVisible(pageNumber, 0);
          return;
        }
        // Prefer visible viewport height over area intersectionRatio so zoomed tall/wide pages track accurately
        const visibleHeight = entry.intersectionRect?.height ?? 0;
        onBecomeVisible(pageNumber, visibleHeight > 0 ? visibleHeight : entry.intersectionRatio);
      },
      { root: scrollRoot, threshold: [0, 0.02, 0.05, 0.1, 0.2, 0.35, 0.5, 0.7, 0.9] }
    );

    renderObserver.observe(el);
    activeObserver.observe(el);
    return () => {
      renderObserver.disconnect();
      activeObserver.disconnect();
      onBecomeVisible(pageNumber, 0);
    };
  }, [pageNumber, scrollRoot, onBecomeVisible]);

  // Serialize unmount cleanup onto the same per-page render queue so canvas/page teardown never races an active task
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      renderSeqRef.current += 1;
      const active = activeTaskRef.current;
      if (active) {
        try {
          active.cancel();
        } catch {
          // ignore cancel errors
        }
      }
      renderChainRef.current = renderChainRef.current
        .then(() => {
          if (mountedRef.current) return;
          releasePageResources();
        })
        .catch(() => {});
    };
  }, [releasePageResources]);

  useEffect(() => {
    const mySeq = ++renderSeqRef.current;
    const active = activeTaskRef.current;
    if (active) {
      try {
        active.cancel();
      } catch {
        // ignore cancellation errors
      }
    }

    if (!inRenderWindow || targetWidth <= 0) {
      setRendered(false);
      setRenderError(false);
      renderChainRef.current = renderChainRef.current
        .then(() => {
          // Skip offscreen teardown if a newer render was already queued (e.g. rapid scroll back into viewport)
          if (!mountedRef.current || renderSeqRef.current !== mySeq) return;
          releasePageResources();
        })
        .catch(() => {});
      return () => {
        if (renderSeqRef.current === mySeq) {
          renderSeqRef.current += 1;
        }
      };
    }

    setRenderError(false);
    renderChainRef.current = renderChainRef.current
      .then(async () => {
        if (!mountedRef.current || renderSeqRef.current !== mySeq) return;
        if (renderedDocRef.current && renderedDocRef.current !== doc) {
          releasePageResources();
        }
        try {
          const page = await doc.getPage(pageNumber);
          if (!mountedRef.current || renderSeqRef.current !== mySeq) return;
          pageProxyRef.current = page;
          renderedDocRef.current = doc;

          const baseViewport = page.getViewport({ scale: 1 });
          if (baseViewport.width > 0 && baseViewport.height > 0) {
            setPageRatio(baseViewport.height / baseViewport.width);
          }
          const rawDpr = typeof window !== 'undefined' ? window.devicePixelRatio || 1 : 1;
          const dims = computePdfCanvasDimensions({
            pageWidth: baseViewport.width,
            pageHeight: baseViewport.height,
            targetWidth,
            dpr: rawDpr,
          });
          const renderViewport = page.getViewport({ scale: dims.renderScale });
          const targetCanvas = canvasRef.current;
          if (!targetCanvas || !mountedRef.current || renderSeqRef.current !== mySeq) return;

          targetCanvas.width = dims.canvasWidth;
          targetCanvas.height = dims.canvasHeight;
          targetCanvas.style.width = `${dims.cssWidth}px`;
          targetCanvas.style.height = `${dims.cssHeight}px`;

          const renderTask = page.render({
            canvas: targetCanvas,
            viewport: renderViewport,
          });
          activeTaskRef.current = renderTask;
          try {
            await renderTask.promise;
          } finally {
            if (activeTaskRef.current === renderTask) {
              activeTaskRef.current = null;
            }
          }
          if (mountedRef.current && renderSeqRef.current === mySeq) {
            setRendered(true);
            setRenderError(false);
          }
        } catch (err) {
          const errName = err && typeof err === 'object' ? (err as { name?: string }).name : '';
          if (mountedRef.current && renderSeqRef.current === mySeq && errName !== 'RenderingCancelledException') {
            setRendered(false);
            setRenderError(true);
          }
        }
      })
      .catch(() => {});

    return () => {
      if (renderSeqRef.current === mySeq) {
        renderSeqRef.current += 1;
      }
      const running = activeTaskRef.current;
      if (running) {
        try {
          running.cancel();
        } catch {
          // ignore cancellation errors
        }
      }
    };
  }, [doc, pageNumber, targetWidth, inRenderWindow, pageRetryToken, releasePageResources]);

  const estimatedHeight = Math.max(120, Math.round(targetWidth * pageRatio));

  return (
    <div
      ref={setRefs}
      data-pdf-page={pageNumber}
      className="relative mx-auto flex shrink-0 items-center justify-center overflow-hidden rounded-lg bg-white shadow-lg ring-1 ring-black/20"
      style={{ width: `${Math.round(targetWidth)}px`, minHeight: `${estimatedHeight}px` }}
    >
      <canvas ref={canvasRef} className={rendered ? 'block' : 'block opacity-0'} />
      {!rendered && !renderError && (
        <div className="pointer-events-none absolute inset-0 flex flex-col items-center justify-center gap-1.5 bg-slate-100 text-[11px] text-slate-500">
          <Loader2 className="h-4 w-4 animate-spin text-indigo-500" />
          <span>第 {pageNumber} 页</span>
        </div>
      )}
      {renderError && (
        <div className="absolute inset-0 flex flex-col items-center justify-center gap-2 bg-slate-100 px-3 text-center text-[11px] text-rose-600">
          <span>第 {pageNumber} 页渲染失败</span>
          <button
            type="button"
            onClick={() => setPageRetryToken((n) => n + 1)}
            className="inline-flex items-center gap-1 rounded-md border border-rose-300 bg-white px-2.5 py-1 text-[11px] font-medium text-rose-600 shadow-2xs transition hover:bg-rose-50"
          >
            <RotateCcw className="h-3 w-3" />
            <span>重试本页</span>
          </button>
        </div>
      )}
    </div>
  );
});

export default function PdfCanvasViewer({ src, name, openTabHref, downloadHref }: PdfCanvasViewerProps) {
  const [scrollEl, setScrollEl] = useState<HTMLDivElement | null>(null);
  const pageElsRef = useRef<Map<number, HTMLDivElement>>(new Map());
  const visibleRatiosRef = useRef<Map<number, number>>(new Map());

  const [doc, setDoc] = useState<PDFDocumentProxy | null>(null);
  const [numPages, setNumPages] = useState(0);
  const [currentPage, setCurrentPage] = useState(1);
  const [fallbackRatio, setFallbackRatio] = useState(1.414);
  const [containerWidth, setContainerWidth] = useState(360);
  const [zoom, setZoom] = useState(1);
  const [loading, setLoading] = useState(true);
  const [fromMemoryCache, setFromMemoryCache] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [reloadState, setReloadState] = useState<{ src: string; token: number }>({ src, token: 0 });
  const prevSrcRef = useRef(src);

  // Defense-in-depth reset if parent ever changes `src` without remounting via `key={src}`
  useEffect(() => {
    if (prevSrcRef.current !== src) {
      prevSrcRef.current = src;
      setZoom(1);
      setFallbackRatio(1.414);
      setFromMemoryCache(false);
    }
  }, [src]);

  const effectiveReloadToken = reloadState.src === src ? reloadState.token : 0;

  const registerPageEl = useCallback((pageNumber: number, el: HTMLDivElement | null) => {
    if (el) {
      pageElsRef.current.set(pageNumber, el);
    } else {
      pageElsRef.current.delete(pageNumber);
    }
  }, []);

  const handlePageVisible = useCallback((pageNumber: number, visibleScore: number) => {
    if (visibleScore <= 0) {
      visibleRatiosRef.current.delete(pageNumber);
    } else {
      visibleRatiosRef.current.set(pageNumber, visibleScore);
    }
    if (visibleRatiosRef.current.size === 0) return;
    let bestPage = -1;
    let bestScore = -1;
    for (const [p, score] of visibleRatiosRef.current.entries()) {
      if (score > bestScore || (score === bestScore && (bestPage === -1 || p < bestPage))) {
        bestScore = score;
        bestPage = p;
      }
    }
    if (bestPage > 0) {
      setCurrentPage(bestPage);
    }
  }, []);

  useEffect(() => {
    const el = scrollEl;
    if (!el) return;
    const measure = () => {
      const next = Math.max(240, Math.floor(el.clientWidth - 24));
      setContainerWidth((prev) => (Math.abs(prev - next) >= 4 ? next : prev));
    };
    measure();
    if (typeof ResizeObserver !== 'undefined') {
      const ro = new ResizeObserver(measure);
      ro.observe(el);
      return () => ro.disconnect();
    }
    window.addEventListener('resize', measure);
    return () => window.removeEventListener('resize', measure);
  }, [scrollEl]);

  useEffect(() => {
    const controller = new AbortController();
    let activeLoadingTask: PDFDocumentLoadingTask | null = null;
    let disposed = false;

    setLoading(true);
    setError(null);
    setDoc(null);
    setNumPages(0);
    setCurrentPage(1);
    visibleRatiosRef.current.clear();

    void (async () => {
      try {
        const { data, fromMemoryCache: cached } = await fetchPdfBytesWithCache(src, {
          signal: controller.signal,
          forceRefresh: effectiveReloadToken > 0,
        });
        if (disposed) return;
        setFromMemoryCache(cached);

        const loadingTask = pdfjsLib.getDocument({
          data,
          ...(CMAP_URL ? { cMapUrl: CMAP_URL, cMapPacked: true } : {}),
          ...(STANDARD_FONT_URL ? { standardFontDataUrl: STANDARD_FONT_URL } : {}),
          ...(WASM_URL ? { wasmUrl: WASM_URL } : {}),
          useSystemFonts: true,
          useWasm: false,
        });
        activeLoadingTask = loadingTask;

        const loadedDoc = await loadingTask.promise;
        if (disposed) {
          void loadingTask.destroy().catch(() => {});
          return;
        }

        // Read page 1 aspect ratio up front so scroll placeholders match real PDF proportions
        try {
          const p1 = await loadedDoc.getPage(1);
          const vp = p1.getViewport({ scale: 1 });
          if (!disposed && vp.width > 0 && vp.height > 0) {
            setFallbackRatio(vp.height / vp.width);
          }
        } catch {
          // keep A4 fallback ratio
        }

        if (!disposed) {
          setDoc(loadedDoc);
          setNumPages(loadedDoc.numPages);
          setLoading(false);
        }
      } catch (err) {
        if (disposed || controller.signal.aborted) return;
        const errName = err && typeof err === 'object' ? (err as { name?: string }).name : '';
        if (errName === 'PasswordException') {
          setError('此 PDF 受密码保护，暂不支持页内解密，请下载后使用本地阅读器查看');
        } else if (err instanceof Error && err.message) {
          setError(err.message);
        } else {
          setError('PDF 渲染失败，可尝试在新标签页打开或下载查看');
        }
        setLoading(false);
      }
    })();

    return () => {
      disposed = true;
      controller.abort();
      if (activeLoadingTask) {
        void activeLoadingTask.destroy().catch(() => {});
      }
    };
  }, [src, effectiveReloadToken]);

  const scrollToPage = useCallback(
    (targetPage: number) => {
      const clamped = Math.max(1, Math.min(numPages || 1, targetPage));
      const el = pageElsRef.current.get(clamped);
      if (el) {
        el.scrollIntoView({ behavior: 'smooth', block: 'start' });
      }
      setCurrentPage(clamped);
    },
    [numPages]
  );

  const pageNumbers = useMemo(() => Array.from({ length: numPages }, (_, i) => i + 1), [numPages]);
  const baseFitWidth = Math.min(containerWidth, 920);
  const targetPageWidth = Math.max(200, Math.round(baseFitWidth * zoom));

  return (
    <div
      data-pdf-canvas-viewer="true"
      className="flex h-[84vh] w-[96vw] max-w-6xl flex-col overflow-hidden rounded-xl border border-white/10 bg-slate-900 shadow-2xl sm:w-[94vw]"
      onClick={(e) => e.stopPropagation()}
    >
      {/* Compact PDF Toolbar */}
      <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-white/10 bg-slate-950/85 px-3 py-2 text-xs text-slate-200">
        <div className="flex items-center gap-1">
          <button
            type="button"
            disabled={!doc || currentPage <= 1}
            onClick={() => scrollToPage(currentPage - 1)}
            className="flex h-7 w-7 items-center justify-center rounded-lg text-slate-300 transition hover:bg-white/10 hover:text-white disabled:opacity-35"
            title="上一页"
            aria-label="上一页"
          >
            <ChevronLeft className="h-4 w-4" />
          </button>
          <span className="min-w-[54px] text-center font-mono text-[11px] tabular-nums text-slate-300">
            {numPages > 0 ? `${currentPage} / ${numPages}` : '--'}
          </span>
          <button
            type="button"
            disabled={!doc || currentPage >= numPages}
            onClick={() => scrollToPage(currentPage + 1)}
            className="flex h-7 w-7 items-center justify-center rounded-lg text-slate-300 transition hover:bg-white/10 hover:text-white disabled:opacity-35"
            title="下一页"
            aria-label="下一页"
          >
            <ChevronRight className="h-4 w-4" />
          </button>
        </div>

        <div className="flex items-center gap-1">
          {fromMemoryCache && !loading && !error && (
            <span
              className="hidden rounded-md bg-emerald-500/15 px-1.5 py-0.5 text-[10px] text-emerald-300 sm:inline"
              title="已向服务端校验未变更，命中本地缓存（未重新下载）"
            >
              已缓存
            </span>
          )}
          <button
            type="button"
            disabled={!doc || zoom <= MIN_ZOOM + 0.01}
            onClick={() => setZoom((z) => Math.max(MIN_ZOOM, Math.round((z - ZOOM_STEP) * 10) / 10))}
            className="flex h-7 w-7 items-center justify-center rounded-lg text-slate-300 transition hover:bg-white/10 hover:text-white disabled:opacity-35"
            title="缩小"
            aria-label="缩小 PDF"
          >
            <ZoomOut className="h-3.5 w-3.5" />
          </button>
          <button
            type="button"
            disabled={!doc}
            onClick={() => setZoom(1)}
            className="min-w-[44px] rounded-lg px-1.5 py-1 font-mono text-[11px] tabular-nums text-slate-300 transition hover:bg-white/10 hover:text-white disabled:opacity-35"
            title="重置为适应宽度"
          >
            {Math.round(zoom * 100)}%
          </button>
          <button
            type="button"
            disabled={!doc || zoom >= MAX_ZOOM - 0.01}
            onClick={() => setZoom((z) => Math.min(MAX_ZOOM, Math.round((z + ZOOM_STEP) * 10) / 10))}
            className="flex h-7 w-7 items-center justify-center rounded-lg text-slate-300 transition hover:bg-white/10 hover:text-white disabled:opacity-35"
            title="放大"
            aria-label="放大 PDF"
          >
            <ZoomIn className="h-3.5 w-3.5" />
          </button>
          {!src.startsWith('blob:') && !src.startsWith('data:') && (
            <button
              type="button"
              disabled={loading}
              onClick={() =>
                setReloadState((prev) => ({
                  src,
                  token: prev.src === src ? prev.token + 1 : 1,
                }))
              }
              className="ml-0.5 flex h-7 w-7 items-center justify-center rounded-lg text-slate-300 transition hover:bg-white/10 hover:text-white disabled:opacity-35"
              title="强制重新拉取最新版本"
              aria-label="重新加载 PDF"
            >
              <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} />
            </button>
          )}
        </div>
      </div>

      {/* Scrollable Multi-Page Canvas Viewport */}
      <div
        ref={setScrollEl}
        className="flex min-h-0 flex-1 flex-col gap-3 overflow-auto bg-slate-800/80 p-3"
      >
        {loading && (
          <div className="m-auto flex flex-col items-center gap-2.5 py-10 text-xs text-slate-300">
            <Loader2 className="h-6 w-6 animate-spin text-indigo-400" />
            <span>正在加载并渲染 PDF...</span>
          </div>
        )}

        {error && !loading && (
          <div className="m-auto flex max-w-sm flex-col items-center gap-3 rounded-2xl border border-rose-500/30 bg-slate-900/95 px-6 py-5 text-center text-xs text-rose-200 shadow-xl">
            <FileText className="h-7 w-7 text-rose-400" />
            <div className="leading-relaxed">{error}</div>
            <div className="flex flex-wrap items-center justify-center gap-2">
              <button
                type="button"
                onClick={() =>
                  setReloadState((prev) => ({
                    src,
                    token: prev.src === src ? prev.token + 1 : 1,
                  }))
                }
                className="inline-flex items-center gap-1.5 rounded-lg border border-white/15 bg-white/5 px-3 py-1.5 text-xs font-medium text-slate-100 transition hover:bg-white/10"
              >
                <RotateCcw className="h-3.5 w-3.5" />
                <span>重试</span>
              </button>
              {openTabHref && (
                <a
                  href={openTabHref}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="inline-flex items-center gap-1.5 rounded-lg bg-indigo-600 px-3 py-1.5 text-xs font-medium text-white transition hover:bg-indigo-500"
                >
                  <ExternalLink className="h-3.5 w-3.5" />
                  <span>新标签页打开</span>
                </a>
              )}
              <a
                href={downloadHref}
                download={name || 'document.pdf'}
                className="inline-flex items-center gap-1.5 rounded-lg border border-white/15 bg-white/5 px-3 py-1.5 text-xs font-medium text-slate-100 transition hover:bg-white/10"
              >
                <Download className="h-3.5 w-3.5" />
                <span>下载 PDF</span>
              </a>
            </div>
          </div>
        )}

        {doc &&
          !loading &&
          !error &&
          pageNumbers.map((pageNumber) => (
            <PdfPageCanvas
              key={pageNumber}
              doc={doc}
              pageNumber={pageNumber}
              targetWidth={targetPageWidth}
              fallbackRatio={fallbackRatio}
              scrollRoot={scrollEl}
              onBecomeVisible={handlePageVisible}
              registerPageEl={registerPageEl}
            />
          ))}
      </div>
    </div>
  );
}
