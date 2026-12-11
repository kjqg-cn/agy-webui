export const CODE_BLOCK_MAX_CHARS = 50_000;
export const CODE_BLOCK_MAX_LINES = 1_500;
export const FILE_VIEWER_MAX_CHARS = 150_000;
export const FILE_VIEWER_MAX_LINES = 3_000;
export const MERMAID_MAX_CHARS = 20_000;
export const MERMAID_MAX_LINES = 400;

export interface HighlightToken {
  text: string;
  className?: string;
}

export type HighlightedLine = HighlightToken[];

const LANGUAGE_ALIASES: Record<string, string> = {
  ts: 'typescript',
  tsx: 'typescript',
  mts: 'typescript',
  cts: 'typescript',
  typescript: 'typescript',
  js: 'javascript',
  jsx: 'javascript',
  mjs: 'javascript',
  cjs: 'javascript',
  javascript: 'javascript',
  node: 'javascript',
  json: 'json',
  jsonc: 'json',
  json5: 'json',
  bash: 'bash',
  sh: 'bash',
  shell: 'bash',
  zsh: 'bash',
  console: 'bash',
  shellsession: 'bash',
  powershell: 'powershell',
  ps: 'powershell',
  ps1: 'powershell',
  psm1: 'powershell',
  psd1: 'powershell',
  pwsh: 'powershell',
  python: 'python',
  py: 'python',
  pyw: 'python',
  pyi: 'python',
  go: 'go',
  golang: 'go',
  java: 'java',
  rust: 'rust',
  rs: 'rust',
  c: 'c',
  h: 'c',
  cpp: 'cpp',
  'c++': 'cpp',
  cc: 'cpp',
  cxx: 'cpp',
  hpp: 'cpp',
  hh: 'cpp',
  hxx: 'cpp',
  csharp: 'csharp',
  cs: 'csharp',
  'c#': 'csharp',
  dotnet: 'csharp',
  css: 'css',
  scss: 'scss',
  sass: 'scss',
  less: 'scss',
  xml: 'xml',
  html: 'xml',
  htm: 'xml',
  xhtml: 'xml',
  svg: 'xml',
  vue: 'xml',
  plist: 'xml',
  csproj: 'xml',
  sql: 'sql',
  mysql: 'sql',
  pgsql: 'sql',
  postgresql: 'sql',
  sqlite: 'sql',
  yaml: 'yaml',
  yml: 'yaml',
  markdown: 'markdown',
  md: 'markdown',
  mdx: 'markdown',
  diff: 'diff',
  patch: 'diff',
  dockerfile: 'dockerfile',
  docker: 'dockerfile',
  ini: 'ini',
  toml: 'ini',
  cfg: 'ini',
  conf: 'ini',
  env: 'ini',
  dotenv: 'ini',
  properties: 'ini',
  makefile: 'makefile',
  mk: 'makefile',
  mak: 'makefile',
  kotlin: 'kotlin',
  kt: 'kotlin',
  kts: 'kotlin',
  swift: 'swift',
  php: 'php',
  ruby: 'ruby',
  rb: 'ruby',
  gemspec: 'ruby',
  rake: 'ruby',
  nginx: 'nginx',
  graphql: 'graphql',
  gql: 'graphql',
};

const BASENAME_LANGUAGES: Record<string, string> = {
  dockerfile: 'dockerfile',
  makefile: 'makefile',
  gnumakefile: 'makefile',
  '.bashrc': 'bash',
  '.bash_profile': 'bash',
  '.zshrc': 'bash',
  '.zprofile': 'bash',
  '.profile': 'bash',
  '.gitignore': 'ini',
  '.dockerignore': 'ini',
  '.editorconfig': 'ini',
  '.npmrc': 'ini',
  '.env': 'ini',
  '.env.example': 'ini',
  '.env.local': 'ini',
  gemfile: 'ruby',
  rakefile: 'ruby',
};

