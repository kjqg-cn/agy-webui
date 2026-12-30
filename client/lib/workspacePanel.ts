import {
  classifyMediaKind,
  getWorkspaceMediaMimeByExt,
  type AcpModesState,
  type ChatMessage,
  type GitStatusSummary,
  type SessionSummary,
  type WorkspaceMediaKind,
  type WorkspaceSearchEntry,
  type WorkspaceTreeEntry,
} from '@shared/protocol';
import { isCaseInsensitiveWorkspace } from './fileLinks';

export type WorkspacePanelTab = 'files' | 'outline' | 'git' | 'sidechat';

export const MAX_RENDER_TREE_DEPTH = 32;

export type LocalPanelSlashAction =
  | { kind: 'resume' }
  | { kind: 'new' }
  | { kind: 'theme' }
  | { kind: 'context' }
  | { kind: 'copy' }
  | { kind: 'add_dir' }
  | { kind: 'plan_mode' }
  | { kind: 'config_select'; configKey: 'model' | 'thought_level'; value?: string }
  | { kind: 'fork'; prompt?: string }
  | {
      kind: 'panel';
      tab: WorkspacePanelTab;
      outlineMode?: 'outline' | 'search';
      query?: string;
    };

export type LocalExtraSlashAction = Exclude<LocalPanelSlashAction, { kind: 'resume' | 'fork' | 'panel' }>;

/**
 * Parses first-token WebUI local/navigation slash commands (e.g. `/resume`, `/new`, `/clear`,
 * `/fork`, `/btw question`, `/files foo`, `/diff`, `/outline bar`, `/search hello`,
 * `/theme`, `/context`, `/copy`, `/model`, `/effort`, and bare `/plan`) so UI actions never
 * leak through to ACP as ordinary user prompts.
 */
export function parseLocalPanelSlashCommand(rawInput: string): LocalPanelSlashAction | null {
  const trimmed = rawInput.trim();
  if (!trimmed.startsWith('/')) return null;
  const match = trimmed.match(/^\/([^\s]+)(?:\s+([\s\S]*))?$/);
  if (!match) return null;
  const cmd = match[1].toLowerCase();
  const arg = (match[2] || '').trim() || undefined;
  if (cmd === 'resume') return { kind: 'resume' };
  if (cmd === 'new' || cmd === 'clear') return { kind: 'new' };
  if (cmd === 'theme') return { kind: 'theme' };
  if (cmd === 'context') return { kind: 'context' };
  if (cmd === 'copy') return { kind: 'copy' };
  if (cmd === 'add-dir') return { kind: 'add_dir' };
  if (cmd === 'plan' && !arg) return { kind: 'plan_mode' };
  if (cmd === 'model') return { kind: 'config_select', configKey: 'model', value: arg };
  if (cmd === 'effort') return { kind: 'config_select', configKey: 'thought_level', value: arg };
  if (cmd === 'fork') return { kind: 'fork', prompt: arg };
  if (cmd === 'btw') return { kind: 'panel', tab: 'sidechat', query: arg };
  if (cmd === 'files') return { kind: 'panel', tab: 'files', query: arg };
  if (cmd === 'diff') return { kind: 'panel', tab: 'git', query: arg };
  if (cmd === 'outline') return { kind: 'panel', tab: 'outline', outlineMode: 'outline', query: arg };
  if (cmd === 'search') return { kind: 'panel', tab: 'outline', outlineMode: 'search', query: arg };
  return null;
}

export type PlanToggleResolution =
  | { kind: 'unsupported' }
  | { kind: 'already_only_plan' }
  | { kind: 'switch'; modeId: string; modeName: string; enteringPlan: boolean };

