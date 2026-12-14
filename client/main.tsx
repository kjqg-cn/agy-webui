import React from 'react';
import ReactDOM from 'react-dom/client';
import App from './App';
import { ErrorBoundary } from './components/ErrorBoundary';
import { bootstrapDocumentAppearance } from './lib/theme';
import './index.css';

// Sync html.dark, preset, accent, tokens & custom CSS before first React render (zero FOUC)
bootstrapDocumentAppearance();

// Recover automatically once if Vite ever fails to preload a stale hashed chunk after a rebuild
if (typeof window !== 'undefined') {
  window.addEventListener('vite:preloadError', (evt) => {
    try {
      const key = 'agy_webui_preload_reloaded';
      const last = Number(sessionStorage.getItem(key) || '0');
      if (Date.now() - last > 10_000) {
        evt.preventDefault();
        sessionStorage.setItem(key, String(Date.now()));
        window.location.reload();
      }
    } catch {
      // sessionStorage unavailable (e.g. restricted private mode): do not loop; let ErrorBoundary show manual reload UI
    }
  });
}

// Keep root height synchronized with the actual visible viewport above mobile virtual keyboards,
// and track real virtual keyboard open/closed state so buttons never steal focus when open or re-open IME when closed.
if (typeof window !== 'undefined' && window.visualViewport) {
  const vv = window.visualViewport;
  let lastWidth = Math.round(vv.width);
  let maxHeight = Math.round(vv.height);
  let wasKeyboardOpen = false;

  const isEditableElement = (el: Element | null): el is HTMLElement =>
    el instanceof HTMLTextAreaElement ||
    el instanceof HTMLInputElement ||
    (el instanceof HTMLElement && el.isContentEditable);

  let resyncTimers: number[] = [];

  const syncAppHeight = () => {
    // Do not squash or jump viewport while the user is pinch-zooming code/diffs
    if (vv.scale > 1.01) return;
    const w = Math.round(vv.width);
    const h = Math.round(vv.height);
    const isCoarsePointer = Boolean(window.matchMedia?.('(pointer: coarse)').matches);

    if (!isCoarsePointer) {
      // Desktop (pointer: fine): rely on native CSS 100dvh; never treat DevTools/window resizes
      // as a mobile virtual keyboard or force-blur active inputs.
      lastWidth = w;
      maxHeight = h;
      wasKeyboardOpen = false;
      document.documentElement.dataset.device = 'desktop';
      document.documentElement.dataset.keyboardOpen = '0';
      document.documentElement.style.removeProperty('--app-height');
      return;
    }
    document.documentElement.dataset.device = 'mobile';

    const active = document.activeElement;
    const editableFocused = isEditableElement(active);
    const innerH = Math.round(window.innerHeight || h);

    // Reset baseline height on orientation/width change, growth, or idle non-keyboard resizes (e.g. split-screen)
    if (Math.abs(w - lastWidth) > 20) {
      lastWidth = w;
      maxHeight = Math.max(h, innerH);
    } else if (Math.max(h, innerH) > maxHeight || (!wasKeyboardOpen && !editableFocused)) {
      maxHeight = Math.max(h, innerH);
    }

    const heightShrank = maxHeight - h >= 120;
    const keyboardOpen = editableFocused && heightShrank;
    document.documentElement.dataset.keyboardOpen = keyboardOpen ? '1' : '0';

    // On Android, pressing the system "hide keyboard" button often leaves stale focus on <textarea>.
    // Blur it once the keyboard actually closes so subsequent taps never resurrect the soft keyboard.
    if (wasKeyboardOpen && !heightShrank && editableFocused) {
      active.blur();
    }
    wasKeyboardOpen = keyboardOpen;

    // Only pin explicit pixel --app-height while a mobile virtual keyboard is actively open;
    // when unfocused/closed (e.g. after launching a native file picker or modal), remove --app-height
    // so CSS falls back immediately to native 100dvh and never strands Composer above a blank gap.
    if (keyboardOpen) {
      document.documentElement.style.setProperty('--app-height', `${h}px`);
    } else {
      document.documentElement.style.removeProperty('--app-height');
    }
    if (vv.offsetTop > 0) {
      window.scrollTo(0, 0);
    }
  };

  // Returning from a mobile native file/image picker (especially on Cancel) often skips visualViewport.resize
  // or restores vv.height asynchronously after focus returns. Re-sync in 3 beats so the composer never floats above black space,
  // while respecting pinch-zoom (never resetting scroll while vv.scale > 1.01).
  const safeScrollTop = () => {
    if (vv.scale > 1.01) return;
    if (vv.offsetTop > 0 || window.scrollY > 0 || window.scrollX > 0) {
      window.scrollTo(0, 0);
    }
  };

  const scheduleViewportResync = () => {
    for (const id of resyncTimers) window.clearTimeout(id);
    resyncTimers = [];
    syncAppHeight();
    safeScrollTop();
    resyncTimers.push(
      window.setTimeout(() => {
        syncAppHeight();
        safeScrollTop();
      }, 80),
      window.setTimeout(() => {
        syncAppHeight();
        safeScrollTop();
      }, 260),
      window.setTimeout(() => {
        syncAppHeight();
        safeScrollTop();
      }, 500)
    );
  };

  syncAppHeight();
  vv.addEventListener('resize', syncAppHeight);
  vv.addEventListener('scroll', syncAppHeight);
  window.addEventListener('resize', syncAppHeight);
  window.addEventListener('focus', scheduleViewportResync);
  window.addEventListener('pageshow', scheduleViewportResync);
  window.addEventListener('agy:resync-viewport', scheduleViewportResync);
  document.addEventListener('focusin', scheduleViewportResync);
  document.addEventListener('focusout', scheduleViewportResync);
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) {
      scheduleViewportResync();
    }
  });
}

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <ErrorBoundary>
      <App />
    </ErrorBoundary>
  </React.StrictMode>
);