export function normalizeHighlightLanguage(rawLang: string | undefined): string | null {
  if (!rawLang) return null;
  const cleaned = rawLang
    .trim()
    .toLowerCase()
    .replace(/^language-/, '')
    .split(/[\s,{]/)[0];
  if (!cleaned) return null;
  return LANGUAGE_ALIASES[cleaned] ?? null;
}

export function isMermaidLanguage(rawLang: string | undefined): boolean {
  if (!rawLang) return false;
  const cleaned = rawLang
    .trim()
    .toLowerCase()
    .replace(/^language-/, '')
    .split(/[\s,{]/)[0];
  return cleaned === 'mermaid';
}

export function inferHighlightLanguageFromPath(filePath: string | undefined): string | null {
  if (!filePath) return null;
  const norm = filePath.trim().replace(/\\/g, '/').replace(/\/+$/, '');
  if (!norm) return null;
  const base = (norm.split('/').pop() || norm).toLowerCase();

  if (BASENAME_LANGUAGES[base]) {
    return BASENAME_LANGUAGES[base];
  }
  if (base.startsWith('dockerfile.')) return 'dockerfile';
  if (base.startsWith('.env.')) return 'ini';

  const dotIdx = base.lastIndexOf('.');
  if (dotIdx <= 0 || dotIdx === base.length - 1) return null;
  const ext = base.slice(dotIdx + 1);
  return normalizeHighlightLanguage(ext);
}

export function shouldHighlightCode(code: string, target: 'codeblock' | 'fileviewer'): boolean {
  if (!code) return false;
  const maxChars = target === 'fileviewer' ? FILE_VIEWER_MAX_CHARS : CODE_BLOCK_MAX_CHARS;
  const maxLines = target === 'fileviewer' ? FILE_VIEWER_MAX_LINES : CODE_BLOCK_MAX_LINES;
  if (code.length > maxChars) return false;
  let lines = 1;
  for (let i = 0; i < code.length; i++) {
    if (code.charCodeAt(i) === 10) {
      lines += 1;
      if (lines > maxLines) return false;
    }
  }
  return true;
}

export function shouldRenderMermaid(code: string): boolean {
  const trimmed = code.trim();
  if (!trimmed || trimmed.length > MERMAID_MAX_CHARS) return false;
  let lines = 1;
  for (let i = 0; i < trimmed.length; i++) {
    if (trimmed.charCodeAt(i) === 10) {
      lines += 1;
      if (lines > MERMAID_MAX_LINES) return false;
    }
  }
  return true;
}

function decodeHtmlEntities(raw: string): string {
  if (!raw.includes('&')) return raw;
  return raw.replace(/&(?:#x([0-9a-fA-F]+)|#(\d+)|([a-zA-Z]+));/g, (match, hex, dec, named) => {
    if (hex) {
      const codePoint = Number.parseInt(hex, 16);
      return Number.isFinite(codePoint) ? String.fromCodePoint(codePoint) : match;
    }
    if (dec) {
      const codePoint = Number.parseInt(dec, 10);
      return Number.isFinite(codePoint) ? String.fromCodePoint(codePoint) : match;
    }
    switch (named) {
      case 'amp':
        return '&';
      case 'lt':
        return '<';
      case 'gt':
        return '>';
      case 'quot':
        return '"';
      case 'apos':
        return "'";
      case 'nbsp':
        return '\u00a0';
      default:
        return match;
    }
  });
}

function normalizeHljsSpanClass(rawClassAttr: string): string {
  const out: string[] = [];
  for (const part of rawClassAttr.trim().split(/\s+/)) {
    if (/^hljs-[a-z0-9_-]+$/i.test(part)) {
      out.push(`agy-hl-${part.slice(5).toLowerCase()}`);
    }
  }
  return out.join(' ');
}

function activeClassName(stack: readonly string[]): string | undefined {
  const classes: string[] = [];
  for (const item of stack) {
    if (item) classes.push(item);
  }
  return classes.length > 0 ? classes.join(' ') : undefined;
}

function appendTokenText(lines: HighlightedLine[], text: string, className: string | undefined): void {
  if (!text) return;
  const parts = text.split(/\r?\n/);
  for (let i = 0; i < parts.length; i++) {
    if (i > 0) {
      lines.push([]);
    }
    const seg = parts[i];
    if (!seg) continue;
    const currentLine = lines[lines.length - 1];
    const last = currentLine[currentLine.length - 1];
    if (last && last.className === className) {
      last.text += seg;
    } else {
      currentLine.push(className ? { text: seg, className } : { text: seg });
    }
  }
}

/**
 * Safely parses `highlight.js` HTML output (`<span class="hljs-...">` only) into per-line
 * React token arrays with zero `dangerouslySetInnerHTML`. Maintains open span stacks across
 * newlines so multi-line comments and template strings remain highlighted on every line.
 */
export function parseHljsHtmlToLines(html: string): HighlightedLine[] {
  const lines: HighlightedLine[] = [[]];
  if (!html) return lines;

  const classStack: string[] = [];
  let cursor = 0;
  const len = html.length;

  while (cursor < len) {
    const ltIdx = html.indexOf('<', cursor);
    if (ltIdx === -1) {
      appendTokenText(lines, decodeHtmlEntities(html.slice(cursor)), activeClassName(classStack));
      break;
    }
    if (ltIdx > cursor) {
      appendTokenText(lines, decodeHtmlEntities(html.slice(cursor, ltIdx)), activeClassName(classStack));
    }

    const gtIdx = html.indexOf('>', ltIdx + 1);
    if (gtIdx === -1) {
      appendTokenText(lines, decodeHtmlEntities(html.slice(ltIdx)), activeClassName(classStack));
      break;
    }

    const tagContent = html.slice(ltIdx, gtIdx + 1);
    if (tagContent === '</span>') {
      if (classStack.length > 0) classStack.pop();
    } else {
      const openSpanMatch = tagContent.match(/^<span\s+class=(?:"([^"]*)"|'([^']*)')\s*>$/i);
      if (openSpanMatch) {
        const rawClass = openSpanMatch[1] ?? openSpanMatch[2] ?? '';
        classStack.push(normalizeHljsSpanClass(rawClass));
      } else {
        // Any unexpected non-hljs tag is rendered strictly as literal text, never as HTML
        appendTokenText(lines, tagContent, activeClassName(classStack));
      }
    }
    cursor = gtIdx + 1;
  }

  return lines;
}

const FORBIDDEN_SVG_PAIR_TAGS_RE =
  /<(script|iframe|object|embed|applet|form|audio|video)\b[\s\S]*?<\/\1\s*>/gi;
const FORBIDDEN_SVG_SINGLE_TAGS_RE =
  /<(?:script|iframe|object|embed|applet|meta|base|link|form|audio|video)\b[^>]*\/?>/gi;
const EVENT_HANDLER_ATTR_RE =
  /\s+on[a-z0-9_-]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi;
const UNSAFE_URI_ATTR_RE =
  /\s+(?:xlink:)?(?:href|src|action|formaction)\s*=\s*(?:"\s*(?:javascript|vbscript|data\s*:\s*text\/html)[^"]*"|'\s*(?:javascript|vbscript|data\s*:\s*text\/html)[^']*')/gi;
const CSS_IMPORT_RE = /@import\b[^;]*;?/gi;
const CSS_EXPRESSION_RE = /expression\s*\([^)]*\)/gi;

/**
 * Defense-in-depth sanitizer for Mermaid SVG output (layered on top of `securityLevel: 'strict'`).
 * Strips active elements, event handlers, dangerous URI schemes, and external CSS `@import`.
 */
export function sanitizeMermaidSvg(rawSvg: string): string | null {
  const trimmed = (rawSvg || '').trim();
  if (!trimmed) return null;
  if (!/^<svg\b/i.test(trimmed) || !/<\/svg>\s*$/i.test(trimmed)) return null;

  let clean = trimmed
    .replace(FORBIDDEN_SVG_PAIR_TAGS_RE, '')
    .replace(FORBIDDEN_SVG_SINGLE_TAGS_RE, '')
    .replace(EVENT_HANDLER_ATTR_RE, '')
    .replace(UNSAFE_URI_ATTR_RE, '')
    .replace(CSS_IMPORT_RE, '')
    .replace(CSS_EXPRESSION_RE, '');

  // Strip javascript: inside unquoted href/xlink:href defensively
  clean = clean.replace(/\s+(?:xlink:)?href\s*=\s*(?:javascript|vbscript):[^\s>]*/gi, '');

  if (!/^<svg\b/i.test(clean.trim()) || !/<\/svg>\s*$/i.test(clean.trim())) {
    return null;
  }
  return clean;
}
