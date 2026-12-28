import {
  APPEARANCE_SCHEMA_VERSION,
  cloneAppearanceConfig,
  CUSTOM_COLOR_TOKEN_KEYS,
  DEFAULT_APPEARANCE_CONFIG,
  MAX_APPEARANCE_IMPORT_RAW_BYTES,
  sanitizeAppearanceConfigFallback,
  validateAppearanceConfigInput,
  validateCustomCssSecurity,
  type AppearanceConfig,
  type AppearanceContentWidth,
  type AppearanceFontSize,
  type AppearanceResponse,
  type ColorModePreference,
  type CustomThemeColorTokens,
  type CustomThemeTokens,
  type ThemeAccentId,
  type ThemePresetId,
} from '@shared/protocol';

const LEGACY_THEME_STORAGE_KEY = 'agy_webui_theme';
export const LOCAL_APPEARANCE_STORAGE_KEY = 'agy_webui_local_appearance_v1';
export const SYNCED_APPEARANCE_STORAGE_KEY = 'agy_webui_appearance_v1';

const CUSTOM_TOKENS_STYLE_ID = 'agy-custom-tokens';
const CUSTOM_CSS_STYLE_ID = 'agy-custom-css';

export type WorkspaceTransitionStyle = 'zoom' | 'slide' | 'curtain' | 'ripple' | 'fade' | 'none';
export type WorkspaceTransitionDirection = 'forward' | 'backward';

export const MIN_WORKSPACE_TRANSITION_MS = 150;
export const MAX_WORKSPACE_TRANSITION_MS = 2000;
export const DEFAULT_WORKSPACE_TRANSITION_MS = 650;
export const WORKSPACE_TRANSITION_STEP_MS = 50;

export interface WorkspaceTransitionPresetMeta {
  id: WorkspaceTransitionStyle;
  label: string;
  description: string;
}

export const WORKSPACE_TRANSITION_PRESETS: readonly WorkspaceTransitionPresetMeta[] = [
  { id: 'zoom', label: '景深收放', description: '旧会话微缩柔焦收起，新工作区轻盈落位' },
  { id: 'slide', label: '空间滑移', description: '按列表方向左右平移切换，空间层次分明' },
  { id: 'curtain', label: '色标流光', description: '目标工作区强调色轻透扫幕并浮现内容' },
  { id: 'ripple', label: '圆形水波纹', description: '从点击位置圆形扩散揭示新工作区与色标' },
  { id: 'fade', label: '柔和淡化', description: '无位移纯净交叉淡入淡出，高频切换耐看' },
  { id: 'none', label: '关闭动效', description: '立即瞬切，无额外转场动画' },
];

export const WORKSPACE_TRANSITION_DURATION_PRESETS = [
  { label: '敏捷', ms: 350 },
  { label: '舒适', ms: 650 },
  { label: '舒缓', ms: 1250 },
] as const;

const WORKSPACE_TRANSITION_STYLE_SET = new Set<string>(
  WORKSPACE_TRANSITION_PRESETS.map((p) => p.id)
);

export function clampWorkspaceTransitionDurationMs(raw: unknown): number {
  const num = typeof raw === 'number' ? raw : typeof raw === 'string' ? Number(raw) : NaN;
  if (!Number.isFinite(num)) return DEFAULT_WORKSPACE_TRANSITION_MS;
  return Math.max(
    MIN_WORKSPACE_TRANSITION_MS,
    Math.min(MAX_WORKSPACE_TRANSITION_MS, Math.round(num))
  );
}

export interface LocalAppearancePrefs {
  colorMode: ColorModePreference;
  fontSize: AppearanceFontSize;
  contentWidth: AppearanceContentWidth;
  workspaceTransitionStyle: WorkspaceTransitionStyle;
  workspaceTransitionDurationMs: number;
}

export const DEFAULT_LOCAL_APPEARANCE_PREFS: LocalAppearancePrefs = {
  colorMode: 'dark',
  fontSize: 'normal',
  contentWidth: 'standard',
  workspaceTransitionStyle: 'zoom',
  workspaceTransitionDurationMs: DEFAULT_WORKSPACE_TRANSITION_MS,
};

export interface CachedAppearanceState {
  config: AppearanceConfig;
  pendingSync: boolean;
}

export interface ThemePresetMeta {
  id: ThemePresetId;
  label: string;
  tagline: string;
  lightSwatch: [string, string, string];
  darkSwatch: [string, string, string];
  lightMetaColor: string;
  darkMetaColor: string;
}

export const THEME_PRESETS: readonly ThemePresetMeta[] = [
  {
    id: 'classic',
    label: '经典现代',
    tagline: '干净利落 · 默认风格',
    lightSwatch: ['#f8fafc', '#ffffff', '#e2e8f0'],
    darkSwatch: ['#020617', '#0f172a', '#1e293b'],
    lightMetaColor: '#ffffff',
    darkMetaColor: '#0f172a',
  },
  {
    id: 'paper',
    label: '暖纸阅读',
    tagline: '柔光暖纸 · 久读护眼',
    lightSwatch: ['#f6f1e7', '#fcf9f3', '#ded4c1'],
    darkSwatch: ['#171412', '#201c19', '#342d28'],
    lightMetaColor: '#fcf9f3',
    darkMetaColor: '#201c19',
  },
  {
    id: 'terminal',
    label: '极客终端',
    tagline: '锐利直角 · 等宽质感',
    lightSwatch: ['#edf3ef', '#f6faf7', '#cbd9d0'],
    darkSwatch: ['#090d0c', '#101715', '#21302b'],
    lightMetaColor: '#f6faf7',
    darkMetaColor: '#101715',
  },
  {
    id: 'oled',
    label: 'OLED 极黑',
    tagline: '真黑底色 · 夜间省电',
    lightSwatch: ['#ffffff', '#f8f8fa', '#e4e4e7'],
    darkSwatch: ['#000000', '#0a0a0c', '#202024'],
    lightMetaColor: '#ffffff',
    darkMetaColor: '#000000',
  },
  {
    id: 'aura',
    label: '柔光玻璃',
    tagline: '微光氛围 · 磨砂通透',
    lightSwatch: ['#eef2ff', '#ffffff', '#c7d2fe'],
    darkSwatch: ['#070b18', '#0f172a', '#243252'],
    lightMetaColor: '#eef2ff',
    darkMetaColor: '#0c1326',
  },
];

export interface ThemeAccentMeta {
  id: ThemeAccentId;
  label: string;
  swatch: string;
  lightPrimary: string;
  darkPrimary: string;
}

export const THEME_ACCENTS: readonly ThemeAccentMeta[] = [
  { id: 'indigo', label: '靛蓝', swatch: '#4f46e5', lightPrimary: '#4f46e5', darkPrimary: '#6366f1' },
  { id: 'emerald', label: '翠绿', swatch: '#059669', lightPrimary: '#059669', darkPrimary: '#10b981' },
  { id: 'amber', label: '琥珀', swatch: '#d97706', lightPrimary: '#d97706', darkPrimary: '#f59e0b' },
  { id: 'rose', label: '玫红', swatch: '#e11d48', lightPrimary: '#e11d48', darkPrimary: '#f43f5e' },
  { id: 'cyan', label: '天青', swatch: '#0284c7', lightPrimary: '#0284c7', darkPrimary: '#0ea5e9' },
  { id: 'mono', label: '极简', swatch: '#52525b', lightPrimary: '#27272a', darkPrimary: '#71717a' },
];

export const APPEARANCE_CSS_HOOKS_REFERENCE = `/* 状态属性 (html 根节点) */
html[data-theme-preset="classic|paper|terminal|oled|aura"]
html[data-accent="indigo|emerald|amber|rose|cyan|mono"]
html[data-color-mode="light|dark"]
html[data-device="mobile|desktop"]
html[data-agent-running="true|false"]
html[data-pending-permission="true|false"]
html[data-workspace="工作区名"]

/* 稳定区域类名 */
.agy-app-shell   /* 应用主容器 */
.agy-topbar      /* 顶部状态栏 */
.agy-sidebar     /* 左侧会话栏 */
.agy-workspace-panel /* 右侧工作区面板 */
.agy-chat        /* 对话滚动区 */
.agy-chat-column /* 对话内容列 */
.agy-msg-user    /* 用户消息气泡 */
.agy-msg-assistant /* 助手回复容器 */
.agy-composer    /* 底部输入区外层 */
.agy-composer-box /* 输入框边框容器 */

/* 常用 CSS 变量 */
--agy-accent / --agy-user-bubble-bg / --agy-user-bubble-border
--color-slate-50 .. --color-slate-950 / --color-indigo-400 .. --color-indigo-700`;

const PRESET_MAP = new Map<ThemePresetId, ThemePresetMeta>(THEME_PRESETS.map((p) => [p.id, p]));
const ACCENT_MAP = new Map<ThemeAccentId, ThemeAccentMeta>(THEME_ACCENTS.map((a) => [a.id, a]));

export function isSafeThemeMode(search?: string): boolean {
  const query =
    search !== undefined
      ? search
      : typeof window !== 'undefined'
        ? window.location.search
        : '';
  if (!query) return false;
  try {
    const params = new URLSearchParams(query);
    return params.get('safe-theme') === '1' || params.get('reset-theme') === '1';
  } catch {
    return false;
  }
}

export function getSystemPrefersDark(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return true;
  return window.matchMedia('(prefers-color-scheme: dark)').matches;
}

export function resolveEffectiveDark(colorMode: ColorModePreference, systemDark = getSystemPrefersDark()): boolean {
  if (colorMode === 'dark') return true;
  if (colorMode === 'light') return false;
  return systemDark;
}

export interface WorkspaceAccentTarget {
  id?: string | null;
  name?: string | null;
  path?: string | null;
}

function isUniqueWorkspaceName(
  name: string,
  workspaces?: readonly WorkspaceAccentTarget[] | null
): boolean {
  if (!workspaces || workspaces.length === 0) return true;
  let count = 0;
  for (const ws of workspaces) {
    if ((ws.name || '').trim() === name) {
      count += 1;
      if (count > 1) return false;
    }
  }
  return count <= 1;
}

/**
 * Resolves which key inside `workspaceAccents` applies to the given workspace:
 * 1. Direct match on stable `workspace.id` (disambiguates duplicate directory names like `D:/A/web` & `D:/B/web`)
 * 2. Legacy `workspace.name` fallback ONLY when no other workspace shares that name
 */
export function resolveWorkspaceAccentBindingKey(
  workspaceAccents: Record<string, ThemeAccentId> | undefined,
  target?: WorkspaceAccentTarget | string | null,
  workspaces?: readonly WorkspaceAccentTarget[] | null
): string | null {
  if (!workspaceAccents) return null;
  if (typeof target === 'string') {
    const key = target.trim();
    return key && key in workspaceAccents ? key : null;
  }
  const id = target?.id?.trim();
  if (id && id in workspaceAccents) {
    return id;
  }
  const name = target?.name?.trim();
  if (name && name in workspaceAccents && isUniqueWorkspaceName(name, workspaces)) {
    return name;
  }
  return null;
}

