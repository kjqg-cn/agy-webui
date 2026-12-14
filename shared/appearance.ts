export type ThemePresetId = 'classic' | 'paper' | 'terminal' | 'oled' | 'aura';
export type ThemeAccentId = 'indigo' | 'emerald' | 'amber' | 'rose' | 'cyan' | 'mono';
export type ColorModePreference = 'system' | 'light' | 'dark';
export type AppearanceFontSize = 'compact' | 'normal' | 'large';
export type AppearanceContentWidth = 'standard' | 'wide';
export type AppearanceChatLayout = 'bubble' | 'stream';

export interface CustomThemeColorTokens {
  bg?: string;
  surface?: string;
  surfaceAlt?: string;
  border?: string;
  text?: string;
  textMuted?: string;
  accent?: string;
  userBubbleBg?: string;
  userBubbleBorder?: string;
}

export interface CustomThemeTokens {
  light?: CustomThemeColorTokens;
  dark?: CustomThemeColorTokens;
  radius?: string;
  fontSans?: string;
  fontMono?: string;
}

export interface AppearanceConfig {
  preset: ThemePresetId;
  accent: ThemeAccentId;
  chatLayout: AppearanceChatLayout;
  ambientGlow: boolean;
  viewTransition: boolean;
  workspaceAccents: Record<string, ThemeAccentId>;
  customTokens: CustomThemeTokens;
  customCss: string;
  customCssEnabled: boolean;
}

export interface AppearanceResponse {
  config: AppearanceConfig;
  updatedAt: string | null;
  isDefault: boolean;
}

export const APPEARANCE_SCHEMA_VERSION = 1;
export const THEME_PRESET_IDS: readonly ThemePresetId[] = ['classic', 'paper', 'terminal', 'oled', 'aura'];
export const THEME_ACCENT_IDS: readonly ThemeAccentId[] = ['indigo', 'emerald', 'amber', 'rose', 'cyan', 'mono'];
export const APPEARANCE_CHAT_LAYOUTS: readonly AppearanceChatLayout[] = ['bubble', 'stream'];
export const MAX_CUSTOM_CSS_BYTES = 64 * 1024;
export const MAX_APPEARANCE_PAYLOAD_BYTES = 80 * 1024;
export const MAX_APPEARANCE_IMPORT_RAW_BYTES = 160 * 1024;
export const MAX_WORKSPACE_ACCENTS = 30;
export const MAX_WORKSPACE_ACCENT_KEY_CHARS = 80;

export const CUSTOM_COLOR_TOKEN_KEYS: readonly (keyof CustomThemeColorTokens)[] = [
  'bg',
  'surface',
  'surfaceAlt',
  'border',
  'text',
  'textMuted',
  'accent',
  'userBubbleBg',
  'userBubbleBorder',
];

export const DEFAULT_APPEARANCE_CONFIG: AppearanceConfig = {
  preset: 'classic',
  accent: 'indigo',
  chatLayout: 'bubble',
  ambientGlow: true,
  viewTransition: true,
  workspaceAccents: {},
  customTokens: {},
  customCss: '',
  customCssEnabled: false,
};

const PRESET_SET = new Set<string>(THEME_PRESET_IDS);
const ACCENT_SET = new Set<string>(THEME_ACCENT_IDS);
const CHAT_LAYOUT_SET = new Set<string>(APPEARANCE_CHAT_LAYOUTS);

const SAFE_HEX_COLOR_RE = /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/;
const SAFE_FUNC_COLOR_RE =
  /^(?:rgb|rgba|hsl|hsla|oklch|oklab)\(\s*[0-9.+-]+(?:%|deg|rad|turn)?(?:\s*[,/\s]\s*[0-9.+-]+(?:%|deg|rad|turn)?){2,3}\s*\)$/i;
