import React, { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  Check,
  Code2,
  Copy,
  Eye,
  Maximize2,
  RotateCcw,
  X,
  ZoomIn,
  ZoomOut,
} from 'lucide-react';
import { useChatOverlayGuard, useThemeColorOverlay } from '../hooks/useChatOverlayGuard';
import { copyText } from '../lib/clipboard';
import { shouldRenderMermaid } from '../lib/highlightMeta';
import { renderMermaidDiagram } from '../lib/mermaidRenderer';
import { getMermaidPaletteForDocument } from '../lib/theme';

const FORBIDDEN_SVG_DOM_TAGS = new Set([
  'script',
  'iframe',
  'object',
  'embed',
  'applet',
  'meta',
  'base',
  'link',
  'form',
  'audio',
  'video',
]);

const UNSAFE_URI_RE = /^\s*(?:javascript|vbscript|data\s*:\s*text\/html)/i;

function useDocumentMermaidTheme() {
  const [palette, setPalette] = useState(() => getMermaidPaletteForDocument());

  useEffect(() => {
    if (typeof document === 'undefined' || typeof MutationObserver === 'undefined') return;
    const root = document.documentElement;
    const sync = () => {
      const next = getMermaidPaletteForDocument();
      setPalette((prev) => (prev.key === next.key ? prev : next));
    };
    sync();
    const obs = new MutationObserver(sync);
    obs.observe(root, { attributes: true, attributeFilter: ['class', 'data-theme-preset', 'data-accent'] });
    return () => obs.disconnect();
  }, []);

  return palette;
}

/**
 * Parses sanitized SVG via DOMParser, runs a final DOM-level attribute/tag scrub, and mounts
 * directly into `container` without `dangerouslySetInnerHTML`.
 */
function mountVerifiedSvg(
  container: HTMLElement | null,
  svgMarkup: string | null,
  zoom?: number
): void {
  if (!container) return;
  if (!svgMarkup) {
    container.replaceChildren();
    return;
  }

  const parsed = new DOMParser().parseFromString(svgMarkup, 'text/html');
  const svgEl = parsed.body.querySelector('svg');
  if (!svgEl) {
    container.replaceChildren();
    return;
  }

  const allNodes = [svgEl, ...Array.from(svgEl.querySelectorAll('*'))];
  for (const el of allNodes) {
    const tag = el.tagName.toLowerCase();
    if (FORBIDDEN_SVG_DOM_TAGS.has(tag)) {
      el.remove();
      continue;
    }
    for (const attr of Array.from(el.attributes)) {
      const name = attr.name.toLowerCase();
      if (name.startsWith('on')) {
        el.removeAttribute(attr.name);
        continue;
      }
      if (
        (name === 'href' || name === 'xlink:href' || name === 'src' || name === 'action' || name === 'formaction') &&
        UNSAFE_URI_RE.test(attr.value)
      ) {
        el.removeAttribute(attr.name);
      }
    }
  }

  const imported = document.importNode(svgEl, true) as SVGSVGElement;
  if (zoom !== undefined) {
    const vbWidth = imported.viewBox?.baseVal?.width;
    const attrWidth = Number.parseFloat(imported.getAttribute('width') || '');
    const baseWidth =
      vbWidth && Number.isFinite(vbWidth) && vbWidth > 0
        ? vbWidth
        : Number.isFinite(attrWidth) && attrWidth > 0
          ? attrWidth
          : 720;
    imported.style.maxWidth = 'none';
    imported.style.width = `${Math.round(baseWidth * zoom)}px`;
    imported.style.height = 'auto';
  } else {
    imported.style.maxWidth = '100%';
    imported.style.height = 'auto';
  }
  imported.classList.add('mx-auto', 'block');
  container.replaceChildren(imported);
}

const MIN_ZOOM = 0.5;
const MAX_ZOOM = 2.0;
const ZOOM_STEP = 0.25;