export function resolveEffectiveAccent(
  config: Pick<AppearanceConfig, 'accent' | 'workspaceAccents'>,
  target?: WorkspaceAccentTarget | string | null,
  workspaces?: readonly WorkspaceAccentTarget[] | null
): ThemeAccentId {
  const key = resolveWorkspaceAccentBindingKey(config.workspaceAccents, target, workspaces);
  if (key) {
    return config.workspaceAccents[key];
  }
  return config.accent;
}

/**
 * Updates `workspaceAccents` using the stable workspace `id` (cleaning up any unique legacy name key).
 */
export function applyWorkspaceAccentBinding(
  workspaceAccents: Record<string, ThemeAccentId>,
  target: WorkspaceAccentTarget,
  accent: ThemeAccentId | 'default',
  workspaces?: readonly WorkspaceAccentTarget[] | null
): Record<string, ThemeAccentId> {
  const id = target.id?.trim() || '';
  const name = target.name?.trim() || '';
  const primaryKey = id || name;
  if (!primaryKey) return { ...workspaceAccents };
  const next = { ...workspaceAccents };
  if (id && name && name !== id && name in next && isUniqueWorkspaceName(name, workspaces)) {
    delete next[name];
  }
  if (accent === 'default') {
    delete next[primaryKey];
  } else {
    next[primaryKey] = accent;
  }
  return next;
}

/**
 * Resolves the workspace target to unbind when removing a workspace accent chip by `wsKey`.
 * - Exact `workspace.id` match -> returns that workspace.
 * - Uniquely matched legacy `workspace.name` (when its stable `id` is not already explicitly bound) ->
 *   returns that workspace so removing the chip while auto-migration is in flight also removes the
 *   migrated `workspace.id` key upon FIFO rebase (P3-01).
 * - Ambiguous duplicate names, unknown keys, or a shadowed legacy key alongside an explicit `id` ->
 *   returns `null` so only the literal `wsKey` is deleted.
 */
export function resolveWorkspaceAccentRemovalTarget(
  wsKey: string,
  currentWorkspaceAccents: Record<string, ThemeAccentId>,
  workspaces?: readonly WorkspaceAccentTarget[] | null
): WorkspaceAccentTarget | null {
  const key = wsKey.trim();
  const list = workspaces || [];
  if (!key || list.length === 0) return null;
  const byId = list.find((w) => (w.id || '').trim() === key);
  if (byId) return byId;
  if (isUniqueWorkspaceName(key, list)) {
    const uniqueWs = list.find((w) => (w.name || '').trim() === key) || null;
    const uniqueId = uniqueWs?.id?.trim();
    if (uniqueWs && (!uniqueId || !(uniqueId in currentWorkspaceAccents))) {
      return uniqueWs;
    }
  }
  return null;
}

export function buildRemoveWorkspaceAccentUpdater(
  wsKey: string,
  currentWorkspaceAccents: Record<string, ThemeAccentId>,
  workspaces?: readonly WorkspaceAccentTarget[] | null
): (workspaceAccents: Record<string, ThemeAccentId>) => Record<string, ThemeAccentId> {
  const target = resolveWorkspaceAccentRemovalTarget(wsKey, currentWorkspaceAccents, workspaces);
  return (baseWorkspaceAccents) => {
    if (target) {
      return applyWorkspaceAccentBinding(baseWorkspaceAccents, target, 'default', workspaces);
    }
    const next = { ...baseWorkspaceAccents };
    delete next[wsKey];
    return next;
  };
}

/**
 * Migrates legacy basename keys in `workspaceAccents` to stable `workspace.id` keys ONLY when the
 * legacy name uniquely matches a single known workspace (never guessing across duplicate basenames).
 */
export function migrateLegacyWorkspaceAccents(
  workspaceAccents: Record<string, ThemeAccentId>,
  workspaces: readonly WorkspaceAccentTarget[]
): { changed: boolean; workspaceAccents: Record<string, ThemeAccentId> } {
  if (!workspaces.length) {
    return { changed: false, workspaceAccents: { ...workspaceAccents } };
  }
  const byId = new Set<string>();
  const byName = new Map<string, WorkspaceAccentTarget[]>();
  for (const ws of workspaces) {
    const id = ws.id?.trim();
    const name = ws.name?.trim();
    if (id) byId.add(id);
    if (name) {
      const list = byName.get(name);
      if (list) list.push(ws);
      else byName.set(name, [ws]);
    }
  }

  let changed = false;
  const next: Record<string, ThemeAccentId> = {};
  // Copy existing ID-keyed entries first so explicit ID bindings always take precedence over legacy names
  for (const [key, acc] of Object.entries(workspaceAccents)) {
    if (byId.has(key)) {
      next[key] = acc;
    }
  }
  for (const [key, acc] of Object.entries(workspaceAccents)) {
    if (byId.has(key)) continue;
    const matches = byName.get(key);
    const uniqueTarget = matches && matches.length === 1 ? matches[0] : null;
    const targetId = uniqueTarget?.id?.trim();
    if (targetId) {
      if (!(targetId in next)) {
        next[targetId] = acc;
      }
      changed = true;
    } else {
      next[key] = acc;
    }
  }
  return { changed, workspaceAccents: next };
}

/**
 * Guards automatic legacy workspace-name -> workspace-id migration so it NEVER runs on stale
 * localStorage cache before the current login's server GET /api/appearance sync has succeeded (R50-01).
 */
export function shouldAutoMigrateLegacyWorkspaceAccents(params: {
  authenticated: boolean;
  appearanceSynced: boolean;
  workspaces: readonly WorkspaceAccentTarget[];
  workspaceAccents: Record<string, ThemeAccentId>;
  hasPendingCssPreview: boolean;
  confirmingCssPreview: boolean;
}): boolean {
  if (
    !params.authenticated ||
    !params.appearanceSynced ||
    params.workspaces.length === 0 ||
    params.hasPendingCssPreview ||
    params.confirmingCssPreview
  ) {
    return false;
  }
  return migrateLegacyWorkspaceAccents(params.workspaceAccents, params.workspaces).changed;
}

/**
 * Formats a concise human-readable workspace label, appending parent path segments when multiple
 * workspaces share the same basename (e.g. `A/web` vs `B/web`).
 */
export function formatWorkspaceAccentDisplay(
  targetOrKey: WorkspaceAccentTarget | string,
  workspaces: readonly WorkspaceAccentTarget[]
): { label: string; title: string } {
  let ws: WorkspaceAccentTarget | undefined;
  let fallbackKey: string;
  if (typeof targetOrKey === 'string') {
    fallbackKey = targetOrKey;
    ws = workspaces.find((w) => w.id === targetOrKey);
    if (!ws && isUniqueWorkspaceName(targetOrKey, workspaces)) {
      ws = workspaces.find((w) => w.name === targetOrKey);
    }
  } else {
    ws = targetOrKey;
    fallbackKey = targetOrKey.name || targetOrKey.id || targetOrKey.path || '';
  }

  if (!ws) {
    return { label: fallbackKey, title: fallbackKey };
  }
  const name = (ws.name || '').trim() || fallbackKey;
  const fullPath = (ws.path || '').trim() || name;
  const sameNameGroup = workspaces.filter((w) => (w.name || '').trim() === name);
  if (sameNameGroup.length <= 1 || !ws.path) {
    return { label: name, title: fullPath };
  }
  const splitSegments = (p: string) => p.replace(/\\/g, '/').split('/').filter(Boolean);
  const mySegs = splitSegments(ws.path);
  const peerSegs = sameNameGroup
    .filter((w) => w !== ws && w.id !== ws?.id && w.path)
    .map((w) => splitSegments(w.path!));
  for (let depth = 2; depth <= mySegs.length; depth += 1) {
    const candidate = mySegs.slice(-depth).join('/');
    if (!peerSegs.some((segs) => segs.slice(-depth).join('/') === candidate)) {
      return { label: candidate, title: fullPath };
    }
  }
  return { label: fullPath, title: fullPath };
}

export function parseLocalAppearancePrefs(
  raw: string | null | undefined,
  legacyTheme?: string | null
): LocalAppearancePrefs {
  const fallbackColorMode: ColorModePreference =
    legacyTheme === 'light' ? 'light' : legacyTheme === 'dark' ? 'dark' : DEFAULT_LOCAL_APPEARANCE_PREFS.colorMode;
  const base: LocalAppearancePrefs = {
    ...DEFAULT_LOCAL_APPEARANCE_PREFS,
    colorMode: fallbackColorMode,
  };
  if (!raw) return base;
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown> | null;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return base;
    if (parsed.colorMode === 'system' || parsed.colorMode === 'light' || parsed.colorMode === 'dark') {
      base.colorMode = parsed.colorMode;
    }
    if (parsed.fontSize === 'compact' || parsed.fontSize === 'normal' || parsed.fontSize === 'large') {
      base.fontSize = parsed.fontSize;
    }
    if (parsed.contentWidth === 'standard' || parsed.contentWidth === 'wide') {
      base.contentWidth = parsed.contentWidth;
    }
    if (
      typeof parsed.workspaceTransitionStyle === 'string' &&
      WORKSPACE_TRANSITION_STYLE_SET.has(parsed.workspaceTransitionStyle)
    ) {
      base.workspaceTransitionStyle = parsed.workspaceTransitionStyle as WorkspaceTransitionStyle;
    }
    if (parsed.workspaceTransitionDurationMs !== undefined) {
      base.workspaceTransitionDurationMs = clampWorkspaceTransitionDurationMs(
        parsed.workspaceTransitionDurationMs
      );
    }
    return base;
  } catch {
    return base;
  }
}

export function readLocalAppearancePrefs(
  storage: Pick<Storage, 'getItem'> | null | undefined = typeof localStorage !== 'undefined' ? localStorage : null
): LocalAppearancePrefs {
  if (!storage) return { ...DEFAULT_LOCAL_APPEARANCE_PREFS };
  try {
    return parseLocalAppearancePrefs(
      storage.getItem(LOCAL_APPEARANCE_STORAGE_KEY),
      storage.getItem(LEGACY_THEME_STORAGE_KEY)
    );
  } catch {
    return { ...DEFAULT_LOCAL_APPEARANCE_PREFS };
  }
}

