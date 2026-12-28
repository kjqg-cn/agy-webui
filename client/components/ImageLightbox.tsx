import React, { Component, Suspense, lazy, useCallback, useEffect, useRef, useState } from 'react';
import {
  Check,
  Copy,
  Download,
  ExternalLink,
  FileAudio,
  FileText,
  FileVideo,
  Layers,
  Loader2,
  RotateCcw,
  X,
  ZoomIn,
  ZoomOut,
} from 'lucide-react';
import { copyText } from '../lib/clipboard';
import {
  canRenderInlinePdfIframe,
  clampImagePanOffset,
  clampImageScale,
  computeAnchoredZoom,
  computeImageFitDimensions,
  IMAGE_MAX_SCALE,
  IMAGE_MIN_SCALE,
  readPdfCanvasAutoLoadPref,
  stepImageZoom,
  writePdfCanvasAutoLoadPref,
} from '../lib/mediaPreview';

const PdfCanvasViewer = lazy(() => import('./PdfCanvasViewer'));

interface PdfErrorBoundaryProps {
  resetKey: string;
  openTabHref?: string;
  downloadHref: string;
  name?: string;
  children: React.ReactNode;
}

interface PdfErrorBoundaryState {
  hasError: boolean;
  retryCount: number;
}

class PdfViewerErrorBoundary extends Component<PdfErrorBoundaryProps, PdfErrorBoundaryState> {
  state: PdfErrorBoundaryState = { hasError: false, retryCount: 0 };

  static getDerivedStateFromError(): Partial<PdfErrorBoundaryState> {
    return { hasError: true };
  }

  componentDidUpdate(prevProps: PdfErrorBoundaryProps): void {
    if (prevProps.resetKey !== this.props.resetKey && this.state.hasError) {
      this.setState({ hasError: false, retryCount: 0 });
    }
  }

  override render() {
    if (!this.state.hasError) {
      return <React.Fragment key={this.state.retryCount}>{this.props.children}</React.Fragment>;
    }
    return (
      <div
        data-pdf-error-boundary="true"
        className="flex h-full max-h-[84vh] w-full max-w-6xl flex-col items-center justify-center overflow-y-auto rounded-xl border border-rose-500/30 bg-slate-900 px-6 py-4 text-center text-xs text-rose-200 shadow-2xl"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex max-w-sm flex-col items-center gap-3">
          <FileText className="h-7 w-7 text-rose-400" />
          <div className="leading-relaxed">
            内置 PDF 渲染组件加载失败（可能是网络波动或应用刚更新导致资源版本变更）。可尝试重试、新标签页打开或直接下载。
          </div>
          <div className="flex flex-wrap items-center justify-center gap-2">
            <button
              type="button"
              onClick={() => this.setState((s) => ({ hasError: false, retryCount: s.retryCount + 1 }))}
              className="inline-flex items-center gap-1.5 rounded-lg bg-indigo-600 px-3 py-1.5 text-xs font-medium text-white transition hover:bg-indigo-500"
            >
              <RotateCcw className="h-3.5 w-3.5" />
              <span>重试加载</span>
            </button>
            {this.props.openTabHref && (
              <a
                href={this.props.openTabHref}
                target="_blank"
                rel="noopener noreferrer"
                className="inline-flex items-center gap-1.5 rounded-lg border border-white/15 bg-white/5 px-3 py-1.5 text-xs font-medium text-slate-100 transition hover:bg-white/10"
              >
                <ExternalLink className="h-3.5 w-3.5" />
                <span>新标签页打开</span>
              </a>
            )}
            <a
              href={this.props.downloadHref}
              download={this.props.name || 'document.pdf'}
              className="inline-flex items-center gap-1.5 rounded-lg border border-white/15 bg-white/5 px-3 py-1.5 text-xs font-medium text-slate-100 transition hover:bg-white/10"
            >
              <Download className="h-3.5 w-3.5" />
              <span>下载 PDF</span>
            </a>
          </div>
        </div>
      </div>
    );
  }
}

const FOCUSABLE_SELECTOR =
  'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), audio[controls], video[controls], iframe, [tabindex]:not([tabindex="-1"])';

export type LightboxMediaKind = 'image' | 'audio' | 'video' | 'pdf';

export interface ImagePreviewTarget {
  src: string;
  kind?: LightboxMediaKind;
  name?: string;
  copyPath?: string;
  size?: number;
  mimeType?: string;
  downloadUrl?: string;
  openInNewTabUrl?: string;
}

interface ImageLightboxProps {
  image: ImagePreviewTarget | null;
  onClose: () => void;
}

const KIND_LABELS: Record<LightboxMediaKind, { dialogLabel: string; fallbackTitle: string; badge: string }> = {
  image: { dialogLabel: '原图预览', fallbackTitle: '原图预览', badge: '图片' },
  audio: { dialogLabel: '音频预览', fallbackTitle: '音频预览', badge: '音频' },
  video: { dialogLabel: '视频预览', fallbackTitle: '视频预览', badge: '视频' },
  pdf: { dialogLabel: 'PDF 预览', fallbackTitle: 'PDF 预览', badge: 'PDF' },
};