export function resolvePlanToggleTarget(modes: AcpModesState | null | undefined): PlanToggleResolution {
  if (!modes || !Array.isArray(modes.availableModes) || modes.availableModes.length === 0) {
    return { kind: 'unsupported' };
  }
  const planMode = modes.availableModes.find((m) => m.id === 'plan');
  if (!planMode) {
    return { kind: 'unsupported' };
  }
  if (modes.currentModeId !== 'plan') {
    return {
      kind: 'switch',
      modeId: 'plan',
      modeName: planMode.name || 'Plan',
      enteringPlan: true,
    };
  }
  const fallback =
    modes.availableModes.find((m) => m.id === 'default') ??
    modes.availableModes.find((m) => m.id !== 'plan');
  if (!fallback) {
    return { kind: 'already_only_plan' };
  }
  return {
    kind: 'switch',
    modeId: fallback.id,
    modeName: fallback.name || fallback.id,
    enteringPlan: false,
  };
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

export interface MergedFileTreeSearchMatch {
  path: string;
  size?: number;
  isImage?: boolean;
  mediaKind?: WorkspaceMediaKind;
  /** True when preview metadata came from server target-resolved tree/search entries rather than display-name guessing. */
  hasResolvedMeta: boolean;
}

export function mergeFileTreeSearchMatchItems(
  needleRaw: string,
  serverFiles: readonly string[] | null,
  serverEntries: readonly WorkspaceSearchEntry[] | null,
  loadedEntries: Iterable<WorkspaceTreeEntry>,
  caseInsensitive: boolean
): MergedFileTreeSearchMatch[] {
  const needle = needleRaw.trim().toLowerCase();
  if (!needle) return [];

  const loadedByKey = new Map<string, WorkspaceTreeEntry>();
  for (const entry of loadedEntries) {
    if (entry.kind !== 'file') continue;
    const key = normalizeTreePathKey(entry.path, caseInsensitive);
    if (key && !loadedByKey.has(key)) {
      loadedByKey.set(key, entry);
    }
  }

  const serverMetaByKey = new Map<string, WorkspaceSearchEntry>();
  if (serverEntries) {
    for (const entry of serverEntries) {
      const key = normalizeTreePathKey(entry.path, caseInsensitive);
      if (key && !serverMetaByKey.has(key)) {
        serverMetaByKey.set(key, entry);
      }
    }
  }

  const seen = new Set<string>();
  const items: MergedFileTreeSearchMatch[] = [];
  const pushMatch = (filePath: string) => {
    const key = normalizeTreePathKey(filePath, caseInsensitive);
    if (!key || seen.has(key)) return;
    seen.add(key);
    const loaded = loadedByKey.get(key);
    const serverMeta = serverMetaByKey.get(key);
    if (loaded) {
      items.push({
        path: filePath,
        ...(loaded.size !== undefined ? { size: loaded.size } : {}),
        ...(loaded.isImage ? { isImage: true } : {}),
        ...(loaded.mediaKind ? { mediaKind: loaded.mediaKind } : {}),
        hasResolvedMeta: true,
      });
      return;
    }
    if (serverMeta) {
      items.push({
        path: filePath,
        ...(serverMeta.isImage ? { isImage: true } : {}),
        ...(serverMeta.mediaKind ? { mediaKind: serverMeta.mediaKind } : {}),
        hasResolvedMeta: true,
      });
      return;
    }
    items.push({ path: filePath, hasResolvedMeta: false });
  };

  if (serverEntries && serverEntries.length > 0) {
    for (const entry of serverEntries) {
      if (!entry.path.toLowerCase().includes(needle)) continue;
      pushMatch(entry.path);
    }
  }
  if (serverFiles) {
    for (const filePath of serverFiles) {
      if (!filePath.toLowerCase().includes(needle)) continue;
      pushMatch(filePath);
    }
  }
  for (const entry of loadedByKey.values()) {
    if (!entry.path.toLowerCase().includes(needle)) continue;
    pushMatch(entry.path);
  }

  return items;
}

export function mergeFileTreeSearchMatches(
  needleRaw: string,
  serverFiles: readonly string[] | null,
  loadedEntries: Iterable<WorkspaceTreeEntry>,
  caseInsensitive: boolean
): string[] {
  return mergeFileTreeSearchMatchItems(needleRaw, serverFiles, null, loadedEntries, caseInsensitive).map(
    (item) => item.path
  );
}

export const WORKSPACE_PANEL_TAB_STORAGE_KEY = 'agy_webui_right_panel_tab_v1';
export const WORKSPACE_PANEL_WIDE_STORAGE_KEY = 'agy_webui_right_panel_wide_v1';
export const SIDECHAT_BINDINGS_STORAGE_KEY = 'agy_webui_sidechat_bindings_v1';

const VALID_PANEL_TABS = new Set<string>(['files', 'outline', 'git', 'sidechat']);
const MAX_STORED_SIDECHAT_ENTRIES = 60;

export interface SideChatBinding {
  parentSessionId: string;
  sideSessionId: string;
  cwd: string;
  forkBoundaryMessageId: string | null;
  baseMessageCount: number;
  baseTurnCount: number;
  createdAt: string;
}

export interface SideChatStoreData {
  byParent: Record<string, SideChatBinding>;
  sideSessionIds: Record<string, { parentSessionId: string; createdAt: string }>;
}

const EMPTY_SIDECHAT_STORE: SideChatStoreData = {
  byParent: {},
  sideSessionIds: {},
};

export function parseSideChatStore(raw: string | null | undefined): SideChatStoreData {
  if (!raw) return { byParent: {}, sideSessionIds: {} };
  try {
    const parsed = JSON.parse(raw) as Partial<SideChatStoreData>;
    const byParent: Record<string, SideChatBinding> = {};
    const sideSessionIds: Record<string, { parentSessionId: string; createdAt: string }> = {};
    if (parsed.byParent && typeof parsed.byParent === 'object') {
      for (const [parentId, val] of Object.entries(parsed.byParent)) {
        if (
          val &&
          typeof val === 'object' &&
          typeof val.parentSessionId === 'string' &&
          typeof val.sideSessionId === 'string' &&
          val.parentSessionId &&
          val.sideSessionId &&
          val.parentSessionId === parentId
        ) {
          byParent[parentId] = {
            parentSessionId: val.parentSessionId,
            sideSessionId: val.sideSessionId,
            cwd: typeof val.cwd === 'string' ? val.cwd : '',
            forkBoundaryMessageId:
              typeof val.forkBoundaryMessageId === 'string' && val.forkBoundaryMessageId
                ? val.forkBoundaryMessageId
                : null,
            baseMessageCount:
              typeof val.baseMessageCount === 'number' && Number.isFinite(val.baseMessageCount) && val.baseMessageCount >= 0
                ? Math.floor(val.baseMessageCount)
                : 0,
            baseTurnCount:
              typeof val.baseTurnCount === 'number' && Number.isFinite(val.baseTurnCount) && val.baseTurnCount >= 0
                ? Math.floor(val.baseTurnCount)
                : 0,
            createdAt: typeof val.createdAt === 'string' ? val.createdAt : '',
          };
        }
      }
    }
    if (parsed.sideSessionIds && typeof parsed.sideSessionIds === 'object') {
      for (const [sideId, meta] of Object.entries(parsed.sideSessionIds)) {
        if (sideId && meta && typeof meta === 'object' && typeof meta.parentSessionId === 'string') {
          sideSessionIds[sideId] = {
            parentSessionId: meta.parentSessionId,
            createdAt: typeof meta.createdAt === 'string' ? meta.createdAt : '',
          };
        }
      }
    }
    return { byParent, sideSessionIds };
  } catch {
    return { ...EMPTY_SIDECHAT_STORE, byParent: {}, sideSessionIds: {} };
  }
}

function pruneSideChatStore(data: SideChatStoreData): SideChatStoreData {
  const parentEntries = Object.entries(data.byParent);
  const byParent: Record<string, SideChatBinding> = {};
  const keptParents =
    parentEntries.length > MAX_STORED_SIDECHAT_ENTRIES
      ? parentEntries
          .sort((a, b) => (b[1].createdAt || '').localeCompare(a[1].createdAt || ''))
          .slice(0, MAX_STORED_SIDECHAT_ENTRIES)
      : parentEntries;
  for (const [k, v] of keptParents) byParent[k] = v;

  const sideEntries = Object.entries(data.sideSessionIds);
  const sideSessionIds: Record<string, { parentSessionId: string; createdAt: string }> = {};
  const keptSides =
    sideEntries.length > MAX_STORED_SIDECHAT_ENTRIES * 2
      ? sideEntries
          .sort((a, b) => (b[1].createdAt || '').localeCompare(a[1].createdAt || ''))
          .slice(0, MAX_STORED_SIDECHAT_ENTRIES * 2)
      : sideEntries;
  for (const [k, v] of keptSides) sideSessionIds[k] = v;
  return { byParent, sideSessionIds };
}

export function readSideChatStore(): SideChatStoreData {
  if (typeof window === 'undefined') return { byParent: {}, sideSessionIds: {} };
  try {
    return parseSideChatStore(window.localStorage.getItem(SIDECHAT_BINDINGS_STORAGE_KEY));
  } catch {
    return { byParent: {}, sideSessionIds: {} };
  }
}

export function writeSideChatStore(data: SideChatStoreData): SideChatStoreData {
  const pruned = pruneSideChatStore(data);
  if (typeof window !== 'undefined') {
    try {
      window.localStorage.setItem(SIDECHAT_BINDINGS_STORAGE_KEY, JSON.stringify(pruned));
    } catch {
      // ignore storage errors
    }
  }
  return pruned;
}

export function recordSideChatBinding(binding: SideChatBinding, current?: SideChatStoreData): SideChatStoreData {
  const base = current ?? readSideChatStore();
  const next: SideChatStoreData = {
    byParent: { ...base.byParent, [binding.parentSessionId]: binding },
    sideSessionIds: {
      ...base.sideSessionIds,
      [binding.sideSessionId]: {
        parentSessionId: binding.parentSessionId,
        createdAt: binding.createdAt,
      },
    },
  };
  return current ? pruneSideChatStore(next) : writeSideChatStore(next);
}

export function unbindSideChatForParent(parentSessionId: string, current?: SideChatStoreData): SideChatStoreData {
  const base = current ?? readSideChatStore();
  if (!base.byParent[parentSessionId]) return base;
  const byParent = { ...base.byParent };
  delete byParent[parentSessionId];
  const next: SideChatStoreData = { byParent, sideSessionIds: { ...base.sideSessionIds } };
  return current ? next : writeSideChatStore(next);
}

export function removeDeletedSessionFromSideChatStore(
  sessionId: string,
  current?: SideChatStoreData
): SideChatStoreData {
  if (!sessionId) return current ?? readSideChatStore();
  const base = current ?? readSideChatStore();
  let changed = false;
  const byParent: Record<string, SideChatBinding> = {};
  for (const [parentId, binding] of Object.entries(base.byParent)) {
    if (parentId === sessionId || binding.sideSessionId === sessionId) {
      changed = true;
      continue;
    }
    byParent[parentId] = binding;
  }
  const sideSessionIds: Record<string, { parentSessionId: string; createdAt: string }> = {};
  for (const [sideId, meta] of Object.entries(base.sideSessionIds)) {
    if (sideId === sessionId) {
      changed = true;
      continue;
    }
    sideSessionIds[sideId] = meta;
  }
  if (!changed) return base;
  const next: SideChatStoreData = { byParent, sideSessionIds };
  return current ? next : writeSideChatStore(next);
}

export function sortSidebarSessions(sessions: readonly SessionSummary[]): SessionSummary[] {
  return [...sessions].sort((a, b) => {
    const aPinned = a.pinned ? 1 : 0;
    const bPinned = b.pinned ? 1 : 0;
    if (aPinned !== bPinned) return bPinned - aPinned;
    const aMs = a.updatedAt ? Date.parse(a.updatedAt) : 0;
    const bMs = b.updatedAt ? Date.parse(b.updatedAt) : 0;
    const safeA = Number.isFinite(aMs) ? aMs : 0;
    const safeB = Number.isFinite(bMs) ? bMs : 0;
    if (safeA !== safeB) return safeB - safeA;
    return 0;
  });
}

export function promoteSideChatSession(sideSessionId: string, current?: SideChatStoreData): SideChatStoreData {
  const base = current ?? readSideChatStore();
  const byParent: Record<string, SideChatBinding> = {};
  for (const [parentId, binding] of Object.entries(base.byParent)) {
    if (binding.sideSessionId !== sideSessionId) {
      byParent[parentId] = binding;
    }
  }
  const sideSessionIds = { ...base.sideSessionIds };
  delete sideSessionIds[sideSessionId];
  const next: SideChatStoreData = { byParent, sideSessionIds };
  return current ? next : writeSideChatStore(next);
}

/**
 * Extracts only the messages added AFTER a side chat was forked from its parent session,
 * working reliably across both full histories and paginated adaptive windows.
 */
export function extractSideChatMessages(
  messages: readonly ChatMessage[],
  forkBoundaryMessageId: string | null,
  baseMessageCount: number,
  totalMessages?: number
): ChatMessage[] {
  if (messages.length === 0) return [];
  if (forkBoundaryMessageId) {
    const boundaryIdx = messages.findIndex((m) => m.id === forkBoundaryMessageId);
    if (boundaryIdx >= 0) {
      return messages.slice(boundaryIdx + 1);
    }
  }
  if (forkBoundaryMessageId === null && baseMessageCount <= 0) {
    return [...messages];
  }
  const total = typeof totalMessages === 'number' && totalMessages >= messages.length ? totalMessages : messages.length;
  const omittedOlder = Math.max(0, total - messages.length);
  const skipInWindow = Math.max(0, baseMessageCount - omittedOlder);
  return messages.slice(skipInWindow);
}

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

export interface WorkspaceLightboxTarget {
  src: string;
  kind: 'image' | WorkspaceMediaKind;
  name: string;
  copyPath: string;
  size?: number;
  mimeType?: string;
  downloadUrl: string;
  openInNewTabUrl: string;
}

/**
 * Unified workspace file -> lightbox routing helper shared by WorkspaceFileTreePane,
 * App.openFilePreview, and FileViewerDrawer nested links so images (PNG/JPEG/WebP/GIF/AVIF/ICO/SVG)
 * and audio/video/PDF media all route consistently instead of falling through to text preview (415).
 */
export function resolveWorkspaceLightboxTarget(req: {
  path: string;
  cwd?: string;
  name?: string;
  copyPath?: string;
  size?: number;
  isImage?: boolean;
  mediaKind?: WorkspaceMediaKind | null;
  /** When true, trust server target-resolved `isImage` / `mediaKind` instead of guessing from display path extension. */
  strictResolvedMeta?: boolean;
}): WorkspaceLightboxTarget | null {
  const filePath = req.path.trim();
  if (!filePath) return null;
  const fallbackName = filePath.replace(/\\/g, '/').split('/').pop() || filePath;
  const name = req.name?.trim() || fallbackName;
  const copyPath = req.copyPath?.trim() || filePath;

  const isImage = req.strictResolvedMeta
    ? Boolean(req.isImage)
    : Boolean(req.isImage || isWorkspaceImagePath(filePath));
  if (isImage) {
    const params = new URLSearchParams({ path: filePath });
    if (req.cwd) params.set('cwd', req.cwd);
    const url = `/api/workspaces/image?${params.toString()}`;
    return {
      src: url,
      kind: 'image',
      name,
      copyPath,
      ...(typeof req.size === 'number' ? { size: req.size } : {}),
      downloadUrl: url,
      openInNewTabUrl: url,
    };
  }

  const mediaKind = req.strictResolvedMeta
    ? (req.mediaKind ?? null)
    : (req.mediaKind ?? classifyMediaKind(undefined, filePath));
  if (mediaKind) {
    const inlineParams = new URLSearchParams({ path: filePath });
    if (req.cwd) inlineParams.set('cwd', req.cwd);
    const url = `/api/workspaces/media?${inlineParams.toString()}`;
    const dlParams = new URLSearchParams({ path: filePath });
    if (req.cwd) dlParams.set('cwd', req.cwd);
    dlParams.set('download', '1');
    const downloadUrl = `/api/workspaces/media?${dlParams.toString()}`;
    return {
      src: url,
      kind: mediaKind,
      name,
      copyPath,
      ...(typeof req.size === 'number' ? { size: req.size } : {}),
      mimeType: getWorkspaceMediaMimeByExt(filePath) ?? undefined,
      downloadUrl,
      openInNewTabUrl: url,
    };
  }

  return null;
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