export function writeLocalAppearancePrefs(
  prefs: LocalAppearancePrefs,
  storage: Pick<Storage, 'setItem'> | null | undefined = typeof localStorage !== 'undefined' ? localStorage : null
): void {
  if (!storage) return;
  try {
    storage.setItem(LOCAL_APPEARANCE_STORAGE_KEY, JSON.stringify(prefs));
    if (prefs.colorMode === 'light' || prefs.colorMode === 'dark') {
      storage.setItem(LEGACY_THEME_STORAGE_KEY, prefs.colorMode);
    }
  } catch {
    // ignore storage failures in private mode
  }
}

export function parseCachedAppearanceState(raw: string | null | undefined): CachedAppearanceState | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as { config?: unknown; pendingSync?: unknown } | null;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    const configSource = parsed.config && typeof parsed.config === 'object' ? parsed.config : parsed;
    return {
      config: sanitizeAppearanceConfigFallback(configSource),
      pendingSync: parsed.pendingSync === true,
    };
  } catch {
    return null;
  }
}

export function readCachedAppearanceState(
  storage: Pick<Storage, 'getItem'> | null | undefined = typeof localStorage !== 'undefined' ? localStorage : null
): CachedAppearanceState {
  if (!storage) {
    return { config: cloneAppearanceConfig(DEFAULT_APPEARANCE_CONFIG), pendingSync: false };
  }
  try {
    const parsed = parseCachedAppearanceState(storage.getItem(SYNCED_APPEARANCE_STORAGE_KEY));
    return parsed ?? { config: cloneAppearanceConfig(DEFAULT_APPEARANCE_CONFIG), pendingSync: false };
  } catch {
    return { config: cloneAppearanceConfig(DEFAULT_APPEARANCE_CONFIG), pendingSync: false };
  }
}

export function writeCachedAppearanceConfig(
  config: AppearanceConfig,
  storage: Pick<Storage, 'setItem'> | null | undefined = typeof localStorage !== 'undefined' ? localStorage : null,
  options: { pendingSync?: boolean } = {}
): void {
  if (!storage) return;
  try {
    storage.setItem(
      SYNCED_APPEARANCE_STORAGE_KEY,
      JSON.stringify({
        schemaVersion: APPEARANCE_SCHEMA_VERSION,
        ...(options.pendingSync ? { pendingSync: true } : {}),
        config,
      })
    );
  } catch {
    // ignore storage quota errors
  }
}

export function readStoredDarkTheme(): boolean {
  const local = readLocalAppearancePrefs();
  return resolveEffectiveDark(local.colorMode);
}

const DARK_MANIFEST_HREF = '/manifest.webmanifest';
const LIGHT_MANIFEST_HREF = '/manifest-light.webmanifest';
const DEFAULT_OVERLAY_SCRIM_COLOR = '#020617';

let currentBaseThemeColor = '#0f172a';
let currentBaseThemeBackdrop = '#0f172a';
const activeThemeColorOverlays = new Map<symbol, { alpha: number; color: string }>();

function replaceMetaTag(name: string, content: string): void {
  const existing = Array.from(document.head.querySelectorAll(`meta[name="${name}"]`));
  if (existing.length === 1 && existing[0].getAttribute('content') === content) {
    return;
  }
  for (const el of existing) {
    el.remove();
  }
  const meta = document.createElement('meta');
  meta.name = name;
  meta.content = content;
  document.head.appendChild(meta);
}

export function resolveManifestHref(isDark: boolean): string {
  return isDark ? DARK_MANIFEST_HREF : LIGHT_MANIFEST_HREF;
}

function syncManifestLink(isDark: boolean): void {
  if (typeof document === 'undefined' || !document.head) return;
  const targetHref = resolveManifestHref(isDark);
  const existing = Array.from(document.head.querySelectorAll('link[rel="manifest"]'));
  if (existing.length === 1 && existing[0].getAttribute('href') === targetHref) {
    return;
  }
  for (const el of existing) {
    el.remove();
  }
  const link = document.createElement('link');
  link.rel = 'manifest';
  link.href = targetHref;
  document.head.appendChild(link);
}

type RgbaColor = [number, number, number, number];

let colorProbeCtx: CanvasRenderingContext2D | null | undefined;

function clampUnit(value: number): number {
  return Math.max(0, Math.min(1, value));
}

function parseAlphaToken(raw: string): number | null {
  const token = raw.trim();
  if (!token) return null;
  if (token.endsWith('%')) {
    const num = Number(token.slice(0, -1));
    if (!Number.isFinite(num)) return null;
    return clampUnit(num / 100);
  }
  const num = Number(token);
  if (!Number.isFinite(num)) return null;
  return clampUnit(num);
}

function parseRgbChannel(raw: string): number | null {
  const token = raw.trim();
  if (!token) return null;
  if (token.endsWith('%')) {
    const num = Number(token.slice(0, -1));
    if (!Number.isFinite(num)) return null;
    return Math.max(0, Math.min(255, (num / 100) * 255));
  }
  const num = Number(token);
  if (!Number.isFinite(num)) return null;
  return Math.max(0, Math.min(255, num));
}

function parseHueDegrees(raw: string): number | null {
  const match = /^([+-]?(?:\d+\.?\d*|\.\d+))(deg|rad|turn|grad)?$/i.exec(raw.trim());
  if (!match) return null;
  const num = Number(match[1]);
  if (!Number.isFinite(num)) return null;
  const unit = (match[2] || 'deg').toLowerCase();
  let deg = num;
  if (unit === 'rad') deg = (num * 180) / Math.PI;
  else if (unit === 'turn') deg = num * 360;
  else if (unit === 'grad') deg = num * 0.9;
  return ((deg % 360) + 360) % 360;
}

function parsePercentToken(raw: string): number | null {
  const token = raw.trim();
  if (!token.endsWith('%')) return null;
  const num = Number(token.slice(0, -1));
  if (!Number.isFinite(num)) return null;
  return clampUnit(num / 100);
}

function splitCssColorArgs(body: string): { channels: string[]; alpha: string | null } | null {
  const trimmed = body.trim();
  if (!trimmed) return null;
  if (trimmed.includes(',')) {
    if (trimmed.includes('/')) return null;
    const parts = trimmed.split(',').map((p) => p.trim()).filter(Boolean);
    if (parts.length !== 3 && parts.length !== 4) return null;
    return { channels: parts.slice(0, 3), alpha: parts[3] ?? null };
  }
  const slashParts = trimmed.split('/');
  if (slashParts.length > 2) return null;
  const channels = slashParts[0].trim().split(/\s+/).filter(Boolean);
  if (channels.length !== 3) return null;
  const alpha = slashParts.length === 2 ? slashParts[1].trim() : null;
  if (slashParts.length === 2 && !alpha) return null;
  return { channels, alpha };
}

function hslToRgbBytes(hDeg: number, s: number, l: number): [number, number, number] {
  const c = (1 - Math.abs(2 * l - 1)) * s;
  const x = c * (1 - Math.abs(((hDeg / 60) % 2) - 1));
  const m = l - c / 2;
  const [r, g, b] =
    hDeg < 60
      ? [c, x, 0]
      : hDeg < 120
        ? [x, c, 0]
        : hDeg < 180
          ? [0, c, x]
          : hDeg < 240
            ? [0, x, c]
            : hDeg < 300
              ? [x, 0, c]
              : [c, 0, x];
  return [(r + m) * 255, (g + m) * 255, (b + m) * 255];
}

function linearSrgbToByte(c: number): number {
  const clamped = clampUnit(c);
  const s = clamped <= 0.0031308 ? 12.92 * clamped : 1.055 * Math.pow(clamped, 1 / 2.4) - 0.055;
  return Math.max(0, Math.min(255, s * 255));
}

function oklabToRgbBytes(L: number, a: number, b: number): [number, number, number] {
  const l_ = L + 0.3963377774 * a + 0.2158037573 * b;
  const m_ = L - 0.1055613458 * a - 0.0638541728 * b;
  const s_ = L - 0.0894841775 * a - 1.291485548 * b;
  const l = l_ * l_ * l_;
  const m = m_ * m_ * m_;
  const s = s_ * s_ * s_;
  const r = +4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s;
  const g = -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s;
  const bl = -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s;
  return [linearSrgbToByte(r), linearSrgbToByte(g), linearSrgbToByte(bl)];
}

function parseSignedScale(raw: string, percentScale: number): number | null {
  const token = raw.trim();
  if (!token) return null;
  if (token.endsWith('%')) {
    const num = Number(token.slice(0, -1));
    return Number.isFinite(num) ? (num / 100) * percentScale : null;
  }
  const num = Number(token);
  return Number.isFinite(num) ? num : null;
}

function resolveColorViaBrowserCanvas(value: string): RgbaColor | null {
  if (typeof document === 'undefined' || typeof document.createElement !== 'function') return null;
  const cssObj = (globalThis as { CSS?: { supports?: (prop: string, val: string) => boolean } }).CSS;
  if (typeof cssObj?.supports !== 'function' || !cssObj.supports('color', value)) return null;
  if (colorProbeCtx === undefined) {
    try {
      const canvas = document.createElement('canvas');
      canvas.width = 1;
      canvas.height = 1;
      colorProbeCtx = canvas.getContext?.('2d', { willReadFrequently: true }) ?? null;
    } catch {
      colorProbeCtx = null;
    }
  }
  if (!colorProbeCtx) return null;
  try {
    colorProbeCtx.clearRect(0, 0, 1, 1);
    colorProbeCtx.fillStyle = value;
    colorProbeCtx.fillRect(0, 0, 1, 1);
    const data = colorProbeCtx.getImageData(0, 0, 1, 1).data;
    return [data[0], data[1], data[2], data[3] / 255];
  } catch {
    return null;
  }
}

