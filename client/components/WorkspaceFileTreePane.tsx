import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertCircle,
  ChevronRight,
  ChevronsDownUp,
  FileAudio,
  FileCode2,
  FileImage,
  FileJson,
  FileText,
  FileVideo,
  Folder,
  FolderOpen,
  GitCompare,
  Loader2,
  RefreshCw,
  Search,
  X,
} from 'lucide-react';
import {
  classifyMediaKind,
  type FilePreviewRequest,
  type GitStatusSummary,
  type WorkspaceMediaKind,
  type WorkspaceSearchEntry,
  type WorkspaceTreeEntry,
  type WorkspaceTreeResponse,
} from '@shared/protocol';
import { api } from '../lib/api';
import {
  buildTreeGitBadges,
  formatTreeFileSize,
  isTreeDirDirty,
  isWorkspaceImagePath,
  lookupTreeGitStatus,
  mergeFileTreeSearchMatchItems,
  resolveWorkspaceLightboxTarget,
  shouldAllowTreeDirectoryRecursion,
} from '../lib/workspacePanel';
import type { ImagePreviewTarget } from './ImageLightbox';

export interface WorkspaceFileQueryRequest {
  query: string;
  seq: number;
}

export interface WorkspaceFileTreePaneProps {
  active: boolean;
  cwd: string;
  workspaceName: string;
  gitStatus: GitStatusSummary | null;
  requestedQuery?: WorkspaceFileQueryRequest | null;
  onOpenFile: (req: FilePreviewRequest, sourceEl?: HTMLElement) => void;
  onPreviewImage: (target: ImagePreviewTarget, sourceEl?: HTMLElement) => void;
  onOpenGitDiff?: (filePath: string) => void;
  onRefreshSignalRef?: React.MutableRefObject<(() => void) | null>;
}

interface DirNodeState {
  loading: boolean;
  error: string | null;
  data: WorkspaceTreeResponse | null;
}

const CODE_EXTS = new Set([
  '.ts',
  '.tsx',
  '.js',
  '.jsx',
  '.mjs',
  '.cjs',
  '.py',
  '.go',
  '.rs',
  '.java',
  '.kt',
  '.c',
  '.cpp',
  '.h',
  '.hpp',
  '.cs',
  '.rb',
  '.php',
  '.swift',
  '.sh',
  '.bash',
  '.zsh',
  '.ps1',
  '.css',
  '.scss',
  '.html',
  '.vue',
  '.svelte',
  '.sql',
  '.yaml',
  '.yml',
  '.toml',
]);

const JSON_EXTS = new Set(['.json', '.jsonc', '.webmanifest']);

function renderFileIcon(
  name: string,
  isImage?: boolean,
  mediaKind?: WorkspaceMediaKind | null,
  strictResolvedMeta = false
): React.ReactNode {
  const lower = name.toLowerCase();
  const dot = lower.lastIndexOf('.');
  const ext = dot >= 0 ? lower.slice(dot) : '';
  const effectiveIsImage = strictResolvedMeta ? Boolean(isImage) : Boolean(isImage || isWorkspaceImagePath(name));
  if (effectiveIsImage) {
    return <FileImage className="h-3.5 w-3.5 shrink-0 text-emerald-500 dark:text-emerald-400" />;
  }
  const effectiveMedia = strictResolvedMeta ? (mediaKind ?? null) : (mediaKind ?? classifyMediaKind(undefined, name));
  if (effectiveMedia === 'audio') {
    return <FileAudio className="h-3.5 w-3.5 shrink-0 text-violet-500 dark:text-violet-400" />;
  }
  if (effectiveMedia === 'video') {
    return <FileVideo className="h-3.5 w-3.5 shrink-0 text-rose-500 dark:text-rose-400" />;
  }
  if (effectiveMedia === 'pdf') {
    return <FileText className="h-3.5 w-3.5 shrink-0 text-orange-500 dark:text-orange-400" />;
  }
  if (JSON_EXTS.has(ext)) {
    return <FileJson className="h-3.5 w-3.5 shrink-0 text-amber-500 dark:text-amber-400" />;
  }
  if (CODE_EXTS.has(ext)) {
    return <FileCode2 className="h-3.5 w-3.5 shrink-0 text-indigo-500 dark:text-sky-400" />;
  }
  return <FileText className="h-3.5 w-3.5 shrink-0 text-slate-400 dark:text-slate-500" />;
}

