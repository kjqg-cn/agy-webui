import { useEffect, useMemo, useState } from 'react';
import {
  normalizeHighlightLanguage,
  shouldHighlightCode,
  type HighlightedLine,
} from './highlightMeta';

type HighlightFn = (code: string, rawLang: string | undefined) => HighlightedLine[] | null;

let cachedHighlightFn: HighlightFn | null = null;
let loadPromise: Promise<HighlightFn> | null = null;

function ensureHighlighterLoaded(): Promise<HighlightFn> {
  if (cachedHighlightFn) return Promise.resolve(cachedHighlightFn);
  if (!loadPromise) {
    loadPromise = import('./codeHighlight')
      .then((mod) => {
        cachedHighlightFn = mod.highlightCodeToLines;
        return cachedHighlightFn;
      })
      .catch((err) => {
        loadPromise = null;
        throw err;
      });
  }
  return loadPromise;
}

/**
 * Lazily loads the syntax-highlighting chunk on first demand and caches it in-memory so all
 * subsequent code blocks and file previews highlight synchronously without flicker.
 */
export function useHighlightedLines(
  code: string,
  rawLang: string | undefined,
  target: 'codeblock' | 'fileviewer'
): HighlightedLine[] | null {
  const canonicalLang = normalizeHighlightLanguage(rawLang);
  const eligible = Boolean(canonicalLang && shouldHighlightCode(code, target));
  const [highlightFn, setHighlightFn] = useState<HighlightFn | null>(() => cachedHighlightFn);

  useEffect(() => {
    if (!eligible || highlightFn) return;
    let cancelled = false;
    void ensureHighlighterLoaded()
      .then((fn) => {
        if (!cancelled) setHighlightFn(() => fn);
      })
      .catch(() => {
        // Gracefully stay in plain-text mode if lazy chunk fails to load
      });
    return () => {
      cancelled = true;
    };
  }, [eligible, highlightFn]);

  return useMemo(() => {
    if (!eligible || !highlightFn) return null;
    return highlightFn(code, canonicalLang || undefined);
  }, [eligible, highlightFn, code, canonicalLang]);
}