function parseCssColorRgba(raw: string): RgbaColor | null {
  const value = raw.trim();
  if (!value) return null;

  const hexMatch = /^#([0-9a-f]{3}|[0-9a-f]{4}|[0-9a-f]{6}|[0-9a-f]{8})$/i.exec(value);
  if (hexMatch) {
    const hex = hexMatch[1];
    if (hex.length === 3 || hex.length === 4) {
      const r = Number.parseInt(hex[0] + hex[0], 16);
      const g = Number.parseInt(hex[1] + hex[1], 16);
      const b = Number.parseInt(hex[2] + hex[2], 16);
      const a = hex.length === 4 ? Number.parseInt(hex[3] + hex[3], 16) / 255 : 1;
      return [r, g, b, a];
    }
    const r = Number.parseInt(hex.slice(0, 2), 16);
    const g = Number.parseInt(hex.slice(2, 4), 16);
    const b = Number.parseInt(hex.slice(4, 6), 16);
    const a = hex.length === 8 ? Number.parseInt(hex.slice(6, 8), 16) / 255 : 1;
    return [r, g, b, a];
  }

  const funcMatch = /^(rgb|rgba|hsl|hsla|oklab|oklch)\(([^()]+)\)$/i.exec(value);
  if (funcMatch) {
    const fn = funcMatch[1].toLowerCase();
    const parsed = splitCssColorArgs(funcMatch[2]);
    if (parsed) {
      const alpha = parsed.alpha !== null ? parseAlphaToken(parsed.alpha) : 1;
      if (alpha === null) return null;

      if (fn === 'rgb' || fn === 'rgba') {
        const r = parseRgbChannel(parsed.channels[0]);
        const g = parseRgbChannel(parsed.channels[1]);
        const b = parseRgbChannel(parsed.channels[2]);
        if (r !== null && g !== null && b !== null) return [r, g, b, alpha];
      } else if (fn === 'hsl' || fn === 'hsla') {
        const h = parseHueDegrees(parsed.channels[0]);
        const s = parsePercentToken(parsed.channels[1]);
        const l = parsePercentToken(parsed.channels[2]);
        if (h !== null && s !== null && l !== null) {
          const [r, g, b] = hslToRgbBytes(h, s, l);
          return [r, g, b, alpha];
        }
      } else if (fn === 'oklab' || fn === 'oklch') {
        // Prefer native browser gamut-mapping when available (preserves exact rendered sRGB + alpha)
        const browserRgba = resolveColorViaBrowserCanvas(value);
        if (browserRgba) return browserRgba;
        const L = parseSignedScale(parsed.channels[0], 1);
        if (L !== null) {
          if (fn === 'oklab') {
            const a = parseSignedScale(parsed.channels[1], 0.4);
            const b = parseSignedScale(parsed.channels[2], 0.4);
            if (a !== null && b !== null) {
              const [r, g, bl] = oklabToRgbBytes(clampUnit(L), a, b);
              return [r, g, bl, alpha];
            }
          } else {
            const C = parseSignedScale(parsed.channels[1], 0.4);
            const H = parseHueDegrees(parsed.channels[2]);
            if (C !== null && H !== null) {
              const rad = (H * Math.PI) / 180;
              const [r, g, bl] = oklabToRgbBytes(clampUnit(L), Math.max(0, C) * Math.cos(rad), Math.max(0, C) * Math.sin(rad));
              return [r, g, bl, alpha];
            }
          }
        }
      }
    }
  }

  return resolveColorViaBrowserCanvas(value);
}

function formatHexRgb(r: number, g: number, b: number): string {
  const clampByte = (v: number) => Math.max(0, Math.min(255, Math.round(v)));
  return `#${clampByte(r).toString(16).padStart(2, '0')}${clampByte(g).toString(16).padStart(2, '0')}${clampByte(b).toString(16).padStart(2, '0')}`;
}

function formatRgbaOrHex(r: number, g: number, b: number, a: number): string {
  if (a >= 0.9995) {
    return formatHexRgb(r, g, b);
  }
  const clampByte = (v: number) => Math.max(0, Math.min(255, Math.round(v)));
  const alphaRounded = Math.round(clampUnit(a) * 1000) / 1000;
  return `rgba(${clampByte(r)}, ${clampByte(g)}, ${clampByte(b)}, ${alphaRounded})`;
}

function compositeSourceOver(fg: RgbaColor, bg: RgbaColor): RgbaColor {
  const outA = fg[3] + bg[3] * (1 - fg[3]);
  if (outA <= 0) return [0, 0, 0, 0];
  return [
    (fg[0] * fg[3] + bg[0] * bg[3] * (1 - fg[3])) / outA,
    (fg[1] * fg[3] + bg[1] * bg[3] * (1 - fg[3])) / outA,
    (fg[2] * fg[3] + bg[2] * bg[3] * (1 - fg[3])) / outA,
    outA,
  ];
}

/**
 * Alpha-blends a full-viewport backdrop scrim over the base status-bar color so standalone PWA
 * status bars darken smoothly in lockstep with centered modals, popovers, and lightboxes.
 * Supports HEX (3/4/6/8), RGB(A), HSL(A), OKLab/OKLCH, and browser-valid CSS colors while
 * preserving alpha semantics (optionally flattening translucent bases over `backdropColor`).
 */
export function blendHexWithOverlay(
  baseColor: string,
  overlayAlpha: number,
  overlayColor = DEFAULT_OVERLAY_SCRIM_COLOR,
  backdropColor?: string
): string {
  if (!Number.isFinite(overlayAlpha) || overlayAlpha <= 0) return baseColor;
  const alpha = Math.min(1, overlayAlpha);
  const parsedBase = parseCssColorRgba(baseColor);
  const parsedOverlay = parseCssColorRgba(overlayColor);
  if (!parsedBase || !parsedOverlay) return baseColor;

  let effectiveBase = parsedBase;
  if (effectiveBase[3] < 0.9995 && backdropColor) {
    const parsedBackdrop = parseCssColorRgba(backdropColor);
    if (parsedBackdrop) {
      effectiveBase = compositeSourceOver(effectiveBase, [
        parsedBackdrop[0],
        parsedBackdrop[1],
        parsedBackdrop[2],
        1,
      ]);
    }
  }

  const fg: RgbaColor = [parsedOverlay[0], parsedOverlay[1], parsedOverlay[2], parsedOverlay[3] * alpha];
  const blended = compositeSourceOver(fg, effectiveBase);
  return formatRgbaOrHex(blended[0], blended[1], blended[2], blended[3]);
}

export function getEffectiveThemeColor(baseColor = currentBaseThemeColor): string {
  let strongest: { alpha: number; color: string } | null = null;
  for (const entry of activeThemeColorOverlays.values()) {
    if (!strongest || entry.alpha >= strongest.alpha) {
      strongest = entry;
    }
  }
  if (!strongest) return baseColor;
  const backdrop = baseColor === currentBaseThemeColor ? currentBaseThemeBackdrop : undefined;
  return blendHexWithOverlay(baseColor, strongest.alpha, strongest.color, backdrop);
}

function syncThemeColorMeta(): void {
  if (typeof document === 'undefined' || !document.head) return;
  replaceMetaTag('theme-color', getEffectiveThemeColor());
}

/**
 * Temporarily dims `<meta name="theme-color">` while a full-viewport modal backdrop is visible.
 * Multiple concurrent overlays resolve to the strongest scrim and restore cleanly on dispose.
 */
export function acquireThemeColorOverlay(
  alpha: number,
  color = DEFAULT_OVERLAY_SCRIM_COLOR
): () => void {
  if (!Number.isFinite(alpha) || alpha <= 0) {
    return () => {};
  }
  const token = Symbol('agy-theme-color-overlay');
  activeThemeColorOverlays.set(token, { alpha: Math.min(1, alpha), color });
  syncThemeColorMeta();
  return () => {
    if (!activeThemeColorOverlays.delete(token)) return;
    syncThemeColorMeta();
  };
}

function syncHeadStyleElement(id: string, cssText: string): void {
  const existing = document.getElementById(id) as HTMLStyleElement | null;
  if (!cssText.trim()) {
    existing?.remove();
    return;
  }
  const el = existing ?? document.createElement('style');
  el.id = id;
  if (el.textContent !== cssText) {
    el.textContent = cssText;
  }
  if (!el.parentNode) {
    document.head.appendChild(el);
  }
}

/**
 * Compiles validated CustomThemeTokens into scoped CSS variable rules.
 * Selectors intentionally carry higher specificity than preset (`html.dark[data-theme-preset="..."]`)
 * and accent (`html.dark[data-accent="..."]`) rules so custom tokens always win over built-in personas.
 */
export function buildCustomTokensCss(tokens: CustomThemeTokens): string {
  const blocks: string[] = [];
  const rootSelector = 'html[data-theme-preset][data-accent]';
  const lightSelector = 'html:not(.dark)[data-theme-preset][data-accent]';
  const darkSelector = 'html.dark[data-theme-preset][data-accent]';

  const rootDecls: string[] = [];
  if (tokens.radius) {
    rootDecls.push(
      `--radius-2xl: ${tokens.radius};`,
      `--radius-xl: ${tokens.radius};`,
      `--radius-lg: ${tokens.radius};`,
      `--agy-radius: ${tokens.radius};`
    );
  }
  if (tokens.fontSans) {
    rootDecls.push(`--font-sans: ${tokens.fontSans};`, `--agy-font-sans: ${tokens.fontSans};`);
  }
  if (tokens.fontMono) {
    rootDecls.push(`--font-mono: ${tokens.fontMono};`, `--agy-font-mono: ${tokens.fontMono};`);
  }
  if (rootDecls.length > 0) {
    blocks.push(`${rootSelector} {\n  ${rootDecls.join('\n  ')}\n}`);
  }

  const buildColorDecls = (map: NonNullable<CustomThemeTokens['light']>, isDarkMode: boolean): string[] => {
    const decls: string[] = [];
    if (map.bg) {
      decls.push(isDarkMode ? `--color-slate-950: ${map.bg};` : `--color-slate-50: ${map.bg};`);
      decls.push(`--agy-bg: ${map.bg};`);
    }
    if (map.surface) {
      decls.push(isDarkMode ? `--color-slate-900: ${map.surface};` : `--agy-surface: ${map.surface};`);
      if (isDarkMode) decls.push(`--agy-surface: ${map.surface};`);
    }
    if (map.surfaceAlt) {
      decls.push(isDarkMode ? `--color-slate-800: ${map.surfaceAlt};` : `--color-slate-100: ${map.surfaceAlt};`);
      decls.push(`--agy-surface-alt: ${map.surfaceAlt};`);
    }
    if (map.border) {
      decls.push(isDarkMode ? `--color-slate-700: ${map.border};` : `--color-slate-200: ${map.border};`);
      if (!isDarkMode) {
        decls.push(`--color-slate-300: ${map.border};`);
      } else if (!map.surfaceAlt) {
        decls.push(`--color-slate-800: ${map.border};`);
      }
      decls.push(`--agy-border: ${map.border};`);
    }
    if (map.text) {
      decls.push(isDarkMode ? `--color-slate-100: ${map.text};` : `--color-slate-900: ${map.text};`);
      decls.push(`--agy-text: ${map.text};`);
    }
    if (map.textMuted) {
      decls.push(isDarkMode ? `--color-slate-400: ${map.textMuted};` : `--color-slate-500: ${map.textMuted};`);
      decls.push(`--agy-text-muted: ${map.textMuted};`);
    }
    if (map.accent) {
      decls.push(
        `--color-indigo-400: ${map.accent};`,
        `--color-indigo-500: ${map.accent};`,
        `--color-indigo-600: ${map.accent};`,
        `--color-indigo-700: ${map.accent};`,
        `--agy-accent: ${map.accent};`,
        `--agy-accent-glow: color-mix(in srgb, ${map.accent} 36%, transparent);`
      );
    }
    if (map.userBubbleBg) {
      decls.push(`--agy-user-bubble-bg: ${map.userBubbleBg};`);
    }
    if (map.userBubbleBorder) {
      decls.push(`--agy-user-bubble-border: ${map.userBubbleBorder};`);
    }
    return decls;
  };

  if (tokens.light && Object.keys(tokens.light).length > 0) {
    const decls = buildColorDecls(tokens.light, false);
    if (decls.length > 0) {
      blocks.push(`${lightSelector} {\n  ${decls.join('\n  ')}\n}`);
    }
    if (tokens.light.bg) {
      blocks.push(`${lightSelector} .agy-app-shell { background-color: ${tokens.light.bg}; }`);
    }
    if (tokens.light.surface) {
      blocks.push(
        `${lightSelector} .agy-topbar, ${lightSelector} .agy-composer, ${lightSelector} .agy-sidebar, ${lightSelector} .agy-workspace-panel { background-color: ${tokens.light.surface}; }`
      );
    }
  }
  if (tokens.dark && Object.keys(tokens.dark).length > 0) {
    const decls = buildColorDecls(tokens.dark, true);
    if (decls.length > 0) {
      blocks.push(`${darkSelector} {\n  ${decls.join('\n  ')}\n}`);
    }
    if (tokens.dark.bg) {
      blocks.push(`${darkSelector} .agy-app-shell { background-color: ${tokens.dark.bg}; }`);
    }
    if (tokens.dark.surface) {
      blocks.push(
        `${darkSelector} .agy-topbar, ${darkSelector} .agy-composer, ${darkSelector} .agy-sidebar, ${darkSelector} .agy-workspace-panel { background-color: ${tokens.dark.surface}; }`
      );
    }
  }

  return blocks.join('\n\n');
}

