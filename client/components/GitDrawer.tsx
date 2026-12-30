import React, { useEffect, useRef, useState } from 'react';
import { FileCode2, GitBranch, Loader2, RefreshCw, X } from 'lucide-react';
import type { FilePreviewRequest, GitStatusSummary } from '@shared/protocol';
import { api } from '../lib/api';
import { isCaseInsensitiveWorkspace, resolveMatchingGitFilePath } from '../lib/fileLinks';

export interface GitDrawerTargetFile {
  path: string | null;
  seq: number;
}

export interface GitDiffPaneProps {
  active: boolean;
  cwd: string;
  gitStatus: GitStatusSummary | null;
  targetFile?: GitDrawerTargetFile | null;
  onRefreshStatus: () => void;
  onOpenFile?: (req: FilePreviewRequest, sourceEl?: HTMLElement) => void;
}

interface GitDrawerProps {
  open: boolean;
  cwd: string;
  gitStatus: GitStatusSummary | null;
  targetFile?: GitDrawerTargetFile | null;
  onRefreshStatus: () => void;
  onOpenFile?: (req: FilePreviewRequest, sourceEl?: HTMLElement) => void;
  onClose: () => void;
}

function normalizeGitRelPath(raw: string): string {
  return raw.trim().replace(/\\/g, '/').replace(/^\.\//, '');
}

export function GitDiffPane({
  active,
  cwd,
  gitStatus,
  targetFile,
  onRefreshStatus,
  onOpenFile,
}: GitDiffPaneProps) {
  const caseInsensitiveWs = isCaseInsensitiveWorkspace(cwd);
  const [selectedFile, setSelectedFile] = useState<string | undefined>(() =>
    targetFile?.path ? resolveMatchingGitFilePath(targetFile.path, gitStatus?.files, cwd) || undefined : undefined
  );
  const [appliedTargetSeq, setAppliedTargetSeq] = useState<number>(() => targetFile?.seq ?? 0);
  const [diffData, setDiffData] = useState<{ diff: string; stagedDiff: string }>({ diff: '', stagedDiff: '' });
  const [diffError, setDiffError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [refreshTick, setRefreshTick] = useState(0);
  const fileBtnRefs = useRef<Map<string, HTMLButtonElement>>(new Map());
  const prevCwdRef = useRef(cwd);

  // Reset selected file filter only when workspace actually changes (preserve initial targetFile on first mount)
  useEffect(() => {
    if (prevCwdRef.current !== cwd) {
      prevCwdRef.current = cwd;
      setSelectedFile(undefined);
      setDiffData({ diff: '', stagedDiff: '' });
      setDiffError(null);
    }
  }, [cwd]);

  // Apply external targetFile focus requests (e.g. from TurnChangesBar "查看 Diff", FileTree, or TopBar "全部改动")
  useEffect(() => {
    if (!active || !targetFile || targetFile.seq === appliedTargetSeq) return;
    setAppliedTargetSeq(targetFile.seq);
    setSelectedFile(
      targetFile.path ? resolveMatchingGitFilePath(targetFile.path, gitStatus?.files, cwd) || undefined : undefined
    );
    setRefreshTick((t) => t + 1);
  }, [active, targetFile, appliedTargetSeq, gitStatus?.files, cwd]);

  // Align selectedFile casing when fresh gitStatus arrives after pane opens (Windows only)
  useEffect(() => {
    if (!active || !selectedFile || !gitStatus?.files?.length) return;
    const matched = resolveMatchingGitFilePath(selectedFile, gitStatus.files, cwd);
    if (matched && matched !== selectedFile) {
      setSelectedFile(matched);
    }
  }, [active, selectedFile, gitStatus?.files, cwd]);

  // Scroll the focused file chip into view when opened or selection changes
  useEffect(() => {
    if (!active || !selectedFile) return;
    const btn = fileBtnRefs.current.get(selectedFile);
    if (btn && typeof btn.scrollIntoView === 'function') {
      btn.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    }
  }, [active, selectedFile, gitStatus?.files]);

  useEffect(() => {
    if (!active || !cwd || gitStatus?.isRepo === false) {
      setLoading(false);
      return;
    }
    if (targetFile && targetFile.seq !== appliedTargetSeq) return;
    const controller = new AbortController();
    let cancelled = false;
    setLoading(true);
    setDiffError(null);
    void api
      .getGitDiff(cwd, selectedFile, controller.signal)
      .then((res) => {
        if (!cancelled && !controller.signal.aborted) {
          setDiffData(res);
          setDiffError(null);
        }
      })
      .catch((err) => {
        if (cancelled || controller.signal.aborted) return;
        if (err instanceof DOMException && err.name === 'AbortError') return;
        setDiffData({ diff: '', stagedDiff: '' });
        setDiffError(err instanceof Error ? err.message : '读取 Git 差异失败');
      })
      .finally(() => {
        if (!cancelled && !controller.signal.aborted) setLoading(false);
      });
    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [active, cwd, gitStatus?.isRepo, selectedFile, refreshTick, targetFile, appliedTargetSeq]);

  const combinedDiff = [
    diffData.stagedDiff ? `# === Staged Changes ===\n${diffData.stagedDiff}` : '',
    diffData.diff ? `# === Unstaged Changes ===\n${diffData.diff}` : '',
  ]
    .filter(Boolean)
    .join('\n\n');

  if (!cwd) {
    return (
      <div className="flex flex-1 flex-col items-center justify-center gap-2 px-4 py-12 text-center text-xs text-slate-400 dark:text-slate-500">
        <GitBranch className="h-6 w-6 opacity-50" />
        <span>请先在左侧选择一个受信任工作空间</span>
      </div>
    );
  }

  if (gitStatus && !gitStatus.isRepo) {
    return (
      <div className="flex flex-1 flex-col items-center justify-center gap-2 px-5 py-12 text-center text-xs text-slate-400 dark:text-slate-500">
        <GitBranch className="h-6 w-6 opacity-50" />
        <div className="font-medium text-slate-600 dark:text-slate-300">当前工作空间不是 Git 仓库</div>
        <button
          type="button"
          onClick={onRefreshStatus}
          className="mt-1 inline-flex items-center gap-1 rounded-lg border border-slate-200 px-2.5 py-1 text-[11px] font-medium text-slate-600 transition hover:bg-slate-100 dark:border-slate-700 dark:text-slate-300 dark:hover:bg-slate-800"
        >
          <RefreshCw className="h-3 w-3" />
          <span>重新检测</span>
        </button>
      </div>
    );
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      {/* Compact Branch + Refresh Sub-header */}
      <div className="flex shrink-0 items-center justify-between gap-2 border-b border-slate-100 px-3 py-2 dark:border-slate-800/80">
        <div className="flex min-w-0 items-center gap-1.5">
          <GitBranch className="h-3.5 w-3.5 shrink-0 text-sky-500" />
          {gitStatus?.branch ? (
            <span className="truncate rounded bg-slate-100 px-1.5 py-0.5 font-mono text-[11px] font-medium text-slate-700 dark:bg-slate-800 dark:text-slate-200">
              {gitStatus.branch}
            </span>
          ) : (
            <span className="text-xs text-slate-500 dark:text-slate-400">Git 变更</span>
          )}
          {gitStatus && (gitStatus.ahead > 0 || gitStatus.behind > 0) && (
            <span className="shrink-0 font-mono text-[10px] text-slate-400 dark:text-slate-500">
              {gitStatus.ahead > 0 ? `↑${gitStatus.ahead}` : ''}
              {gitStatus.ahead > 0 && gitStatus.behind > 0 ? ' ' : ''}
              {gitStatus.behind > 0 ? `↓${gitStatus.behind}` : ''}
            </span>
          )}
        </div>
        <div className="flex shrink-0 items-center gap-1">
          {selectedFile && onOpenFile && (
            <button
              type="button"
              onClick={(e) => onOpenFile({ path: selectedFile, cwd }, e.currentTarget)}
              className="inline-flex items-center gap-1 rounded-lg border border-slate-200 bg-slate-50 px-2 py-1 text-[11px] font-medium text-slate-600 transition hover:bg-slate-100 hover:text-indigo-600 dark:border-slate-700 dark:bg-slate-950/70 dark:text-slate-300 dark:hover:bg-slate-800 dark:hover:text-sky-300"
              title={`在文件预览抽屉打开 ${selectedFile}`}
            >
              <FileCode2 className="h-3 w-3" />
              <span>查看文件</span>
            </button>
          )}
          <button
            type="button"
            onClick={() => {
              onRefreshStatus();
              setRefreshTick((t) => t + 1);
            }}
            disabled={loading}
            className="flex h-7 w-7 items-center justify-center rounded-lg text-slate-500 transition hover:bg-slate-100 hover:text-slate-800 disabled:opacity-40 dark:text-slate-400 dark:hover:bg-slate-800 dark:hover:text-slate-200"
            title="刷新 Git 状态与 Diff"
            aria-label="刷新 Git 状态与 Diff"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} />
          </button>
        </div>
      </div>

      {/* Changed Files Bar */}
      <div className="max-h-36 shrink-0 overflow-y-auto border-b border-slate-200 p-2.5 dark:border-slate-800">
        <div className="flex flex-wrap gap-1.5">
          <button
            type="button"
            onClick={() => setSelectedFile(undefined)}
            className={`rounded-lg px-2 py-1 text-xs font-medium transition ${
              !selectedFile
                ? 'bg-indigo-600 text-white'
                : 'bg-slate-100 text-slate-700 hover:bg-slate-200 dark:bg-slate-800 dark:text-slate-300 dark:hover:bg-slate-700'
            }`}
          >
            全部改动 ({gitStatus?.changedCount ?? 0})
          </button>
          {(gitStatus?.files || []).map((f) => (
            <button
              key={f.path}
              ref={(el) => {
                if (el) fileBtnRefs.current.set(f.path, el);
                else fileBtnRefs.current.delete(f.path);
              }}
              type="button"
              onClick={() => setSelectedFile(f.path)}
              className={`flex items-center gap-1.5 rounded-lg px-2 py-1 font-mono text-[11px] transition ${
                selectedFile === f.path
                  ? 'bg-indigo-600 text-white'
                  : 'bg-slate-100 text-slate-700 hover:bg-slate-200 dark:bg-slate-800 dark:text-slate-300 dark:hover:bg-slate-700'
              }`}
              title={f.path}
            >
              <span className="font-bold text-amber-400">{f.status}</span>
              <span className="max-w-44 truncate">{f.path}</span>
            </button>
          ))}
        </div>
      </div>

      {/* Diff Body */}
      <div className="agy-code-scroll flex-1 overflow-auto bg-slate-50 font-mono text-xs leading-relaxed dark:bg-slate-950">
        {loading ? (
          <div className="flex items-center gap-2 p-3 text-slate-500 dark:text-slate-400">
            <Loader2 className="h-4 w-4 animate-spin" />
            正在加载 Diff...
          </div>
        ) : diffError ? (
          <div className="m-3 rounded-xl border border-rose-500/30 bg-rose-500/10 p-3 font-sans text-xs text-rose-700 dark:text-rose-300">
            {diffError}
          </div>
        ) : !combinedDiff ? (
          <div className="space-y-2 p-3 font-sans text-xs text-slate-500 dark:text-slate-400">
            {selectedFile ? (
              <>
                <div>
                  {gitStatus?.files.some((f) => {
                    const normFile = normalizeGitRelPath(f.path);
                    const normSelected = normalizeGitRelPath(selectedFile);
                    const pathMatches = caseInsensitiveWs
                      ? normFile.toLowerCase() === normSelected.toLowerCase()
                      : normFile === normSelected;
                    return pathMatches && f.status.includes('?');
                  }) ? (
                    <>
                      文件 <code className="font-mono text-slate-700 dark:text-slate-200">{selectedFile}</code>{' '}
                      为未追踪的新文件，暂无 Git Diff（可点上方「查看文件」预览全文）。
                    </>
                  ) : (
                    <>
                      文件 <code className="font-mono text-slate-700 dark:text-slate-200">{selectedFile}</code>{' '}
                      当前无未提交差异（可能已被 .gitignore 忽略、已提交、已还原或无文本变更）。
                    </>
                  )}
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    onClick={() => setSelectedFile(undefined)}
                    className="inline-flex items-center rounded-lg border border-slate-300 bg-white px-2.5 py-1 text-xs font-medium text-slate-700 transition hover:bg-slate-100 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200 dark:hover:bg-slate-800"
                  >
                    查看全部改动
                  </button>
                  {onOpenFile && (
                    <button
                      type="button"
                      onClick={(e) => onOpenFile({ path: selectedFile, cwd }, e.currentTarget)}
                      className="inline-flex items-center gap-1 rounded-lg border border-indigo-500/40 bg-indigo-500/10 px-2.5 py-1 text-xs font-medium text-indigo-700 transition hover:bg-indigo-500/20 dark:border-sky-400/40 dark:bg-sky-500/10 dark:text-sky-300"
                    >
                      <FileCode2 className="h-3.5 w-3.5" />
                      <span>预览文件内容</span>
                    </button>
                  )}
                </div>
              </>
            ) : (
              <div>当前无已追踪文件的文本差异（未追踪的新文件可在文件树或上方列表中预览）。</div>
            )}
          </div>
        ) : (
          <div className="w-max min-w-full py-3">
            {combinedDiff.split('\n').map((line, i) => {
              let color = 'text-slate-700 dark:text-slate-300';
              if (line.startsWith('+') && !line.startsWith('+++'))
                color = 'bg-emerald-500/15 text-emerald-800 dark:text-emerald-300';
              else if (line.startsWith('-') && !line.startsWith('---'))
                color = 'bg-rose-500/15 text-rose-800 dark:text-rose-300';
              else if (line.startsWith('@@')) color = 'text-sky-700 dark:text-sky-400';
              else if (line.startsWith('diff ') || line.startsWith('# ==='))
                color = 'font-bold text-indigo-700 dark:text-indigo-300';
              return (
                <div key={i} className={`whitespace-pre px-3 ${color}`}>
                  {line || ' '}
                </div>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
}

export function GitDrawer({
  open,
  cwd,
  gitStatus,
  targetFile,
  onRefreshStatus,
  onOpenFile,
  onClose,
}: GitDrawerProps) {
  const [entered, setEntered] = useState(false);
  const overlayRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!open) {
      setEntered(false);
      return;
    }
    let raf2 = 0;
    const raf1 = window.requestAnimationFrame(() => {
      raf2 = window.requestAnimationFrame(() => setEntered(true));
    });
    return () => {
      window.cancelAnimationFrame(raf1);
      if (raf2) window.cancelAnimationFrame(raf2);
    };
  }, [open]);

  const visible = open && entered;

  useEffect(() => {
    const el = overlayRef.current as (HTMLDivElement & { inert?: boolean }) | null;
    if (el) el.inert = !open;
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [open, onClose]);

  return (
    <div
      ref={overlayRef}
      className={`fixed inset-0 z-50 flex justify-end transition-opacity duration-200 ease-out ${
        visible ? 'pointer-events-auto opacity-100' : 'pointer-events-none opacity-0'
      }`}
      aria-hidden={!open}
    >
      <div
        className="fixed inset-0 bg-slate-950/60 backdrop-blur-xs transition-opacity duration-200"
        onClick={onClose}
      />
      <div
        className={`relative z-10 flex h-full w-full max-w-2xl flex-col border-l border-slate-200 bg-white shadow-2xl transition-transform duration-300 ease-[cubic-bezier(0.22,1,0.36,1)] dark:border-slate-800 dark:bg-slate-900 ${
          visible ? 'translate-x-0' : 'translate-x-full'
        }`}
      >
        <div className="flex items-center justify-between border-b border-slate-200 px-4 py-3 dark:border-slate-800">
          <div className="flex items-center gap-2">
            <GitBranch className="h-4 w-4 text-sky-500" />
            <span className="text-sm font-semibold text-slate-900 dark:text-slate-100">Git 变更审查</span>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="rounded-lg p-1.5 text-slate-500 hover:bg-slate-100 dark:hover:bg-slate-800"
            aria-label="关闭 Git 变更审查"
          >
            <X className="h-4 w-4" />
          </button>
        </div>
        <GitDiffPane
          active={open}
          cwd={cwd}
          gitStatus={gitStatus}
          targetFile={targetFile}
          onRefreshStatus={onRefreshStatus}
          onOpenFile={onOpenFile}
        />
      </div>
    </div>
  );
}