const SAFE_RADIUS_RE = /^(?:0|\d{1,3}(?:\.\d{1,2})?(?:px|rem))$/;
const SAFE_FONT_FAMILY_RE = /^[a-zA-Z0-9\u4e00-\u9fff\s,"'_.-]{1,160}$/;
const SAFE_RASTER_DATA_URL_RE = /^data:image\/(?:png|jpeg|jpg|webp|gif|avif);base64,[a-z0-9+/=\s]+$/i;
const SAFE_LOCAL_FRAGMENT_URL_RE = /^#[a-zA-Z0-9_-]{1,80}$/;

function utf8ByteLength(text: string): number {
  return new TextEncoder().encode(text).length;
}

export function cloneAppearanceConfig(config: AppearanceConfig = DEFAULT_APPEARANCE_CONFIG): AppearanceConfig {
  const customTokens: CustomThemeTokens = {};
  if (config.customTokens.light && Object.keys(config.customTokens.light).length > 0) {
    customTokens.light = { ...config.customTokens.light };
  }
  if (config.customTokens.dark && Object.keys(config.customTokens.dark).length > 0) {
    customTokens.dark = { ...config.customTokens.dark };
  }
  if (config.customTokens.radius) customTokens.radius = config.customTokens.radius;
  if (config.customTokens.fontSans) customTokens.fontSans = config.customTokens.fontSans;
  if (config.customTokens.fontMono) customTokens.fontMono = config.customTokens.fontMono;

  return {
    preset: config.preset,
    accent: config.accent,
    chatLayout: config.chatLayout,
    ambientGlow: config.ambientGlow,
    viewTransition: config.viewTransition,
    workspaceAccents: { ...config.workspaceAccents },
    customTokens,
    customCss: config.customCss,
    customCssEnabled: config.customCssEnabled,
  };
}

export function isValidCssColorValue(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 64) return false;
  return SAFE_HEX_COLOR_RE.test(trimmed) || SAFE_FUNC_COLOR_RE.test(trimmed);
}

export function isValidCssRadiusValue(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  return SAFE_RADIUS_RE.test(value.trim());
}

export function isValidCssFontFamilyValue(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 160) return false;
  return SAFE_FONT_FAMILY_RE.test(trimmed);
}

const STR_SENTINEL_PREFIX = '\0STR:';
const URL_SENTINEL_PREFIX = '\0URL:';

function isHexDigit(ch: string): boolean {
  const code = ch.charCodeAt(0);
  return (
    (code >= 48 && code <= 57) || // 0-9
    (code >= 65 && code <= 70) || // A-F
    (code >= 97 && code <= 102) // a-f
  );
}

function isCssSpace(ch: string): boolean {
  return ch === ' ' || ch === '\t' || ch === '\n';
}

function decodeCssEscape(src: string, backslashIdx: number): { char: string; nextIdx: number } {
  const start = backslashIdx + 1;
  if (start >= src.length) {
    return { char: '\uFFFD', nextIdx: src.length };
  }
  if (isHexDigit(src[start])) {
    let end = start + 1;
    while (end < src.length && end - start < 6 && isHexDigit(src[end])) {
      end += 1;
    }
    const cp = Number.parseInt(src.slice(start, end), 16);
    // CSS Syntax Level 3: a single trailing whitespace after a hex escape is consumed
    if (end < src.length && isCssSpace(src[end])) {
      end += 1;
    }
    const char =
      !Number.isFinite(cp) || cp <= 0 || cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff)
        ? '\uFFFD'
        : String.fromCodePoint(cp);
    return { char, nextIdx: end };
  }
  return { char: src[start], nextIdx: start + 1 };
}

function parseSentinelIndex(value: string, prefix: string): number | null {
  if (!value.startsWith(prefix) || !value.endsWith('\0')) return null;
  const digits = value.slice(prefix.length, -1);
  if (!/^\d+$/.test(digits)) return null;
  return Number.parseInt(digits, 10);
}

type CssLexScanResult =
  | { ok: true; codeView: string; strings: string[]; unquotedUrls: string[] }
  | { ok: false; status: 400; error: string };