export interface ApplyAppearanceInput {
  config: AppearanceConfig;
  local: LocalAppearancePrefs;
  isDark: boolean;
  activeWorkspaceName?: string | null;
  activeWorkspace?: WorkspaceAccentTarget | null;
  workspaces?: readonly WorkspaceAccentTarget[] | null;
  safeMode?: boolean;
  previewCustomCss?: string | null;
}

/**
 * Synchronizes document root attributes, meta theme-color, validated token overrides, and custom CSS.
 */
export function applyAppearanceToDocument(input: ApplyAppearanceInput): void {
  if (typeof document === 'undefined') return;
  const {
    config,
    local,
    isDark,
    activeWorkspaceName,
    activeWorkspace,
    workspaces,
    safeMode = false,
    previewCustomCss,
  } = input;
  const root = document.documentElement;
  const effectiveAccent = resolveEffectiveAccent(
    config,
    activeWorkspace ?? activeWorkspaceName,
    workspaces
  );
  const presetMeta = PRESET_MAP.get(config.preset) ?? THEME_PRESETS[0];

  root.classList.toggle('dark', isDark);
  root.dataset.themePreset = config.preset;
  root.dataset.accent = effectiveAccent;
  root.dataset.colorMode = isDark ? 'dark' : 'light';
  root.dataset.fontSize = local.fontSize;
  root.dataset.contentWidth = local.contentWidth;
  root.dataset.chatLayout = config.chatLayout;
  root.dataset.ambientGlow = config.ambientGlow ? '1' : '0';
  const wsDurationMs = clampWorkspaceTransitionDurationMs(local.workspaceTransitionDurationMs);
  root.dataset.wsTransition = local.workspaceTransitionStyle;
  root.style.setProperty('--agy-ws-duration', `${wsDurationMs}ms`);

  const cleanWs = ((activeWorkspace?.name ?? activeWorkspaceName) || '').trim().slice(0, 80);
  if (cleanWs) {
    root.dataset.workspace = cleanWs;
  } else {
    delete root.dataset.workspace;
  }
  const cleanWsId = (activeWorkspace?.id || '').trim().slice(0, 80);
  if (cleanWsId) {
    root.dataset.workspaceId = cleanWsId;
  } else {
    delete root.dataset.workspaceId;
  }

  const metaBackdrop = isDark
    ? (config.customTokens.dark?.bg || presetMeta.darkMetaColor)
    : (config.customTokens.light?.bg || presetMeta.lightMetaColor);
  const metaColor = isDark
    ? (config.customTokens.dark?.surface || presetMeta.darkMetaColor)
    : (config.customTokens.light?.surface || presetMeta.lightMetaColor);
  currentBaseThemeBackdrop = metaBackdrop;
  currentBaseThemeColor = metaColor;
  syncThemeColorMeta();
  syncManifestLink(isDark);
  replaceMetaTag('color-scheme', isDark ? 'dark' : 'light');
  replaceMetaTag('apple-mobile-web-app-status-bar-style', isDark ? 'black-translucent' : 'default');

  if (safeMode) {
    syncHeadStyleElement(CUSTOM_TOKENS_STYLE_ID, '');
    syncHeadStyleElement(CUSTOM_CSS_STYLE_ID, '');
    return;
  }

  syncHeadStyleElement(CUSTOM_TOKENS_STYLE_ID, buildCustomTokensCss(config.customTokens));

  const candidateCss =
    previewCustomCss !== undefined && previewCustomCss !== null
      ? previewCustomCss
      : config.customCssEnabled
        ? config.customCss
        : '';
  if (candidateCss.trim()) {
    const check = validateCustomCssSecurity(candidateCss);
    syncHeadStyleElement(CUSTOM_CSS_STYLE_ID, check.ok ? check.normalizedCss : '');
  } else {
    syncHeadStyleElement(CUSTOM_CSS_STYLE_ID, '');
  }
}

export function applyDocumentTheme(dark: boolean, persist = false): void {
  const local = readLocalAppearancePrefs();
  const nextLocal: LocalAppearancePrefs = {
    ...local,
    colorMode: dark ? 'dark' : 'light',
  };
  const synced = readCachedAppearanceState();
  applyAppearanceToDocument({
    config: synced.config,
    local: nextLocal,
    isDark: dark,
    safeMode: isSafeThemeMode(),
  });
  if (persist) {
    writeLocalAppearancePrefs(nextLocal);
  }
}

export function bootstrapDocumentAppearance(): void {
  if (typeof document === 'undefined') return;
  const local = readLocalAppearancePrefs();
  const synced = readCachedAppearanceState();
  const isDark = resolveEffectiveDark(local.colorMode);
  applyAppearanceToDocument({
    config: synced.config,
    local,
    isDark,
    safeMode: isSafeThemeMode(),
  });
}

export function getMermaidPaletteForDocument(): {
  key: string;
  dark: boolean;
  primaryColor: string;
  lineColor: string;
  background: string;
} {
  if (typeof document === 'undefined') {
    return {
      key: 'classic:indigo:dark',
      dark: true,
      primaryColor: '#6366f1',
      lineColor: '#94a3b8',
      background: '#0f172a',
    };
  }
  const root = document.documentElement;
  const dark = root.classList.contains('dark');
  const preset = (root.dataset.themePreset as ThemePresetId) || 'classic';
  const accent = (root.dataset.accent as ThemeAccentId) || 'indigo';
  const presetMeta = PRESET_MAP.get(preset) ?? THEME_PRESETS[0];
  const accentMeta = ACCENT_MAP.get(accent) ?? THEME_ACCENTS[0];
  return {
    key: `${preset}:${accent}:${dark ? 'dark' : 'light'}`,
    dark,
    primaryColor: dark ? accentMeta.darkPrimary : accentMeta.lightPrimary,
    lineColor: dark ? '#94a3b8' : '#475569',
    background: dark ? presetMeta.darkMetaColor : presetMeta.lightMetaColor,
  };
}

let activeViewTransitionSeq = 0;

interface ViewTransitionLike {
  ready: Promise<void>;
  finished?: Promise<void>;
  skipTransition?: () => void;
}

let activeWorkspaceTransition: ViewTransitionLike | null = null;
let activeWorkspaceTransitionClear: (() => void) | null = null;
let activeWorkspaceTransitionSeq = 0;
const activeChatOverlayTokens = new Set<symbol>();

/**
 * Cancels any in-flight workspace/session View Transition snapshot animation while preserving
 * already-committed (or pending) DOM state. Used when a mobile sidebar or modal/drawer/popover
 * opens mid-transition so top-layer chat snapshots never paint over the newly opened overlay.
 */
export function cancelActiveWorkspaceTransition(): void {
  const tr = activeWorkspaceTransition;
  const clear = activeWorkspaceTransitionClear;
  activeWorkspaceTransition = null;
  activeWorkspaceTransitionClear = null;
  activeWorkspaceTransitionSeq = 0;
  try {
    tr?.skipTransition?.();
  } catch {
    // ignore already-finished transition
  }
  clear?.();
}

/**
 * Registers an active floating overlay (modal, drawer, popover, dropdown, or mobile sidebar)
 * that visually overlaps `.agy-chat-stage`. Immediately dismisses any in-flight chat snapshot
 * and suppresses new chat View Transitions until the returned disposer is called.
 */
export function acquireChatOverlayLock(): () => void {
  const token = Symbol('agy-chat-overlay');
  activeChatOverlayTokens.add(token);
  cancelActiveWorkspaceTransition();
  return () => {
    activeChatOverlayTokens.delete(token);
  };
}

export function hasActiveChatOverlay(): boolean {
  return activeChatOverlayTokens.size > 0;
}

export function getActiveChatOverlayCount(): number {
  return activeChatOverlayTokens.size;
}

function readCurrentWsDurationMs(root: HTMLElement | null): number {
  const rawDur = root?.style.getPropertyValue('--agy-ws-duration') || '';
  const parsed = Number.parseFloat(rawDur);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : DEFAULT_WORKSPACE_TRANSITION_MS;
}

function attachMotionDoneListener(el: HTMLElement | SVGElement): void {
  if (typeof el.addEventListener !== 'function') return;
  const onEnd = (e: Event) => {
    if (e.target !== el) return;
    el.dataset.motionDone = '1';
    el.removeEventListener('animationend', onEnd);
    el.removeEventListener('animationcancel', onEnd);
  };
  el.addEventListener('animationend', onEnd);
  el.addEventListener('animationcancel', onEnd);
}

/**
 * Locks a `.agy-chrome-in` element's entrance style and duration once on initial DOM mount,
 * and retires the animation on `animationend`/`animationcancel`. Because neither `animation-name`
 * nor `animation-duration` is ever rewritten by later global preset/duration/wsMorph toggles,
 * already-visible labels never rewind or replay when switching presets (e.g. `zoom` -> `fade`).
 */
