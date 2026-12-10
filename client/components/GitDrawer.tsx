import React, { useEffect, useRef, useState } from 'react';
import { GitBranch, Loader2, RefreshCw, X } from 'lucide-react';
import type { GitStatusSummary } from '@shared/protocol';
import { api } from '../lib/api';
import { isCaseInsensitiveWorkspace, resolveMatchingGitFilePath } from '../lib/fileLinks';

export interface GitDrawerTargetFile {
  path: string | null;
  seq: number;
}

interface GitDrawerProps {
  open: boolean;
  cwd: string;
  gitStatus: GitStatusSummary | null;
  targetFile?: GitDrawerTargetFile | null;
  onRefreshStatus: () => void;
  onClose: () => void;
}

function normalizeGitRelPath(raw: string): string {
  return raw.trim().replace(/\\/g, '/').replace(/^\.\//, '');
}

export function GitDrawer({ open, cwd, gitStatus, targetFile, onRefreshStatus, onClose }: GitDrawerProps) {
  const caseInsensitiveWs = isCaseInsensitiveWorkspace(cwd);
  const [selectedFile, setSelectedFile] = useState<string | undefined>(() =>
    targetFile?.path ? resolveMatchingGitFilePath(targetFile.path, gitStatus?.files, cwd) || undefined : undefined
  );
  const [appliedTargetSeq, setAppliedTargetSeq] = useState<number>(() => targetFile?.seq ?? 0);
  const [diffData, setDiffData] = useState<{ diff: string; stagedDiff: string }>({ diff: '', stagedDiff: '' });
  const [diffError, setDiffError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [refreshTick, setRefreshTick] = useState(0);
  const [entered, setEntered] = useState(false);
  const overlayRef = useRef<HTMLDivElement | null>(null);
  const fileBtnRefs = useRef<Map<string, HTMLButtonElement>>(new Map());
  const prevCwdRef = useRef(cwd);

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

  // Reset selected file filter only when workspace actually changes (preserve initial targetFile on first mount)
  useEffect(() => {
    if (prevCwdRef.current !== cwd) {
      prevCwdRef.current = cwd;
      setSelectedFile(undefined);
    }
  }, [cwd]);

  // Apply external targetFile focus requests (e.g. from TurnChangesBar "查看 Diff" or TopBar "全部改动")
  useEffect(() => {
    if (!open || !targetFile || targetFile.seq === appliedTargetSeq) return;
    setAppliedTargetSeq(targetFile.seq);
    setSelectedFile(
      targetFile.path ? resolveMatchingGitFilePath(targetFile.path, gitStatus?.files, cwd) || undefined : undefined
    );
    setRefreshTick((t) => t + 1);
  }, [open, targetFile, appliedTargetSeq, gitStatus?.files, cwd]);

  // Align selectedFile casing when fresh gitStatus arrives after drawer opens (Windows only)
  useEffect(() => {
    if (!open || !selectedFile || !gitStatus?.files?.length) return;
    const matched = resolveMatchingGitFilePath(selectedFile, gitStatus.files, cwd);
    if (matched && matched !== selectedFile) {
      setSelectedFile(matched);
    }
  }, [open, selectedFile, gitStatus?.files, cwd]);

  // Scroll the focused file chip into view when opened or selection changes
  useEffect(() => {
    if (!open || !selectedFile) return;
    const btn = fileBtnRefs.current.get(selectedFile);
    if (btn && typeof btn.scrollIntoView === 'function') {
      btn.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    }
  }, [open, selectedFile, gitStatus?.files]);

  useEffect(() => {
    if (!open || !cwd) return;
    if (targetFile && targetFile.seq !== appliedTargetSeq) return;
    let cancelled = false;
    setLoading(true);
    setDiffError(null);
    void api
      .getGitDiff(cwd, selectedFile)
      .then((res) => {
        if (!cancelled) {
          setDiffData(res);
          setDiffError(null);
        }
      })
      .catch((err) => {
        if (!cancelled) {
          setDiffData({ diff: '', stagedDiff: '' });
          setDiffError(err instanceof Error ? err.message : '读取 Git 差异失败');
        }
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [open, cwd, selectedFile, refreshTick, targetFile, appliedTargetSeq]);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [open, onClose]);

  const combinedDiff = [
    diffData.stagedDiff ? `# === Staged Changes ===\n${diffData.stagedDiff}` : '',
    diffData.diff ? `# === Unstaged Changes ===\n${diffData.diff}` : '',
  ]
    .filter(Boolean)
    .join('\n\n');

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
            <span className="text-sm font-semibold text-slate-900 dark:text-slate-100">
              Git 变更审查
            </span>
            {gitStatus?.branch && (
              <span className="rounded bg-slate-100 px-2 py-0.5 font-mono text-xs text-slate-600 dark:bg-slate-800 dark:text-slate-300">
                {gitStatus.branch}
              </span>
            )}
          </div>
          <div className="flex items-center gap-1">
            <button
              type="button"
              onClick={() => {
                onRefreshStatus();
                setRefreshTick((t) => t + 1);
              }}
              className="rounded-lg p-1.5 text-slate-500 hover:bg-slate-100 dark:hover:bg-slate-800"
              title="刷新 Git 状态"
              aria-label="刷新 Git 状态"
            >
              <RefreshCw className="h-4 w-4" />
            </button>
            <button
              type="button"
              onClick={onClose}
              className="rounded-lg p-1.5 text-slate-500 hover:bg-slate-100 dark:hover:bg-slate-800"
              aria-label="关闭 Git 变更审查"
            >
              <X className="h-4 w-4" />
            </button>
          </div>
        </div>

        {/* Changed Files Bar */}
        <div className="max-h-40 overflow-y-auto border-b border-slate-200 p-2.5 dark:border-slate-800">
          <div className="flex flex-wrap gap-1.5">
            <button
              type="button"
              onClick={() => setSelectedFile(undefined)}
              className={`rounded-lg px-2 py-1 text-xs font-medium transition ${
                !selectedFile
                  ? 'bg-indigo-600 text-white'
                  : 'bg-slate-100 text-slate-700 hover:bg-slate-200 dark:bg-slate-800 dark:text-slate-300'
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
                    : 'bg-slate-100 text-slate-700 hover:bg-slate-200 dark:bg-slate-800 dark:text-slate-300'
                }`}
              >
                <span className="font-bold text-amber-400">{f.status}</span>
                <span className="max-w-52 truncate">{f.path}</span>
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
                        为未追踪的新文件，暂无 Git Diff（可在回合变更列表中点击「查看文件」预览）。
                      </>
                    ) : (
                      <>
                        文件 <code className="font-mono text-slate-700 dark:text-slate-200">{selectedFile}</code>{' '}
                        当前无未提交差异（可能已被 .gitignore 忽略、已提交、已还原或无文本变更）。
                      </>
                    )}
                  </div>
                  <button
                    type="button"
                    onClick={() => setSelectedFile(undefined)}
                    className="inline-flex items-center rounded-lg border border-slate-300 bg-white px-2.5 py-1 text-xs font-medium text-slate-700 transition hover:bg-slate-100 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200 dark:hover:bg-slate-800"
                  >
                    查看全部改动
                  </button>
                </>
              ) : (
                <div>当前无已追踪文件的文本差异（未追踪的新文件可在文件列表中查看）。</div>
              )}
            </div>
          ) : (
            <div className="w-max min-w-full py-3">
              {combinedDiff.split('\n').map((line, i) => {
                let color = 'text-slate-700 dark:text-slate-300';
                if (line.startsWith('+') && !line.startsWith('+++')) color = 'bg-emerald-500/15 text-emerald-800 dark:text-emerald-300';
                else if (line.startsWith('-') && !line.startsWith('---')) color = 'bg-rose-500/15 text-rose-800 dark:text-rose-300';
                else if (line.startsWith('@@')) color = 'text-sky-700 dark:text-sky-400';
                else if (line.startsWith('diff ') || line.startsWith('# ===')) color = 'font-bold text-indigo-700 dark:text-indigo-300';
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
    </div>
  );
}