/**
 * Lexical CSS Syntax Level 3 scanner for security inspection:
 * - Strips comments strictly outside string literals and unquoted url(...) tokens
 * - Decodes CSS backslash/hex escapes in-place without re-stripping comments
 * - Replaces quoted strings and unquoted url(...) bodies with NUL-delimited sentinels
 *   (safe because raw NUL bytes are rejected upfront and \0 escapes map to U+FFFD)
 * - Rejects unclosed strings, unescaped newlines in strings (<bad-string-token>), and malformed url()
 */
function tokenizeCssForSecurityScan(css: string): CssLexScanResult {
  // CSS Syntax Level 3 §3.3 preprocessing: normalize CR/LF/FF to LF
  const src = css.replace(/\r\n?/g, '\n').replace(/\f/g, '\n');
  const len = src.length;
  const strings: string[] = [];
  const unquotedUrls: string[] = [];
  let codeView = '';
  let i = 0;

  while (i < len) {
    const ch = src[i];

    // Comments outside strings & unquoted url()
    if (ch === '/' && i + 1 < len && src[i + 1] === '*') {
      const end = src.indexOf('*/', i + 2);
      i = end === -1 ? len : end + 2;
      continue;
    }

    // Quoted string literal: keep contents intact (never strip /* ... */ inside quotes)
    if (ch === '"' || ch === "'") {
      const quote = ch;
      i += 1;
      let decoded = '';
      let closed = false;
      while (i < len) {
        const cur = src[i];
        if (cur === quote) {
          i += 1;
          closed = true;
          break;
        }
        if (cur === '\n') {
          return { ok: false, status: 400, error: '自定义 CSS 字符串内不允许未转义换行' };
        }
        if (cur === '\\') {
          if (i + 1 >= len) {
            return { ok: false, status: 400, error: '自定义 CSS 包含未闭合的字符串' };
          }
          if (src[i + 1] === '\n') {
            // CSS string line continuation
            i += 2;
            continue;
          }
          const esc = decodeCssEscape(src, i);
          decoded += esc.char;
          i = esc.nextIdx;
          continue;
        }
        decoded += cur;
        i += 1;
      }
      if (!closed) {
        return { ok: false, status: 400, error: '自定义 CSS 包含未闭合的字符串' };
      }
      const idx = strings.length;
      strings.push(decoded);
      codeView += `${STR_SENTINEL_PREFIX}${idx}\0`;
      continue;
    }

    // CSS escape outside strings
    if (ch === '\\') {
      if (i + 1 < len && src[i + 1] === '\n') {
        codeView += '\\\n';
        i += 2;
        continue;
      }
      const esc = decodeCssEscape(src, i);
      codeView += esc.char;
      i = esc.nextIdx;
      continue;
    }

    codeView += ch;
    i += 1;

    // Detect unquoted url(...) per CSS Syntax Level 3 §4.3.6 (where /* is part of the URL, NOT a comment)
    if (ch === '(') {
      const beforeParen = codeView.slice(0, -1).trimEnd();
      if (/(?:^|[^a-zA-Z0-9_-])url$/i.test(beforeParen.slice(-8))) {
        let j = i;
        while (j < len && isCssSpace(src[j])) j += 1;
        if (j < len && src[j] !== '"' && src[j] !== "'" && src[j] !== ')') {
          let k = j;
          let urlVal = '';
          let closed = false;
          while (k < len) {
            const u = src[k];
            if (u === ')') {
              closed = true;
              k += 1;
              break;
            }
            if (u === '\n') {
              return { ok: false, status: 400, error: '自定义 CSS 中的 url(...) 不允许包含换行' };
            }
            if (u === '"' || u === "'" || u === '(') {
              return { ok: false, status: 400, error: '自定义 CSS 中的未引号 url(...) 包含非法字符' };
            }
            if (u === '\\') {
              if (k + 1 >= len || src[k + 1] === '\n') {
                return { ok: false, status: 400, error: '自定义 CSS 中的 url(...) 包含非法转义' };
              }
              const esc = decodeCssEscape(src, k);
              urlVal += esc.char;
              k = esc.nextIdx;
              continue;
            }
            urlVal += u;
            k += 1;
          }
          if (!closed) {
            return { ok: false, status: 400, error: '自定义 CSS 包含未闭合的 url(...) 表达式' };
          }
          const idx = unquotedUrls.length;
          unquotedUrls.push(urlVal.trim());
          codeView += `${URL_SENTINEL_PREFIX}${idx}\0)`;
          i = k;
        }
      }
    }
  }

  return { ok: true, codeView, strings, unquotedUrls };
}