export function lockChromeEnterPace(el: (HTMLElement | SVGElement) | null): void {
  if (!el || el.dataset.chromePace) return;
  const root = typeof document !== 'undefined' ? document.documentElement : null;
  const wsStyle = root?.dataset.wsTransition;
  if (wsStyle === 'none') {
    el.dataset.chromePace = 'none';
    el.dataset.motionAnim = 'none';
    return;
  }
  const isSwitch = root?.dataset.wsMorph === '1';
  el.dataset.chromePace = isSwitch ? 'switch' : 'quick';
  el.dataset.motionAnim = wsStyle === 'fade' ? 'fade' : 'slide';
  if (isSwitch) {
    el.style.setProperty('--agy-chrome-dur', `${Math.round(readCurrentWsDurationMs(root) * 0.9)}ms`);
  }
  attachMotionDoneListener(el);
}

export function lockControlEnterPace(el: (HTMLElement | SVGElement) | null): void {
  if (!el || el.dataset.motionAnim) return;
  const root = typeof document !== 'undefined' ? document.documentElement : null;
  const wsStyle = root?.dataset.wsTransition;
  el.dataset.motionAnim = wsStyle === 'none' ? 'none' : wsStyle === 'fade' ? 'fade' : 'slide';
  if (wsStyle !== 'none') attachMotionDoneListener(el);
}

export function lockItemEnterPace(el: (HTMLElement | SVGElement) | null): void {
  if (!el || el.dataset.motionAnim) return;
  const root = typeof document !== 'undefined' ? document.documentElement : null;
  const wsStyle = root?.dataset.wsTransition;
  if (wsStyle === 'none') {
    el.dataset.motionAnim = 'none';
    return;
  }
  el.dataset.motionAnim = wsStyle === 'fade' ? 'fade' : 'slide';
  el.style.setProperty('--agy-item-dur', `${Math.round(readCurrentWsDurationMs(root) * 0.85)}ms`);
  attachMotionDoneListener(el);
}

export function lockIconPopPace(el: (HTMLElement | SVGElement) | null): void {
  if (!el || el.dataset.motionAnim) return;
  const root = typeof document !== 'undefined' ? document.documentElement : null;
  const wsStyle = root?.dataset.wsTransition;
  if (wsStyle === 'none' || wsStyle === 'fade') {
    el.dataset.motionAnim = 'none';
    return;
  }
  const clamped = Math.max(240, Math.min(900, Math.round(readCurrentWsDurationMs(root) * 0.65)));
  el.dataset.motionAnim = 'pop';
  el.style.setProperty('--agy-icon-dur', `${clamped}ms`);
  attachMotionDoneListener(el);
}

/**
 * Runs a theme mutation inside the browser View Transitions API with a circular ripple
 * expanding from the clicked coordinates (gracefully falls back to immediate apply).
 */
export function runWithThemeTransition(
  applyMutation: () => void,
  origin?: { x: number; y: number } | null,
  enabled = true,
  durationMs = 380,
  onFinished?: () => void
): void {
  if (typeof document === 'undefined' || typeof window === 'undefined' || !enabled) {
    applyMutation();
    return;
  }
  const prefersReduced = Boolean(window.matchMedia?.('(prefers-reduced-motion: reduce)').matches);
  const startViewTransition = (
    document as Document & {
      startViewTransition?: (cb: () => void) => ViewTransitionLike;
    }
  ).startViewTransition;

  if (prefersReduced || typeof startViewTransition !== 'function') {
    if (!prefersReduced) {
      const morphSeq = ++activeViewTransitionSeq;
      document.documentElement.dataset.wsMorph = '1';
      window.setTimeout(() => {
        if (activeViewTransitionSeq === morphSeq) {
          delete document.documentElement.dataset.wsMorph;
        }
      }, durationMs + 80);
    }
    applyMutation();
    return;
  }

  const x = origin?.x ?? window.innerWidth / 2;
  const y = origin?.y ?? window.innerHeight / 2;
  const endRadius = Math.hypot(
    Math.max(x, window.innerWidth - x),
    Math.max(y, window.innerHeight - y)
  );

  let invoked = false;
  const runOnce = () => {
    if (invoked) return;
    invoked = true;
    applyMutation();
  };

  // Clear any in-flight workspace/session transition overlays & wsMorph before taking over root VT
  const prevWsClear = activeWorkspaceTransitionClear;
  activeWorkspaceTransition = null;
  activeWorkspaceTransitionClear = null;
  activeWorkspaceTransitionSeq = 0;
  prevWsClear?.();

  const seq = ++activeViewTransitionSeq;
  delete document.documentElement.dataset.wsMorph;
  document.documentElement.dataset.vtKind = 'ripple';
  delete document.documentElement.dataset.vtStyle;
  let finishedCalled = false;
  const clearVtKind = () => {
    if (!finishedCalled) {
      finishedCalled = true;
      onFinished?.();
    }
    if (activeViewTransitionSeq === seq) {
      delete document.documentElement.dataset.vtKind;
      delete document.documentElement.dataset.vtStyle;
      delete document.documentElement.dataset.wsMorph;
    }
  };

  try {
    const transition = startViewTransition.call(document, runOnce);
    void transition.ready
      .then(() => {
        document.documentElement.animate(
          {
            clipPath: [`circle(0px at ${x}px ${y}px)`, `circle(${Math.ceil(endRadius)}px at ${x}px ${y}px)`],
          },
          {
            duration: durationMs,
            easing: 'cubic-bezier(0.22, 1, 0.36, 1)',
            pseudoElement: '::view-transition-new(root)',
          }
        );
      })
      .catch(() => {
        runOnce();
        clearVtKind();
      });
    if (transition.finished) {
      void transition.finished.then(clearVtKind, clearVtKind);
    } else {
      window.setTimeout(clearVtKind, durationMs + 60);
    }
  } catch {
    runOnce();
    clearVtKind();
  }
}

/**
 * Runs a workspace or session switch mutation inside View Transitions using one of the 6 presets:
 * `zoom` | `slide` | `curtain` | `ripple` | `fade` | `none`, scaled to `durationMs` (150-2000ms).
 * Always executes `applyMutation` synchronously on `none`, fallback browsers, or `prefers-reduced-motion`.
 */
export function runWithWorkspaceTransition(
  applyMutation: () => boolean | void,
  options: {
    style: WorkspaceTransitionStyle;
    durationMs?: number;
    direction?: WorkspaceTransitionDirection;
    origin?: { x: number; y: number } | null;
    enabled?: boolean;
    onFinished?: () => void;
  }
): void {
  const {
    style,
    durationMs = DEFAULT_WORKSPACE_TRANSITION_MS,
    direction = 'forward',
    origin,
    enabled = true,
    onFinished,
  } = options;
  const safeDuration = clampWorkspaceTransitionDurationMs(durationMs);

  if (
    style === 'none' ||
    !enabled ||
    hasActiveChatOverlay() ||
    typeof document === 'undefined' ||
    typeof window === 'undefined'
  ) {
    applyMutation();
    return;
  }

  document.documentElement.style.setProperty('--agy-ws-duration', `${safeDuration}ms`);

  const prefersReduced = Boolean(window.matchMedia?.('(prefers-reduced-motion: reduce)').matches);
  const startViewTransition = (
    document as Document & {
      startViewTransition?: (cb: () => void) => ViewTransitionLike;
    }
  ).startViewTransition;

  if (prefersReduced || typeof startViewTransition !== 'function') {
    if (!prefersReduced) {
      const morphSeq = ++activeViewTransitionSeq;
      document.documentElement.dataset.wsMorph = '1';
      window.setTimeout(() => {
        if (activeViewTransitionSeq === morphSeq) {
          delete document.documentElement.dataset.wsMorph;
        }
      }, safeDuration + 80);
    }
    applyMutation();
    return;
  }

  const seq = ++activeViewTransitionSeq;
  const isRipple = style === 'ripple';
  const vtStyle =
    style === 'slide' ? (direction === 'backward' ? 'slide-backward' : 'slide-forward') : style;
  const x = origin?.x ?? window.innerWidth / 2;
  const y = origin?.y ?? window.innerHeight / 2;
  const endRadius = Math.hypot(
    Math.max(x, window.innerWidth - x),
    Math.max(y, window.innerHeight - y)
  );
  if (isRipple) {
    const stageEl = document.querySelector('.agy-chat-stage');
    const rect = stageEl?.getBoundingClientRect();
    const localX = rect ? x - rect.left : x;
    const localY = rect ? y - rect.top : y;
    document.documentElement.style.setProperty('--agy-ripple-x', `${localX}px`);
    document.documentElement.style.setProperty('--agy-ripple-y', `${localY}px`);
    document.documentElement.style.setProperty('--agy-ripple-end', `${Math.ceil(endRadius) + 2}px`);
  }
  document.documentElement.dataset.vtKind = isRipple ? 'workspace-ripple' : 'workspace';
  document.documentElement.dataset.wsMorph = '1';
  if (isRipple) {
    delete document.documentElement.dataset.vtStyle;
  } else {
    document.documentElement.dataset.vtStyle = vtStyle;
  }

  let finishedCalled = false;
  const clearVtState = () => {
    if (!finishedCalled) {
      finishedCalled = true;
      onFinished?.();
    }
    if (activeWorkspaceTransitionSeq === seq) {
      activeWorkspaceTransition = null;
      activeWorkspaceTransitionClear = null;
      activeWorkspaceTransitionSeq = 0;
    }
    if (activeViewTransitionSeq === seq) {
      delete document.documentElement.dataset.vtKind;
      delete document.documentElement.dataset.vtStyle;
      delete document.documentElement.dataset.wsMorph;
    }
  };

  let invoked = false;
  let aborted = false;
  let transition: ViewTransitionLike | null = null;
  const runOnce = () => {
    if (invoked) return;
    invoked = true;
    if (applyMutation() === false) {
      aborted = true;
      transition?.skipTransition?.();
      clearVtState();
    }
  };

  try {
    transition = startViewTransition.call(document, runOnce);
    if (aborted) {
      transition?.skipTransition?.();
      clearVtState();
      return;
    }
    activeWorkspaceTransition = transition;
    activeWorkspaceTransitionClear = clearVtState;
    activeWorkspaceTransitionSeq = seq;
    void transition.ready.catch(() => {
      runOnce();
      clearVtState();
    });
    if (transition.finished) {
      void transition.finished.then(clearVtState, clearVtState);
    } else {
      window.setTimeout(clearVtState, safeDuration + 120);
    }
  } catch {
    runOnce();
    clearVtState();
  }
}

// --- JSON Theme Pack export / import ---

export function serializeAppearanceThemePack(config: AppearanceConfig, name = 'AGY Custom Theme'): string {
  return JSON.stringify(
    {
      schemaVersion: APPEARANCE_SCHEMA_VERSION,
      name,
      exportedAt: new Date().toISOString(),
      config: cloneAppearanceConfig(config),
    },
    null,
    2
  );
}

export type ThemePackParseResult =
  | { ok: true; config: AppearanceConfig; name?: string }
  | { ok: false; error: string };

