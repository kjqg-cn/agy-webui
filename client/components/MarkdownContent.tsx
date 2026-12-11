import React, { useState } from 'react';
import ReactMarkdown, { defaultUrlTransform } from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { Check, Copy, FileCode2 } from 'lucide-react';
import type { FilePreviewRequest } from '@shared/protocol';
import { copyText } from '../lib/clipboard';
import { parseFileLinkHref } from '../lib/fileLinks';
import { useHighlightedLines } from '../lib/highlightLoader';
import {
  isMermaidLanguage,
  normalizeHighlightLanguage,
  shouldHighlightCode,
} from '../lib/highlightMeta';
import { MermaidBlock } from './MermaidBlock';

export const MarkdownContent = React.memo(function MarkdownContent({
  text,
  onOpenFile,
  baseFilePath,
}: {
  text: string;
  onOpenFile?: (req: FilePreviewRequest, sourceEl?: HTMLElement) => void;
  baseFilePath?: string;
}) {
  return (
    <ReactMarkdown
      remarkPlugins={[remarkGfm]}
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
