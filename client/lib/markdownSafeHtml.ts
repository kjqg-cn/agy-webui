/**
 * Zero-dependency, strict-whitelist safe HTML transformer for `react-markdown` (hast).
 *
 * Design & Security invariants:
 * - Does NOT use `rehype-raw` or `dangerouslySetInnerHTML`.
 * - Parses HTML snippets offline via browser `DOMParser` (zero script execution, zero network fetches)
 *   and converts ONLY allowlisted structural/formatting tags & safe attributes into standard `hast` nodes.
 * - Drops dangerous subtrees (`script`, `style`, `iframe`, `svg`, `form`, `object`, etc.) completely.
 * - Leaves unknown/non-HTML angle-bracket tokens (e.g. `<id>`, `<Tailscale-IP>`, `Array<string>`)
 *   untouched as raw/text so technical docs never lose placeholders or type syntax.
 */

export interface HastTextNode {
  type: 'text';
  value: string;
}

export interface HastRawNode {
  type: 'raw';
  value: string;
}

export interface HastElementNode {
  type: 'element';
  tagName: string;
  properties: Record<string, unknown>;
  children: HastNode[];
}

export interface HastRootNode {
  type: 'root';
  children: HastNode[];
}

export type HastNode = HastRootNode | HastElementNode | HastTextNode | HastRawNode | { type: string; children?: HastNode[]; value?: string };

export const SAFE_HTML_TAGS = new Set([
  'div',
  'p',
  'span',
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'strong',
  'b',
  'em',
  'i',
  'u',
  's',
  'del',
  'ins',
  'code',
  'pre',
  'blockquote',
  'ul',
  'ol',
  'li',
  'br',
  'hr',
  'sub',
  'sup',
  'kbd',
  'details',
  'summary',
  'table',
  'thead',
  'tbody',
  'tfoot',
  'tr',
  'th',
  'td',
  'a',
  'picture',
  'source',
  'img',
]);

export const VOID_SAFE_HTML_TAGS = new Set(['br', 'hr', 'img', 'source']);

export const DROPPED_DANGEROUS_TAGS = new Set([
  'script',
  'style',
  'iframe',
  'frame',
  'frameset',
  'object',
  'embed',
  'applet',
  'form',
  'input',
  'button',
  'textarea',
  'select',
  'option',
  'svg',
  'math',
  'meta',
  'link',
  'base',
  'template',
  'noscript',
  'title',
  'head',
]);

const SAFE_ALIGN_VALUES = new Set(['left', 'center', 'right']);
const SAFE_DIMENSION_RE = /^(?:[1-9]\d{0,3}(?:px)?|(?:100|[1-9]\d?)%)$/;
const SAFE_COLOR_SCHEME_MEDIA_RE = /^\(\s*prefers-color-scheme\s*:\s*(dark|light)\s*\)$/i;

export interface ParsedShieldsBadge {
  label: string;
  message: string;
  colorHex: string;
}

const SHIELDS_NAMED_COLORS: Record<string, string> = {
  brightgreen: '#4c1',
  green: '#97ca00',
  yellowgreen: '#a4a61d',
  yellow: '#dfb317',
  orange: '#fe7d37',
  red: '#e05d44',
  blue: '#007ec6',
  lightgrey: '#9f9f9f',
  lightgray: '#9f9f9f',
  gray: '#555555',
  grey: '#555555',
  indigo: '#4f46e5',
  blueviolet: '#8a2be2',
  informational: '#007ec6',
  success: '#4c1',
  important: '#fe7d37',
  critical: '#e05d44',
  inactive: '#9f9f9f',
};

function decodeShieldsSegment(seg: string): string {
  let decoded = seg;
  try {
    decoded = decodeURIComponent(seg);
  } catch {
    // Keep original if percent-encoding is malformed
  }
  return decoded
    .replace(/--|__|_/g, (token) => (token === '--' ? '-' : token === '__' ? '_' : ' '))
    .trim();
}

