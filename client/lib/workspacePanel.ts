import type { GitStatusSummary, WorkspaceTreeEntry } from '@shared/protocol';
import { isCaseInsensitiveWorkspace } from './fileLinks';

export type WorkspacePanelTab = 'files' | 'outline' | 'git';

export const MAX_RENDER_TREE_DEPTH = 32;

export type LocalPanelSlashAction =
  | { kind: 'resume' }
  | {
      kind: 'panel';
      tab: WorkspacePanelTab;
      outlineMode?: 'outline' | 'search';
      query?: string;
    };

/**
 * Parses first-token WebUI panel/navigation slash commands (e.g. `/resume`, `/files foo`,
 * `/outline bar`, `/search hello`) consistently with `useAgyWebUI.ts` so arguments never leak
 * through to ACP as ordinary user prompts.
 */
export function parseLocalPanelSlashCommand(rawInput: string): LocalPanelSlashAction | null {
  const trimmed = rawInput.trim();
  if (!trimmed.startsWith('/')) return null;
  const match = trimmed.match(/^\/([^\s]+)(?:\s+([\s\S]*))?$/);
  if (!match) return null;
  const cmd = match[1].toLowerCase();
  const arg = (match[2] || '').trim() || undefined;
  if (cmd === 'resume') return { kind: 'resume' };
  if (cmd === 'files') return { kind: 'panel', tab: 'files', query: arg };
  if (cmd === 'outline') return { kind: 'panel', tab: 'outline', outlineMode: 'outline', query: arg };
  if (cmd === 'search') return { kind: 'panel', tab: 'outline', outlineMode: 'search', query: arg };
  return null;
}

export function shouldAllowTreeDirectoryRecursion(
  dirPath: string,
  depth: number,
  ancestorPathKeys: ReadonlySet<string>,
  caseInsensitive: boolean,
  maxDepth = MAX_RENDER_TREE_DEPTH
): { allowed: boolean; dirKey: string } {
  const dirKey = normalizeTreePathKey(dirPath, caseInsensitive);
  if (!dirKey || depth >= maxDepth || ancestorPathKeys.has(dirKey)) {
    return { allowed: false, dirKey };
  }
  return { allowed: true, dirKey };
}

export function mergeFileTreeSearchMatches(
  needleRaw: string,
  serverFiles: readonly string[] | null,
  loadedEntries: Iterable<WorkspaceTreeEntry>,
  caseInsensitive: boolean
): string[] {
  const needle = needleRaw.trim().toLowerCase();
  if (!needle) return [];
  const seen = new Set<string>();
  const items: string[] = [];

  if (serverFiles) {
    for (const filePath of serverFiles) {
      if (!filePath.toLowerCase().includes(needle)) continue;
      const key = normalizeTreePathKey(filePath, caseInsensitive);
      if (!key || seen.has(key)) continue;
      seen.add(key);
      items.push(filePath);
    }
  }

  for (const entry of loadedEntries) {
    if (entry.kind !== 'file') continue;
    if (!entry.path.toLowerCase().includes(needle)) continue;
    const key = normalizeTreePathKey(entry.path, caseInsensitive);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    items.push(entry.path);
  }

  return items;
}

export const WORKSPACE_PANEL_TAB_STORAGE_KEY = 'agy_webui_right_panel_tab_v1';
export const WORKSPACE_PANEL_WIDE_STORAGE_KEY = 'agy_webui_right_panel_wide_v1';

const VALID_PANEL_TABS = new Set<string>(['files', 'outline', 'git']);

const IMAGE_EXTENSIONS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif', '.avif', '.ico', '.svg']);

export function parseStoredWorkspacePanelTab(raw: string | null | undefined): WorkspacePanelTab {
  if (raw && VALID_PANEL_TABS.has(raw)) {
    return raw as WorkspacePanelTab;
  }
  return 'files';
}

export function readStoredWorkspacePanelTab(): WorkspacePanelTab {
  if (typeof window === 'undefined') return 'files';
  try {
    return parseStoredWorkspacePanelTab(window.localStorage.getItem(WORKSPACE_PANEL_TAB_STORAGE_KEY));
  } catch {
    return 'files';
  }
}

export function writeStoredWorkspacePanelTab(tab: WorkspacePanelTab): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(WORKSPACE_PANEL_TAB_STORAGE_KEY, tab);
  } catch {
    // ignore storage errors
  }
}

export function readStoredWorkspacePanelWide(): boolean {
  if (typeof window === 'undefined') return false;
  try {
    return window.localStorage.getItem(WORKSPACE_PANEL_WIDE_STORAGE_KEY) === '1';
  } catch {
    return false;
  }
}

export function writeStoredWorkspacePanelWide(wide: boolean): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(WORKSPACE_PANEL_WIDE_STORAGE_KEY, wide ? '1' : '0');
  } catch {
    // ignore storage errors
  }
}

export function isWorkspaceImagePath(relPath: string): boolean {
  const cleaned = relPath.trim().toLowerCase();
  const dotIdx = cleaned.lastIndexOf('.');
  if (dotIdx < 0) return false;
  return IMAGE_EXTENSIONS.has(cleaned.slice(dotIdx));
}

export function formatTreeFileSize(bytes?: number): string {
  if (typeof bytes !== 'number' || !Number.isFinite(bytes) || bytes < 0) return '';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) {
    const kb = bytes / 1024;
    return kb >= 100 ? `${Math.round(kb)} KB` : `${kb.toFixed(1).replace(/\.0$/, '')} KB`;
  }
  return `${(bytes / (1024 * 1024)).toFixed(1).replace(/\.0$/, '')} MB`;
}

export interface TreeGitBadges {
  fileStatus: Map<string, string>;
  dirtyDirs: Set<string>;
  caseInsensitive: boolean;
}

export function normalizeTreePathKey(rawPath: string, caseInsensitive: boolean): string {
  const norm = rawPath.trim().replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '');
  return caseInsensitive ? norm.toLowerCase() : norm;
}

export function buildTreeGitBadges(
  gitStatus: GitStatusSummary | null | undefined,
  cwd: string
): TreeGitBadges {
  const caseInsensitive = isCaseInsensitiveWorkspace(cwd);
  const fileStatus = new Map<string, string>();
  const dirtyDirs = new Set<string>();
  if (!gitStatus?.isRepo || !gitStatus.files?.length) {
    return { fileStatus, dirtyDirs, caseInsensitive };
  }
  for (const item of gitStatus.files) {
    const key = normalizeTreePathKey(item.path, caseInsensitive);
    if (!key) continue;
    fileStatus.set(key, item.status);
    let slash = key.lastIndexOf('/');
    while (slash > 0) {
      const parent = key.slice(0, slash);
      dirtyDirs.add(parent);
      slash = parent.lastIndexOf('/');
    }
  }
  return { fileStatus, dirtyDirs, caseInsensitive };
}

export function lookupTreeGitStatus(badges: TreeGitBadges, relPath: string): string | undefined {
  return badges.fileStatus.get(normalizeTreePathKey(relPath, badges.caseInsensitive));
}

export function isTreeDirDirty(badges: TreeGitBadges, relDir: string): boolean {
  return badges.dirtyDirs.has(normalizeTreePathKey(relDir, badges.caseInsensitive));
}
