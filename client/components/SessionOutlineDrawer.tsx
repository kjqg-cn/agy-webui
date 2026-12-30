import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertCircle,
  ArrowDownUp,
  ListTree,
  Loader2,
  Paperclip,
  RefreshCw,
  Search,
  X,
} from 'lucide-react';
import type {
  SessionOutlineResponse,
  SessionSearchBlockKind,
  SessionSearchMatch,
  SessionSearchResponse,
  SessionSearchScope,
} from '@shared/protocol';
import { api } from '../lib/api';
import { formatMessageTime } from '../lib/format';

type NavigatorTab = 'outline' | 'search';

const SCOPE_OPTIONS: ReadonlyArray<{ value: SessionSearchScope; label: string }> = [
  { value: 'all', label: '全部' },
  { value: 'user', label: '仅提问' },
  { value: 'assistant', label: '仅回复' },
];

const BLOCK_KIND_LABELS: Record<SessionSearchBlockKind, string> = {
  text: '正文',
  thought: '思考',
  tool: '工具',
  plan: '计划',
  file: '附件',
  image: '图片',
};

function renderHighlightedSnippet(match: SessionSearchMatch): React.ReactNode {
  const { snippet, matchStart, matchLength } = match;
  if (matchLength <= 0 || matchStart < 0 || matchStart + matchLength > snippet.length) {
    return snippet;
  }
  const before = snippet.slice(0, matchStart);
  const hit = snippet.slice(matchStart, matchStart + matchLength);
  const after = snippet.slice(matchStart + matchLength);
  return (
    <>
      {before}
      <mark className="rounded bg-amber-300/65 px-0.5 text-slate-900 dark:bg-amber-400/35 dark:text-amber-100">
        {hit}
      </mark>
      {after}
    </>
  );
}

export type SessionNavigatorMode = 'outline' | 'search';

export interface SessionNavigatorModeRequest {
  mode: SessionNavigatorMode;
  query?: string;
  seq: number;
}

export interface SessionOutlinePaneProps {
  active: boolean;
  sessionId: string | null;
  cwd: string;
  totalMessages: number;
  loadedMessageIds: ReadonlySet<string>;
  activeJumpMessageId?: string | null;
  jumpingMessageId?: string | null;
  jumpError?: string | null;
  requestedMode?: SessionNavigatorModeRequest | null;
  onJumpToMessage: (messageId: string) => void;
}

export interface SessionOutlineDrawerProps {
  open: boolean;
  sessionId: string | null;
  cwd: string;
  totalMessages: number;
  loadedMessageIds: ReadonlySet<string>;
  activeJumpMessageId?: string | null;
  jumpingMessageId?: string | null;
  jumpError?: string | null;
  requestedMode?: SessionNavigatorModeRequest | null;
  onJumpToMessage: (messageId: string) => void;
  onClose: () => void;
}