export function parseAppearanceThemePack(rawJson: string): ThemePackParseResult {
  const trimmed = rawJson.trim();
  if (!trimmed) {
    return { ok: false, error: '请先粘贴或选择主题包 JSON 文件' };
  }
  const rawBytes = new TextEncoder().encode(trimmed).length;
  if (rawBytes > MAX_APPEARANCE_IMPORT_RAW_BYTES) {
    return {
      ok: false,
      error: `主题包文件超过 ${Math.round(MAX_APPEARANCE_IMPORT_RAW_BYTES / 1024)} KB 解析上限`,
    };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return { ok: false, error: 'JSON 格式解析失败，请检查括号与引号是否完整' };
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { ok: false, error: '主题包 JSON 根节点必须为对象' };
  }
  const obj = parsed as Record<string, unknown>;
  const target = obj.config && typeof obj.config === 'object' && !Array.isArray(obj.config) ? obj.config : obj;
  const validated = validateAppearanceConfigInput(target);
  if (!validated.ok) {
    return { ok: false, error: validated.error };
  }
  const name = typeof obj.name === 'string' && obj.name.trim() ? obj.name.trim().slice(0, 60) : undefined;
  return { ok: true, config: validated.config, name };
}

// --- Single-writer Appearance Sync Coordinator (same rigor as SnippetsSyncCoordinator) ---

export type AppearanceWriteKind = 'save' | 'migrate';

export interface AppearanceRefreshToken {
  readReqId: number;
  writeEpoch: number;
}

export interface AppearanceSaveToken {
  writeEpoch: number;
  kind: AppearanceWriteKind;
}

export type AppearanceSaveResult = { ok: boolean; localOnly?: boolean; error?: string };

export type AppearanceConfigUpdater = (base: AppearanceConfig) => AppearanceConfig;
export type AppearanceSaveInput = AppearanceConfig | AppearanceConfigUpdater;

export function resolveAppearanceSaveInput(
  input: AppearanceSaveInput,
  base: AppearanceConfig
): AppearanceConfig {
  return typeof input === 'function' ? input(cloneAppearanceConfig(base)) : cloneAppearanceConfig(input);
}

export interface PendingCssPreviewState {
  id: number;
  config: AppearanceConfig;
  successLabel: string;
  remainingSec: number;
  deadlineMs: number;
  restoreSafeMode: boolean;
  replaceAll: boolean;
}

/**
 * Pure transition for starting/refining a 10-second Custom CSS preview:
 * - Refuses overlapping previews while an explicit confirm PUT is in flight (R47-02)
 * - Preserves `replaceAll: true` when refining CSS during an unconfirmed Theme Pack preview (R47-01)
 */
export function createNextCssPreviewState(params: {
  id: number;
  current: PendingCssPreviewState | null;
  confirming: boolean;
  safeThemeMode: boolean;
  nextConfig: AppearanceConfig;
  successLabel: string;
  replaceAll?: boolean;
  nowMs?: number;
}): PendingCssPreviewState | null {
  if (params.confirming) return null;
  const nowMs = params.nowMs ?? Date.now();
  return {
    id: params.id,
    config: cloneAppearanceConfig(params.nextConfig),
    successLabel: params.successLabel,
    remainingSec: 10,
    deadlineMs: nowMs + 10_000,
    restoreSafeMode: params.safeThemeMode || Boolean(params.current?.restoreSafeMode),
    replaceAll: Boolean(params.replaceAll || params.current?.replaceAll),
  };
}

export function buildCssPreviewConfirmSaveInput(
  preview: Pick<PendingCssPreviewState, 'config' | 'replaceAll'>
): AppearanceSaveInput {
  if (preview.replaceAll) {
    return cloneAppearanceConfig(preview.config);
  }
  const { customCss, customCssEnabled } = preview.config;
  return (base) => ({
    ...base,
    customCss,
    customCssEnabled,
  });
}

export interface AppearanceSaveOptions {
  /**
   * When true (default), immediately commits to React state and localStorage before the PUT resolves.
   * Set to false for guarded confirmation flows (e.g. Custom CSS 10s preview confirm) and best-effort
   * background migrations so a failed PUT never leaks unconfirmed state or marks local cache `pendingSync: true`.
   */
  optimistic?: boolean;
  /**
   * When true (default), a 404 PUT on an older server falls back to localStorage with `pendingSync: true`.
   * Set to false for background key-name migrations so a 404 never stages a full-config local overwrite (P2-01).
   */
  allowLocalFallback?: boolean;
}

interface QueuedAppearanceSave {
  input: AppearanceSaveInput;
  optimistic: boolean;
  allowLocalFallback: boolean;
  resolvers: Array<(res: AppearanceSaveResult) => void>;
}

export class AppearanceSyncCoordinator {
  private writeEpoch = 0;
  private activeWrite: AppearanceSaveToken | null = null;
  private readReqId = 0;
  private queue: QueuedAppearanceSave[] = [];

  isWriteInFlight(): boolean {
    return this.activeWrite !== null || this.queue.length > 0;
  }

  hasQueuedSave(): boolean {
    return this.queue.length > 0;
  }

  beginRefresh(): AppearanceRefreshToken | null {
    if (this.activeWrite !== null || this.queue.length > 0) return null;
    this.readReqId += 1;
    return { readReqId: this.readReqId, writeEpoch: this.writeEpoch };
  }

  canCommitRefresh(token: AppearanceRefreshToken): boolean {
    return (
      this.activeWrite === null &&
      this.queue.length === 0 &&
      this.writeEpoch === token.writeEpoch &&
      this.readReqId === token.readReqId
    );
  }

  beginSave(kind: AppearanceWriteKind = 'save'): AppearanceSaveToken | null {
    if (this.activeWrite !== null) return null;
    this.writeEpoch += 1;
    const token: AppearanceSaveToken = { writeEpoch: this.writeEpoch, kind };
    this.activeWrite = token;
    return token;
  }

  enqueueSave(
    input: AppearanceSaveInput,
    optimistic = true,
    allowLocalFallback = true
  ): Promise<AppearanceSaveResult> {
    this.writeEpoch += 1;
    const storedInput: AppearanceSaveInput =
      typeof input === 'function' ? input : cloneAppearanceConfig(input);
    const tail = this.queue[this.queue.length - 1];
    // Only coalesce consecutive optimistic writes at the tail of the FIFO queue.
    // Whenever a non-optimistic save (e.g. CSS confirm or safe-mode disable) sits before or after
    // optimistic edits, keep separate FIFO entries so neither edit is dropped or cancelled.
    if (tail && tail.optimistic && optimistic && tail.allowLocalFallback === allowLocalFallback) {
      const prevInput = tail.input;
      tail.input =
        typeof storedInput === 'function'
          ? (base) => storedInput(resolveAppearanceSaveInput(prevInput, base))
          : storedInput;
      return new Promise<AppearanceSaveResult>((resolve) => {
        tail.resolvers.push(resolve);
      });
    }
    return new Promise<AppearanceSaveResult>((resolve) => {
      this.queue.push({ input: storedInput, optimistic, allowLocalFallback, resolvers: [resolve] });
    });
  }

  shiftQueuedSave(): QueuedAppearanceSave | null {
    return this.queue.shift() ?? null;
  }

  drainAllQueuedSaves(): QueuedAppearanceSave[] {
    if (this.queue.length === 0) return [];
    const items = this.queue;
    this.queue = [];
    return items;
  }

  canCommitSave(token: AppearanceSaveToken): boolean {
    return this.activeWrite !== null && this.activeWrite.writeEpoch === token.writeEpoch;
  }

  finishSave(token?: AppearanceSaveToken): void {
    if (!this.activeWrite) return;
    if (!token || this.activeWrite.writeEpoch === token.writeEpoch) {
      this.activeWrite = null;
    }
  }
}

function isSameColorTokenMap(a?: CustomThemeColorTokens, b?: CustomThemeColorTokens): boolean {
  for (const key of CUSTOM_COLOR_TOKEN_KEYS) {
    if ((a?.[key] || '') !== (b?.[key] || '')) return false;
  }
  return true;
}

function isSameAppearanceConfig(a: AppearanceConfig, b: AppearanceConfig): boolean {
  if (
    a.preset !== b.preset ||
    a.accent !== b.accent ||
    a.chatLayout !== b.chatLayout ||
    a.ambientGlow !== b.ambientGlow ||
    a.viewTransition !== b.viewTransition ||
    a.customCss !== b.customCss ||
    a.customCssEnabled !== b.customCssEnabled
  ) {
    return false;
  }
  const aWsKeys = Object.keys(a.workspaceAccents);
  const bWsKeys = Object.keys(b.workspaceAccents);
  if (aWsKeys.length !== bWsKeys.length) return false;
  for (const key of aWsKeys) {
    if (a.workspaceAccents[key] !== b.workspaceAccents[key]) return false;
  }
  if (
    (a.customTokens.radius || '') !== (b.customTokens.radius || '') ||
    (a.customTokens.fontSans || '') !== (b.customTokens.fontSans || '') ||
    (a.customTokens.fontMono || '') !== (b.customTokens.fontMono || '')
  ) {
    return false;
  }
  return (
    isSameColorTokenMap(a.customTokens.light, b.customTokens.light) &&
    isSameColorTokenMap(a.customTokens.dark, b.customTokens.dark)
  );
}

export interface AppearanceSyncHost {
  coordinator: AppearanceSyncCoordinator;
  getAppearance: () => Promise<AppearanceResponse>;
  saveAppearance: (config: AppearanceConfig) => Promise<AppearanceResponse>;
  readLocalState: () => CachedAppearanceState;
  getCurrentState: () => CachedAppearanceState;
  commitOptimistic?: (config: AppearanceConfig) => void;
  commitSynced: (config: AppearanceConfig) => void;
  commitLocalFallback: (config: AppearanceConfig) => void;
  markUnsynced: (preservePending?: boolean) => void;
  onUnauthorized: () => void;
  getErrorStatus: (err: unknown) => number | null;
}