export type CssValidationResult =
  | { ok: true; normalizedCss: string }
  | { ok: false; status: 400 | 413; error: string };

/**
 * Validates user-supplied custom CSS so it can never load external resources, make HTTP requests,
 * execute legacy CSS script expressions, or break out of a `<style>` tag.
 */
export function validateCustomCssSecurity(rawCss: unknown): CssValidationResult {
  if (typeof rawCss !== 'string') {
    return { ok: false, status: 400, error: 'customCss 必须为字符串' };
  }
  if (rawCss.includes('\0')) {
    return { ok: false, status: 400, error: '自定义 CSS 不能包含空字符 (NUL)' };
  }
  const normalizedCss = rawCss.replace(/\r\n/g, '\n');
  if (utf8ByteLength(normalizedCss) > MAX_CUSTOM_CSS_BYTES) {
    return {
      ok: false,
      status: 413,
      error: `自定义 CSS 大小超过 ${Math.round(MAX_CUSTOM_CSS_BYTES / 1024)} KB 限制`,
    };
  }
  if (!normalizedCss.trim()) {
    return { ok: true, normalizedCss: '' };
  }

  if (/<\s*\/\s*style/i.test(normalizedCss)) {
    return { ok: false, status: 400, error: '自定义 CSS 不允许包含 </style> 标签' };
  }

  const lexed = tokenizeCssForSecurityScan(normalizedCss);
  if (!lexed.ok) {
    return lexed;
  }
  const { codeView, strings, unquotedUrls } = lexed;

  if (
    /<\s*\/\s*style/i.test(codeView) ||
    strings.some((s) => /<\s*\/\s*style/i.test(s)) ||
    unquotedUrls.some((u) => /<\s*\/\s*style/i.test(u))
  ) {
    return { ok: false, status: 400, error: '自定义 CSS 不允许包含 </style> 标签' };
  }
  if (/@\s*import(?![a-zA-Z0-9_-])/i.test(codeView)) {
    return { ok: false, status: 400, error: '自定义 CSS 不允许使用 @import 规则' };
  }
  if (/(?:^|[^a-zA-Z0-9_-])expression\s*\(/i.test(codeView)) {
    return { ok: false, status: 400, error: '自定义 CSS 不允许使用 expression() 表达式' };
  }
  if (/(?:^|[^a-zA-Z0-9_-])(?:behavior|-moz-binding)\s*:/i.test(codeView)) {
    return { ok: false, status: 400, error: '自定义 CSS 不允许使用 behavior / -moz-binding 规则' };
  }
  if (
    /\b(?:javascript|vbscript)\s*:/i.test(codeView) ||
    strings.some((s) => /\b(?:javascript|vbscript)\s*:/i.test(s)) ||
    unquotedUrls.some((u) => /\b(?:javascript|vbscript)\s*:/i.test(u))
  ) {
    return { ok: false, status: 400, error: '自定义 CSS 不允许包含脚本协议' };
  }
  if (/(?:^|[^a-zA-Z0-9_-])(?:-webkit-)?image-set\s*\(/i.test(codeView)) {
    return { ok: false, status: 400, error: '自定义 CSS 不允许使用 image-set()（禁止发起网络请求）' };
  }
  if (/(?:^|[^a-zA-Z0-9_-])src\s*\(/i.test(codeView)) {
    return { ok: false, status: 400, error: '自定义 CSS 不允许使用 src()（禁止发起网络请求）' };
  }

  // Inspect every url(...) call; only local #fragment or base64 raster data URIs are permitted
  const urlOpenRe = /(?:^|[^a-zA-Z0-9_-])url\s*\(/gi;
  let match: RegExpExecArray | null;
  while ((match = urlOpenRe.exec(codeView)) !== null) {
    const startIdx = match.index + match[0].length;
    const closeIdx = codeView.indexOf(')', startIdx);
    if (closeIdx === -1) {
      return { ok: false, status: 400, error: '自定义 CSS 包含未闭合的 url(...) 表达式' };
    }
    const inner = codeView.slice(startIdx, closeIdx).trim();
    if (!inner) {
      return { ok: false, status: 400, error: '自定义 CSS 包含空的 url()' };
    }
    const strIdx = parseSentinelIndex(inner, STR_SENTINEL_PREFIX);
    const urlIdx = strIdx === null ? parseSentinelIndex(inner, URL_SENTINEL_PREFIX) : null;
    const targetUrl =
      strIdx !== null
        ? strings[strIdx].trim()
        : urlIdx !== null
          ? unquotedUrls[urlIdx].trim()
          : '';
    if (!targetUrl) {
      return {
        ok: false,
        status: 400,
        error: '自定义 CSS 中的 url(...) 仅允许本地 #ID 或内联 Base64 光栅图片，禁止外部/接口地址',
      };
    }
    const allowed = SAFE_LOCAL_FRAGMENT_URL_RE.test(targetUrl) || SAFE_RASTER_DATA_URL_RE.test(targetUrl);
    if (!allowed) {
      return {
        ok: false,
        status: 400,
        error: '自定义 CSS 中的 url(...) 仅允许本地 #ID 或内联 Base64 光栅图片，禁止外部/接口地址',
      };
    }
  }

  return { ok: true, normalizedCss };
}

function validateColorTokenMap(
  raw: unknown,
  label: string
): { ok: true; tokens: CustomThemeColorTokens } | { ok: false; error: string } {
  if (raw === undefined || raw === null) {
    return { ok: true, tokens: {} };
  }
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, error: `customTokens.${label} 必须为对象` };
  }
  const obj = raw as Record<string, unknown>;
  const out: CustomThemeColorTokens = {};
  for (const key of CUSTOM_COLOR_TOKEN_KEYS) {
    const val = obj[key];
    if (val === undefined || val === null || val === '') continue;
    if (!isValidCssColorValue(val)) {
      return {
        ok: false,
        error: `customTokens.${label}.${key} 颜色格式无效（支持 #hex / rgb / rgba / hsl / oklch）`,
      };
    }
    out[key] = val.trim();
  }
  return { ok: true, tokens: out };
}

export function validateCustomThemeTokens(
  raw: unknown
): { ok: true; tokens: CustomThemeTokens } | { ok: false; error: string } {
  if (raw === undefined || raw === null) {
    return { ok: true, tokens: {} };
  }
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, error: 'customTokens 必须为对象' };
  }
  const obj = raw as Record<string, unknown>;
  const lightRes = validateColorTokenMap(obj.light, 'light');
  if (!lightRes.ok) return lightRes;
  const darkRes = validateColorTokenMap(obj.dark, 'dark');
  if (!darkRes.ok) return darkRes;

  const out: CustomThemeTokens = {};
  if (Object.keys(lightRes.tokens).length > 0) out.light = lightRes.tokens;
  if (Object.keys(darkRes.tokens).length > 0) out.dark = darkRes.tokens;

  if (obj.radius !== undefined && obj.radius !== null && obj.radius !== '') {
    if (!isValidCssRadiusValue(obj.radius)) {
      return { ok: false, error: 'customTokens.radius 格式无效（如 12px 或 0.75rem）' };
    }
    out.radius = obj.radius.trim();
  }
  if (obj.fontSans !== undefined && obj.fontSans !== null && obj.fontSans !== '') {
    if (!isValidCssFontFamilyValue(obj.fontSans)) {
      return { ok: false, error: 'customTokens.fontSans 包含非法字符或超出长度限制' };
    }
    out.fontSans = obj.fontSans.trim();
  }
  if (obj.fontMono !== undefined && obj.fontMono !== null && obj.fontMono !== '') {
    if (!isValidCssFontFamilyValue(obj.fontMono)) {
      return { ok: false, error: 'customTokens.fontMono 包含非法字符或超出长度限制' };
    }
    out.fontMono = obj.fontMono.trim();
  }
  return { ok: true, tokens: out };
}

