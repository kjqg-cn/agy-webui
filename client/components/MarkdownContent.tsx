import React, { useEffect, useState } from 'react';
import ReactMarkdown, { defaultUrlTransform } from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { Check, Copy, ExternalLink, FileCode2, Image as ImageIcon } from 'lucide-react';
import type { FilePreviewRequest } from '@shared/protocol';
import { api } from '../lib/api';
import { copyText } from '../lib/clipboard';
import { parseFileLinkHref, toDisplayRelativePath } from '../lib/fileLinks';
import { useHighlightedLines } from '../lib/highlightLoader';
import {
  isMermaidLanguage,
  normalizeHighlightLanguage,
  shouldHighlightCode,
} from '../lib/highlightMeta';
import {
  parseShieldsBadge,
  rehypeSafeHtml,
  type HastElementNode,
  type HastNode,
} from '../lib/markdownSafeHtml';
import type { ImagePreviewTarget } from './ImageLightbox';
import { MermaidBlock } from './MermaidBlock';

const REMARK_PLUGINS = [remarkGfm];
const SAFE_HTML_REHYPE_PLUGINS = [rehypeSafeHtml];
const EMPTY_REHYPE_PLUGINS: never[] = [];

function normalizeCssDimension(raw: string | number | undefined): string | undefined {
  if (raw === undefined || raw === null) return undefined;
  const s = String(raw).trim();
  if (!s) return undefined;
  if (/^\d+$/.test(s)) return `${s}px`;
  if (/^(?:\d+px|(?:100|[1-9]\d?)%)$/.test(s)) return s;
  return undefined;
}