function gitStatusBadgeClass(status: string): string {
  if (status.includes('D')) return 'bg-rose-500/15 text-rose-600 dark:text-rose-300';
  if (status.includes('A') || status.includes('?')) {
    return 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300';
  }
  return 'bg-amber-500/15 text-amber-700 dark:text-amber-300';
}

function highlightMatchText(text: string, needle: string): React.ReactNode {
  const q = needle.trim();
  if (!q) return text;
  const idx = text.toLowerCase().indexOf(q.toLowerCase());
  if (idx < 0) return text;
  return (
    <>
      {text.slice(0, idx)}
      <mark className="rounded bg-amber-300/65 px-0.5 text-slate-900 dark:bg-amber-400/35 dark:text-amber-100">
        {text.slice(idx, idx + q.length)}
      </mark>
      {text.slice(idx + q.length)}
    </>
  );
}

export function WorkspaceFileTreePane({
  active,
  cwd,
  workspaceName,
  gitStatus,
  requestedQuery = null,
  onOpenFile,
  onPreviewImage,
  onOpenGitDiff,
  onRefreshSignalRef,
}: WorkspaceFileTreePaneProps) {
  const [dirStates, setDirStates] = useState<Record<string, DirNodeState>>({});
  const [expandedDirs, setExpandedDirs] = useState<Record<string, boolean>>({});
  const [filterQuery, setFilterQuery] = useState('');
  const [searchResults, setSearchResults] = useState<string[] | null>(null);
  const [searchResultEntries, setSearchResultEntries] = useState<WorkspaceSearchEntry[] | null>(null);
  const [searchLoading, setSearchLoading] = useState(false);
  const [searchError, setSearchError] = useState<string | null>(null);
  const [searchRefreshTick, setSearchRefreshTick] = useState(0);
  const filterInputRef = useRef<HTMLInputElement | null>(null);
  const appliedQuerySeqRef = useRef(0);
  const focusTimerRef = useRef<number | null>(null);

  const epochRef = useRef(0);
  const dirStatesRef = useRef<Record<string, DirNodeState>>({});
  const expandedDirsRef = useRef<Record<string, boolean>>({});
  const controllersRef = useRef<Map<string, AbortController>>(new Map());
  const prevCwdRef = useRef<string>(cwd);

  const updateDirStates = useCallback(
    (
      updater:
        | Record<string, DirNodeState>
        | ((prev: Record<string, DirNodeState>) => Record<string, DirNodeState>)
    ) => {
      const next = typeof updater === 'function' ? updater(dirStatesRef.current) : updater;
      dirStatesRef.current = next;
      setDirStates(next);
    },
    []
  );

  const updateExpandedDirs = useCallback(
    (
      updater:
        | Record<string, boolean>
        | ((prev: Record<string, boolean>) => Record<string, boolean>)
    ) => {
      const next = typeof updater === 'function' ? updater(expandedDirsRef.current) : updater;
      expandedDirsRef.current = next;
      setExpandedDirs(next);
    },
    []
  );

  const abortAllDirLoads = useCallback(() => {
    for (const ctrl of controllersRef.current.values()) {
      ctrl.abort();
    }
    controllersRef.current.clear();
  }, []);

  useEffect(() => abortAllDirLoads, [abortAllDirLoads]);

  const loadDirectory = useCallback(
    (targetDir: string, force = false) => {
      if (!cwd) return;
      const existing = dirStatesRef.current[targetDir];
      if (!force && existing && (existing.loading || existing.data)) {
        return;
      }
      const prevCtrl = controllersRef.current.get(targetDir);
      if (prevCtrl) prevCtrl.abort();
      const controller = new AbortController();
      controllersRef.current.set(targetDir, controller);
      const reqEpoch = epochRef.current;

      updateDirStates((prev) => ({
        ...prev,
        [targetDir]: {
          loading: true,
          error: null,
          data: force ? (prev[targetDir]?.data ?? null) : null,
        },
      }));

      void api
        .getWorkspaceTree(cwd, targetDir, { signal: controller.signal })
        .then((res) => {
          if (epochRef.current !== reqEpoch || controller.signal.aborted) return;
          updateDirStates((prev) => ({
            ...prev,
            [targetDir]: { loading: false, error: null, data: res },
          }));
        })
        .catch((err) => {
          if (epochRef.current !== reqEpoch || controller.signal.aborted) return;
          updateDirStates((prev) => ({
            ...prev,
            [targetDir]: {
              loading: false,
              error: err instanceof Error ? err.message : '读取目录失败',
              data: prev[targetDir]?.data ?? null,
            },
          }));
        })
        .finally(() => {
          if (controllersRef.current.get(targetDir) === controller) {
            controllersRef.current.delete(targetDir);
          }
        });
    },
    [cwd, updateDirStates]
  );

  // Reset cached tree state when active workspace changes
  useEffect(() => {
    if (prevCwdRef.current !== cwd) {
      prevCwdRef.current = cwd;
      epochRef.current += 1;
      abortAllDirLoads();
      updateDirStates({});
      updateExpandedDirs({});
      setFilterQuery('');
      setSearchResults(null);
      setSearchResultEntries(null);
      setSearchError(null);
      setSearchLoading(false);
    }
  }, [cwd, abortAllDirLoads, updateDirStates, updateExpandedDirs]);

  // Lazy-load root directory when pane is active and root is not yet loaded
  useEffect(() => {
    if (!active || !cwd) return;
    if (!dirStatesRef.current['']) {
      loadDirectory('', false);
    }
  }, [active, cwd, loadDirectory]);

  // Apply external search query requests (e.g. `/files <query>` bridged slash command)
  useEffect(() => {
    if (!requestedQuery || requestedQuery.seq === appliedQuerySeqRef.current) return;
    appliedQuerySeqRef.current = requestedQuery.seq;
    setFilterQuery(requestedQuery.query);
    if (focusTimerRef.current !== null) {
      window.clearTimeout(focusTimerRef.current);
      focusTimerRef.current = null;
    }
    if (active) {
      focusTimerRef.current = window.setTimeout(() => {
        focusTimerRef.current = null;
        filterInputRef.current?.focus();
      }, 60);
    }
  }, [requestedQuery, active]);

  useEffect(() => {
    if (!active && focusTimerRef.current !== null) {
      window.clearTimeout(focusTimerRef.current);
      focusTimerRef.current = null;
    }
    return () => {
      if (focusTimerRef.current !== null) {
        window.clearTimeout(focusTimerRef.current);
        focusTimerRef.current = null;
      }
    };
  }, [active]);

  const handleRefreshAll = useCallback(() => {
    if (!cwd) return;
    const dirsToReload = new Set<string>(['']);
    for (const [dir, isOpen] of Object.entries(expandedDirsRef.current)) {
      if (isOpen) dirsToReload.add(dir);
    }
    // Evict cached entries for collapsed directories so re-expanding them fetches fresh disk contents
    for (const [cachedDir, ctrl] of Array.from(controllersRef.current.entries())) {
      if (!dirsToReload.has(cachedDir)) {
        ctrl.abort();
        controllersRef.current.delete(cachedDir);
      }
    }
    updateDirStates((prev) => {
      const next: Record<string, DirNodeState> = {};
      for (const dir of dirsToReload) {
        if (prev[dir]) next[dir] = prev[dir];
      }
      return next;
    });
    for (const dir of dirsToReload) {
      loadDirectory(dir, true);
    }
    if (filterQuery.trim()) {
      setSearchRefreshTick((n) => n + 1);
    }
  }, [cwd, filterQuery, loadDirectory, updateDirStates]);

  useEffect(() => {
    if (!onRefreshSignalRef) return;
    onRefreshSignalRef.current = handleRefreshAll;
    return () => {
      if (onRefreshSignalRef.current === handleRefreshAll) {
        onRefreshSignalRef.current = null;
      }
    };
  }, [onRefreshSignalRef, handleRefreshAll]);

  // Debounced whole-workspace search when user types in the filter box
  useEffect(() => {
    const trimmed = filterQuery.trim();
    if (!active || !cwd || !trimmed) {
      setSearchResults(null);
      setSearchResultEntries(null);
      setSearchError(null);
      setSearchLoading(false);
      return;
    }

    const controller = new AbortController();
    const reqEpoch = epochRef.current;
    // Mark loading immediately during the debounce window so the UI never flashes a false "not found"
    setSearchLoading(true);
    setSearchError(null);
    const timer = window.setTimeout(() => {
      void api
        .searchFiles(cwd, trimmed, controller.signal)
        .then((res) => {
          if (epochRef.current !== reqEpoch || controller.signal.aborted) return;
          setSearchResults(res.files || []);
          setSearchResultEntries(res.entries ?? null);
        })
        .catch((err) => {
          if (epochRef.current !== reqEpoch || controller.signal.aborted) return;
          setSearchError(err instanceof Error ? err.message : '检索工作区文件失败');
        })
        .finally(() => {
          if (epochRef.current === reqEpoch && !controller.signal.aborted) {
            setSearchLoading(false);
          }
        });
    }, 180);

    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [active, cwd, filterQuery, searchRefreshTick]);

  const gitBadges = useMemo(() => buildTreeGitBadges(gitStatus, cwd), [gitStatus, cwd]);

  const hasExpandedDirs = useMemo(
    () => Object.values(expandedDirs).some(Boolean),
    [expandedDirs]
  );

  const handleToggleDir = useCallback(
    (dirPath: string) => {
      const nextOpen = !expandedDirsRef.current[dirPath];
      updateExpandedDirs((prev) => ({ ...prev, [dirPath]: nextOpen }));
      if (nextOpen) {
        loadDirectory(dirPath, false);
      }
    },
    [loadDirectory, updateExpandedDirs]
  );

  const handleOpenTreeFile = useCallback(
    (
      relPath: string,
      size: number | undefined,
      isImage: boolean | undefined,
      mediaKind: WorkspaceMediaKind | null | undefined,
      sourceEl?: HTMLElement,
      strictResolvedMeta = false
    ) => {
      if (!cwd || !relPath) return;
      const lightboxTarget = resolveWorkspaceLightboxTarget({
        path: relPath,
        cwd,
        name: relPath,
        copyPath: relPath,
        size,
        isImage,
        mediaKind,
        strictResolvedMeta,
      });
      if (lightboxTarget) {
        onPreviewImage(lightboxTarget, sourceEl);
        return;
      }
      onOpenFile(
        {
          path: relPath,
          cwd,
          ...(strictResolvedMeta ? { resolvedPreviewKind: 'text' as const } : {}),
        },
        sourceEl
      );
    },
    [cwd, onOpenFile, onPreviewImage]
  );

  const rootState = dirStates[''];
  const trimmedFilter = filterQuery.trim();

  // Merge instant client-side matches from already-loaded dirs with filtered server search results
  const mergedSearchMatches = useMemo(() => {
    if (!trimmedFilter) return [];
    const loadedEntries: WorkspaceTreeEntry[] = [];
    for (const nodeState of Object.values(dirStates)) {
      for (const entry of nodeState.data?.entries || []) {
        loadedEntries.push(entry);
      }
    }
    return mergeFileTreeSearchMatchItems(
      trimmedFilter,
      searchResults,
      searchResultEntries,
      loadedEntries,
      gitBadges.caseInsensitive
    );
  }, [trimmedFilter, searchResults, searchResultEntries, dirStates, gitBadges.caseInsensitive]);

  const renderDirEntries = (
    entries: WorkspaceTreeEntry[],
    depth: number,
    ancestorPathKeys: ReadonlySet<string>
  ): React.ReactNode => {
    const indentPx = 10 + depth * 14;
    return entries.map((entry) => {
      if (entry.kind === 'dir') {
        const isOpen = Boolean(expandedDirs[entry.path]);
        const childState = dirStates[entry.path];
        const dirty = isTreeDirDirty(gitBadges, entry.path);
        const recursion = shouldAllowTreeDirectoryRecursion(
          entry.path,
          depth,
          ancestorPathKeys,
          gitBadges.caseInsensitive
        );
        let nextAncestors: ReadonlySet<string> = ancestorPathKeys;
        if (recursion.allowed) {
          const updated = new Set(ancestorPathKeys);
          updated.add(recursion.dirKey);
          nextAncestors = updated;
        }
        return (
          <div key={entry.path}>
            <button
              type="button"
              aria-expanded={isOpen}
              onClick={() => handleToggleDir(entry.path)}
              style={{ paddingLeft: `${indentPx}px` }}
              className={`group flex w-full items-center gap-1.5 rounded-lg py-1 pr-2 text-left text-xs transition hover:bg-slate-100 dark:hover:bg-slate-800/80 ${
                entry.ignored
                  ? 'text-slate-400 dark:text-slate-500'
                  : 'text-slate-700 dark:text-slate-200'
              }`}
            >
              <ChevronRight
                className={`h-3.5 w-3.5 shrink-0 text-slate-400 transition-transform duration-150 ${
                  isOpen ? 'rotate-90 text-slate-600 dark:text-slate-300' : ''
                }`}
              />
              {isOpen ? (
                <FolderOpen className="h-3.5 w-3.5 shrink-0 text-amber-500/90 dark:text-amber-400/90" />
              ) : (
                <Folder className="h-3.5 w-3.5 shrink-0 text-amber-500/80 dark:text-amber-400/80" />
              )}
              <span className="min-w-0 flex-1 truncate font-medium">{entry.name}</span>
              {childState?.loading && (
                <Loader2 className="h-3 w-3 shrink-0 animate-spin text-indigo-500" />
              )}
              {dirty && !childState?.loading && (
                <span
                  className="h-1.5 w-1.5 shrink-0 rounded-full bg-amber-500"
                  title="目录内存在未提交 Git 变更"
                />
              )}
            </button>

            {isOpen && (
              <div>
                {!recursion.allowed ? (
                  <div
                    style={{ paddingLeft: `${indentPx + 22}px` }}
                    className="py-1 pr-2 text-[11px] text-amber-600 dark:text-amber-400"
                  >
                    已停止展开（循环目录链接或超出层级上限）
                  </div>
                ) : childState?.loading && !childState.data ? (
                  <div
                    style={{ paddingLeft: `${indentPx + 22}px` }}
                    className="flex items-center gap-1.5 py-1 text-[11px] text-slate-400"
                  >
                    <Loader2 className="h-3 w-3 animate-spin" />
                    <span>加载中...</span>
                  </div>
                ) : childState?.error ? (
                  <div
                    style={{ paddingLeft: `${indentPx + 22}px` }}
                    className="flex items-center gap-1.5 py-1 pr-2 text-[11px] text-rose-600 dark:text-rose-400"
                  >
                    <AlertCircle className="h-3 w-3 shrink-0" />
                    <span className="truncate">{childState.error}</span>
                    <button
                      type="button"
                      onClick={() => loadDirectory(entry.path, true)}
                      className="shrink-0 underline hover:text-rose-500"
                    >
                      重试
                    </button>
                  </div>
                ) : childState?.data && childState.data.entries.length === 0 ? (
                  <div
                    style={{ paddingLeft: `${indentPx + 22}px` }}
                    className="py-1 text-[11px] text-slate-400 dark:text-slate-500"
                  >
                    空目录
                  </div>
                ) : childState?.data ? (
                  <>
                    {renderDirEntries(childState.data.entries, depth + 1, nextAncestors)}
                    {childState.data.truncated && (
                      <div
                        style={{ paddingLeft: `${indentPx + 22}px` }}
                        className="py-1 pr-2 text-[10px] text-amber-600 dark:text-amber-400"
                      >
                        条目较多，已显示前 {childState.data.entries.length} / 共{' '}
                        {childState.data.totalEntries} 项，可使用上方搜索定位
                      </div>
                    )}
                  </>
                ) : null}
              </div>
            )}
          </div>
        );
      }

      const gitCode = lookupTreeGitStatus(gitBadges, entry.path);
      const canShowDiff = Boolean(gitCode && !gitCode.includes('?') && onOpenGitDiff);
      const sizeText = formatTreeFileSize(entry.size);

      return (
        <div
          key={entry.path}
          className="group flex items-center rounded-lg transition hover:bg-slate-100 dark:hover:bg-slate-800/80"
        >
          <button
            type="button"
            onClick={(e) =>
              handleOpenTreeFile(entry.path, entry.size, entry.isImage, entry.mediaKind, e.currentTarget, true)
            }
            style={{ paddingLeft: `${indentPx + 18}px` }}
            className="flex min-w-0 flex-1 items-center gap-1.5 py-1 pr-1.5 text-left text-xs text-slate-700 dark:text-slate-200"
            title={entry.path}
          >
            {renderFileIcon(entry.name, entry.isImage, entry.mediaKind, true)}
            <span className="min-w-0 flex-1 truncate">{entry.name}</span>
            {gitCode && (
              <span
                className={`shrink-0 rounded px-1 py-0.2 font-mono text-[10px] font-semibold ${gitStatusBadgeClass(gitCode)}`}
                title={`Git 状态：${gitCode}`}
              >
                {gitCode}
              </span>
            )}
            {!gitCode && sizeText && (
              <span className="shrink-0 font-mono text-[10px] text-slate-400 dark:text-slate-500">
                {sizeText}
              </span>
            )}
          </button>
          {canShowDiff && (
            <button
              type="button"
              onClick={() => onOpenGitDiff?.(entry.path)}
              className="mr-1 flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-slate-400 opacity-100 transition hover:bg-slate-200/80 hover:text-indigo-600 focus:opacity-100 dark:hover:bg-slate-700 dark:hover:text-sky-300 lg:opacity-0 lg:group-hover:opacity-100"
              title="查看该文件 Git Diff"
              aria-label={`查看 ${entry.name} 的 Git Diff`}
            >
              <GitCompare className="h-3 w-3" />
            </button>
          )}
        </div>
      );
    });
  };

  if (!cwd) {
    return (
      <div className="flex flex-1 flex-col items-center justify-center gap-2 px-4 py-12 text-center text-xs text-slate-400 dark:text-slate-500">
        <Folder className="h-6 w-6 opacity-50" />
        <span>请先在左侧选择一个受信任工作空间</span>
      </div>
    );
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      {/* Filter & Actions Bar */}
      <div className="flex shrink-0 items-center gap-1.5 border-b border-slate-100 px-3 py-2 dark:border-slate-800/80">
        <div className="relative flex-1">
          <Search className="pointer-events-none absolute top-1/2 left-2.5 h-3.5 w-3.5 -translate-y-1/2 text-slate-400" />
          <input
            ref={filterInputRef}
            type="text"
            value={filterQuery}
            onChange={(e) => setFilterQuery(e.target.value)}
            placeholder={`快速查找 ${workspaceName || '工作区'} 文件...`}
            aria-label="快速查找工作区文件"
            className="w-full rounded-lg border border-slate-200 bg-slate-50 py-1.5 pr-7 pl-8 text-xs text-slate-800 outline-none transition focus:border-indigo-500 focus:bg-white dark:border-slate-700 dark:bg-slate-950/70 dark:text-slate-100 dark:focus:border-sky-500 dark:focus:bg-slate-950"
          />
          {filterQuery && (
            <button
              type="button"
              onClick={() => setFilterQuery('')}
              className="absolute top-1/2 right-2 -translate-y-1/2 text-slate-400 hover:text-slate-600 dark:hover:text-slate-200"
              aria-label="清空文件搜索"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          )}
        </div>
        {!trimmedFilter && hasExpandedDirs && (
          <button
            type="button"
            onClick={() => updateExpandedDirs({})}
            className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg border border-slate-200 bg-slate-50 text-slate-500 transition hover:bg-slate-100 hover:text-slate-800 dark:border-slate-700 dark:bg-slate-950/70 dark:text-slate-400 dark:hover:bg-slate-800 dark:hover:text-slate-200"
            title="全部折叠"
            aria-label="全部折叠目录"
          >
            <ChevronsDownUp className="h-3.5 w-3.5" />
          </button>
        )}
        <button
          type="button"
          onClick={handleRefreshAll}
          disabled={Boolean(trimmedFilter ? searchLoading : rootState?.loading)}
          className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg border border-slate-200 bg-slate-50 text-slate-500 transition hover:bg-slate-100 hover:text-slate-800 disabled:opacity-40 dark:border-slate-700 dark:bg-slate-950/70 dark:text-slate-400 dark:hover:bg-slate-800 dark:hover:text-slate-200"
          title={trimmedFilter ? '重新搜索工作区文件' : '刷新文件树'}
          aria-label="刷新文件树"
        >
          <RefreshCw
            className={`h-3.5 w-3.5 ${
              (trimmedFilter ? searchLoading : rootState?.loading) ? 'animate-spin' : ''
            }`}
          />
        </button>
      </div>

      {/* Workspace Root Context Strip */}
      <div className="flex shrink-0 items-center justify-between gap-2 border-b border-slate-100 bg-slate-50/70 px-3 py-1 text-[10px] text-slate-500 dark:border-slate-800/80 dark:bg-slate-950/40 dark:text-slate-400">
        <span className="truncate font-mono" title={cwd}>
          {workspaceName || cwd}
        </span>
        <span className="shrink-0">只读 · 自动隐藏敏感文件</span>
      </div>

      {/* Tree or Search Results Body */}
      <div className="agy-code-scroll min-h-0 flex-1 overflow-y-auto px-2 py-2">
        {trimmedFilter ? (
          searchLoading && mergedSearchMatches.length === 0 ? (
            <div className="flex flex-col items-center justify-center gap-2 py-12 text-xs text-slate-400">
              <Loader2 className="h-5 w-5 animate-spin text-indigo-500" />
              <span>正在检索文件...</span>
            </div>
          ) : searchError && mergedSearchMatches.length === 0 ? (
            <div
              role="alert"
              className="flex items-center justify-between gap-2 rounded-xl border border-rose-500/30 bg-rose-500/10 p-3 text-xs text-rose-600 dark:text-rose-300"
            >
              <div className="flex min-w-0 items-center gap-1.5">
                <AlertCircle className="h-3.5 w-3.5 shrink-0" />
                <span className="break-words">{searchError}</span>
              </div>
              <button
                type="button"
                onClick={() => setSearchRefreshTick((n) => n + 1)}
                className="shrink-0 rounded-md border border-rose-500/30 bg-white/80 px-2 py-0.5 text-[11px] font-medium text-rose-600 transition hover:bg-rose-500/15 dark:bg-slate-900/80 dark:text-rose-300"
              >
                重试
              </button>
            </div>
          ) : mergedSearchMatches.length === 0 ? (
            <div className="py-12 text-center text-xs text-slate-400 dark:text-slate-500">
              未找到匹配「{trimmedFilter}」的文件
            </div>
          ) : (
            <div className="space-y-0.5">
              {searchError && (
                <div
                  role="alert"
                  className="mb-1.5 flex items-center justify-between gap-2 rounded-lg border border-rose-500/30 bg-rose-500/10 px-2.5 py-1.5 text-[11px] text-rose-600 dark:text-rose-300"
                >
                  <div className="flex min-w-0 items-center gap-1.5">
                    <AlertCircle className="h-3.5 w-3.5 shrink-0" />
                    <span className="truncate">{searchError}</span>
                  </div>
                  <button
                    type="button"
                    onClick={() => setSearchRefreshTick((n) => n + 1)}
                    className="shrink-0 rounded bg-rose-500/20 px-2 py-0.5 font-medium hover:bg-rose-500/30"
                  >
                    重试
                  </button>
                </div>
              )}
              {mergedSearchMatches.map((match) => {
                const norm = match.path.replace(/\\/g, '/');
                const slash = norm.lastIndexOf('/');
                const fileName = slash >= 0 ? norm.slice(slash + 1) : norm;
                const parentDir = slash >= 0 ? norm.slice(0, slash) : '';
                const isImg = match.hasResolvedMeta ? Boolean(match.isImage) : isWorkspaceImagePath(norm);
                const mediaKind = match.hasResolvedMeta
                  ? (match.mediaKind ?? null)
                  : classifyMediaKind(undefined, norm);
                const gitCode = lookupTreeGitStatus(gitBadges, norm);
                return (
                  <button
                    key={norm}
                    type="button"
                    onClick={(e) =>
                      handleOpenTreeFile(norm, match.size, isImg, mediaKind, e.currentTarget, match.hasResolvedMeta)
                    }
                    className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left transition hover:bg-slate-100 dark:hover:bg-slate-800/80"
                    title={norm}
                  >
                    {renderFileIcon(fileName, isImg, mediaKind, match.hasResolvedMeta)}
                    <div className="min-w-0 flex-1">
                      <div className="truncate text-xs font-medium text-slate-800 dark:text-slate-100">
                        {highlightMatchText(fileName, trimmedFilter)}
                      </div>
                      {parentDir && (
                        <div className="truncate font-mono text-[10px] text-slate-400 dark:text-slate-500">
                          {highlightMatchText(parentDir, trimmedFilter)}
                        </div>
                      )}
                    </div>
                    {gitCode && (
                      <span
                        className={`shrink-0 rounded px-1 font-mono text-[10px] font-semibold ${gitStatusBadgeClass(gitCode)}`}
                      >
                        {gitCode}
                      </span>
                    )}
                  </button>
                );
              })}
            </div>
          )
        ) : rootState?.loading && !rootState.data ? (
          <div className="flex flex-col items-center justify-center gap-2 py-12 text-xs text-slate-400">
            <Loader2 className="h-5 w-5 animate-spin text-indigo-500" />
            <span>正在加载目录树...</span>
          </div>
        ) : rootState?.error && !rootState.data ? (
          <div className="m-1 rounded-xl border border-rose-500/30 bg-rose-500/10 p-3 text-xs text-rose-600 dark:text-rose-300">
            <div>{rootState.error}</div>
            <button
              type="button"
              onClick={() => loadDirectory('', true)}
              className="mt-2 rounded-lg bg-rose-500/20 px-2.5 py-1 text-[11px] font-medium hover:bg-rose-500/30"
            >
              重试
            </button>
          </div>
        ) : !rootState?.data || rootState.data.entries.length === 0 ? (
          <div className="py-12 text-center text-xs text-slate-400 dark:text-slate-500">
            当前工作空间暂无可展示文件
          </div>
        ) : (
          <div className="space-y-0.5">
            {rootState.error && (
              <div
                role="alert"
                className="mb-1.5 flex items-center justify-between gap-2 rounded-lg border border-rose-500/30 bg-rose-500/10 px-2.5 py-1.5 text-[11px] text-rose-600 dark:text-rose-300"
              >
                <div className="flex min-w-0 items-center gap-1.5">
                  <AlertCircle className="h-3.5 w-3.5 shrink-0" />
                  <span className="truncate">{rootState.error}</span>
                </div>
                <button
                  type="button"
                  onClick={() => loadDirectory('', true)}
                  className="shrink-0 rounded bg-rose-500/20 px-2 py-0.5 font-medium hover:bg-rose-500/30"
                >
                  重试
                </button>
              </div>
            )}
            {renderDirEntries(rootState.data.entries, 0, new Set())}
            {rootState.data.truncated && (
              <div className="mt-2 rounded-lg border border-amber-500/25 bg-amber-500/10 px-2.5 py-1.5 text-[11px] text-amber-700 dark:text-amber-300">
                根目录条目较多，已显示前 {rootState.data.entries.length} / 共 {rootState.data.totalEntries}{' '}
                项，可使用上方搜索快速定位文件。
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