export const MermaidBlock = React.memo(function MermaidBlock({ code }: { code: string }) {
  const mermaidTheme = useDocumentMermaidTheme();
  const [viewMode, setViewMode] = useState<'diagram' | 'source'>('diagram');
  const [svg, setSvg] = useState<string | null>(null);
  const [rendering, setRendering] = useState(false);
  const [renderFailed, setRenderFailed] = useState(false);
  const [copied, setCopied] = useState(false);
  const [fullscreenOpen, setFullscreenOpen] = useState(false);
  const fullscreenVisible = fullscreenOpen && Boolean(svg);
  useChatOverlayGuard(fullscreenVisible);
  useThemeColorOverlay(fullscreenVisible ? 0.75 : 0);
  useEffect(() => {
    if (!svg && fullscreenOpen) {
      setFullscreenOpen(false);
    }
  }, [svg, fullscreenOpen]);
  const [zoom, setZoom] = useState(1);

  const inlineHostRef = useRef<HTMLDivElement | null>(null);
  const modalHostRef = useRef<HTMLDivElement | null>(null);
  const hasRenderedOnceRef = useRef(false);
  const tooLarge = !shouldRenderMermaid(code);

  useEffect(() => {
    if (tooLarge) {
      setSvg(null);
      setRendering(false);
      setRenderFailed(false);
      return;
    }

    let cancelled = false;
    // Render immediately on initial mount (completed history), debounce subsequent streaming updates
    const delayMs = hasRenderedOnceRef.current ? 350 : 0;
    hasRenderedOnceRef.current = true;

    const timer = window.setTimeout(() => {
      setRendering(true);
      void renderMermaidDiagram(code, mermaidTheme).then((res) => {
        if (cancelled) return;
        setRendering(false);
        if (res.ok) {
          setSvg(res.svg);
          setRenderFailed(false);
        } else {
          // Keep gracefully falling back to source without crashing or leaving stray DOM errors
          setSvg(null);
          setRenderFailed(true);
        }
      });
    }, delayMs);

    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [code, mermaidTheme, tooLarge]);

  const showingDiagram = viewMode === 'diagram' && !tooLarge && Boolean(svg);

  useEffect(() => {
    if (!showingDiagram) {
      mountVerifiedSvg(inlineHostRef.current, null);
      return;
    }
    mountVerifiedSvg(inlineHostRef.current, svg);
  }, [showingDiagram, svg]);

  useEffect(() => {
    if (!fullscreenOpen || !svg) {
      mountVerifiedSvg(modalHostRef.current, null);
      return;
    }
    mountVerifiedSvg(modalHostRef.current, svg, zoom);
  }, [fullscreenOpen, svg, zoom]);

  useEffect(() => {
    if (!fullscreenOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229) return;
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        e.stopImmediatePropagation();
        setFullscreenOpen(false);
        return;
      }
      if (e.ctrlKey || e.metaKey || e.altKey) return;
      const target = e.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === 'INPUT' ||
          target.tagName === 'TEXTAREA' ||
          target.tagName === 'SELECT' ||
          target.isContentEditable)
      ) {
        return;
      }
      if (e.key === '+' || e.key === '=') {
        e.preventDefault();
        setZoom((z) => Math.min(MAX_ZOOM, Math.round((z + ZOOM_STEP) * 100) / 100));
      } else if (e.key === '-') {
        e.preventDefault();
        setZoom((z) => Math.max(MIN_ZOOM, Math.round((z - ZOOM_STEP) * 100) / 100));
      } else if (e.key === '0') {
        e.preventDefault();
        setZoom(1);
      }
    };
    document.addEventListener('keydown', onKey, true);
    return () => document.removeEventListener('keydown', onKey, true);
  }, [fullscreenOpen]);

  const handleCopy = () => {
    void copyText(code).then((ok) => {
      if (!ok) return;
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1500);
    });
  };

  return (
    <>
      <div className="my-2.5 overflow-hidden rounded-xl border border-slate-200 bg-slate-50 dark:border-slate-800 dark:bg-slate-950">
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-200 bg-slate-100/90 px-3 py-1.5 text-[11px] text-slate-600 dark:border-slate-800 dark:bg-slate-900 dark:text-slate-400">
          <div className="flex items-center gap-2">
            <span className="font-mono font-medium text-slate-700 dark:text-slate-300">mermaid</span>
            {tooLarge && (
              <span className="rounded bg-amber-500/15 px-1.5 py-0.5 text-[10px] text-amber-700 dark:text-amber-300">
                内容较长，已切回源码
              </span>
            )}
            {!tooLarge && rendering && !svg && (
              <span className="text-[10px] text-slate-400 dark:text-slate-500">正在渲染图表...</span>
            )}
            {!tooLarge && !rendering && renderFailed && viewMode === 'diagram' && (
              <span className="text-[10px] text-slate-500 dark:text-slate-400">
                暂无法渲染为图表，已自动展示源码
              </span>
            )}
          </div>

          <div className="flex items-center gap-1">
            {!tooLarge && (
              <div className="inline-flex overflow-hidden rounded-md border border-slate-200 bg-white dark:border-slate-700 dark:bg-slate-950">
                <button
                  type="button"
                  onClick={() => setViewMode('diagram')}
                  className={`inline-flex items-center gap-1 px-2 py-0.5 transition ${
                    viewMode === 'diagram'
                      ? 'bg-indigo-600 text-white'
                      : 'text-slate-600 hover:bg-slate-100 dark:text-slate-300 dark:hover:bg-slate-800'
                  }`}
                >
                  <Eye className="h-3 w-3" />
                  <span>图表</span>
                </button>
                <button
                  type="button"
                  onClick={() => setViewMode('source')}
                  className={`inline-flex items-center gap-1 px-2 py-0.5 transition ${
                    viewMode === 'source'
                      ? 'bg-indigo-600 text-white'
                      : 'text-slate-600 hover:bg-slate-100 dark:text-slate-300 dark:hover:bg-slate-800'
                  }`}
                >
                  <Code2 className="h-3 w-3" />
                  <span>源码</span>
                </button>
              </div>
            )}

            {showingDiagram && (
              <button
                type="button"
                onClick={() => {
                  setZoom(1);
                  setFullscreenOpen(true);
                }}
                className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-slate-600 transition hover:bg-slate-200/80 hover:text-slate-900 dark:text-slate-300 dark:hover:bg-slate-800 dark:hover:text-slate-100"
                title="全屏缩放预览"
                aria-label="全屏缩放预览"
              >
                <Maximize2 className="h-3 w-3" />
                <span className="hidden sm:inline">放大</span>
              </button>
            )}

            <button
              type="button"
              onClick={handleCopy}
              className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-slate-600 transition hover:bg-slate-200/80 hover:text-slate-900 dark:text-slate-300 dark:hover:bg-slate-800 dark:hover:text-slate-100"
            >
              {copied ? <Check className="h-3 w-3 text-emerald-500" /> : <Copy className="h-3 w-3" />}
              <span>{copied ? '已复制' : '复制'}</span>
            </button>
          </div>
        </div>

        {showingDiagram ? (
          <div className="agy-code-scroll agy-mermaid-host overflow-x-auto bg-white p-4 dark:bg-slate-950">
            <div ref={inlineHostRef} />
          </div>
        ) : (
          <pre className="agy-code-scroll overflow-x-auto p-3 font-mono text-xs leading-relaxed text-slate-800 dark:text-slate-100">
            <code>{code}</code>
          </pre>
        )}
      </div>

      {fullscreenVisible &&
        typeof document !== 'undefined' &&
        createPortal(
          <div
            role="dialog"
            aria-modal="true"
            aria-label="Mermaid 图表预览"
            className="agy-fade-in agy-mermaid-fullscreen fixed inset-0 z-[60] flex flex-col bg-slate-950/75 p-3 backdrop-blur-xs sm:p-6"
            onClick={() => setFullscreenOpen(false)}
          >
            <div
              className="agy-modal-in mx-auto flex h-full w-full max-w-6xl flex-col overflow-hidden rounded-2xl border border-slate-200 bg-white shadow-2xl dark:border-slate-700 dark:bg-slate-900"
              onClick={(e) => e.stopPropagation()}
            >
              <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-200 px-4 py-2.5 text-xs dark:border-slate-800">
                <span className="font-semibold text-slate-800 dark:text-slate-100">Mermaid 图表预览</span>
                <div className="flex items-center gap-1.5">
                  <div className="inline-flex items-center overflow-hidden rounded-lg border border-slate-200 bg-slate-50 dark:border-slate-700 dark:bg-slate-950">
                    <button
                      type="button"
                      disabled={zoom <= MIN_ZOOM}
                      onClick={() => setZoom((z) => Math.max(MIN_ZOOM, Math.round((z - ZOOM_STEP) * 100) / 100))}
                      className="p-1.5 text-slate-600 hover:bg-slate-200/70 disabled:opacity-35 dark:text-slate-300 dark:hover:bg-slate-800"
                      aria-label="缩小"
                      title="缩小 (-)"
                    >
                      <ZoomOut className="h-3.5 w-3.5" />
                    </button>
                    <span className="min-w-12 text-center font-mono text-[11px] tabular-nums text-slate-700 dark:text-slate-200">
                      {Math.round(zoom * 100)}%
                    </span>
                    <button
                      type="button"
                      disabled={zoom >= MAX_ZOOM}
                      onClick={() => setZoom((z) => Math.min(MAX_ZOOM, Math.round((z + ZOOM_STEP) * 100) / 100))}
                      className="p-1.5 text-slate-600 hover:bg-slate-200/70 disabled:opacity-35 dark:text-slate-300 dark:hover:bg-slate-800"
                      aria-label="放大"
                      title="放大 (+)"
                    >
                      <ZoomIn className="h-3.5 w-3.5" />
                    </button>
                  </div>
                  <button
                    type="button"
                    onClick={() => setZoom(1)}
                    className="inline-flex items-center gap-1 rounded-lg border border-slate-200 px-2 py-1 text-[11px] text-slate-600 hover:bg-slate-100 dark:border-slate-700 dark:text-slate-300 dark:hover:bg-slate-800"
                    title="重置缩放 (0)"
                  >
                    <RotateCcw className="h-3 w-3" />
                    <span className="hidden sm:inline">重置</span>
                  </button>
                  <button
                    type="button"
                    onClick={handleCopy}
                    className="inline-flex items-center gap-1 rounded-lg border border-slate-200 px-2 py-1 text-[11px] text-slate-600 hover:bg-slate-100 dark:border-slate-700 dark:text-slate-300 dark:hover:bg-slate-800"
                  >
                    {copied ? <Check className="h-3 w-3 text-emerald-500" /> : <Copy className="h-3 w-3" />}
                    <span>{copied ? '已复制' : '复制源码'}</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => setFullscreenOpen(false)}
                    className="rounded-lg p-1.5 text-slate-500 hover:bg-slate-100 dark:text-slate-400 dark:hover:bg-slate-800"
                    aria-label="关闭图表预览"
                  >
                    <X className="h-4 w-4" />
                  </button>
                </div>
              </div>
              <div className="agy-code-scroll agy-mermaid-host flex-1 overflow-auto bg-white p-6 dark:bg-slate-950">
                <div ref={modalHostRef} />
              </div>
            </div>
          </div>,
          document.body
        )}
    </>
  );
});