export type AppearanceValidationResult =
  | { ok: true; config: AppearanceConfig }
  | { ok: false; status: 400 | 413; error: string };

/**
 * Strictly validates an AppearanceConfig payload (used by both server PUT /api/appearance and client JSON import).
 */
export function validateAppearanceConfigInput(raw: unknown): AppearanceValidationResult {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, status: 400, error: '外观配置必须为 JSON 对象' };
  }
  const obj = raw as Record<string, unknown>;

  const preset = obj.preset === undefined ? DEFAULT_APPEARANCE_CONFIG.preset : obj.preset;
  if (typeof preset !== 'string' || !PRESET_SET.has(preset)) {
    return { ok: false, status: 400, error: `不支持的主题预设：${String(preset)}` };
  }

  const accent = obj.accent === undefined ? DEFAULT_APPEARANCE_CONFIG.accent : obj.accent;
  if (typeof accent !== 'string' || !ACCENT_SET.has(accent)) {
    return { ok: false, status: 400, error: `不支持的强调色：${String(accent)}` };
  }

  const chatLayout = obj.chatLayout === undefined ? DEFAULT_APPEARANCE_CONFIG.chatLayout : obj.chatLayout;
  if (typeof chatLayout !== 'string' || !CHAT_LAYOUT_SET.has(chatLayout)) {
    return { ok: false, status: 400, error: `不支持的对话布局：${String(chatLayout)}` };
  }

  const ambientGlow =
    obj.ambientGlow === undefined ? DEFAULT_APPEARANCE_CONFIG.ambientGlow : obj.ambientGlow;
  if (typeof ambientGlow !== 'boolean') {
    return { ok: false, status: 400, error: 'ambientGlow 必须为布尔值' };
  }

  const viewTransition =
    obj.viewTransition === undefined ? DEFAULT_APPEARANCE_CONFIG.viewTransition : obj.viewTransition;
  if (typeof viewTransition !== 'boolean') {
    return { ok: false, status: 400, error: 'viewTransition 必须为布尔值' };
  }

  const workspaceAccents: Record<string, ThemeAccentId> = {};
  if (obj.workspaceAccents !== undefined && obj.workspaceAccents !== null) {
    if (typeof obj.workspaceAccents !== 'object' || Array.isArray(obj.workspaceAccents)) {
      return { ok: false, status: 400, error: 'workspaceAccents 必须为键值对象' };
    }
    const entries = Object.entries(obj.workspaceAccents as Record<string, unknown>);
    if (entries.length > MAX_WORKSPACE_ACCENTS) {
      return {
        ok: false,
        status: 400,
        error: `工作区专属色标最多配置 ${MAX_WORKSPACE_ACCENTS} 项`,
      };
    }
    for (const [rawKey, rawVal] of entries) {
      const key = rawKey.trim();
      if (!key || key.length > MAX_WORKSPACE_ACCENT_KEY_CHARS || /[\0\r\n]/.test(key)) {
        return { ok: false, status: 400, error: 'workspaceAccents 包含无效的工作区名称' };
      }
      if (typeof rawVal !== 'string' || !ACCENT_SET.has(rawVal)) {
        return { ok: false, status: 400, error: `工作区 "${key}" 的强调色无效` };
      }
      workspaceAccents[key] = rawVal as ThemeAccentId;
    }
  }

  const tokensRes = validateCustomThemeTokens(obj.customTokens);
  if (!tokensRes.ok) {
    return { ok: false, status: 400, error: tokensRes.error };
  }

  const rawCss = obj.customCss === undefined ? '' : obj.customCss;
  const cssRes = validateCustomCssSecurity(rawCss);
  if (!cssRes.ok) {
    return cssRes;
  }

  const customCssEnabled =
    obj.customCssEnabled === undefined
      ? DEFAULT_APPEARANCE_CONFIG.customCssEnabled
      : obj.customCssEnabled;
  if (typeof customCssEnabled !== 'boolean') {
    return { ok: false, status: 400, error: 'customCssEnabled 必须为布尔值' };
  }

  const config: AppearanceConfig = {
    preset: preset as ThemePresetId,
    accent: accent as ThemeAccentId,
    chatLayout: chatLayout as AppearanceChatLayout,
    ambientGlow,
    viewTransition,
    workspaceAccents,
    customTokens: tokensRes.tokens,
    customCss: cssRes.normalizedCss,
    customCssEnabled: customCssEnabled && cssRes.normalizedCss.length > 0,
  };

  if (utf8ByteLength(JSON.stringify(config)) > MAX_APPEARANCE_PAYLOAD_BYTES) {
    return {
      ok: false,
      status: 413,
      error: `外观配置总大小超过 ${Math.round(MAX_APPEARANCE_PAYLOAD_BYTES / 1024)} KB 限制`,
    };
  }

  return { ok: true, config };
}