function resolveShieldsColor(raw: string): string {
  const cleaned = raw.trim().replace(/^#/, '').toLowerCase();
  if (/^[0-9a-f]{3}$|^[0-9a-f]{6}$/.test(cleaned)) {
    return `#${cleaned}`;
  }
  return SHIELDS_NAMED_COLORS[cleaned] || '#4f46e5';
}

/**
 * Parses static `img.shields.io/badge/<label>-<message>-<color>` URLs into structured offline badge data
 * so badges render crisply without relaxing CSP `img-src 'self' data: blob:`.
 */
export function parseShieldsBadge(src: string | undefined, alt?: string): ParsedShieldsBadge | null {
  if (!src) return null;
  let url: URL;
  try {
    url = new URL(src);
  } catch {
    return null;
  }
  if (!/^(?:img\.)?shields\.io$/i.test(url.hostname)) return null;

  const badgePrefix = '/badge/';
  if (url.pathname.startsWith(badgePrefix)) {
    const rawSpec = url.pathname.slice(badgePrefix.length).replace(/\.svg$/i, '');
    // Split on single hyphens while preserving escaped double hyphens (`--`)
    const parts = rawSpec.split(/(?<!-)-(?!-)/);
    if (parts.length >= 3) {
      const colorRaw = parts[parts.length - 1];
      const messageRaw = parts[parts.length - 2];
      const labelRaw = parts.slice(0, -2).join('-');
      const label = decodeShieldsSegment(labelRaw);
      const message = decodeShieldsSegment(messageRaw);
      if (label || message) {
        return {
          label,
          message,
          colorHex: resolveShieldsColor(colorRaw),
        };
      }
    } else if (parts.length === 2) {
      const message = decodeShieldsSegment(parts[0]);
      if (message) {
        return {
          label: '',
          message,
          colorHex: resolveShieldsColor(parts[1]),
        };
      }
    }
  }

  const fallbackText = (alt || '').trim();
  if (fallbackText) {
    return { label: '', message: fallbackText, colorHex: '#4f46e5' };
  }
  return null;
}

function stripControlAndWhitespace(input: string): string {
  let out = '';
  for (let i = 0; i < input.length; i++) {
    const code = input.charCodeAt(i);
    if (code <= 0x20 || code === 0x7f) continue;
    out += input[i];
  }
  return out;
}

export function sanitizeSafeHtmlUrl(rawUrl: string): string | null {
  const trimmed = rawUrl.trim();
  if (!trimmed) return null;
  const compact = stripControlAndWhitespace(trimmed);
  if (!compact) return null;
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(compact)) {
    if (/^(?:https?|mailto|file):/i.test(compact)) {
      return trimmed;
    }
    return null;
  }
  // Reject protocol-relative `//evil.com/...`
  if (compact.startsWith('//')) return null;
  return trimmed;
}

function parsePositiveIntInRange(raw: string, min: number, max: number): number | null {
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) return null;
  const n = Number(trimmed);
  if (!Number.isInteger(n) || n < min || n > max) return null;
  return n;
}

