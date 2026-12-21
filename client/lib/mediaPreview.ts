export interface InlinePdfSupportEnv {
  pdfViewerEnabled?: boolean;
  userAgent?: string;
  maxTouchPoints?: number;
  coarsePointer?: boolean;
}

/**
 * Determines whether the current browser can reliably render a PDF inside an `<iframe>`.
 * Mobile browsers (Android Chrome/Edge block framed PDFs, OEM browsers auto-download on iframe mount,
 * and iOS Safari shows only a static first page) fall back to a clean action card instead of mounting an iframe.
 */
export function canRenderInlinePdfIframe(env?: InlinePdfSupportEnv): boolean {
  const pdfViewerEnabled =
    env?.pdfViewerEnabled !== undefined
      ? env.pdfViewerEnabled
      : typeof navigator !== 'undefined' && typeof navigator.pdfViewerEnabled === 'boolean'
        ? navigator.pdfViewerEnabled
        : undefined;
  if (pdfViewerEnabled === false) return false;

  const ua =
    env?.userAgent !== undefined
      ? env.userAgent
      : typeof navigator !== 'undefined'
        ? navigator.userAgent || ''
        : '';
  if (/Android|iPhone|iPad|iPod|Mobile/i.test(ua)) return false;

  const maxTouchPoints =
    env?.maxTouchPoints !== undefined
      ? env.maxTouchPoints
      : typeof navigator !== 'undefined' && typeof navigator.maxTouchPoints === 'number'
        ? navigator.maxTouchPoints
        : 0;
  // iPadOS Safari reports a Macintosh UA with multi-touch support
  if (/Macintosh/i.test(ua) && maxTouchPoints > 1) return false;

  const coarsePointer =
    env?.coarsePointer !== undefined
      ? env.coarsePointer
      : typeof window !== 'undefined' && typeof window.matchMedia === 'function'
        ? window.matchMedia('(pointer: coarse)').matches
        : false;
  if (coarsePointer) return false;

  return true;
}

const PDF_CANVAS_AUTOLOAD_KEY = 'agy_webui_pdf_canvas_autoload';

export function readPdfCanvasAutoLoadPref(): boolean {
  if (typeof window === 'undefined') return false;
  try {
    return window.localStorage.getItem(PDF_CANVAS_AUTOLOAD_KEY) === '1';
  } catch {
    return false;
  }
}

export function writePdfCanvasAutoLoadPref(enabled: boolean): void {
  if (typeof window === 'undefined') return;
  try {
    if (enabled) {
      window.localStorage.setItem(PDF_CANVAS_AUTOLOAD_KEY, '1');
    } else {
      window.localStorage.removeItem(PDF_CANVAS_AUTOLOAD_KEY);
    }
  } catch {
    // ignore storage quota / private-mode restrictions
  }
}

export const IMAGE_MIN_SCALE = 0.25;
export const IMAGE_MAX_SCALE = 5;
const IMAGE_ZOOM_STOPS = [0.25, 0.5, 0.75, 1, 1.25, 1.5, 2, 2.5, 3, 4, 5];

export function clampImageScale(scale: number): number {
  if (!Number.isFinite(scale)) return 1;
  return Math.max(IMAGE_MIN_SCALE, Math.min(IMAGE_MAX_SCALE, Math.round(scale * 1000) / 1000));
}

export function stepImageZoom(currentScale: number, direction: 'in' | 'out'): number {
  const eps = 0.01;
  if (direction === 'in') {
    const next = IMAGE_ZOOM_STOPS.find((s) => s > currentScale + eps);
    return next ?? IMAGE_MAX_SCALE;
  }
  for (let i = IMAGE_ZOOM_STOPS.length - 1; i >= 0; i -= 1) {
    if (IMAGE_ZOOM_STOPS[i] < currentScale - eps) {
      return IMAGE_ZOOM_STOPS[i];
    }
  }
  return IMAGE_MIN_SCALE;
}

export function computeImageFitDimensions(
  naturalWidth: number,
  naturalHeight: number,
  viewportWidth: number,
  viewportHeight: number
): { baseWidth: number; baseHeight: number; fitRatio: number } {
  if (
    !Number.isFinite(naturalWidth) ||
    !Number.isFinite(naturalHeight) ||
    naturalWidth <= 0 ||
    naturalHeight <= 0 ||
    !Number.isFinite(viewportWidth) ||
    !Number.isFinite(viewportHeight) ||
    viewportWidth <= 0 ||
    viewportHeight <= 0
  ) {
    return { baseWidth: 0, baseHeight: 0, fitRatio: 1 };
  }
  // Never upscale small images on initial open, while fitting oversized images cleanly into the viewport
  const fitRatio = Math.min(viewportWidth / naturalWidth, viewportHeight / naturalHeight, 1);
  return {
    baseWidth: naturalWidth * fitRatio,
    baseHeight: naturalHeight * fitRatio,
    fitRatio,
  };
}

export function clampImagePanOffset(
  offset: { x: number; y: number },
  scale: number,
  baseWidth: number,
  baseHeight: number,
  viewportWidth: number,
  viewportHeight: number
): { x: number; y: number } {
  if (baseWidth <= 0 || baseHeight <= 0 || viewportWidth <= 0 || viewportHeight <= 0) {
    return { x: 0, y: 0 };
  }
  const scaledW = baseWidth * scale;
  const scaledH = baseHeight * scale;
  const maxX = Math.max(0, (scaledW - viewportWidth) / 2);
  const maxY = Math.max(0, (scaledH - viewportHeight) / 2);
  const x = Math.max(-maxX, Math.min(maxX, Number.isFinite(offset.x) ? offset.x : 0)) || 0;
  const y = Math.max(-maxY, Math.min(maxY, Number.isFinite(offset.y) ? offset.y : 0)) || 0;
  return { x, y };
}

/**
 * Computes the next pan offset when zooming around a focal point `(focalX, focalY)`
 * expressed relative to the viewport center, keeping the content under the pointer stationary.
 */
export function computeAnchoredZoom(params: {
  currentScale: number;
  nextScale: number;
  currentOffset: { x: number; y: number };
  focalX: number;
  focalY: number;
  baseWidth: number;
  baseHeight: number;
  viewportWidth: number;
  viewportHeight: number;
}): { scale: number; offset: { x: number; y: number } } {
  const clampedNext = clampImageScale(params.nextScale);
  const curScale = Math.max(IMAGE_MIN_SCALE, params.currentScale || 1);
  const ratio = clampedNext / curScale;
  const rawOffset = {
    x: params.focalX - (params.focalX - params.currentOffset.x) * ratio,
    y: params.focalY - (params.focalY - params.currentOffset.y) * ratio,
  };
  return {
    scale: clampedNext,
    offset: clampImagePanOffset(
      rawOffset,
      clampedNext,
      params.baseWidth,
      params.baseHeight,
      params.viewportWidth,
      params.viewportHeight
    ),
  };
}
