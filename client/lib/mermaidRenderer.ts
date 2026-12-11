import { sanitizeMermaidSvg } from './highlightMeta';

export type MermaidRenderResult =
  | { ok: true; svg: string }
  | { ok: false; error: string };

let mermaidModulePromise: Promise<typeof import('mermaid')> | null = null;
let renderQueue: Promise<unknown> = Promise.resolve();
let lastTheme: 'default' | 'dark' | null = null;
let renderSeq = 0;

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
  dark: boolean
): Promise<MermaidRenderResult> {
  const task = renderQueue.then(async (): Promise<MermaidRenderResult> => {
    const trimmed = code.trim();
    if (!trimmed) {
      return { ok: false, error: 'Empty Mermaid diagram' };
    }
    const renderId = `agy_mmd_${++renderSeq}`;
    try {
      const mod = await loadMermaid();
      const mermaid = mod.default;
      const theme: 'default' | 'dark' = dark ? 'dark' : 'default';
      if (lastTheme !== theme) {
        mermaid.initialize({
          startOnLoad: false,
          securityLevel: 'strict',
          theme,
          suppressErrorRendering: true,
          fontFamily:
            'ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif',
        });
        lastTheme = theme;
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