function safeDecodeUriComponent(raw: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

function resolveWorkspaceImageSrc(
  rawSrc: string | undefined,
  baseFilePath?: string,
  workspaceCwd?: string
): { url: string; displayName: string; copyPath: string } | null {
  if (!rawSrc) return null;
  const trimmed = rawSrc.trim();
  if (!trimmed || /^https?:\/\//i.test(trimmed) || /^data:/i.test(trimmed)) {
    return null;
  }

  const parsed = parseFileLinkHref(trimmed, baseFilePath);
  if (parsed?.path) {
    const cleanName = parsed.path.replace(/\\/g, '/').split('/').pop() || trimmed;
    const copyPath = toDisplayRelativePath(parsed.path, workspaceCwd) || parsed.path;
    return {
      url: api.getWorkspaceImageUrl(parsed.path, workspaceCwd),
      displayName: cleanName,
      copyPath,
    };
  }

  // Fallback for relative paths when `workspaceCwd` is known without an absolute `baseFilePath`
  if (
    workspaceCwd &&
    !trimmed.startsWith('/') &&
    !trimmed.startsWith('\\') &&
    !trimmed.startsWith('#') &&
    !/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(trimmed)
  ) {
    const rawRel = trimmed.split(/[?#]/)[0].trim();
    const cleanRel = safeDecodeUriComponent(rawRel).trim();
    if (!cleanRel || cleanRel.endsWith('/') || cleanRel.endsWith('\\')) return null;
    const normalizedRel = cleanRel.replace(/\\/g, '/').replace(/^\.\//, '');
    const cleanName = normalizedRel.split('/').pop() || normalizedRel;
    return {
      url: api.getWorkspaceImageUrl(cleanRel, workspaceCwd),
      displayName: cleanName,
      copyPath: normalizedRel || cleanName,
    };
  }

  return null;
}

function useDocumentDark(): boolean {
  const [isDark, setIsDark] = useState<boolean>(() =>
    typeof document !== 'undefined' ? document.documentElement.classList.contains('dark') : false
  );

  useEffect(() => {
    if (typeof document === 'undefined' || typeof MutationObserver === 'undefined') return;
    const root = document.documentElement;
    const sync = () => setIsDark(root.classList.contains('dark'));
    sync();
    const observer = new MutationObserver(sync);
    observer.observe(root, { attributes: true, attributeFilter: ['class'] });
    return () => observer.disconnect();
  }, []);

  return isDark;
}

function MarkdownImage({
  src,
  alt,
  title,
  width,
  height,
  baseFilePath,
  workspaceCwd,
  onPreviewImage,
}: {
  src?: string;
  alt?: string;
  title?: string;
  width?: string | number;
  height?: string | number;
  baseFilePath?: string;
  workspaceCwd?: string;
  onPreviewImage?: (target: ImagePreviewTarget, sourceEl?: HTMLElement) => void;
}) {
  const [loadFailed, setLoadFailed] = useState(false);

  useEffect(() => {
    setLoadFailed(false);
  }, [src, baseFilePath, workspaceCwd]);

  const trimmedSrc = (src || '').trim();
  const isExternal = /^https?:\/\//i.test(trimmedSrc);

  // External images: never issue remote fetches (preserves strict CSP `img-src 'self' data: blob:`)
  if (isExternal) {
    const shields = parseShieldsBadge(trimmedSrc, alt);
    if (shields) {
      return (
        <span
          title={title || alt || trimmedSrc}
          className="mx-0.5 my-0.5 inline-flex items-center overflow-hidden rounded text-[11px] font-medium leading-none shadow-xs align-middle"
        >
          {shields.label && (
            <span className="bg-slate-700 px-1.5 py-1 text-white dark:bg-slate-800">{shields.label}</span>
          )}
          <span
            style={{ backgroundColor: shields.colorHex, textShadow: '0 1px 1px rgb(0 0 0 / 0.25)' }}
            className="px-1.5 py-1 text-white"
          >
            {shields.message}
          </span>
        </span>
      );
    }

    return (
      <a
        href={trimmedSrc}
        target="_blank"
        rel="noopener noreferrer"
        title={title || trimmedSrc}
        className="mx-0.5 my-1 inline-flex max-w-full items-center gap-1.5 rounded-lg border border-slate-200 bg-slate-100/80 px-2.5 py-1 text-xs text-slate-600 no-underline transition hover:border-indigo-400 hover:text-indigo-600 dark:border-slate-700 dark:bg-slate-800/80 dark:text-slate-300 dark:hover:border-indigo-400 dark:hover:text-indigo-300"
      >
        <ImageIcon className="h-3.5 w-3.5 shrink-0 opacity-75" />
        <span className="truncate">{alt || trimmedSrc}</span>
        <ExternalLink className="h-3 w-3 shrink-0 opacity-60" />
      </a>
    );
  }

  const localImage = resolveWorkspaceImageSrc(trimmedSrc, baseFilePath, workspaceCwd);
  if (!localImage || loadFailed) {
    return (
      <span
        title={title || trimmedSrc}
        className="mx-0.5 my-1 inline-flex max-w-full items-center gap-1.5 rounded-lg border border-dashed border-slate-300 bg-slate-100/70 px-2.5 py-1 text-xs text-slate-500 dark:border-slate-700 dark:bg-slate-800/60 dark:text-slate-400"
      >
        <ImageIcon className="h-3.5 w-3.5 shrink-0 opacity-70" />
        <span className="truncate">{alt || localImage?.displayName || trimmedSrc || '图片'}</span>
      </span>
    );
  }

  const cssWidth = normalizeCssDimension(width);
  const cssHeight = normalizeCssDimension(height);
  const numericWidth = cssWidth && cssWidth.endsWith('px') ? parseInt(cssWidth, 10) : null;
  const isSmallIcon = numericWidth !== null && numericWidth <= 80;
  const canLightbox = Boolean(onPreviewImage && !isSmallIcon);

  return (
    <img
      src={localImage.url}
      alt={alt || localImage.displayName}
      title={title || alt || localImage.displayName}
      loading="lazy"
      decoding="async"
      onError={() => setLoadFailed(true)}
      onClick={(e) => {
        if (!canLightbox || !onPreviewImage) return;
        if (e.currentTarget.closest('a')) return;
        onPreviewImage(
          {
            kind: 'image',
            src: localImage.url,
            name: alt || localImage.displayName,
            copyPath: localImage.copyPath,
          },
          e.currentTarget
        );
      }}
      style={{
        ...(cssWidth ? { width: cssWidth } : {}),
        ...(cssHeight ? { height: cssHeight } : { height: 'auto' }),
      }}
      className={`inline-block max-w-full align-middle ${
        isSmallIcon
          ? 'rounded-lg'
          : 'rounded-lg border border-slate-200/80 shadow-xs dark:border-slate-700/80'
      } ${canLightbox ? 'cursor-zoom-in transition hover:opacity-95' : ''}`}
    />
  );
}

function MarkdownPicture({
  node,
  baseFilePath,
  workspaceCwd,
  onPreviewImage,
}: {
  node?: HastElementNode;
  baseFilePath?: string;
  workspaceCwd?: string;
  onPreviewImage?: (target: ImagePreviewTarget, sourceEl?: HTMLElement) => void;
}) {
  const isDark = useDocumentDark();
  const childElements = ((node?.children || []) as HastNode[]).filter(
    (c): c is HastElementNode => c.type === 'element'
  );

  let darkSrc: string | undefined;
  let lightSrc: string | undefined;
  let imgProps: Record<string, unknown> | null = null;

  for (const child of childElements) {
    if (child.tagName === 'source') {
      const media = typeof child.properties?.dataMedia === 'string' ? child.properties.dataMedia : '';
      const srcset = typeof child.properties?.dataSrcset === 'string' ? child.properties.dataSrcset : '';
      if (!srcset) continue;
      if (media.includes('dark')) darkSrc = srcset;
      else if (media.includes('light')) lightSrc = srcset;
    } else if (child.tagName === 'img') {
      imgProps = child.properties || {};
    }
  }

  const fallbackSrc = typeof imgProps?.src === 'string' ? imgProps.src : undefined;
  const resolvedSrc = (isDark ? darkSrc : lightSrc) || fallbackSrc || lightSrc || darkSrc;
  if (!resolvedSrc) return null;

  return (
    <MarkdownImage
      src={resolvedSrc}
      alt={typeof imgProps?.alt === 'string' ? imgProps.alt : undefined}
      title={typeof imgProps?.title === 'string' ? imgProps.title : undefined}
      width={typeof imgProps?.width === 'string' || typeof imgProps?.width === 'number' ? imgProps.width : undefined}
      height={typeof imgProps?.height === 'string' || typeof imgProps?.height === 'number' ? imgProps.height : undefined}
      baseFilePath={baseFilePath}
      workspaceCwd={workspaceCwd}
      onPreviewImage={onPreviewImage}
    />
  );
}

export const MarkdownContent = React.memo(function MarkdownContent({
  text,
  onOpenFile,
  baseFilePath,
  workspaceCwd,
  allowSafeHtml = false,
  onPreviewImage,
}: {
  text: string;
  onOpenFile?: (req: FilePreviewRequest, sourceEl?: HTMLElement) => void;
  baseFilePath?: string;
  workspaceCwd?: string;
  allowSafeHtml?: boolean;
  onPreviewImage?: (target: ImagePreviewTarget, sourceEl?: HTMLElement) => void;
}) {
  return (
    <ReactMarkdown
      remarkPlugins={REMARK_PLUGINS}
      rehypePlugins={allowSafeHtml ? SAFE_HTML_REHYPE_PLUGINS : EMPTY_REHYPE_PLUGINS}
      urlTransform={(url) => (/^file:\/\//i.test(url) ? url : defaultUrlTransform(url))}
      components={{
        a({ href, children }) {
          const fileReq = parseFileLinkHref(href, baseFilePath);
          if (fileReq && onOpenFile) {
            const lineBadge = fileReq.startLine
              ? fileReq.endLine && fileReq.endLine !== fileReq.startLine
                ? `L${fileReq.startLine}-${fileReq.endLine}`
                : `L${fileReq.startLine}`
              : '';
            return (
              <button
                type="button"
                data-agy-file-link="1"
                onClick={(e) => onOpenFile(fileReq, e.currentTarget)}
                title={fileReq.path}
                className="mx-0.5 inline-flex items-center gap-1 rounded-md border border-indigo-500/30 bg-indigo-500/10 px-1.5 py-0.5 align-baseline font-mono text-[0.82em] font-medium text-indigo-600 no-underline transition hover:bg-indigo-500/20 dark:text-sky-300"
              >
                <FileCode2 className="h-3 w-3 shrink-0" />
                <span>{children}</span>
                {lineBadge && !String(children).includes(lineBadge) && (
                  <span className="rounded bg-indigo-500/15 px-1 text-[0.88em] opacity-85">{lineBadge}</span>
                )}
              </button>
            );
          }

          if (href && /^https?:\/\//i.test(href)) {
            return (
              <a href={href} target="_blank" rel="noopener noreferrer">
                {children}
              </a>
            );
          }

          return (
            <span className="font-mono text-indigo-500 dark:text-sky-300">
              {children}
            </span>
          );
        },
        img({ src, alt, title, width, height }) {
          return (
            <MarkdownImage
              src={src}
              alt={alt}
              title={title}
              width={width}
              height={height}
              baseFilePath={baseFilePath}
              workspaceCwd={workspaceCwd}
              onPreviewImage={onPreviewImage}
            />
          );
        },
        picture({ node }) {
          return (
            <MarkdownPicture
              node={node as unknown as HastElementNode}
              baseFilePath={baseFilePath}
              workspaceCwd={workspaceCwd}
              onPreviewImage={onPreviewImage}
            />
          );
        },
        source() {
          return null;
        },
        code({ className, children, ...props }) {
          const isBlock = Boolean(className) || String(children).includes('\n');
          if (!isBlock) {
            return (
              <code
                className="rounded bg-slate-200/80 px-1.5 py-0.5 font-mono text-[0.82em] text-indigo-700 dark:bg-slate-800 dark:text-sky-300"
                {...props}
              >
                {children}
              </code>
            );
          }
          const lang = (className || '').replace(/^language-/, '');
          const codeText = String(children).replace(/\n$/, '');
          if (isMermaidLanguage(lang)) {
            return <MermaidBlock code={codeText} />;
          }
          return <CodeBlock code={codeText} lang={lang} />;
        },
      }}
    >
      {text}
    </ReactMarkdown>
  );
});

const CodeBlock = React.memo(function CodeBlock({ code, lang }: { code: string; lang: string }) {
  const [copied, setCopied] = useState(false);
  const highlightedLines = useHighlightedLines(code, lang, 'codeblock');
  const isTooLargeForHighlight = Boolean(
    normalizeHighlightLanguage(lang) && !shouldHighlightCode(code, 'codeblock')
  );

  const handleCopy = () => {
    void copyText(code).then((ok) => {
      if (!ok) return;
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1500);
    });
  };

  return (
    <div className="my-2.5 overflow-hidden rounded-xl border border-slate-200 bg-slate-50 dark:border-slate-800 dark:bg-slate-950">
      <div className="flex items-center justify-between gap-2 border-b border-slate-200 bg-slate-100/90 px-3 py-1 text-[11px] text-slate-600 dark:border-slate-800 dark:bg-slate-900 dark:text-slate-400">
        <div className="flex min-w-0 items-center gap-1.5">
          <span className="truncate font-mono">{lang || 'code'}</span>
          {isTooLargeForHighlight && (
            <span className="shrink-0 rounded bg-slate-200/80 px-1 py-0.5 text-[10px] text-slate-500 dark:bg-slate-800 dark:text-slate-400">
              纯文本
            </span>
          )}
        </div>
        <button
          type="button"
          onClick={handleCopy}
          className="flex shrink-0 items-center gap-1 rounded px-1.5 py-0.5 text-slate-600 transition hover:bg-slate-200/80 hover:text-slate-900 dark:text-slate-300 dark:hover:bg-slate-800 dark:hover:text-slate-100"
        >
          {copied ? <Check className="h-3 w-3 text-emerald-500" /> : <Copy className="h-3 w-3" />}
          <span>{copied ? '已复制' : '复制'}</span>
        </button>
      </div>
      <pre className="agy-code-scroll overflow-x-auto p-3 font-mono text-xs leading-relaxed text-slate-800 dark:text-slate-100">
        <code>
          {highlightedLines
            ? highlightedLines.map((lineTokens, lineIdx) => (
                <React.Fragment key={lineIdx}>
                  {lineIdx > 0 ? '\n' : null}
                  {lineTokens.map((tok, tokIdx) =>
                    tok.className ? (
                      <span key={tokIdx} className={tok.className}>
                        {tok.text}
                      </span>
                    ) : (
                      <React.Fragment key={tokIdx}>{tok.text}</React.Fragment>
                    )
                  )}
                </React.Fragment>
              ))
            : code}
        </code>
      </pre>
    </div>
  );
});