export function sanitizeHtmlElementProperties(
  tagName: string,
  rawAttrs: Record<string, string>
): Record<string, unknown> {
  const props: Record<string, unknown> = {};
  const attrs: Record<string, string> = {};
  for (const [k, v] of Object.entries(rawAttrs)) {
    attrs[k.toLowerCase()] = v;
  }

  if (
    tagName === 'div' ||
    tagName === 'p' ||
    tagName === 'td' ||
    tagName === 'th' ||
    tagName === 'tr' ||
    /^h[1-6]$/.test(tagName)
  ) {
    const align = (attrs.align || '').trim().toLowerCase();
    if (SAFE_ALIGN_VALUES.has(align)) {
      props.dataAlign = align;
    }
  }

  if (tagName === 'td' || tagName === 'th') {
    const colSpan = attrs.colspan ? parsePositiveIntInRange(attrs.colspan, 1, 20) : null;
    const rowSpan = attrs.rowspan ? parsePositiveIntInRange(attrs.rowspan, 1, 20) : null;
    if (colSpan !== null) props.colSpan = colSpan;
    if (rowSpan !== null) props.rowSpan = rowSpan;
    const width = (attrs.width || '').trim();
    if (SAFE_DIMENSION_RE.test(width)) {
      props.width = width;
    }
  }

  if (tagName === 'a') {
    const safeHref = attrs.href ? sanitizeSafeHtmlUrl(attrs.href) : null;
    if (safeHref) props.href = safeHref;
    if (attrs.title) props.title = attrs.title.slice(0, 300);
  }

  if (tagName === 'img') {
    const safeSrc = attrs.src ? sanitizeSafeHtmlUrl(attrs.src) : null;
    if (safeSrc) props.src = safeSrc;
    if (attrs.alt !== undefined) props.alt = attrs.alt.slice(0, 500);
    if (attrs.title) props.title = attrs.title.slice(0, 300);
    const width = (attrs.width || '').trim();
    const height = (attrs.height || '').trim();
    if (SAFE_DIMENSION_RE.test(width)) props.width = width;
    if (SAFE_DIMENSION_RE.test(height)) props.height = height;
  }

  if (tagName === 'source') {
    const media = (attrs.media || '').trim();
    if (SAFE_COLOR_SCHEME_MEDIA_RE.test(media)) {
      props.dataMedia = media.toLowerCase();
    }
    const rawSrcset = (attrs.srcset || '').trim();
    // Pick primary candidate URL (strip optional width/density descriptor like `2x`)
    const primaryUrl = rawSrcset.split(',')[0]?.trim().split(/\s+/)[0] || '';
    const safeSrcset = primaryUrl ? sanitizeSafeHtmlUrl(primaryUrl) : null;
    if (safeSrcset) {
      props.dataSrcset = safeSrcset;
    }
  }

  if (tagName === 'details' && 'open' in attrs) {
    props.open = true;
  }

  return props;
}