/**
 * Best-effort sanitizer for untrusted cached/on-disk appearance payloads (never throws; drops invalid fields safely).
 */
export function sanitizeAppearanceConfigFallback(raw: unknown): AppearanceConfig {
  const base = cloneAppearanceConfig(DEFAULT_APPEARANCE_CONFIG);
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return base;
  const obj = raw as Record<string, unknown>;

  if (typeof obj.preset === 'string' && PRESET_SET.has(obj.preset)) {
    base.preset = obj.preset as ThemePresetId;
  }
  if (typeof obj.accent === 'string' && ACCENT_SET.has(obj.accent)) {
    base.accent = obj.accent as ThemeAccentId;
  }
  if (typeof obj.chatLayout === 'string' && CHAT_LAYOUT_SET.has(obj.chatLayout)) {
    base.chatLayout = obj.chatLayout as AppearanceChatLayout;
  }
  if (typeof obj.ambientGlow === 'boolean') base.ambientGlow = obj.ambientGlow;
  if (typeof obj.viewTransition === 'boolean') base.viewTransition = obj.viewTransition;

  if (obj.workspaceAccents && typeof obj.workspaceAccents === 'object' && !Array.isArray(obj.workspaceAccents)) {
    let count = 0;
    for (const [k, v] of Object.entries(obj.workspaceAccents as Record<string, unknown>)) {
      if (count >= MAX_WORKSPACE_ACCENTS) break;
      const cleanKey = k.trim();
      if (!cleanKey || cleanKey.length > MAX_WORKSPACE_ACCENT_KEY_CHARS || /[\0\r\n]/.test(cleanKey)) continue;
      if (typeof v === 'string' && ACCENT_SET.has(v)) {
        base.workspaceAccents[cleanKey] = v as ThemeAccentId;
        count += 1;
      }
    }
  }

  const tokensRes = validateCustomThemeTokens(obj.customTokens);
  if (tokensRes.ok) {
    base.customTokens = tokensRes.tokens;
  }

  const cssRes = validateCustomCssSecurity(typeof obj.customCss === 'string' ? obj.customCss : '');
  if (cssRes.ok) {
    base.customCss = cssRes.normalizedCss;
    base.customCssEnabled = obj.customCssEnabled === true && cssRes.normalizedCss.length > 0;
  }

  return base;
}