function getStageContentBox(el: HTMLElement): {
  width: number;
  height: number;
  centerX: number;
  centerY: number;
} {
  const rect = el.getBoundingClientRect();
  const cs = typeof window !== 'undefined' ? window.getComputedStyle(el) : null;
  const padLeft = cs ? parseFloat(cs.paddingLeft) || 0 : 0;
  const padRight = cs ? parseFloat(cs.paddingRight) || 0 : 0;
  const padTop = cs ? parseFloat(cs.paddingTop) || 0 : 0;
  const padBottom = cs ? parseFloat(cs.paddingBottom) || 0 : 0;
  const contentWidth = Math.max(0, rect.width - padLeft - padRight);
  const contentHeight = Math.max(0, rect.height - padTop - padBottom);
  return {
    width: Math.floor(contentWidth),
    height: Math.floor(contentHeight),
    centerX: rect.left + padLeft + contentWidth / 2,
    centerY: rect.top + padTop + contentHeight / 2,
  };
}

function formatBytes(bytes: number | undefined): string {
  if (!bytes || bytes <= 0) return '';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function teardownMediaElement(el: HTMLMediaElement): void {
  try {
    el.pause();
    el.removeAttribute('src');
    el.load();
  } catch {
    // ignore pause/teardown errors on detached media elements
  }
}

export function ImageLightbox({ image, onClose }: ImageLightboxProps) {
  const [loaded, setLoaded] = useState(false);
  const [error, setError] = useState(false);
  const [copied, setCopied] = useState(false);
  const [naturalSize, setNaturalSize] = useState<{ width: number; height: number } | null>(null);
  const [stageEl, setStageEl] = useState<HTMLDivElement | null>(null);
  const [stageSize, setStageSize] = useState<{ width: number; height: number }>({ width: 0, height: 0 });
  const [imageScale, setImageScale] = useState(1);
  const [imageOffset, setImageOffset] = useState<{ x: number; y: number }>({ x: 0, y: 0 });
  const [isDragging, setIsDragging] = useState(false);
  const [suppressTransition, setSuppressTransition] = useState(false);
  const [inlinePdfSupported, setInlinePdfSupported] = useState<boolean>(() => canRenderInlinePdfIframe());
  const [pdfCanvasAutoLoad, setPdfCanvasAutoLoad] = useState<boolean>(() => readPdfCanvasAutoLoadPref());
  const [rememberPdfCanvas, setRememberPdfCanvas] = useState(true);
  const [pdfViewMode, setPdfViewMode] = useState<'default' | 'canvas' | 'native'>('default');
  const dialogRef = useRef<HTMLDivElement | null>(null);
  const previousFocusRef = useRef<HTMLElement | null>(null);
  const wheelTransitionTimerRef = useRef<number | null>(null);
  const imgRef = useRef<HTMLImageElement | null>(null);
  const mediaRef = useRef<HTMLMediaElement | null>(null);
  const transformRef = useRef<{ scale: number; offset: { x: number; y: number } }>({
    scale: 1,
    offset: { x: 0, y: 0 },
  });
  const geometryRef = useRef<{
    baseWidth: number;
    baseHeight: number;
    fitRatio: number;
    viewportWidth: number;
    viewportHeight: number;
  }>({ baseWidth: 0, baseHeight: 0, fitRatio: 1, viewportWidth: 0, viewportHeight: 0 });
  const activePointersRef = useRef<Map<number, { x: number; y: number }>>(new Map());
  const dragStateRef = useRef<{
    pointerId: number;
    startX: number;
    startY: number;
    origOffsetX: number;
    origOffsetY: number;
    moved: boolean;
  } | null>(null);
  const pinchStateRef = useRef<{
    startDist: number;
    startScale: number;
    startOffset: { x: number; y: number };
    startMidX: number;
    startMidY: number;
  } | null>(null);
  const suppressBackdropClickRef = useRef(false);
  const lastTouchTapRef = useRef<{ time: number; x: number; y: number } | null>(null);
  const lastTouchInteractionAtRef = useRef<number>(0);
  const setMediaRef = useCallback((el: HTMLMediaElement | null) => {
    const prev = mediaRef.current;
    if (prev && prev !== el) {
      teardownMediaElement(prev);
    }
    mediaRef.current = el;
  }, []);
  const copyTimerRef = useRef<number | null>(null);
  const onCloseRef = useRef(onClose);

  useEffect(() => {
    onCloseRef.current = onClose;
  }, [onClose]);

  const applyImageTransform = useCallback(
    (
      nextScale: number,
      nextOffset: { x: number; y: number },
      mode: 'animate' | 'drag' | 'wheel' = 'animate'
    ) => {
      const clampedScale = clampImageScale(nextScale);
      const geo = geometryRef.current;
      const clampedOffset = clampImagePanOffset(
        nextOffset,
        clampedScale,
        geo.baseWidth,
        geo.baseHeight,
        geo.viewportWidth,
        geo.viewportHeight
      );
      transformRef.current = { scale: clampedScale, offset: clampedOffset };
      if (wheelTransitionTimerRef.current !== null) {
        window.clearTimeout(wheelTransitionTimerRef.current);
        wheelTransitionTimerRef.current = null;
      }
      if (mode === 'drag') {
        setIsDragging(true);
        setSuppressTransition(true);
      } else if (mode === 'wheel') {
        setIsDragging(false);
        setSuppressTransition(true);
        wheelTransitionTimerRef.current = window.setTimeout(() => {
          wheelTransitionTimerRef.current = null;
          setSuppressTransition(false);
        }, 120);
      } else {
        setIsDragging(false);
        setSuppressTransition(false);
      }
      setImageScale(clampedScale);
      setImageOffset(clampedOffset);
    },
    []
  );

  const resetImageTransform = useCallback(() => {
    if (wheelTransitionTimerRef.current !== null) {
      window.clearTimeout(wheelTransitionTimerRef.current);
      wheelTransitionTimerRef.current = null;
    }
    transformRef.current = { scale: 1, offset: { x: 0, y: 0 } };
    setIsDragging(false);
    setSuppressTransition(false);
    setImageScale(1);
    setImageOffset({ x: 0, y: 0 });
  }, []);

  const zoomImageStep = useCallback(
    (direction: 'in' | 'out') => {
      const cur = transformRef.current;
      const nextScale = stepImageZoom(cur.scale, direction);
      const geo = geometryRef.current;
      const next = computeAnchoredZoom({
        currentScale: cur.scale,
        nextScale,
        currentOffset: cur.offset,
        focalX: 0,
        focalY: 0,
        baseWidth: geo.baseWidth,
        baseHeight: geo.baseHeight,
        viewportWidth: geo.viewportWidth,
        viewportHeight: geo.viewportHeight,
      });
      applyImageTransform(next.scale, next.offset, 'animate');
    },
    [applyImageTransform]
  );

  const imageSrc = image?.src ?? null;
  const kind: LightboxMediaKind = image?.kind ?? 'image';

  // Reset load/zoom/copy state when lightbox closes or the target source / media kind changes
  useEffect(() => {
    setPdfViewMode('default');
    if (!imageSrc) return;
    setError(false);
    setCopied(false);
    activePointersRef.current.clear();
    dragStateRef.current = null;
    pinchStateRef.current = null;
    suppressBackdropClickRef.current = false;
    lastTouchTapRef.current = null;
    lastTouchInteractionAtRef.current = 0;
    resetImageTransform();
    if (kind === 'image') {
      const el = imgRef.current;
      const ready = Boolean(el && el.complete && el.naturalWidth > 0);
      setLoaded(ready);
      setNaturalSize(ready && el ? { width: el.naturalWidth, height: el.naturalHeight } : null);
    } else {
      setLoaded(true);
      setNaturalSize(null);
    }
  }, [imageSrc, kind, resetImageTransform]);

  useEffect(() => {
    if (!stageEl) return;
    const measure = () => {
      const box = getStageContentBox(stageEl);
      setStageSize((prev) => (prev.width === box.width && prev.height === box.height ? prev : { width: box.width, height: box.height }));
    };
    measure();
    if (typeof ResizeObserver !== 'undefined') {
      const ro = new ResizeObserver(measure);
      ro.observe(stageEl);
      window.addEventListener('resize', measure);
      return () => {
        ro.disconnect();
        window.removeEventListener('resize', measure);
      };
    }
    window.addEventListener('resize', measure);
    return () => window.removeEventListener('resize', measure);
  }, [stageEl]);

  const fitDims = computeImageFitDimensions(
    naturalSize?.width ?? 0,
    naturalSize?.height ?? 0,
    stageSize.width,
    stageSize.height
  );

  useEffect(() => {
    geometryRef.current = {
      baseWidth: fitDims.baseWidth,
      baseHeight: fitDims.baseHeight,
      fitRatio: fitDims.fitRatio,
      viewportWidth: stageSize.width,
      viewportHeight: stageSize.height,
    };
    if (kind === 'image' && fitDims.baseWidth > 0) {
      const cur = transformRef.current;
      const clamped = clampImagePanOffset(
        cur.offset,
        cur.scale,
        fitDims.baseWidth,
        fitDims.baseHeight,
        stageSize.width,
        stageSize.height
      );
      if (clamped.x !== cur.offset.x || clamped.y !== cur.offset.y) {
        transformRef.current = { scale: cur.scale, offset: clamped };
        setImageOffset(clamped);
      }
    }
  }, [fitDims.baseWidth, fitDims.baseHeight, fitDims.fitRatio, stageSize.width, stageSize.height, kind]);

  // Smooth cursor-anchored mouse wheel zoom inside the image viewport
  useEffect(() => {
    if (!stageEl || kind !== 'image' || !loaded || error) return;
    const onWheel = (e: WheelEvent) => {
      if (e.deltaY === 0) return;
      e.preventDefault();
      const box = getStageContentBox(stageEl);
      const focalX = e.clientX - box.centerX;
      const focalY = e.clientY - box.centerY;
      const factor = e.deltaY < 0 ? 1.15 : 1 / 1.15;
      const cur = transformRef.current;
      const geo = geometryRef.current;
      const next = computeAnchoredZoom({
        currentScale: cur.scale,
        nextScale: cur.scale * factor,
        currentOffset: cur.offset,
        focalX,
        focalY,
        baseWidth: geo.baseWidth,
        baseHeight: geo.baseHeight,
        viewportWidth: geo.viewportWidth,
        viewportHeight: geo.viewportHeight,
      });
      applyImageTransform(next.scale, next.offset, 'wheel');
    };
    stageEl.addEventListener('wheel', onWheel, { passive: false });
    return () => stageEl.removeEventListener('wheel', onWheel);
  }, [stageEl, kind, loaded, error, applyImageTransform]);

  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return;
    const mq = window.matchMedia('(pointer: coarse)');
    const sync = () => setInlinePdfSupported(canRenderInlinePdfIframe());
    sync();
    mq.addEventListener('change', sync);
    return () => mq.removeEventListener('change', sync);
  }, []);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
      if (wheelTransitionTimerRef.current !== null) {
        window.clearTimeout(wheelTransitionTimerRef.current);
      }
    };
  }, []);

  // Move focus into the dialog on open and restore the trigger element on close
  const isOpen = Boolean(imageSrc);
  useEffect(() => {
    if (!isOpen) return;
    previousFocusRef.current =
      document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const raf = window.requestAnimationFrame(() => {
      if (dialogRef.current && !dialogRef.current.contains(document.activeElement)) {
        dialogRef.current.focus({ preventScroll: true });
      }
    });
    return () => {
      window.cancelAnimationFrame(raf);
      const prev = previousFocusRef.current;
      previousFocusRef.current = null;
      if (prev && prev.isConnected) {
        prev.focus({ preventScroll: true });
      }
    };
  }, [isOpen]);

  useEffect(() => {
    if (!imageSrc) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229) return;
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        e.stopImmediatePropagation();
        onCloseRef.current();
        return;
      }
      if (e.key === 'Tab' && dialogRef.current) {
        const focusables = Array.from(dialogRef.current.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)).filter(
          (el) => el.offsetParent !== null
        );
        if (focusables.length === 0) {
          e.preventDefault();
          dialogRef.current.focus({ preventScroll: true });
          return;
        }
        const first = focusables[0];
        const last = focusables[focusables.length - 1];
        const active = document.activeElement as HTMLElement | null;
        if (!active || !dialogRef.current.contains(active) || active === dialogRef.current) {
          e.preventDefault();
          (e.shiftKey ? last : first).focus({ preventScroll: true });
          return;
        }
        if (e.shiftKey && active === first) {
          e.preventDefault();
          last.focus({ preventScroll: true });
          return;
        }
        if (!e.shiftKey && active === last) {
          e.preventDefault();
          first.focus({ preventScroll: true });
          return;
        }
        return;
      }
      if (kind !== 'image' || !loaded || error || e.ctrlKey || e.metaKey || e.altKey) return;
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
        zoomImageStep('in');
      } else if (e.key === '-' || e.key === '_') {
        e.preventDefault();
        zoomImageStep('out');
      } else if (e.key === '0') {
        e.preventDefault();
        resetImageTransform();
      }
    };
    document.addEventListener('keydown', onKey, true);
    return () => document.removeEventListener('keydown', onKey, true);
  }, [imageSrc, kind, loaded, error, zoomImageStep, resetImageTransform]);

  if (!image) return null;

  const meta = KIND_LABELS[kind];
  const displayName = image.name || meta.fallbackTitle;
  const copyTarget = image.copyPath || image.name || '';
  const sizeLabel = formatBytes(image.size);
  const downloadHref = image.downloadUrl || image.src;
  const openTabHref = image.openInNewTabUrl || (kind !== 'image' ? image.src : undefined);
  const resolvedPdfMode: 'iframe' | 'canvas' | 'prompt' =
    kind !== 'pdf'
      ? 'iframe'
      : pdfViewMode === 'canvas'
        ? 'canvas'
        : pdfViewMode === 'native'
          ? 'iframe'
          : inlinePdfSupported
            ? 'iframe'
            : pdfCanvasAutoLoad
              ? 'canvas'
              : 'prompt';

  const handleConfirmCanvasPdf = () => {
    if (rememberPdfCanvas) {
      writePdfCanvasAutoLoadPref(true);
      setPdfCanvasAutoLoad(true);
    }
    setPdfViewMode('canvas');
  };

  const handleResetCanvasPdfPref = () => {
    writePdfCanvasAutoLoadPref(false);
    setPdfCanvasAutoLoad(false);
    setPdfViewMode('default');
  };

  const canToggleActualSize = kind === 'image' && loaded && !error && fitDims.fitRatio < 0.98;
  const actualPixelsScale = canToggleActualSize ? clampImageScale(1 / fitDims.fitRatio) : 1;
  const isAtActualPixels = canToggleActualSize && Math.abs(imageScale - actualPixelsScale) < 0.03;
  const canPanImage =
    kind === 'image' &&
    loaded &&
    !error &&
    fitDims.baseWidth > 0 &&
    (fitDims.baseWidth * imageScale > stageSize.width + 1 ||
      fitDims.baseHeight * imageScale > stageSize.height + 1);

  const toggleDoubleZoomAtPoint = (clientX: number, clientY: number) => {
    if (!stageEl || !loaded || error) return;
    const cur = transformRef.current;
    if (Math.abs(cur.scale - 1) > 0.05) {
      resetImageTransform();
      return;
    }
    const box = getStageContentBox(stageEl);
    const focalX = clientX - box.centerX;
    const focalY = clientY - box.centerY;
    const geo = geometryRef.current;
    const next = computeAnchoredZoom({
      currentScale: cur.scale,
      nextScale: 2,
      currentOffset: cur.offset,
      focalX,
      focalY,
      baseWidth: geo.baseWidth,
      baseHeight: geo.baseHeight,
      viewportWidth: geo.viewportWidth,
      viewportHeight: geo.viewportHeight,
    });
    applyImageTransform(next.scale, next.offset, 'animate');
  };

  const handleStagePointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (kind !== 'image' || !loaded || error) return;
    if (e.pointerType === 'mouse' && e.button !== 0) return;

    if (e.pointerType === 'touch') {
      lastTouchInteractionAtRef.current = Date.now();
    } else {
      lastTouchInteractionAtRef.current = 0;
    }

    activePointersRef.current.set(e.pointerId, { x: e.clientX, y: e.clientY });

    // Track whether the current gesture originated on the image or is multi-touch so async synthetic
    // backdrop clicks (e.g. after off-center double-tap zoom reset shrinks <img> out from under the finger)
    // cannot close the lightbox, while any new single tap on blank backdrop immediately resets to false.
    if (activePointersRef.current.size === 1) {
      suppressBackdropClickRef.current = e.target === imgRef.current;
    } else {
      suppressBackdropClickRef.current = true;
    }

    // Two-finger pinch start
    if (activePointersRef.current.size >= 2 && stageEl) {
      lastTouchTapRef.current = null;
      if (activePointersRef.current.size === 2) {
        const [p1, p2] = Array.from(activePointersRef.current.values());
        const dist = Math.hypot(p2.x - p1.x, p2.y - p1.y);
        if (dist > 4) {
          const box = getStageContentBox(stageEl);
          dragStateRef.current = null;
          pinchStateRef.current = {
            startDist: dist,
            startScale: transformRef.current.scale,
            startOffset: { ...transformRef.current.offset },
            startMidX: (p1.x + p2.x) / 2 - box.centerX,
            startMidY: (p1.y + p2.y) / 2 - box.centerY,
          };
          try {
            e.currentTarget.setPointerCapture(e.pointerId);
          } catch {
            // ignore pointer capture failures
          }
        }
      }
      return;
    }

    // Single-pointer drag start (only when starting on the image itself and image overflows viewport)
    if (activePointersRef.current.size === 1 && e.target === imgRef.current) {
      if (e.pointerType === 'touch') {
        const now = Date.now();
        const prevTap = lastTouchTapRef.current;
        if (prevTap && now - prevTap.time < 280 && Math.hypot(e.clientX - prevTap.x, e.clientY - prevTap.y) < 28) {
          lastTouchTapRef.current = null;
          suppressBackdropClickRef.current = true;
          toggleDoubleZoomAtPoint(e.clientX, e.clientY);
          return;
        }
        lastTouchTapRef.current = { time: now, x: e.clientX, y: e.clientY };
      }
      if (canPanImage) {
        // Defer setPointerCapture until actual drag movement (>3px) so stationary clicks/dblclicks stay targeted on <img>
        dragStateRef.current = {
          pointerId: e.pointerId,
          startX: e.clientX,
          startY: e.clientY,
          origOffsetX: transformRef.current.offset.x,
          origOffsetY: transformRef.current.offset.y,
          moved: false,
        };
      }
    }
  };

  const handleStagePointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    if (kind !== 'image' || !activePointersRef.current.has(e.pointerId)) return;
    activePointersRef.current.set(e.pointerId, { x: e.clientX, y: e.clientY });

    const pinch = pinchStateRef.current;
    if (pinch && activePointersRef.current.size >= 2 && stageEl) {
      const [p1, p2] = Array.from(activePointersRef.current.values());
      const dist = Math.hypot(p2.x - p1.x, p2.y - p1.y);
      if (dist > 4) {
        const box = getStageContentBox(stageEl);
        const curMidX = (p1.x + p2.x) / 2 - box.centerX;
        const curMidY = (p1.y + p2.y) / 2 - box.centerY;
        const targetScale = clampImageScale(pinch.startScale * (dist / pinch.startDist));
        const ratio = targetScale / Math.max(IMAGE_MIN_SCALE, pinch.startScale);
        const rawOffset = {
          x: curMidX - (pinch.startMidX - pinch.startOffset.x) * ratio,
          y: curMidY - (pinch.startMidY - pinch.startOffset.y) * ratio,
        };
        applyImageTransform(targetScale, rawOffset, 'drag');
      }
      return;
    }

    if (e.pointerType === 'touch' && lastTouchTapRef.current) {
      const tap = lastTouchTapRef.current;
      if (Math.hypot(e.clientX - tap.x, e.clientY - tap.y) > 12) {
        lastTouchTapRef.current = null;
      }
    }

    const drag = dragStateRef.current;
    if (drag && drag.pointerId === e.pointerId) {
      const dx = e.clientX - drag.startX;
      const dy = e.clientY - drag.startY;
      if (!drag.moved && Math.hypot(dx, dy) > 3) {
        drag.moved = true;
        lastTouchTapRef.current = null;
        suppressBackdropClickRef.current = true;
        try {
          e.currentTarget.setPointerCapture(e.pointerId);
        } catch {
          // ignore pointer capture failures
        }
      }
      if (drag.moved) {
        applyImageTransform(
          transformRef.current.scale,
          { x: drag.origOffsetX + dx, y: drag.origOffsetY + dy },
          'drag'
        );
      }
    }
  };

  const handleStagePointerEnd = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.pointerType === 'touch') {
      lastTouchInteractionAtRef.current = Date.now();
    }
    activePointersRef.current.delete(e.pointerId);
    if (activePointersRef.current.size < 2 && pinchStateRef.current) {
      pinchStateRef.current = null;
      setIsDragging(false);
      setSuppressTransition(false);
    }
    if (dragStateRef.current?.pointerId === e.pointerId) {
      dragStateRef.current = null;
      setIsDragging(false);
      setSuppressTransition(false);
    }
  };

  const handleBackdropClick = () => {
    if (suppressBackdropClickRef.current) {
      suppressBackdropClickRef.current = false;
      return;
    }
    onClose();
  };

  const handleCopyPath = () => {
    if (!copyTarget) return;
    void copyText(copyTarget).then((ok) => {
      if (!ok) return;
      setCopied(true);
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
      copyTimerRef.current = window.setTimeout(() => {
        copyTimerRef.current = null;
        setCopied(false);
      }, 1500);
    });
  };

  return (
    <div
      ref={dialogRef}
      tabIndex={-1}
      className="agy-fade-in fixed inset-0 z-[60] flex flex-col bg-slate-950/90 outline-none backdrop-blur-sm"
      role="dialog"
      aria-modal="true"
      aria-label={meta.dialogLabel}
      data-lightbox-kind={kind}
      onClick={handleBackdropClick}
    >
      {/* Top Bar */}
      <div
        className="agy-lightbox-header flex shrink-0 items-center justify-between gap-3 border-b border-white/10 bg-slate-950/75 px-4 py-3 text-slate-100"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="min-w-0 flex-1">
          <div className="flex min-w-0 items-center gap-1.5">
            <div
              className="min-w-0 select-text truncate text-sm font-medium"
              title={displayName}
            >
              {displayName}
            </div>
            {copyTarget && (
              <button
                type="button"
                onClick={handleCopyPath}
                className="flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-slate-400 transition hover:bg-white/10 hover:text-white"
                title={copied ? '已复制路径/文件名' : '复制路径/文件名'}
                aria-label="复制路径或文件名"
              >
                {copied ? <Check className="h-3.5 w-3.5 text-emerald-400" /> : <Copy className="h-3.5 w-3.5" />}
              </button>
            )}
          </div>
          <div className="mt-0.5 flex flex-wrap items-center gap-2 font-mono text-[11px] text-slate-400">
            <span className="rounded bg-white/10 px-1.5 py-0.2 font-sans text-[10px] text-slate-200">
              {meta.badge}
            </span>
            {kind === 'image' && naturalSize && (
              <span>
                {naturalSize.width} × {naturalSize.height}
              </span>
            )}
            {sizeLabel && <span>{sizeLabel}</span>}
            {image.mimeType && <span className="hidden truncate sm:inline">{image.mimeType}</span>}
          </div>
        </div>
        <div className="flex shrink-0 items-center gap-1.5">
          {kind === 'pdf' && inlinePdfSupported && (
            <button
              type="button"
              onClick={() => setPdfViewMode(resolvedPdfMode === 'canvas' ? 'native' : 'canvas')}
              className="hidden h-8 items-center gap-1 rounded-lg border border-white/10 bg-white/5 px-2.5 text-[11px] text-slate-200 transition hover:bg-white/10 hover:text-white sm:inline-flex"
              title={resolvedPdfMode === 'canvas' ? '切换回浏览器原生 PDF 预览' : '切换到内置页内引擎渲染'}
            >
              <Layers className="h-3.5 w-3.5" />
              <span>{resolvedPdfMode === 'canvas' ? '原生预览' : '内置引擎'}</span>
            </button>
          )}
          {kind === 'pdf' && !inlinePdfSupported && resolvedPdfMode === 'canvas' && pdfCanvasAutoLoad && (
            <button
              type="button"
              onClick={handleResetCanvasPdfPref}
              className="inline-flex h-8 items-center gap-1 rounded-lg border border-white/10 bg-white/5 px-2 text-[11px] text-slate-300 transition hover:bg-white/10 hover:text-white"
              title="取消自动加载，下次打开 PDF 时重新选择"
            >
              <span>重选方式</span>
            </button>
          )}
          {kind === 'image' && loaded && !error && (
            <div className="flex items-center gap-0.5 rounded-lg border border-white/10 bg-white/5 p-0.5">
              <button
                type="button"
                disabled={imageScale <= IMAGE_MIN_SCALE + 0.005}
                onClick={() => zoomImageStep('out')}
                className="flex h-7 w-7 items-center justify-center rounded-md text-slate-300 transition hover:bg-white/10 hover:text-white disabled:opacity-35"
                title="缩小 (-)"
                aria-label="缩小图片"
              >
                <ZoomOut className="h-3.5 w-3.5" />
              </button>
              <button
                type="button"
                onClick={resetImageTransform}
                data-image-zoom-percent="true"
                className="min-w-[44px] rounded-md px-1.5 py-1 font-mono text-[11px] tabular-nums text-slate-200 transition hover:bg-white/10 hover:text-white"
                title="重置为适应屏幕 (0)"
                aria-label="重置缩放比例"
              >
                {Math.round(imageScale * 100)}%
              </button>
              <button
                type="button"
                disabled={imageScale >= IMAGE_MAX_SCALE - 0.005}
                onClick={() => zoomImageStep('in')}
                className="flex h-7 w-7 items-center justify-center rounded-md text-slate-300 transition hover:bg-white/10 hover:text-white disabled:opacity-35"
                title="放大 (+)"
                aria-label="放大图片"
              >
                <ZoomIn className="h-3.5 w-3.5" />
              </button>
              {canToggleActualSize && (
                <button
                  type="button"
                  onClick={() =>
                    isAtActualPixels
                      ? resetImageTransform()
                      : applyImageTransform(actualPixelsScale, { x: 0, y: 0 }, 'animate')
                  }
                  className={`hidden h-7 items-center justify-center rounded-md px-1.5 font-mono text-[11px] transition sm:inline-flex ${
                    isAtActualPixels
                      ? 'bg-indigo-500/30 text-indigo-200 hover:bg-indigo-500/40'
                      : 'text-slate-300 hover:bg-white/10 hover:text-white'
                  }`}
                  title={isAtActualPixels ? '切回适应屏幕' : '查看 1:1 原始像素尺寸'}
                  aria-label={isAtActualPixels ? '适应屏幕' : '1:1 原始尺寸'}
                >
                  1:1
                </button>
              )}
            </div>
          )}
          {openTabHref && (
            <a
              href={openTabHref}
              target="_blank"
              rel="noopener noreferrer"
              className="flex h-8 w-8 items-center justify-center rounded-lg text-slate-300 transition hover:bg-white/10 hover:text-white"
              title="在新标签页打开"
              aria-label="在新标签页打开"
            >
              <ExternalLink className="h-4 w-4" />
            </a>
          )}
          <a
            href={downloadHref}
            download={image.name || kind}
            className="flex h-8 w-8 items-center justify-center rounded-lg text-slate-300 transition hover:bg-white/10 hover:text-white"
            title={kind === 'image' ? '下载原图' : '下载文件'}
            aria-label={kind === 'image' ? '下载原图' : '下载文件'}
          >
            <Download className="h-4 w-4" />
          </a>
          <button
            type="button"
            onClick={onClose}
            className="flex h-8 w-8 items-center justify-center rounded-lg text-slate-300 transition hover:bg-white/10 hover:text-white"
            title="关闭 (Esc)"
            aria-label={`关闭${meta.dialogLabel}`}
          >
            <X className="h-4 w-4" />
          </button>
        </div>
      </div>

      {/* Media Viewport */}
      <div
        ref={setStageEl}
        className={`agy-lightbox-stage relative flex min-h-0 flex-1 items-center justify-center overflow-hidden p-4 ${
          kind === 'image' ? 'touch-none select-none' : ''
        }`}
        onPointerDown={handleStagePointerDown}
        onPointerMove={handleStagePointerMove}
        onPointerUp={handleStagePointerEnd}
        onPointerCancel={handleStagePointerEnd}
      >
        {kind === 'image' && (
          <>
            {!loaded && !error && (
              <div
                className="m-auto flex flex-col items-center gap-2 text-xs text-slate-300"
                onClick={(e) => e.stopPropagation()}
              >
                <Loader2 className="h-6 w-6 animate-spin text-indigo-400" />
                <span>正在加载原图...</span>
              </div>
            )}
            {error ? (
              <div
                className="m-auto rounded-xl border border-rose-500/30 bg-rose-500/10 px-4 py-3 text-xs text-rose-200"
                onClick={(e) => e.stopPropagation()}
              >
                原图加载失败（附件可能已过期清理或网络中断）
              </div>
            ) : (
              <img
                ref={imgRef}
                key={image.src}
                src={image.src}
                alt={image.name || '原图'}
                draggable={false}
                onLoad={(e) => {
                  const el = e.currentTarget;
                  setLoaded(true);
                  if (el.naturalWidth > 0 && el.naturalHeight > 0) {
                    setNaturalSize({ width: el.naturalWidth, height: el.naturalHeight });
                  }
                }}
                onError={() => {
                  setLoaded(false);
                  setNaturalSize(null);
                  setError(true);
                }}
                onClick={(e) => {
                  suppressBackdropClickRef.current = false;
                  e.stopPropagation();
                }}
                onDoubleClick={(e) => {
                  e.stopPropagation();
                  // Touch double-tap is handled directly on pointerdown; ignore any browser-synthesized dblclick after touch
                  if (Date.now() - lastTouchInteractionAtRef.current < 700) {
                    return;
                  }
                  toggleDoubleZoomAtPoint(e.clientX, e.clientY);
                }}
                style={
                  loaded && fitDims.baseWidth > 0 && fitDims.baseHeight > 0
                    ? {
                        width: `${fitDims.baseWidth}px`,
                        height: `${fitDims.baseHeight}px`,
                        transform: `translate3d(${imageOffset.x}px, ${imageOffset.y}px, 0) scale(${imageScale})`,
                        transformOrigin: 'center center',
                      }
                    : undefined
                }
                className={`${loaded ? 'block' : 'hidden'} shrink-0 rounded-lg shadow-2xl will-change-transform ${
                  suppressTransition
                    ? 'transition-none'
                    : 'transition-transform duration-150 ease-out motion-reduce:transition-none'
                } ${
                  fitDims.baseWidth > 0 ? '' : 'max-h-full max-w-full object-contain'
                } ${
                  canPanImage ? (isDragging ? 'cursor-grabbing' : 'cursor-grab') : 'cursor-zoom-in'
                }`}
              />
            )}
          </>
        )}

        {kind === 'video' && (
          <div className="pointer-events-none flex h-full w-full flex-col items-center justify-center gap-3">
            {error ? (
              <div
                className="pointer-events-auto flex max-h-full flex-col items-center gap-3 overflow-y-auto rounded-2xl border border-rose-500/30 bg-slate-900/95 px-6 py-5 text-center text-xs text-rose-200 shadow-2xl"
                onClick={(e) => e.stopPropagation()}
              >
                <FileVideo className="h-7 w-7 text-rose-400" />
                <div>当前浏览器无法播放此视频编码，或文件已过期失效</div>
                <a
                  href={downloadHref}
                  download={image.name || 'video'}
                  className="inline-flex items-center gap-1.5 rounded-lg bg-indigo-600 px-3 py-1.5 text-xs font-medium text-white transition hover:bg-indigo-500"
                >
                  <Download className="h-3.5 w-3.5" />
                  <span>下载视频到本地查看</span>
                </a>
              </div>
            ) : (
              <video
                ref={setMediaRef}
                key={image.src}
                src={image.src}
                controls
                playsInline
                preload="metadata"
                onError={() => setError(true)}
                onClick={(e) => e.stopPropagation()}
                className="pointer-events-auto max-h-full max-w-full min-h-0 rounded-xl bg-black object-contain shadow-2xl"
              />
            )}
          </div>
        )}

        {kind === 'audio' && (
          <div
            className="w-full max-w-lg rounded-2xl border border-white/10 bg-slate-900/95 p-6 text-slate-100 shadow-2xl"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="mb-4 flex items-center gap-3">
              <div className="flex h-12 w-12 shrink-0 items-center justify-center rounded-xl bg-indigo-500/20 text-indigo-300">
                <FileAudio className="h-6 w-6" />
              </div>
              <div className="min-w-0 flex-1">
                <div className="select-text truncate text-sm font-medium text-white" title={displayName}>
                  {displayName}
                </div>
                <div className="mt-0.5 flex items-center gap-2 font-mono text-[11px] text-slate-400">
                  {sizeLabel && <span>{sizeLabel}</span>}
                  {image.mimeType && <span className="truncate">{image.mimeType}</span>}
                </div>
              </div>
            </div>
            {error ? (
              <div className="space-y-3 rounded-xl border border-rose-500/30 bg-rose-500/10 p-3 text-xs text-rose-200">
                <div>当前浏览器无法解码此音频格式，或文件已过期失效</div>
                <a
                  href={downloadHref}
                  download={image.name || 'audio'}
                  className="inline-flex items-center gap-1.5 rounded-lg bg-indigo-600 px-3 py-1.5 text-xs font-medium text-white transition hover:bg-indigo-500"
                >
                  <Download className="h-3.5 w-3.5" />
                  <span>下载音频</span>
                </a>
              </div>
            ) : (
              <audio
                ref={setMediaRef}
                key={image.src}
                src={image.src}
                controls
                preload="metadata"
                onError={() => setError(true)}
                className="w-full"
              />
            )}
          </div>
        )}

        {kind === 'pdf' &&
          (resolvedPdfMode === 'iframe' ? (
            <div
              className="flex h-full max-h-[84vh] w-full max-w-6xl flex-col overflow-hidden rounded-xl border border-white/10 bg-slate-900 shadow-2xl"
              onClick={(e) => e.stopPropagation()}
            >
              <iframe
                key={image.src}
                src={image.src}
                title={displayName}
                className="min-h-0 w-full flex-1 border-0 bg-white"
              />
            </div>
          ) : resolvedPdfMode === 'canvas' ? (
            <PdfViewerErrorBoundary
              resetKey={image.src}
              openTabHref={openTabHref}
              downloadHref={downloadHref}
              name={image.name}
            >
              <Suspense
                fallback={
                  <div
                    className="flex h-full max-h-[84vh] w-full max-w-6xl flex-col items-center justify-center gap-2.5 rounded-xl border border-white/10 bg-slate-900 text-xs text-slate-300 shadow-2xl"
                    onClick={(e) => e.stopPropagation()}
                  >
                    <Loader2 className="h-6 w-6 animate-spin text-indigo-400" />
                    <span>正在加载内置 PDF 渲染组件...</span>
                  </div>
                }
              >
                <PdfCanvasViewer
                  key={image.src}
                  src={image.src}
                  name={image.name}
                  openTabHref={openTabHref}
                  downloadHref={downloadHref}
                />
              </Suspense>
            </PdfViewerErrorBoundary>
          ) : (
            <div
              data-pdf-consent="true"
              className="max-h-full w-full max-w-md overflow-y-auto rounded-2xl border border-white/10 bg-slate-900/95 p-6 text-slate-100 shadow-2xl"
              onClick={(e) => e.stopPropagation()}
            >
              <div className="mb-4 flex items-center gap-3">
                <div className="flex h-12 w-12 shrink-0 items-center justify-center rounded-xl bg-amber-500/20 text-amber-300">
                  <FileText className="h-6 w-6" />
                </div>
                <div className="min-w-0 flex-1">
                  <div className="select-text truncate text-sm font-medium text-white" title={displayName}>
                    {displayName}
                  </div>
                  <div className="mt-0.5 flex items-center gap-2 font-mono text-[11px] text-slate-400">
                    {sizeLabel && <span>{sizeLabel}</span>}
                    <span>{image.mimeType || 'application/pdf'}</span>
                  </div>
                </div>
              </div>
              <p className="mb-4 text-xs leading-relaxed text-slate-300">
                当前浏览器不支持原生页内预览 PDF。可加载内置 PDF 渲染组件直接页内浏览（首次约 480 KB，含按需加载的中文字体映射，浏览器自动长期缓存），或直接新标签页打开 / 下载。
              </p>
              <label className="mb-4 flex cursor-pointer items-center gap-2 text-xs text-slate-300 select-none">
                <input
                  type="checkbox"
                  checked={rememberPdfCanvas}
                  onChange={(e) => setRememberPdfCanvas(e.target.checked)}
                  className="h-3.5 w-3.5 rounded border-white/20 bg-slate-800 accent-indigo-500"
                />
                <span>记住选择，后续打开 PDF 直接页内预览</span>
              </label>
              <div className="flex flex-col gap-2.5">
                <button
                  type="button"
                  onClick={handleConfirmCanvasPdf}
                  className="inline-flex w-full items-center justify-center gap-1.5 rounded-xl bg-indigo-600 px-4 py-2.5 text-xs font-medium text-white transition hover:bg-indigo-500"
                >
                  <Layers className="h-3.5 w-3.5" />
                  <span>加载页内预览</span>
                </button>
                <div className="flex items-center gap-2.5">
                  {openTabHref && (
                    <a
                      href={openTabHref}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="inline-flex flex-1 items-center justify-center gap-1.5 rounded-xl border border-white/15 bg-white/5 px-3 py-2 text-xs font-medium text-slate-100 transition hover:bg-white/10"
                    >
                      <ExternalLink className="h-3.5 w-3.5" />
                      <span>新标签页打开</span>
                    </a>
                  )}
                  <a
                    href={downloadHref}
                    download={image.name || 'document.pdf'}
                    className="inline-flex flex-1 items-center justify-center gap-1.5 rounded-xl border border-white/15 bg-white/5 px-3 py-2 text-xs font-medium text-slate-100 transition hover:bg-white/10"
                  >
                    <Download className="h-3.5 w-3.5" />
                    <span>下载 PDF</span>
                  </a>
                </div>
              </div>
            </div>
          ))}
      </div>
    </div>
  );
}