export function SessionOutlinePane({
  active,
  sessionId,
  cwd,
  totalMessages,
  loadedMessageIds,
  activeJumpMessageId = null,
  jumpingMessageId = null,
  jumpError = null,
  requestedMode = null,
  onJumpToMessage,
}: SessionOutlinePaneProps) {
  const [activeTab, setActiveTab] = useState<NavigatorTab>(requestedMode?.mode || 'outline');
  const [appliedModeSeq, setAppliedModeSeq] = useState<number>(requestedMode?.seq ?? 0);

  // Outline tab state
  const [outlineData, setOutlineData] = useState<SessionOutlineResponse | null>(null);
  const [outlineLoading, setOutlineLoading] = useState(false);
  const [outlineError, setOutlineError] = useState<string | null>(null);
  const [outlineFilter, setOutlineFilter] = useState(() =>
    requestedMode && requestedMode.mode !== 'search' && requestedMode.query !== undefined ? requestedMode.query : ''
  );
  const [newestFirst, setNewestFirst] = useState(false);
  const [outlineRefreshTick, setOutlineRefreshTick] = useState(0);

  // Search tab state
  const [searchQuery, setSearchQuery] = useState(() =>
    requestedMode?.mode === 'search' && requestedMode.query !== undefined ? requestedMode.query : ''
  );
  const [searchScope, setSearchScope] = useState<SessionSearchScope>('all');
  const [searchData, setSearchData] = useState<SessionSearchResponse | null>(null);
  const [searchLoading, setSearchLoading] = useState(false);
  const [searchError, setSearchError] = useState<string | null>(null);
  const [searchRefreshTick, setSearchRefreshTick] = useState(0);

  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const outlineReqIdRef = useRef(0);
  const searchReqIdRef = useRef(0);
  const prevSessionIdRef = useRef<string | null>(sessionId);

  // Apply external mode requests (e.g. /outline or /search bridged slash commands, optionally with query)
  useEffect(() => {
    if (!requestedMode || requestedMode.seq === appliedModeSeq) return;
    setAppliedModeSeq(requestedMode.seq);
    setActiveTab(requestedMode.mode);
    if (requestedMode.query !== undefined) {
      if (requestedMode.mode === 'search') {
        setSearchQuery(requestedMode.query);
      } else {
        setOutlineFilter(requestedMode.query);
      }
    }
  }, [requestedMode, appliedModeSeq]);

  // Reset per-session cached results when switching sessions
  useEffect(() => {
    if (prevSessionIdRef.current !== sessionId) {
      prevSessionIdRef.current = sessionId;
      outlineReqIdRef.current += 1;
      searchReqIdRef.current += 1;
      setOutlineData(null);
      setOutlineError(null);
      setOutlineLoading(false);
      setOutlineFilter('');
      setSearchData(null);
      setSearchError(null);
      setSearchLoading(false);
      setSearchQuery('');
    }
  }, [sessionId]);

  // Focus search input when switching to Search sub-tab while active
  useEffect(() => {
    if (!active || !sessionId || activeTab !== 'search') return;
    const timer = window.setTimeout(() => {
      searchInputRef.current?.focus();
    }, 60);
    return () => window.clearTimeout(timer);
  }, [active, sessionId, activeTab]);

  // Load outline whenever pane becomes active, session changes, totalMessages updates while active, or user refreshes
  useEffect(() => {
    if (!active || !sessionId) return;
    const reqId = ++outlineReqIdRef.current;
    const controller = new AbortController();
    setOutlineLoading(true);
    setOutlineError(null);
    void api
      .getSessionOutline(sessionId, cwd || undefined, controller.signal)
      .then((res) => {
        if (outlineReqIdRef.current !== reqId) return;
        setOutlineData(res);
      })
      .catch((err) => {
        if (controller.signal.aborted || outlineReqIdRef.current !== reqId) return;
        setOutlineError(err instanceof Error ? err.message : '加载提问目录失败');
      })
      .finally(() => {
        if (outlineReqIdRef.current === reqId) {
          setOutlineLoading(false);
        }
      });
    return () => {
      controller.abort();
    };
  }, [active, sessionId, cwd, totalMessages, outlineRefreshTick]);

  // Debounced cross-page search on the Search tab
  useEffect(() => {
    if (!active || !sessionId || activeTab !== 'search') return;
    const trimmed = searchQuery.trim();
    if (!trimmed) {
      searchReqIdRef.current += 1;
      setSearchData(null);
      setSearchError(null);
      setSearchLoading(false);
      return;
    }

    const reqId = ++searchReqIdRef.current;
    const controller = new AbortController();
    const timer = window.setTimeout(() => {
      setSearchLoading(true);
      setSearchError(null);
      void api
        .searchSessionMessages(sessionId, trimmed, {
          scope: searchScope,
          limit: 50,
          cwd: cwd || undefined,
          signal: controller.signal,
        })
        .then((res) => {
          if (searchReqIdRef.current !== reqId) return;
          setSearchData(res);
        })
        .catch((err) => {
          if (controller.signal.aborted || searchReqIdRef.current !== reqId) return;
          setSearchError(err instanceof Error ? err.message : '搜索失败');
        })
        .finally(() => {
          if (searchReqIdRef.current === reqId) {
            setSearchLoading(false);
          }
        });
    }, 220);

    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [active, sessionId, cwd, activeTab, searchQuery, searchScope, searchRefreshTick]);

  const handleManualRefresh = useCallback(() => {
    if (activeTab === 'outline') {
      setOutlineRefreshTick((n) => n + 1);
    } else if (searchQuery.trim()) {
      setSearchRefreshTick((n) => n + 1);
    }
  }, [activeTab, searchQuery]);

  const filteredOutlineItems = useMemo(() => {
    const items = outlineData?.items || [];
    const needle = outlineFilter.trim().toLowerCase();
    const matched = needle
      ? items.filter(
          (item) =>
            item.summary.toLowerCase().includes(needle) ||
            `#${item.turnIndex}`.includes(needle)
        )
      : items;
    return newestFirst ? [...matched].reverse() : matched;
  }, [outlineData?.items, outlineFilter, newestFirst]);

  if (!sessionId) {
    return (
      <div className="flex flex-1 flex-col items-center justify-center gap-2 px-5 py-12 text-center text-xs leading-relaxed text-slate-400 dark:text-slate-500">
        <ListTree className="h-6 w-6 opacity-50" />
        <div className="font-medium text-slate-600 dark:text-slate-300">尚未打开历史会话</div>
        <div className="text-[11px]">
          打开已有会话或发送首条消息后，可在此快速跳转提问目录与跨分页全文搜索。
        </div>
      </div>
    );
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      {/* Sub-mode switcher: Turn Outline / Cross-page Search */}
      <div className="flex shrink-0 items-center justify-between gap-2 border-b border-slate-100 px-3 py-2 dark:border-slate-800/80">
        <div className="flex items-center gap-1 rounded-xl bg-slate-100 p-0.5 dark:bg-slate-950/90">
          <button
            type="button"
            onClick={() => setActiveTab('outline')}
            className={`inline-flex items-center gap-1.5 rounded-lg px-2.5 py-1 text-xs font-medium transition ${
              activeTab === 'outline'
                ? 'bg-white text-indigo-600 shadow-xs dark:bg-slate-800 dark:text-sky-300'
                : 'text-slate-600 hover:text-slate-900 dark:text-slate-400 dark:hover:text-slate-200'
            }`}
          >
            <ListTree className="h-3.5 w-3.5" />
            <span>提问目录</span>
            {outlineData && (
              <span className="rounded bg-slate-200/80 px-1 font-mono text-[10px] text-slate-600 dark:bg-slate-700 dark:text-slate-300">
                {outlineData.totalTurns}
              </span>
            )}
          </button>
          <button
            type="button"
            onClick={() => setActiveTab('search')}
            className={`inline-flex items-center gap-1.5 rounded-lg px-2.5 py-1 text-xs font-medium transition ${
              activeTab === 'search'
                ? 'bg-white text-indigo-600 shadow-xs dark:bg-slate-800 dark:text-sky-300'
                : 'text-slate-600 hover:text-slate-900 dark:text-slate-400 dark:hover:text-slate-200'
            }`}
          >
            <Search className="h-3.5 w-3.5" />
            <span>全文搜索</span>
          </button>
        </div>

        <button
          type="button"
          onClick={handleManualRefresh}
          disabled={outlineLoading || searchLoading || (activeTab === 'search' && !searchQuery.trim())}
          className="flex h-7 w-7 items-center justify-center rounded-lg text-slate-500 transition hover:bg-slate-100 hover:text-slate-800 disabled:opacity-40 dark:text-slate-400 dark:hover:bg-slate-800 dark:hover:text-slate-200"
          title="刷新"
          aria-label="刷新当前列表"
        >
          <RefreshCw
            className={`h-3.5 w-3.5 ${
              (activeTab === 'outline' && outlineLoading) || (activeTab === 'search' && searchLoading)
                ? 'animate-spin'
                : ''
            }`}
          />
        </button>
      </div>

        {/* Jump error banner */}
        {jumpError && (
          <div className="mx-3 mt-2.5 flex items-start gap-2 rounded-xl border border-rose-500/30 bg-rose-500/10 px-3 py-2 text-[11px] text-rose-600 dark:text-rose-300">
            <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
            <span className="leading-relaxed">{jumpError}</span>
          </div>
        )}

        {/* Tab 1: Turn Outline */}
        {activeTab === 'outline' && (
          <div className="flex min-h-0 flex-1 flex-col">
            <div className="flex shrink-0 items-center gap-2 border-b border-slate-100 px-3.5 py-2.5 dark:border-slate-800/80">
              <div className="relative flex-1">
                <Search className="pointer-events-none absolute top-1/2 left-2.5 h-3.5 w-3.5 -translate-y-1/2 text-slate-400" />
                <input
                  type="text"
                  value={outlineFilter}
                  onChange={(e) => setOutlineFilter(e.target.value)}
                  placeholder="快速筛选提问..."
                  className="w-full rounded-lg border border-slate-200 bg-slate-50 py-1.5 pr-7 pl-8 text-xs text-slate-800 outline-none transition focus:border-indigo-500 focus:bg-white dark:border-slate-700 dark:bg-slate-950/70 dark:text-slate-100 dark:focus:border-sky-500 dark:focus:bg-slate-950"
                />
                {outlineFilter && (
                  <button
                    type="button"
                    onClick={() => setOutlineFilter('')}
                    className="absolute top-1/2 right-2 -translate-y-1/2 text-slate-400 hover:text-slate-600 dark:hover:text-slate-200"
                    aria-label="清空筛选"
                  >
                    <X className="h-3.5 w-3.5" />
                  </button>
                )}
              </div>
              <button
                type="button"
                onClick={() => setNewestFirst((v) => !v)}
                className={`inline-flex shrink-0 items-center gap-1 rounded-lg border px-2 py-1.5 text-[11px] font-medium transition ${
                  newestFirst
                    ? 'border-indigo-500/40 bg-indigo-500/10 text-indigo-600 dark:border-sky-400/40 dark:bg-sky-500/10 dark:text-sky-300'
                    : 'border-slate-200 bg-slate-50 text-slate-600 hover:bg-slate-100 dark:border-slate-700 dark:bg-slate-950/70 dark:text-slate-300 dark:hover:bg-slate-800'
                }`}
                title={newestFirst ? '当前：最新提问在前（点击切回正序）' : '当前：按对话时间正序（点击切换最新在前）'}
              >
                <ArrowDownUp className="h-3 w-3" />
                <span>{newestFirst ? '最新在前' : '正序'}</span>
              </button>
            </div>

            <div className="min-h-0 flex-1 overflow-y-auto px-3 py-2.5">
              {outlineLoading && !outlineData ? (
                <div className="flex flex-col items-center justify-center gap-2 py-12 text-xs text-slate-400">
                  <Loader2 className="h-5 w-5 animate-spin text-indigo-500" />
                  <span>正在读取提问目录...</span>
                </div>
              ) : outlineError ? (
                <div className="rounded-xl border border-rose-500/30 bg-rose-500/10 p-3 text-xs text-rose-600 dark:text-rose-300">
                  <div>{outlineError}</div>
                  <button
                    type="button"
                    onClick={() => setOutlineRefreshTick((n) => n + 1)}
                    className="mt-2 rounded-lg bg-rose-500/20 px-2.5 py-1 text-[11px] font-medium hover:bg-rose-500/30"
                  >
                    重试
                  </button>
                </div>
              ) : filteredOutlineItems.length === 0 ? (
                <div className="py-12 text-center text-xs text-slate-400 dark:text-slate-500">
                  {outlineFilter.trim() ? '未找到匹配的提问' : '当前会话暂无提问记录'}
                </div>
              ) : (
                <div className="space-y-1.5">
                  {filteredOutlineItems.map((item) => {
                    const isLoaded = loadedMessageIds.has(item.messageId);
                    const isJumping = jumpingMessageId === item.messageId;
                    const isActive = activeJumpMessageId === item.messageId;
                    const timeText = formatMessageTime(item.timestamp);
                    return (
                      <button
                        key={item.messageId}
                        type="button"
                        disabled={Boolean(jumpingMessageId)}
                        onClick={() => onJumpToMessage(item.messageId)}
                        className={`group flex w-full flex-col gap-1 rounded-xl border px-3 py-2 text-left transition active:scale-[0.99] disabled:opacity-60 ${
                          isActive
                            ? 'border-indigo-500/50 bg-indigo-500/8 dark:border-sky-400/50 dark:bg-sky-500/10'
                            : 'border-slate-200/80 bg-white hover:border-indigo-400/60 hover:bg-slate-50 dark:border-slate-800 dark:bg-slate-900/70 dark:hover:border-sky-500/40 dark:hover:bg-slate-800/70'
                        }`}
                      >
                        <div className="flex items-center justify-between gap-2 text-[10px]">
                          <div className="flex items-center gap-1.5">
                            <span className="rounded bg-indigo-500/12 px-1.5 py-0.5 font-mono font-semibold text-indigo-600 dark:bg-sky-500/15 dark:text-sky-300">
                              #{item.turnIndex}
                            </span>
                            {item.attachmentCount && item.attachmentCount > 0 ? (
                              <span className="inline-flex items-center gap-0.5 rounded bg-slate-100 px-1.5 py-0.5 text-slate-500 dark:bg-slate-800 dark:text-slate-400">
                                <Paperclip className="h-2.5 w-2.5" />
                                {item.attachmentCount}
                              </span>
                            ) : null}
                            {!isLoaded && (
                              <span className="rounded bg-amber-500/12 px-1.5 py-0.5 text-amber-700 dark:text-amber-300">
                                按需加载
                              </span>
                            )}
                          </div>
                          <div className="flex shrink-0 items-center gap-1.5 text-slate-400 dark:text-slate-500">
                            {isJumping && <Loader2 className="h-3 w-3 animate-spin text-indigo-500" />}
                            {timeText && <span className="font-mono tabular-nums">{timeText}</span>}
                          </div>
                        </div>
                        <div className="line-clamp-2 text-xs leading-relaxed text-slate-700 group-hover:text-slate-900 dark:text-slate-200 dark:group-hover:text-white">
                          {item.summary}
                        </div>
                      </button>
                    );
                  })}
                </div>
              )}
            </div>
          </div>
        )}

        {/* Tab 2: Cross-page Search */}
        {activeTab === 'search' && (
          <div className="flex min-h-0 flex-1 flex-col">
            <div className="shrink-0 space-y-2 border-b border-slate-100 px-3.5 py-2.5 dark:border-slate-800/80">
              <div className="relative">
                <Search className="pointer-events-none absolute top-1/2 left-2.5 h-3.5 w-3.5 -translate-y-1/2 text-slate-400" />
                <input
                  ref={searchInputRef}
                  type="text"
                  value={searchQuery}
                  maxLength={120}
                  onChange={(e) => setSearchQuery(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' && searchQuery.trim()) {
                      setSearchRefreshTick((n) => n + 1);
                    }
                  }}
                  placeholder="搜索整段会话内容（跨分页）..."
                  className="w-full rounded-lg border border-slate-200 bg-slate-50 py-1.5 pr-7 pl-8 text-xs text-slate-800 outline-none transition focus:border-indigo-500 focus:bg-white dark:border-slate-700 dark:bg-slate-950/70 dark:text-slate-100 dark:focus:border-sky-500 dark:focus:bg-slate-950"
                />
                {searchQuery && (
                  <button
                    type="button"
                    onClick={() => setSearchQuery('')}
                    className="absolute top-1/2 right-2 -translate-y-1/2 text-slate-400 hover:text-slate-600 dark:hover:text-slate-200"
                    aria-label="清空搜索词"
                  >
                    <X className="h-3.5 w-3.5" />
                  </button>
                )}
              </div>

              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-1">
                  {SCOPE_OPTIONS.map((opt) => {
                    const selected = searchScope === opt.value;
                    return (
                      <button
                        key={opt.value}
                        type="button"
                        onClick={() => setSearchScope(opt.value)}
                        className={`rounded-lg px-2 py-0.5 text-[11px] font-medium transition ${
                          selected
                            ? 'bg-indigo-600 text-white'
                            : 'bg-slate-100 text-slate-600 hover:bg-slate-200 dark:bg-slate-800 dark:text-slate-300 dark:hover:bg-slate-700'
                        }`}
                      >
                        {opt.label}
                      </button>
                    );
                  })}
                </div>
                {searchData && !searchLoading && (
                  <span className="text-[11px] text-slate-400 dark:text-slate-500">
                    {searchData.truncated
                      ? `命中 ${searchData.totalMatches} 条（显示前 ${searchData.matches.length} 条）`
                      : `命中 ${searchData.totalMatches} 条`}
                  </span>
                )}
              </div>
            </div>

            <div className="min-h-0 flex-1 overflow-y-auto px-3 py-2.5">
              {!searchQuery.trim() ? (
                <div className="py-12 text-center text-xs leading-relaxed text-slate-400 dark:text-slate-500">
                  输入关键词搜索完整会话历史
                  <div className="mt-1 text-[11px] opacity-80">
                    支持检索正文、思考过程、工具路径与附件名，点击即可跨分页跳转
                  </div>
                </div>
              ) : searchLoading && !searchData ? (
                <div className="flex flex-col items-center justify-center gap-2 py-12 text-xs text-slate-400">
                  <Loader2 className="h-5 w-5 animate-spin text-indigo-500" />
                  <span>正在搜索会话...</span>
                </div>
              ) : searchError ? (
                <div className="rounded-xl border border-rose-500/30 bg-rose-500/10 p-3 text-xs text-rose-600 dark:text-rose-300">
                  <div>{searchError}</div>
                  <button
                    type="button"
                    onClick={() => setSearchRefreshTick((n) => n + 1)}
                    className="mt-2 rounded-lg bg-rose-500/20 px-2.5 py-1 text-[11px] font-medium hover:bg-rose-500/30"
                  >
                    重试
                  </button>
                </div>
              ) : !searchData || searchData.matches.length === 0 ? (
                <div className="py-12 text-center text-xs text-slate-400 dark:text-slate-500">
                  未找到包含「{searchQuery.trim()}」的消息
                </div>
              ) : (
                <div className="space-y-1.5">
                  {searchData.matches.map((match) => {
                    const isLoaded = loadedMessageIds.has(match.messageId);
                    const isJumping = jumpingMessageId === match.messageId;
                    const isActive = activeJumpMessageId === match.messageId;
                    const timeText = formatMessageTime(match.timestamp);
                    const roleLabel =
                      match.role === 'user' ? '提问' : match.role === 'assistant' ? '回复' : '系统';
                    return (
                      <button
                        key={match.messageId}
                        type="button"
                        disabled={Boolean(jumpingMessageId)}
                        onClick={() => onJumpToMessage(match.messageId)}
                        className={`group flex w-full flex-col gap-1.5 rounded-xl border px-3 py-2 text-left transition active:scale-[0.99] disabled:opacity-60 ${
                          isActive
                            ? 'border-indigo-500/50 bg-indigo-500/8 dark:border-sky-400/50 dark:bg-sky-500/10'
                            : 'border-slate-200/80 bg-white hover:border-indigo-400/60 hover:bg-slate-50 dark:border-slate-800 dark:bg-slate-900/70 dark:hover:border-sky-500/40 dark:hover:bg-slate-800/70'
                        }`}
                      >
                        <div className="flex items-center justify-between gap-2 text-[10px]">
                          <div className="flex flex-wrap items-center gap-1">
                            <span
                              className={`rounded px-1.5 py-0.5 font-medium ${
                                match.role === 'user'
                                  ? 'bg-sky-500/15 text-sky-700 dark:text-sky-300'
                                  : 'bg-slate-200/80 text-slate-700 dark:bg-slate-800 dark:text-slate-300'
                              }`}
                            >
                              {roleLabel}
                            </span>
                            {match.turnIndex > 0 && (
                              <span className="rounded bg-indigo-500/10 px-1.5 py-0.5 font-mono font-semibold text-indigo-600 dark:bg-sky-500/15 dark:text-sky-300">
                                #{match.turnIndex}
                              </span>
                            )}
                            {match.blockKind !== 'text' && (
                              <span className="rounded bg-purple-500/12 px-1.5 py-0.5 text-purple-700 dark:text-purple-300">
                                {BLOCK_KIND_LABELS[match.blockKind]}
                              </span>
                            )}
                            {match.matchCount > 1 && (
                              <span className="rounded bg-slate-100 px-1.5 py-0.5 font-mono text-slate-500 dark:bg-slate-800 dark:text-slate-400">
                                ×{match.matchCount}
                              </span>
                            )}
                            {!isLoaded && (
                              <span className="rounded bg-amber-500/12 px-1.5 py-0.5 text-amber-700 dark:text-amber-300">
                                按需加载
                              </span>
                            )}
                          </div>
                          <div className="flex shrink-0 items-center gap-1.5 text-slate-400 dark:text-slate-500">
                            {isJumping && <Loader2 className="h-3 w-3 animate-spin text-indigo-500" />}
                            {timeText && <span className="font-mono tabular-nums">{timeText}</span>}
                          </div>
                        </div>
                        <div className="line-clamp-3 break-words text-xs leading-relaxed text-slate-700 group-hover:text-slate-900 dark:text-slate-200 dark:group-hover:text-white">
                          {renderHighlightedSnippet(match)}
                        </div>
                      </button>
                    );
                  })}
                </div>
              )}
            </div>
          </div>
        )}
      </div>
  );
}