async function runAppearanceWriteLoop(
  host: AppearanceSyncHost,
  initialConfig: AppearanceConfig,
  saveToken: AppearanceSaveToken,
  initialOptimistic: boolean,
  initialAllowLocalFallback: boolean,
  initialResolvers: Array<(res: AppearanceSaveResult) => void>
): Promise<void> {
  const { coordinator } = host;
  let currentConfig = initialConfig;
  let currentOptimistic = initialOptimistic;
  let currentAllowLocalFallback = initialAllowLocalFallback;
  let pendingResolvers = [...initialResolvers];
  // Captures the safe baseline before any queued follow-up edits mutate optimistic state.
  // For optimistic writes, initialConfig is already committed optimistically; for non-optimistic writes
  // (e.g. CSS preview confirm or background migration), host.getCurrentState().config holds the safe baseline.
  let lastSafeBase = cloneAppearanceConfig(
    initialOptimistic ? initialConfig : host.getCurrentState().config
  );

  const settleWaiters = (res: AppearanceSaveResult) => {
    const waiters = pendingResolvers;
    pendingResolvers = [];
    for (const resolve of waiters) resolve(res);
  };

  try {
    while (true) {
      try {
        const res = await host.saveAppearance(currentConfig);
        let advanced = false;
        while (true) {
          const queued = coordinator.shiftQueuedSave();
          if (!queued) {
            host.commitSynced(res.config);
            settleWaiters({ ok: true });
            return;
          }
          // Rebase queued edits onto the newly confirmed server response in strict FIFO order
          const nextCandidate = resolveAppearanceSaveInput(queued.input, res.config);
          const nextValidated = validateAppearanceConfigInput(nextCandidate);
          if (!nextValidated.ok) {
            for (const resolve of queued.resolvers) resolve({ ok: false, error: nextValidated.error });
            continue;
          }
          // Skip redundant best-effort migration PUT when an earlier write already eliminated legacy keys
          if (!queued.optimistic && !queued.allowLocalFallback && isSameAppearanceConfig(nextValidated.config, res.config)) {
            for (const resolve of queued.resolvers) resolve({ ok: true });
            continue;
          }
          if (queued.optimistic) {
            if (host.commitOptimistic) {
              host.commitOptimistic(nextValidated.config);
            } else {
              host.commitSynced(res.config);
            }
            lastSafeBase = cloneAppearanceConfig(nextValidated.config);
          } else {
            // Only overwrite optimistic state with res.config if no later optimistic edits are queued behind it
            if (!coordinator.hasQueuedSave()) {
              host.commitSynced(res.config);
            }
            lastSafeBase = cloneAppearanceConfig(res.config);
          }
          settleWaiters({ ok: true });
          currentConfig = nextValidated.config;
          currentOptimistic = queued.optimistic;
          currentAllowLocalFallback = queued.allowLocalFallback;
          pendingResolvers = queued.resolvers;
          advanced = true;
          break;
        }
        if (advanced) continue;
        return;
      } catch (err) {
        const status = host.getErrorStatus(err);
        if (status === 401) {
          host.onUnauthorized();
          for (const item of coordinator.drainAllQueuedSaves()) {
            pendingResolvers.push(...item.resolvers);
          }
          settleWaiters({ ok: false, error: '登录会话已过期，请重新登录' });
          return;
        }
        if (status === 404) {
          const queuedItems = coordinator.drainAllQueuedSaves();
          const hasFallbackQueued = queuedItems.some((item) => item.allowLocalFallback);
          if (!currentAllowLocalFallback && !hasFallbackQueued) {
            for (const item of queuedItems) {
              pendingResolvers.push(...item.resolvers);
            }
            settleWaiters({ ok: false, error: '服务端不支持外观配置同步' });
            return;
          }
          let latestConfig = currentAllowLocalFallback ? currentConfig : lastSafeBase;
          const fallbackResolvers: Array<(res: AppearanceSaveResult) => void> = [];
          if (currentAllowLocalFallback) {
            fallbackResolvers.push(...pendingResolvers);
            pendingResolvers = [];
          } else {
            settleWaiters({ ok: false, error: '服务端不支持外观配置同步' });
          }
          for (const item of queuedItems) {
            if (!item.allowLocalFallback) {
              for (const resolve of item.resolvers) {
                resolve({ ok: false, error: '服务端不支持外观配置同步' });
              }
              continue;
            }
            const candidate = resolveAppearanceSaveInput(item.input, latestConfig);
            const validated = validateAppearanceConfigInput(candidate);
            if (validated.ok) {
              latestConfig = validated.config;
            }
            fallbackResolvers.push(...item.resolvers);
          }
          host.commitLocalFallback(latestConfig);
          for (const resolve of fallbackResolvers) resolve({ ok: true, localOnly: true });
          return;
        }
        const msg = err instanceof Error ? err.message : '保存外观配置失败，请稍后重试';
        let advanced = false;
        while (true) {
          const queued = coordinator.shiftQueuedSave();
          if (!queued) {
            if (currentOptimistic) {
              host.markUnsynced(true);
            }
            settleWaiters({ ok: false, error: msg });
            return;
          }
          const nextCandidate = resolveAppearanceSaveInput(queued.input, lastSafeBase);
          const nextValidated = validateAppearanceConfigInput(nextCandidate);
          if (!nextValidated.ok) {
            for (const resolve of queued.resolvers) resolve({ ok: false, error: nextValidated.error });
            continue;
          }
          // Settle failed write accurately: non-optimistic always reports failure; optimistic reports
          // failure when handing off to a non-optimistic write (and keeps pendingSync=true in case it also fails)
          settleWaiters(currentOptimistic && queued.optimistic ? { ok: true } : { ok: false, error: msg });
          if (currentOptimistic && !queued.optimistic) {
            host.markUnsynced(true);
          }
          if (queued.optimistic) {
            host.commitOptimistic?.(nextValidated.config);
            lastSafeBase = cloneAppearanceConfig(nextValidated.config);
          }
          currentConfig = nextValidated.config;
          currentOptimistic = queued.optimistic;
          currentAllowLocalFallback = queued.allowLocalFallback;
          pendingResolvers = queued.resolvers;
          advanced = true;
          break;
        }
        if (advanced) continue;
        return;
      }
    }
  } finally {
    settleWaiters({ ok: false, error: '保存外观配置失败，请稍后重试' });
    coordinator.finishSave(saveToken);
  }
}

function drainAppearanceWriteLoop(
  host: AppearanceSyncHost,
  initialConfig: AppearanceConfig,
  saveToken: AppearanceSaveToken,
  initialOptimistic = true,
  initialAllowLocalFallback = true,
  initialResolvers: Array<(res: AppearanceSaveResult) => void> = []
): Promise<AppearanceSaveResult> {
  return new Promise<AppearanceSaveResult>((resolveFirst) => {
    void runAppearanceWriteLoop(
      host,
      initialConfig,
      saveToken,
      initialOptimistic,
      initialAllowLocalFallback,
      [resolveFirst, ...initialResolvers]
    );
  });
}

export async function executeAppearanceRefresh(host: AppearanceSyncHost): Promise<void> {
  const { coordinator } = host;
  const storedBefore = host.readLocalState();
  const currentBefore = host.getCurrentState();
  const pendingBefore = currentBefore.pendingSync || storedBefore.pendingSync;

  let migrateToken: AppearanceSaveToken | null = null;
  let readToken: AppearanceRefreshToken | null = null;
  if (pendingBefore) {
    migrateToken = coordinator.beginSave('migrate');
    if (!migrateToken) return;
  } else {
    readToken = coordinator.beginRefresh();
    if (!readToken) return;
  }

  const canCommitCurrent = () =>
    !coordinator.hasQueuedSave() &&
    (migrateToken
      ? coordinator.canCommitSave(migrateToken)
      : Boolean(readToken && coordinator.canCommitRefresh(readToken)));

  try {
    const res = await host.getAppearance();
    if (!canCommitCurrent()) return;

    const stored = host.readLocalState();
    const current = host.getCurrentState();
    const hasPendingLocal = current.pendingSync || stored.pendingSync;
    const localConfig = current.pendingSync ? current.config : stored.config;

    if (hasPendingLocal) {
      if (isSameAppearanceConfig(localConfig, res.config)) {
        host.commitSynced(res.config);
        return;
      }
      if (!migrateToken) {
        migrateToken = coordinator.beginSave('migrate');
        if (!migrateToken) return;
      }
      try {
        const pushed = await host.saveAppearance(localConfig);
        if (!canCommitCurrent()) return;
        host.commitSynced(pushed.config);
      } catch (pushErr) {
        if (!canCommitCurrent()) return;
        const pushStatus = host.getErrorStatus(pushErr);
        if (pushStatus === 401) {
          host.onUnauthorized();
          return;
        }
        if (pushStatus === 400 || pushStatus === 413) {
          // Local staged config is permanently rejected by server validation: adopt server config so client never wedges
          host.commitSynced(res.config);
          return;
        }
        // Transient failure (5xx / 404 / network): keep local pendingSync intact for next refresh retry
        host.markUnsynced(true);
      }
      return;
    }

    host.commitSynced(res.config);
  } catch (err) {
    if (!canCommitCurrent()) return;
    const status = host.getErrorStatus(err);
    if (status === 401) {
      host.onUnauthorized();
      return;
    }
    if (migrateToken) {
      host.markUnsynced(true);
    } else if (status === 404) {
      host.markUnsynced(false);
    }
  } finally {
    if (migrateToken) {
      coordinator.finishSave(migrateToken);
      // If user saves arrived while migration was in flight, flush queued entries in FIFO order now
      while (coordinator.hasQueuedSave()) {
        const queued = coordinator.shiftQueuedSave();
        if (!queued) break;
        const nextCandidate = resolveAppearanceSaveInput(queued.input, host.getCurrentState().config);
        const nextValidated = validateAppearanceConfigInput(nextCandidate);
        if (!nextValidated.ok) {
          for (const resolve of queued.resolvers) resolve({ ok: false, error: nextValidated.error });
          continue;
        }
        const nextToken = coordinator.beginSave('save');
        if (nextToken) {
          void drainAppearanceWriteLoop(
            host,
            nextValidated.config,
            nextToken,
            queued.optimistic,
            queued.allowLocalFallback,
            queued.resolvers
          );
          break;
        }
        for (const resolve of queued.resolvers) resolve({ ok: true });
      }
    }
  }
}

export async function executeAppearanceSave(
  host: AppearanceSyncHost,
  nextInput: AppearanceSaveInput,
  options?: AppearanceSaveOptions
): Promise<AppearanceSaveResult> {
  const candidate = resolveAppearanceSaveInput(nextInput, host.getCurrentState().config);
  const validated = validateAppearanceConfigInput(candidate);
  if (!validated.ok) {
    return { ok: false, error: validated.error };
  }
  const cleanConfig = validated.config;
  const optimistic = options?.optimistic !== false;
  const allowLocalFallback = options?.allowLocalFallback !== false;
  const { coordinator } = host;

  // Apply optimistic UI + localStorage state immediately (0ms perceived latency) unless explicitly deferred
  if (optimistic) {
    host.commitOptimistic?.(cleanConfig);
  }

  const saveToken = coordinator.beginSave('save');
  if (!saveToken) {
    return coordinator.enqueueSave(
      typeof nextInput === 'function' ? nextInput : cleanConfig,
      optimistic,
      allowLocalFallback
    );
  }
  return drainAppearanceWriteLoop(host, cleanConfig, saveToken, optimistic, allowLocalFallback);
}
