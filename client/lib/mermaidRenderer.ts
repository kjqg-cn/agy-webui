import { sanitizeMermaidSvg } from './highlightMeta';

export type MermaidRenderResult =
  | { ok: true; svg: string }
  | { ok: false; error: string };

let mermaidModulePromise: Promise<typeof import('mermaid')> | null = null;
let renderQueue: Promise<unknown> = Promise.resolve();
let lastThemeKey: string | null = null;
let renderSeq = 0;

export interface MermaidThemeConfig {
  key?: string;
  dark: boolean;
  primaryColor?: string;
  lineColor?: string;
  background?: string;
}

function loadMermaid() {
  if (!mermaidModulePromise) {
    mermaidModulePromise = import('mermaid');
  }
  return mermaidModulePromise;
}

function cleanupStrayMermaidNodes(renderId: string): void {
  if (typeof document === 'undefined') return;
  for (const id of [renderId, `d${renderId}`]) {
    const el = document.getElementById(id);
    if (el && el.parentElement === document.body) {
      el.remove();
    }
  }
}

/**
 * Lazily loads `mermaid` and renders a diagram with `securityLevel: 'strict'` plus
 * defense-in-depth SVG sanitization. Calls are serialized so theme reconfiguration never races.
 */
export function renderMermaidDiagram(
  code: string,
  darkOrTheme: boolean | MermaidThemeConfig
): Promise<MermaidRenderResult> {
  const cfg: MermaidThemeConfig =
    typeof darkOrTheme === 'boolean' ? { dark: darkOrTheme } : darkOrTheme;
  const task = renderQueue.then(async (): Promise<MermaidRenderResult> => {
    const trimmed = code.trim();
    if (!trimmed) {
      return { ok: false, error: 'Empty Mermaid diagram' };
    }
    const renderId = `agy_mmd_${++renderSeq}`;
    try {
      const mod = await loadMermaid();
      const mermaid = mod.default;
      const theme: 'default' | 'dark' = cfg.dark ? 'dark' : 'default';
      const themeKey = cfg.key || `${theme}:${cfg.primaryColor || ''}:${cfg.background || ''}`;
      if (lastThemeKey !== themeKey) {
        mermaid.initialize({
          startOnLoad: false,
          securityLevel: 'strict',
          theme,
          themeVariables:
            cfg.primaryColor || cfg.lineColor || cfg.background
              ? {
                  ...(cfg.primaryColor ? { primaryBorderColor: cfg.primaryColor } : {}),
                  ...(cfg.lineColor ? { lineColor: cfg.lineColor } : {}),
                  ...(cfg.background ? { background: cfg.background } : {}),
                }
              : undefined,
          suppressErrorRendering: true,
          fontFamily:
            'ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif',
        });
        lastThemeKey = themeKey;
      }

      const { svg } = await mermaid.render(renderId, trimmed);
      const clean = sanitizeMermaidSvg(svg);
      if (!clean) {
        return { ok: false, error: 'Mermaid 输出未通过安全校验' };
      }
      return { ok: true, svg: clean };
    } catch (err) {
      return {
        ok: false,
        error: err instanceof Error ? err.message : 'Mermaid 渲染失败',
      };
    } finally {
      cleanupStrayMermaidNodes(renderId);
    }
  });

  // Keep queue advancing even if a task rejects unexpectedly
  renderQueue = task.catch(() => {});
  return task;
}