export function SessionOutlineDrawer({
  open,
  sessionId,
  cwd,
  totalMessages,
  loadedMessageIds,
  activeJumpMessageId = null,
  jumpingMessageId = null,
  jumpError = null,
  requestedMode = null,
  onJumpToMessage,
  onClose,
}: SessionOutlineDrawerProps) {
  const [entered, setEntered] = useState(false);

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

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [open, onClose]);

  const visible = open && entered;
  if (!open) return null;

  return (
    <div
      className={`fixed inset-0 z-50 flex justify-end lg:pointer-events-auto lg:static lg:inset-auto lg:z-auto lg:h-full lg:shrink-0 ${
        visible ? 'pointer-events-auto' : 'pointer-events-none'
      }`}
    >
      <div
        onClick={onClose}
        className={`fixed inset-0 bg-slate-950/45 backdrop-blur-[1px] transition-opacity duration-200 lg:hidden ${
          visible ? 'opacity-100' : 'opacity-0'
        }`}
      />
      <aside
        role="dialog"
        aria-label="提问目录与会话内搜索"
        className={`pointer-events-auto relative z-10 flex h-full w-full max-w-md flex-col border-l border-slate-200 bg-white shadow-2xl transition-transform duration-200 ease-out dark:border-slate-800 dark:bg-slate-900 sm:w-96 lg:w-80 lg:max-w-none lg:translate-x-0 lg:shadow-none xl:w-96 ${
          visible ? 'translate-x-0' : 'translate-x-full'
        }`}
      >
        <div className="flex shrink-0 items-center justify-end border-b border-slate-200 px-3 py-2 dark:border-slate-800">
          <button
            type="button"
            onClick={onClose}
            className="flex h-7 w-7 items-center justify-center rounded-lg text-slate-400 transition hover:bg-slate-100 hover:text-slate-700 dark:hover:bg-slate-800 dark:hover:text-slate-200"
            title="关闭 (Esc)"
            aria-label="关闭目录与搜索"
          >
            <X className="h-4 w-4" />
          </button>
        </div>
        <SessionOutlinePane
          active={open}
          sessionId={sessionId}
          cwd={cwd}
          totalMessages={totalMessages}
          loadedMessageIds={loadedMessageIds}
          activeJumpMessageId={activeJumpMessageId}
          jumpingMessageId={jumpingMessageId}
          jumpError={jumpError}
          requestedMode={requestedMode}
          onJumpToMessage={onJumpToMessage}
        />
      </aside>
    </div>
  );
}