const SINGLE_OPEN_TAG_RE =
  /^<([a-zA-Z][a-zA-Z0-9-]*)((?:\s+[a-zA-Z_:][a-zA-Z0-9_.:-]*(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s"'=<>`]+))?)*)\s*(\/?)>$/;
const SINGLE_CLOSE_TAG_RE = /^<\/([a-zA-Z][a-zA-Z0-9-]*)\s*>$/;
const ATTR_TOKEN_RE = /([a-zA-Z_:][a-zA-Z0-9_.:-]*)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
const HTML_COMMENT_RE = /^<!--[\s\S]*-->$/;
const FIRST_TAG_RE = /<\/?([a-zA-Z][a-zA-Z0-9-]*)(?=[\s/>])/;

function decodeBasicEntities(value: string): string {
  return value
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');
}

function parseSingleTag(
  raw: string
): { tagName: string; attrs: Record<string, string>; selfClosing: boolean } | null {
  const m = raw.trim().match(SINGLE_OPEN_TAG_RE);
  if (!m) return null;
  const tagName = m[1].toLowerCase();
  const attrSource = m[2] || '';
  const selfClosing = m[3] === '/' || VOID_SAFE_HTML_TAGS.has(tagName);
  const attrs: Record<string, string> = {};
  ATTR_TOKEN_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = ATTR_TOKEN_RE.exec(attrSource)) !== null) {
    const key = match[1].toLowerCase();
    const val = match[2] ?? match[3] ?? match[4] ?? '';
    attrs[key] = decodeBasicEntities(val);
  }
  return { tagName, attrs, selfClosing };
}

function parseSingleCloseTag(raw: string): string | null {
  const m = raw.trim().match(SINGLE_CLOSE_TAG_RE);
  return m ? m[1].toLowerCase() : null;
}

export interface SimpleDomNodeLike {
  nodeType: number;
  nodeName: string;
  textContent?: string | null;
  attributes?: ArrayLike<{ name: string; value: string }>;
  childNodes?: ArrayLike<SimpleDomNodeLike>;
}

export type HtmlFragmentParser = (html: string) => ArrayLike<SimpleDomNodeLike> | null;

const STRIP_WHITESPACE_TEXT_PARENTS = new Set(['table', 'thead', 'tbody', 'tfoot', 'tr', 'picture']);

function convertDomNodeToSafeHast(node: SimpleDomNodeLike): HastNode[] {
  // TEXT_NODE = 3
  if (node.nodeType === 3) {
    const value = node.textContent ?? '';
    return value ? [{ type: 'text', value }] : [];
  }
  // ELEMENT_NODE = 1
  if (node.nodeType !== 1) return [];

  const tagName = node.nodeName.toLowerCase();
  if (DROPPED_DANGEROUS_TAGS.has(tagName)) {
    return [];
  }

  const children: HastNode[] = [];
  const rawChildren = node.childNodes;
  const stripWhitespace = STRIP_WHITESPACE_TEXT_PARENTS.has(tagName);
  if (rawChildren) {
    for (let i = 0; i < rawChildren.length; i++) {
      for (const child of convertDomNodeToSafeHast(rawChildren[i])) {
        if (stripWhitespace && child.type === 'text' && typeof child.value === 'string' && !child.value.trim()) {
          continue;
        }
        children.push(child);
      }
    }
  }

  if (!SAFE_HTML_TAGS.has(tagName)) {
    // Unknown container inside an allowlisted block: unwrap children safely without creating an unknown tag
    return children;
  }

  const rawAttrs: Record<string, string> = {};
  if (node.attributes) {
    for (let i = 0; i < node.attributes.length; i++) {
      const attr = node.attributes[i];
      rawAttrs[attr.name] = attr.value;
    }
  }
  const properties = sanitizeHtmlElementProperties(tagName, rawAttrs);

  return [
    {
      type: 'element',
      tagName,
      properties,
      children: VOID_SAFE_HTML_TAGS.has(tagName) ? [] : children,
    },
  ];
}

export function defaultBrowserHtmlFragmentParser(html: string): ArrayLike<SimpleDomNodeLike> | null {
  if (typeof DOMParser === 'undefined') return null;
  try {
    const doc = new DOMParser().parseFromString(html, 'text/html');
    return doc.body ? (doc.body.childNodes as unknown as ArrayLike<SimpleDomNodeLike>) : null;
  } catch {
    return null;
  }
}

const HTML_SCAN_TOKEN_RE =
  /<!--[\s\S]*?-->|<\/([a-zA-Z][a-zA-Z0-9-]*)\s*>|<([a-zA-Z][a-zA-Z0-9-]*)((?:\s+[a-zA-Z_:][a-zA-Z0-9_.:-]*(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s"'=<>`]+))?)*)\s*(\/?)>/g;
const VOID_DROPPED_DANGEROUS_TAGS = new Set(['embed', 'input', 'meta', 'link', 'base']);

function shouldParseHtmlBlock(trimmed: string): boolean {
  const firstTag = trimmed.match(FIRST_TAG_RE);
  if (!firstTag) return false;
  const tagName = firstTag[1].toLowerCase();
  return SAFE_HTML_TAGS.has(tagName);
}

/**
 * Splits a multi-tag raw HTML node into granular single-tag/text tokens ONLY when its allowlisted
 * tags are structurally unbalanced (e.g. GitHub Markdown `<details>\n<summary>More</summary>`
 * followed by a blank line and Markdown body before a separate `</details>` raw node, or trailing
 * closing blocks like `</summary>\n</details>`).
 * Self-contained balanced HTML blocks (e.g. `<div>...</div>`, `<p><picture>...</picture></p>`,
 * `<table>...</table>`) return `null` so they continue through the full DOMParser path unchanged.
 */
function splitUnbalancedRawHtml(raw: string): HastNode[] | null {
  const tokens: HastNode[] = [];
  const openStack: string[] = [];
  let unmatchedCloseCount = 0;
  let hasSafeTag = false;
  let lastIdx = 0;

  HTML_SCAN_TOKEN_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = HTML_SCAN_TOKEN_RE.exec(raw)) !== null) {
    if (match.index > lastIdx) {
      const textChunk = raw.slice(lastIdx, match.index);
      if (textChunk) {
        tokens.push({ type: 'text', value: decodeBasicEntities(textChunk) });
      }
    }

    const full = match[0];
    lastIdx = match.index + full.length;

    if (full.startsWith('<!--')) {
      continue;
    }

    const closeName = match[1]?.toLowerCase();
    if (closeName) {
      if (DROPPED_DANGEROUS_TAGS.has(closeName)) {
        continue;
      }
      if (SAFE_HTML_TAGS.has(closeName)) {
        hasSafeTag = true;
        tokens.push({ type: 'raw', value: full });
        const stackIdx = openStack.lastIndexOf(closeName);
        if (stackIdx !== -1) {
          openStack.length = stackIdx;
        } else {
          unmatchedCloseCount += 1;
        }
      } else {
        tokens.push({ type: 'text', value: full });
      }
      continue;
    }

    const openName = match[2].toLowerCase();
    const isSelfClosing = match[4] === '/';
    if (DROPPED_DANGEROUS_TAGS.has(openName)) {
      if (!isSelfClosing && !VOID_DROPPED_DANGEROUS_TAGS.has(openName)) {
        const closeRe = new RegExp(`</${openName}\\s*>`, 'i');
        const rest = raw.slice(lastIdx);
        const closeMatch = closeRe.exec(rest);
        lastIdx = closeMatch ? lastIdx + closeMatch.index + closeMatch[0].length : raw.length;
        HTML_SCAN_TOKEN_RE.lastIndex = lastIdx;
      }
      continue;
    }

    if (SAFE_HTML_TAGS.has(openName)) {
      hasSafeTag = true;
      tokens.push({ type: 'raw', value: full });
      if (!isSelfClosing && !VOID_SAFE_HTML_TAGS.has(openName)) {
        openStack.push(openName);
      }
    } else {
      tokens.push({ type: 'text', value: full });
    }
  }

  if (lastIdx < raw.length) {
    const trailing = raw.slice(lastIdx);
    if (trailing) {
      tokens.push({ type: 'text', value: decodeBasicEntities(trailing) });
    }
  }

  if (!hasSafeTag || (openStack.length === 0 && unmatchedCloseCount === 0)) {
    return null;
  }
  return tokens;
}

function expandUnbalancedRawNodes(children: HastNode[]): HastNode[] {
  let expanded: HastNode[] | null = null;
  for (let i = 0; i < children.length; i++) {
    const node = children[i];
    if (node.type === 'raw' && typeof node.value === 'string') {
      const trimmed = node.value.trim();
      if (
        trimmed &&
        !HTML_COMMENT_RE.test(trimmed) &&
        !parseSingleTag(trimmed) &&
        !parseSingleCloseTag(trimmed) &&
        shouldParseHtmlBlock(trimmed)
      ) {
        const tokens = splitUnbalancedRawHtml(trimmed);
        if (tokens && tokens.length > 0) {
          if (!expanded) expanded = children.slice(0, i);
          expanded.push(...tokens);
          continue;
        }
      }
    }
    if (expanded) expanded.push(node);
  }
  return expanded ?? children;
}

function transformChildren(children: HastNode[], parser: HtmlFragmentParser): HastNode[] {
  const normalizedChildren = expandUnbalancedRawNodes(children);
  const out: HastNode[] = [];

  for (let i = 0; i < normalizedChildren.length; i++) {
    const node = normalizedChildren[i];
    if (node.type !== 'raw' || typeof node.value !== 'string') {
      if ('children' in node && Array.isArray(node.children)) {
        out.push({
          ...node,
          children: transformChildren(node.children, parser),
        } as HastNode);
      } else {
        out.push(node);
      }
      continue;
    }

    const trimmed = node.value.trim();
    if (!trimmed) {
      out.push({ type: 'text', value: node.value });
      continue;
    }

    // Silently remove HTML comments (`<!-- ... -->`) inside Markdown files
    if (HTML_COMMENT_RE.test(trimmed)) {
      continue;
    }

    // 1. Standalone single tag (void/self-closing or paired open/close across Markdown nodes)
    const singleOpen = parseSingleTag(trimmed);
    if (singleOpen) {
      if (!SAFE_HTML_TAGS.has(singleOpen.tagName)) {
        // Preserve non-allowlisted angle-bracket text (e.g. `<id>`, `<Tailscale-IP>`, `<script>`) as literal text
        out.push(node);
        continue;
      }

      const props = sanitizeHtmlElementProperties(singleOpen.tagName, singleOpen.attrs);
      if (singleOpen.selfClosing) {
        out.push({
          type: 'element',
          tagName: singleOpen.tagName,
          properties: props,
          children: [],
        });
        continue;
      }

      // Scan ahead for matching closing tag at the same nesting depth
      let depth = 1;
      let matchIdx = -1;
      for (let j = i + 1; j < normalizedChildren.length; j++) {
        const candidate = normalizedChildren[j];
        if (candidate.type !== 'raw' || typeof candidate.value !== 'string') continue;
        const candTrim = candidate.value.trim();
        const nestedOpen = parseSingleTag(candTrim);
        if (nestedOpen && !nestedOpen.selfClosing && nestedOpen.tagName === singleOpen.tagName) {
          depth += 1;
          continue;
        }
        const nestedClose = parseSingleCloseTag(candTrim);
        if (nestedClose === singleOpen.tagName) {
          depth -= 1;
          if (depth === 0) {
            matchIdx = j;
            break;
          }
        }
      }

      if (matchIdx > i) {
        const innerNodes = transformChildren(normalizedChildren.slice(i + 1, matchIdx), parser);
        out.push({
          type: 'element',
          tagName: singleOpen.tagName,
          properties: props,
          children: innerNodes,
        });
        i = matchIdx;
        continue;
      }

      // Unpaired open tag: leave untouched as literal text so nothing is swallowed
      out.push(node);
      continue;
    }

    // Unmatched closing tag stays literal text
    if (parseSingleCloseTag(trimmed)) {
      out.push(node);
      continue;
    }

    // 2. Multi-tag HTML block (e.g. `<div align="center">...</div>`, `<p><picture>...</picture></p>`, `<table>...</table>`)
    if (shouldParseHtmlBlock(trimmed)) {
      const parsedDomNodes = parser(trimmed);
      if (parsedDomNodes && parsedDomNodes.length > 0) {
        for (let k = 0; k < parsedDomNodes.length; k++) {
          out.push(...convertDomNodeToSafeHast(parsedDomNodes[k]));
        }
        continue;
      }
    }

    out.push(node);
  }

  return out;
}

export function transformSafeHtmlTree(
  tree: HastRootNode,
  parser: HtmlFragmentParser = defaultBrowserHtmlFragmentParser
): HastRootNode {
  tree.children = transformChildren(tree.children, parser);
  return tree;
}

/**
 * Unified rehype plugin compatible with `react-markdown`'s `rehypePlugins`.
 */
export function rehypeSafeHtml() {
  return (tree: HastRootNode) => {
    transformSafeHtmlTree(tree);
  };
}
