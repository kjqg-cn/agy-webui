import React, { useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  AlertTriangle,
  Bot,
  Check,
  ChevronDown,
  FolderGit2,
  FolderOpen,
  Gauge,
  Loader2,
  MessageSquarePlus,
  RefreshCw,
  Search,
  Settings,
  Shield,
  Sparkles,
  X,
} from 'lucide-react';
import type { SessionSummary, ThemeAccentId, UsageSummary, WorkspaceInfo } from '@shared/protocol';
import {
  formatRelativeTime,
  formatResetCountdown,
  quotaBarClass,
  quotaColorClass,
} from '../lib/format';
import {
  lockChromeEnterPace,
  lockIconPopPace,
  lockItemEnterPace,
  resolveWorkspaceAccentBindingKey,
  THEME_ACCENTS,
} from '../lib/theme';
import type { UnreadFinishStatus } from '../lib/sessionActivity';
import type { InfoModalTab } from '../hooks/useAgyWebUI';
import { useChatOverlayGuard } from '../hooks/useChatOverlayGuard';

const GITHUB_REPO_URL = 'https://github.com/kjqg-cn/agy-webui';

function isPlainLeftClick(e: React.MouseEvent<HTMLAnchorElement>): boolean {
  return e.button === 0 && !e.metaKey && !e.ctrlKey && !e.shiftKey && !e.altKey;
}

function GitHubIcon({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true" className={className}>
      <path d="M12 .5C5.65.5.5 5.65.5 12c0 5.08 3.29 9.39 7.86 10.91.58.11.79-.25.79-.56 0-.28-.01-1.02-.02-2-3.2.7-3.88-1.54-3.88-1.54-.52-1.33-1.28-1.69-1.28-1.69-1.05-.71.08-.7.08-.7 1.16.08 1.77 1.19 1.77 1.19 1.03 1.77 2.7 1.26 3.36.96.1-.75.4-1.26.73-1.55-2.55-.29-5.24-1.28-5.24-5.69 0-1.26.45-2.29 1.19-3.09-.12-.29-.52-1.46.11-3.05 0 0 .97-.31 3.18 1.18a11.1 11.1 0 0 1 5.8 0c2.21-1.49 3.18-1.18 3.18-1.18.63 1.59.23 2.76.11 3.05.74.8 1.19 1.83 1.19 3.09 0 4.42-2.69 5.39-5.26 5.68.41.36.78 1.06.78 2.14 0 1.54-.01 2.79-.01 3.17 0 .31.21.68.8.56A11.51 11.51 0 0 0 23.5 12C23.5 5.65 18.35.5 12 .5Z" />
    </svg>
  );
}

interface SidebarProps {
  open: boolean;
  onClose: () => void;
  webuiVersion?: string;
  agyVersion?: string;
  workspaces: WorkspaceInfo[];
  selectedWorkspace: string;
  workspaceAccents?: Record<string, ThemeAccentId>;
  onSelectWorkspace: (path: string, origin?: { x: number; y: number }) => void;
  showAllWorkspacesSessions: boolean;
  onToggleShowAll: (all: boolean) => void;
  sessions: SessionSummary[];
  sessionsLoading: boolean;
  runningSessionIds: Record<string, true>;
  unreadBySession: Record<string, UnreadFinishStatus>;
  sideChatBadgeIds?: ReadonlySet<string>;
  activeSessionId: string | null;
  pendingSessionId?: string | null;
  onRefreshSessions: () => void;
  onCreateSession: (origin?: { x: number; y: number }) => void;
  onOpenSession: (sessionId: string, cwd: string, origin?: { x: number; y: number }) => void;
  usage: UsageSummary | null;
  usageLoading: boolean;
  onRefreshUsage: () => void;
  onOpenInfoModal: (tab: InfoModalTab) => void;
  searchInputRef?: React.RefObject<HTMLInputElement | null>;
}

function useIsDesktop(): boolean {
  const [isDesktop, setIsDesktop] = useState<boolean>(() => {
    if (typeof window === 'undefined' || !window.matchMedia) return true;
    return window.matchMedia('(min-width: 1024px)').matches;
  });

  useEffect(() => {
    if (typeof window === 'undefined' || !window.matchMedia) return;
    const mq = window.matchMedia('(min-width: 1024px)');
    const onChange = (e: MediaQueryListEvent) => setIsDesktop(e.matches);
    mq.addEventListener('change', onChange);
    return () => mq.removeEventListener('change', onChange);
  }, []);

  return isDesktop;
}

export function Sidebar({
  open,
  onClose,
  webuiVersion,
  agyVersion,
  workspaces,
  selectedWorkspace,
  workspaceAccents,
  onSelectWorkspace,
  showAllWorkspacesSessions,
  onToggleShowAll,
  sessions,
  sessionsLoading,
  runningSessionIds,
  unreadBySession,
  sideChatBadgeIds,
  activeSessionId,
  pendingSessionId = null,
  onRefreshSessions,
  onCreateSession,
  onOpenSession,
  usage,
  usageLoading,
  onRefreshUsage,
  onOpenInfoModal,
  searchInputRef,
}: SidebarProps) {
  const isDesktop = useIsDesktop();
  const [query, setQuery] = useState('');
  const [showSideChatSessions, setShowSideChatSessions] = useState(false);
  const [wsDropdownOpen, setWsDropdownOpen] = useState(false);
  const internalRef = useRef<HTMLInputElement | null>(null);
  const wsDropdownRef = useRef<HTMLDivElement | null>(null);
  const mobileOverlayRef = useRef<HTMLDivElement | null>(null);
  const inputRef = searchInputRef || internalRef;

  const otherWorkspaceActivity = useMemo<'failed' | 'completed' | 'running' | null>(() => {
    if (showAllWorkspacesSessions) return null;
    const listedIds = new Set(sessions.map((s) => s.sessionId));
    let hasCompleted = false;
    let hasRunning = false;
    for (const [sid, status] of Object.entries(unreadBySession)) {
      if (sid === activeSessionId || listedIds.has(sid)) continue;
      if (status === 'failed') return 'failed';
      hasCompleted = true;
    }
    for (const sid of Object.keys(runningSessionIds)) {
      if (listedIds.has(sid)) continue;
      hasRunning = true;
    }
    if (hasCompleted) return 'completed';
    if (hasRunning) return 'running';
    return null;
  }, [showAllWorkspacesSessions, sessions, unreadBySession, runningSessionIds, activeSessionId]);

  useEffect(() => {
    const el = mobileOverlayRef.current as (HTMLDivElement & { inert?: boolean }) | null;
    if (el) {
      el.inert = !open;
    }
  }, [open, isDesktop]);

  const wsDropdownVisible = wsDropdownOpen && (isDesktop || open);
  useChatOverlayGuard(wsDropdownVisible);

  useEffect(() => {
    if (!isDesktop && !open && wsDropdownOpen) {
      setWsDropdownOpen(false);
    }
  }, [isDesktop, open, wsDropdownOpen]);

  useEffect(() => {
    if (!wsDropdownVisible) return;
    const onPointerDown = (e: PointerEvent) => {
      if (wsDropdownRef.current && !wsDropdownRef.current.contains(e.target as Node)) {
        setWsDropdownOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setWsDropdownOpen(false);
    };
    document.addEventListener('pointerdown', onPointerDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [wsDropdownVisible]);

  const { sideChatCount, hiddenSideChatActivity } = useMemo(() => {
    if (!sideChatBadgeIds || sideChatBadgeIds.size === 0) {
      return { sideChatCount: 0, hiddenSideChatActivity: null as 'failed' | 'completed' | 'running' | null };
    }
    let count = 0;
    let hasCompleted = false;
    let hasRunning = false;
    let hasFailed = false;
    for (const s of sessions) {
      if (!sideChatBadgeIds.has(s.sessionId)) continue;
      count += 1;
      if (s.sessionId === activeSessionId || s.sessionId === pendingSessionId) continue;
      const running = Boolean(runningSessionIds[s.sessionId] ?? s.isRunning);
      const pending = (s.pendingPermissionCount || 0) + (s.pendingElicitationCount || 0) > 0;
      const unread = !running ? unreadBySession[s.sessionId] : undefined;
      if (unread === 'failed') hasFailed = true;
      else if (unread === 'completed') hasCompleted = true;
      if (running || pending) hasRunning = true;
    }
    const activity = hasFailed ? 'failed' : hasCompleted ? 'completed' : hasRunning ? 'running' : null;
    return { sideChatCount: count, hiddenSideChatActivity: activity };
  }, [sessions, sideChatBadgeIds, activeSessionId, pendingSessionId, runningSessionIds, unreadBySession]);

  const filteredSessions = useMemo(() => {
    const q = query.trim().toLowerCase();
    const visibleBase =
      showSideChatSessions || !sideChatBadgeIds || sideChatBadgeIds.size === 0
        ? sessions
        : sessions.filter(
            (s) =>
              !sideChatBadgeIds.has(s.sessionId) ||
              s.sessionId === activeSessionId ||
              s.sessionId === pendingSessionId
          );
    if (!q) return visibleBase;
    return visibleBase.filter(
      (s) =>
        s.title.toLowerCase().includes(q) ||
        s.workspaceName.toLowerCase().includes(q) ||
        s.sessionId.toLowerCase().includes(q)
    );
  }, [sessions, query, showSideChatSessions, sideChatBadgeIds, activeSessionId, pendingSessionId]);

  const activeWs = workspaces.find((w) => w.path === selectedWorkspace || w.normalizedPath === selectedWorkspace);
  const resolveWsAccentMeta = (ws: WorkspaceInfo | undefined) => {
    if (!ws || !workspaceAccents) return null;
    const boundKey = resolveWorkspaceAccentBindingKey(workspaceAccents, ws, workspaces);
    if (!boundKey) return null;
    const accentId = workspaceAccents[boundKey];
    return THEME_ACCENTS.find((a) => a.id === accentId) || null;
  };
  const getAccentIconProps = (meta: (typeof THEME_ACCENTS)[number] | null, selected: boolean) => {
    if (!meta) {
      return {
        className: selected
          ? 'bg-indigo-500/15 text-indigo-600 dark:text-indigo-400'
          : 'text-slate-400',
        style: undefined,
      };
    }
    if (meta.id === 'mono') {
      return {
        className: 'bg-zinc-500/15 text-zinc-700 dark:bg-zinc-400/20 dark:text-zinc-300',
        style: undefined,
      };
    }
    return {
      className: '',
      style: {
        color: meta.swatch,
        backgroundColor: `${meta.swatch}1f`,
      },
    };
  };
  const activeWsAccentMeta = resolveWsAccentMeta(activeWs);
  const activeWsIconProps = getAccentIconProps(activeWsAccentMeta, true);

  const content = (
    <aside className="agy-sidebar flex h-full w-[min(19rem,85vw)] flex-col border-r border-slate-200 bg-slate-50 dark:border-slate-800 dark:bg-slate-900 lg:w-76">
      {/* Header + Workspace Selector */}
      <div className="space-y-3 border-b border-slate-200 p-3 dark:border-slate-800">
        <div className="flex items-center justify-between gap-2">
          <button
            type="button"
            onClick={() => onOpenInfoModal('updates')}
            className="group flex min-w-0 items-center gap-2 rounded-lg px-1 py-0.5 text-left transition hover:bg-slate-200/70 active:scale-[0.99] dark:hover:bg-slate-800/80"
            title="点击检查 WebUI 与 CLI 更新"
            aria-label="检查 AGY WebUI 与 CLI 更新"
          >
            <img src="/icon.svg" alt="AGY" className="h-7 w-7 shrink-0 rounded-lg" />
            <div className="min-w-0">
              <div className="flex items-baseline gap-1.5">
                <span className="truncate text-sm font-semibold leading-tight tracking-tight text-slate-900 dark:text-slate-100">
                  AGY WebUI
                </span>
                {webuiVersion && (
                  <span className="shrink-0 font-mono text-[10px] font-normal text-slate-400 group-hover:text-indigo-500 dark:text-slate-500 dark:group-hover:text-indigo-400">
                    v{webuiVersion}
                  </span>
                )}
              </div>
              {agyVersion && (
                <div className="mt-0.5 truncate font-mono text-[10px] leading-none text-slate-400 group-hover:text-slate-600 dark:text-slate-500 dark:group-hover:text-slate-300">
                  CLI v{agyVersion}
                </div>
              )}
            </div>
          </button>
          <div className="flex shrink-0 items-center gap-0.5">
            <a
              href={GITHUB_REPO_URL}
              target="_blank"
              rel="noopener noreferrer"
              className="rounded-lg p-1.5 text-slate-500 transition hover:bg-slate-200 hover:text-slate-900 dark:text-slate-400 dark:hover:bg-slate-800 dark:hover:text-slate-100"
              title="GitHub 仓库 (kjqg-cn/agy-webui)"
              aria-label="打开 GitHub 项目主页"
            >
              <GitHubIcon className="h-4 w-4" />
            </a>
            <button
              type="button"
              onClick={onClose}
              className="rounded-lg p-1 text-slate-500 hover:bg-slate-200 dark:hover:bg-slate-800 lg:hidden"
              aria-label="关闭侧边栏"
            >
              <X className="h-4 w-4" />
            </button>
          </div>
        </div>

        {/* Trusted Workspace Selector (Custom Styled Dropdown) */}
        <div ref={wsDropdownRef} className="relative">
          <div className="mb-1.5 flex items-center justify-between text-[11px] font-medium uppercase tracking-wider text-slate-500 dark:text-slate-400">
            <span className="flex items-center gap-1">
              <FolderOpen className="h-3 w-3" />
              受信任工作空间
            </span>
            <span className="font-mono text-[10px] opacity-70">{workspaces.length}</span>
          </div>

          <button
            type="button"
            onClick={() => setWsDropdownOpen((v) => !v)}
            aria-expanded={wsDropdownOpen}
            aria-haspopup="listbox"
            className={`group flex w-full items-center gap-2.5 rounded-xl border px-2.5 py-2 text-left transition ${
              wsDropdownOpen
                ? 'border-indigo-500 bg-white ring-2 ring-indigo-500/20 dark:bg-slate-950'
                : 'border-slate-200/90 bg-white hover:border-indigo-400/60 dark:border-slate-800 dark:bg-slate-950/80 dark:hover:border-indigo-500/50'
            }`}
          >
            <div
              className={`agy-ws-accent-swatch flex h-7 w-7 shrink-0 items-center justify-center rounded-lg transition-colors duration-300 ${activeWsIconProps.className}`}
              style={activeWsIconProps.style}
              title={activeWsAccentMeta ? `专属色标：${activeWsAccentMeta.label}` : undefined}
            >
              <FolderGit2
                key={activeWs?.id || selectedWorkspace || 'none'}
                ref={lockIconPopPace}
                className="agy-icon-pop h-4 w-4"
              />
            </div>
            <div
              key={`ws-meta-${activeWs?.id || selectedWorkspace || 'none'}`}
              ref={lockChromeEnterPace}
              className="agy-chrome-in min-w-0 flex-1"
            >
              <div className="truncate text-xs font-semibold text-slate-900 dark:text-slate-100">
                {activeWs?.name || '选择工作空间'}
              </div>
              {activeWs && (
                <div className="truncate font-mono text-[10px] text-slate-400" title={activeWs.path}>
                  {activeWs.path}
                </div>
              )}
            </div>
            <ChevronDown
              className={`h-4 w-4 shrink-0 text-slate-400 transition-transform duration-150 ${
                wsDropdownOpen ? 'rotate-180 text-indigo-500' : 'group-hover:text-slate-600 dark:group-hover:text-slate-200'
              }`}
            />
          </button>

          {wsDropdownOpen && (
            <div
              role="listbox"
              className="agy-pop-down absolute top-full right-0 left-0 z-30 mt-1.5 max-h-64 overflow-y-auto rounded-xl border border-slate-200 bg-white/95 p-1.5 shadow-xl shadow-slate-900/15 backdrop-blur-md dark:border-slate-700/90 dark:bg-slate-900/95 dark:shadow-slate-950/60"
            >
              {workspaces.map((ws) => {
                const isSelected = ws.path === selectedWorkspace || ws.normalizedPath === selectedWorkspace;
                const accentMeta = resolveWsAccentMeta(ws);
                const iconProps = getAccentIconProps(accentMeta, isSelected);
                return (
                  <button
                    key={ws.id}
                    type="button"
                    role="option"
                    aria-selected={isSelected}
                    disabled={!ws.exists}
                    onClick={(e) => {
                      const rect = e.currentTarget.getBoundingClientRect();
                      const origin =
                        e.clientX || e.clientY
                          ? { x: e.clientX, y: e.clientY }
                          : { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
                      setWsDropdownOpen(false);
                      onSelectWorkspace(ws.path, origin);
                    }}
                    className={`flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-left transition ${
                      !ws.exists
                        ? 'cursor-not-allowed opacity-45'
                        : isSelected
                          ? 'bg-indigo-600/15 text-indigo-700 dark:bg-indigo-500/20 dark:text-indigo-200'
                          : 'text-slate-700 hover:bg-slate-100 dark:text-slate-200 dark:hover:bg-slate-800/90'
                    }`}
                  >
                    <span
                      className={`flex h-6 w-6 shrink-0 items-center justify-center rounded-md ${iconProps.className}`}
                      style={iconProps.style}
                      title={accentMeta ? `专属色标：${accentMeta.label}` : undefined}
                      aria-label={accentMeta ? `专属色标：${accentMeta.label}` : undefined}
                    >
                      <FolderGit2 className="h-3.5 w-3.5" />
                    </span>
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-1.5">
                        <span className="truncate text-xs font-medium">{ws.name}</span>
                        {!ws.exists && (
                          <span className="shrink-0 rounded bg-rose-500/15 px-1 py-0.5 text-[9px] text-rose-500">
                            不存在
                          </span>
                        )}
                      </div>
                      <div className="truncate font-mono text-[10px] text-slate-400">{ws.path}</div>
                    </div>
                    {isSelected && <Check className="h-3.5 w-3.5 shrink-0 text-indigo-500 dark:text-indigo-300" />}
                  </button>
                );
              })}
            </div>
          )}
        </div>

        <button
          type="button"
          onClick={(e) => {
            const rect = e.currentTarget.getBoundingClientRect();
            const origin =
              e.clientX || e.clientY
                ? { x: e.clientX, y: e.clientY }
                : { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
            onCreateSession(origin);
            onClose();
          }}
          className="flex w-full items-center justify-center gap-2 rounded-xl bg-indigo-600 px-3 py-2 text-xs font-medium text-white shadow-sm transition hover:bg-indigo-500 active:scale-[0.99]"
        >
          <MessageSquarePlus className="h-4 w-4" />
          新建会话
        </button>
      </div>

      {/* Sessions Filter + Search */}
      <div className="space-y-2 border-b border-slate-200 px-3 py-2 dark:border-slate-800">
        <div className="flex items-center justify-between gap-1">
          <div className="flex rounded-lg bg-slate-200/70 p-0.5 text-[11px] dark:bg-slate-800">
            <button
              type="button"
              onClick={() => onToggleShowAll(false)}
              className={`rounded-md px-2 py-1 font-medium transition ${
                !showAllWorkspacesSessions
                  ? 'bg-white text-slate-900 shadow-xs dark:bg-slate-700 dark:text-white'
                  : 'text-slate-500 dark:text-slate-400'
              }`}
            >
              当前项目
            </button>
            <button
              type="button"
              onClick={() => onToggleShowAll(true)}
              className={`relative rounded-md px-2 py-1 font-medium transition ${
                showAllWorkspacesSessions
                  ? 'bg-white text-slate-900 shadow-xs dark:bg-slate-700 dark:text-white'
                  : 'text-slate-500 dark:text-slate-400'
              }`}
              title={
                otherWorkspaceActivity
                  ? '其他项目有运行中或未读的后台会话'
                  : '查看全部受信任项目的历史会话'
              }
            >
              全部项目
              {otherWorkspaceActivity && (
                <span
                  aria-label="其他项目有新动态"
                  className={`absolute top-0.5 right-0.5 h-1.5 w-1.5 rounded-full ${
                    otherWorkspaceActivity === 'failed'
                      ? 'bg-rose-500'
                      : otherWorkspaceActivity === 'completed'
                        ? 'bg-emerald-500'
                        : 'animate-pulse bg-sky-400'
                  }`}
                />
              )}
            </button>
          </div>

          <div className="flex shrink-0 items-center gap-1">
            {sideChatCount > 0 && (
              <button
                type="button"
                onClick={() => setShowSideChatSessions((v) => !v)}
                aria-pressed={showSideChatSessions}
                aria-label={showSideChatSessions ? '隐藏侧聊会话' : '显示侧聊会话'}
                title={
                  showSideChatSessions
                    ? `隐藏 ${sideChatCount} 条未转正的侧聊会话`
                    : `显示已隐藏的 ${sideChatCount} 条侧聊会话`
                }
                className={`relative inline-flex shrink-0 items-center gap-1 rounded-lg px-2 py-1 text-[11px] font-medium transition ${
                  showSideChatSessions
                    ? 'bg-indigo-600/15 text-indigo-700 ring-1 ring-indigo-500/30 dark:bg-sky-500/20 dark:text-sky-300 dark:ring-sky-400/30'
                    : 'text-slate-500 hover:bg-slate-200/80 hover:text-slate-800 dark:text-slate-400 dark:hover:bg-slate-800 dark:hover:text-slate-200'
                }`}
              >
                <span>侧聊</span>
                <span className="font-mono text-[10px] opacity-80">{sideChatCount}</span>
                {!showSideChatSessions && hiddenSideChatActivity && (
                  <span
                    aria-label="隐藏的侧聊有新动态"
                    className={`absolute top-0.5 right-0.5 h-1.5 w-1.5 rounded-full ${
                      hiddenSideChatActivity === 'failed'
                        ? 'bg-rose-500'
                        : hiddenSideChatActivity === 'completed'
                          ? 'bg-emerald-500'
                          : 'motion-safe:animate-pulse bg-sky-400'
                    }`}
                  />
                )}
              </button>
            )}
            <button
              type="button"
              onClick={onRefreshSessions}
              className="rounded-lg p-1.5 text-slate-500 hover:bg-slate-200 dark:text-slate-400 dark:hover:bg-slate-800"
              title="刷新历史会话"
            >
              <RefreshCw className={`h-3.5 w-3.5 ${sessionsLoading ? 'animate-spin' : ''}`} />
            </button>
          </div>
        </div>

        <div className="relative">
          <Search className="pointer-events-none absolute top-1/2 left-2.5 h-3.5 w-3.5 -translate-y-1/2 text-slate-400" />
          <input
            ref={inputRef}
            type="text"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="搜索历史会话 (/resume)..."
            className="w-full rounded-lg border border-slate-200 bg-white py-1.5 pr-3 pl-8 text-xs text-slate-800 outline-none focus:border-indigo-500 dark:border-slate-800 dark:bg-slate-950 dark:text-slate-200"
          />
        </div>
      </div>

      {/* Session List */}
      <div className="flex-1 overflow-y-auto p-2">
        {sessionsLoading && sessions.length === 0 ? (
          <div className="agy-fade-in space-y-1.5 px-1 py-1" role="status" aria-label="正在加载历史会话">
            {[78, 62, 86, 68, 56].map((titleWidth, idx) => (
              <div
                key={idx}
                className="animate-pulse rounded-xl px-2.5 py-2"
                style={{ animationDelay: `${idx * 65}ms` }}
              >
                <div
                  className="h-3 rounded-md bg-slate-200/85 dark:bg-slate-800/90"
                  style={{ width: `${titleWidth}%` }}
                />
                <div className="mt-2 flex items-center justify-between gap-2">
                  <div className="h-2.5 w-16 rounded bg-slate-200/65 dark:bg-slate-800/70" />
                  <div className="h-2.5 w-10 rounded bg-slate-200/55 dark:bg-slate-800/60" />
                </div>
              </div>
            ))}
          </div>
        ) : filteredSessions.length === 0 ? (
          <div className="agy-fade-in space-y-2 py-8 text-center text-xs text-slate-400">
            <div>
              {!query.trim() && sideChatCount > 0 && !showSideChatSessions
                ? `暂无主会话（已隐藏 ${sideChatCount} 条侧聊）`
                : '暂无匹配的历史会话'}
            </div>
            {!query.trim() && sideChatCount > 0 && !showSideChatSessions && (
              <button
                type="button"
                onClick={() => setShowSideChatSessions(true)}
                className="rounded-lg border border-slate-200 px-2.5 py-1 text-[11px] font-medium text-indigo-600 transition hover:bg-indigo-500/10 dark:border-slate-800 dark:text-sky-300"
              >
                展开查看侧聊
              </button>
            )}
          </div>
        ) : (
          <div
            key={showAllWorkspacesSessions ? 'all-workspaces' : selectedWorkspace || 'none'}
            className="space-y-1"
          >
            {filteredSessions.map((s, idx) => {
              const effectiveActiveId = pendingSessionId ?? activeSessionId;
              const isActive = s.sessionId === effectiveActiveId;
              const isCommittedActive = s.sessionId === activeSessionId;
              const isSwitchingTo = Boolean(pendingSessionId && s.sessionId === pendingSessionId);
              const isRunning = Boolean(runningSessionIds[s.sessionId] ?? s.isRunning);
              const pendingCount = (s.pendingPermissionCount || 0) + (s.pendingElicitationCount || 0);
              const unreadStatus = !isActive && !isRunning ? unreadBySession[s.sessionId] : undefined;
              const staggerStyle =
                idx < 8
                  ? ({ '--agy-stagger': `${idx * 26}ms` } as React.CSSProperties)
                  : undefined;
              return (
                <a
                  key={s.sessionId}
                  ref={idx < 8 ? lockItemEnterPace : undefined}
                  href={`#s=${encodeURIComponent(s.sessionId)}`}
                  aria-current={isCommittedActive ? 'page' : undefined}
                  aria-busy={isSwitchingTo || undefined}
                  style={staggerStyle}
                  onClick={(e) => {
                    if (!isPlainLeftClick(e)) return;
                    e.preventDefault();
                    const rect = e.currentTarget.getBoundingClientRect();
                    const origin =
                      e.clientX || e.clientY
                        ? { x: e.clientX, y: e.clientY }
                        : { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
                    onOpenSession(s.sessionId, s.cwd, origin);
                    onClose();
                  }}
                  className={`agy-sidebar-session group block w-full rounded-xl px-2.5 py-2 text-left transition ${
                    idx < 8 ? 'agy-item-in' : ''
                  } ${
                    isActive
                      ? isSwitchingTo
                        ? 'bg-indigo-600/15 text-indigo-700 ring-1 ring-indigo-500/55 dark:bg-indigo-500/20 dark:text-indigo-200 dark:ring-indigo-400/55'
                        : 'bg-indigo-600/15 text-indigo-700 ring-1 ring-indigo-500/30 dark:bg-indigo-500/15 dark:text-indigo-200'
                      : 'text-slate-700 hover:bg-slate-200/70 dark:text-slate-300 dark:hover:bg-slate-800/80'
                  }`}
                >
                  <div className="flex items-start justify-between gap-2">
                    <span
                      className={`line-clamp-2 text-xs leading-snug ${
                        unreadStatus ? 'font-semibold text-slate-900 dark:text-white' : 'font-medium'
                      }`}
                    >
                      {s.title}
                    </span>
                    <div className="flex shrink-0 items-center gap-1 pt-0.5">
                      {isSwitchingTo && (
                        <span className="inline-flex shrink-0 items-center rounded-md bg-indigo-600/15 px-1.5 py-0.5 text-[10px] font-medium text-indigo-700 motion-safe:animate-pulse dark:bg-indigo-400/20 dark:text-indigo-200">
                          切换中
                        </span>
                      )}
                      {pendingCount > 0 && (
                        <span
                          title={`有 ${pendingCount} 项待审批或待回答`}
                          aria-label={`有 ${pendingCount} 项待审批或待回答`}
                        >
                          <AlertTriangle className="h-3.5 w-3.5 text-amber-500 dark:text-amber-400" />
                        </span>
                      )}
                      {isRunning && (
                        <span title="正在后台运行" aria-label="正在运行">
                          <Loader2 className="h-3 w-3 animate-spin text-sky-500 dark:text-sky-400" />
                        </span>
                      )}
                      {unreadStatus === 'failed' && (
                        <span
                          className="h-2 w-2 rounded-full bg-rose-500 ring-2 ring-rose-500/20"
                          title="后台执行出错（未读）"
                          aria-label="后台执行出错（未读）"
                        />
                      )}
                      {unreadStatus === 'completed' && (
                        <span
                          className="h-2 w-2 rounded-full bg-emerald-500 ring-2 ring-emerald-500/20"
                          title="后台已完成（未读）"
                          aria-label="后台已完成（未读）"
                        />
                      )}
                    </div>
                  </div>
                  <div className="mt-1 flex items-center justify-between gap-2 text-[10px] text-slate-400">
                    <div className="flex min-w-0 items-center gap-1.5">
                      <span className="truncate">{s.workspaceName}</span>
                      {sideChatBadgeIds?.has(s.sessionId) && (
                        <span
                          className="shrink-0 rounded bg-indigo-500/12 px-1 py-0.2 text-[9px] font-medium text-indigo-600 dark:bg-sky-500/15 dark:text-sky-300"
                          title="由侧聊 (/btw) 派生的分叉会话"
                        >
                          侧聊
                        </span>
                      )}
                    </div>
                    <span className="flex shrink-0 items-center gap-1 font-mono">
                      {s.size && (
                        <>
                          <span className="text-slate-400/90 dark:text-slate-500">{s.size}</span>
                          <span className="opacity-50">·</span>
                        </>
                      )}
                      <span>{formatRelativeTime(s.updatedAt)}</span>
                    </span>
                  </div>
                </a>
              );
            })}
          </div>
        )}
      </div>

      {/* Bottom: Quota Summary + Quick CLI Tools */}
      <div className="space-y-2.5 border-t border-slate-200 p-3 dark:border-slate-800">
        <div
          onClick={() => onOpenInfoModal('usage')}
          className="cursor-pointer rounded-xl border border-slate-200 bg-white p-2.5 transition hover:border-indigo-400/60 dark:border-slate-800 dark:bg-slate-950/70"
        >
          <div className="mb-2 flex items-center justify-between text-[11px] font-medium text-slate-600 dark:text-slate-300">
            <span className="flex items-center gap-1">
              <Gauge className="h-3.5 w-3.5 text-indigo-400" />
              Gemini 额度
            </span>
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                onRefreshUsage();
              }}
              className="rounded p-0.5 text-slate-400 hover:text-slate-700 dark:hover:text-slate-200"
              title="立即刷新额度"
            >
              <RefreshCw className={`h-3 w-3 ${usageLoading ? 'animate-spin' : ''}`} />
            </button>
          </div>

          <div className="space-y-2">
            {[
              { label: '5H 窗口', bucket: usage?.gemini5h },
              { label: '7D 周额度', bucket: usage?.geminiWeekly },
            ].map(({ label, bucket }) => (
              <div key={label}>
                <div className="mb-0.5 flex items-center justify-between text-[10px]">
                  <span className="text-slate-500 dark:text-slate-400">{label}</span>
                  <span className="flex items-center gap-1.5 font-mono">
                    {bucket && (
                      <span className="text-slate-400">{formatResetCountdown(bucket.resetTime)}</span>
                    )}
                    <span className={`font-semibold ${bucket ? quotaColorClass(bucket.remainingPercent) : 'text-slate-400'}`}>
                      {bucket ? `${bucket.remainingPercent}%` : '--'}
                    </span>
                  </span>
                </div>
                <div className="h-1.5 overflow-hidden rounded-full bg-slate-200 dark:bg-slate-800">
                  <div
                    className={`h-full rounded-full transition-all ${bucket ? quotaBarClass(bucket.remainingPercent) : 'bg-slate-500'}`}
                    style={{ width: `${bucket ? Math.max(0, Math.min(100, bucket.remainingPercent)) : 0}%` }}
                  />
                </div>
              </div>
            ))}
          </div>
        </div>

        <div className="grid grid-cols-4 gap-1">
          {[
            { tab: 'config' as const, label: '配置', icon: Settings },
            { tab: 'permissions' as const, label: '权限', icon: Shield },
            { tab: 'skills' as const, label: 'Skills', icon: Sparkles },
            { tab: 'agents' as const, label: 'Agents', icon: Bot },
          ].map(({ tab, label, icon: Icon }) => (
            <button
              key={tab}
              type="button"
              onClick={() => onOpenInfoModal(tab)}
              className="flex flex-col items-center gap-0.5 rounded-lg py-1.5 text-[10px] text-slate-500 transition hover:bg-slate-200/80 hover:text-slate-900 active:scale-95 dark:text-slate-400 dark:hover:bg-slate-800 dark:hover:text-slate-100"
            >
              <Icon className="h-3.5 w-3.5" />
              <span>{label}</span>
            </button>
          ))}
        </div>
      </div>
    </aside>
  );

  if (isDesktop) {
    return <div className="h-full shrink-0">{content}</div>;
  }

  return createPortal(
    <div
      ref={mobileOverlayRef}
      className={`fixed inset-0 z-40 overflow-hidden transition-opacity duration-200 ease-out ${
        open ? 'pointer-events-auto opacity-100' : 'pointer-events-none opacity-0'
      }`}
      aria-hidden={!open}
    >
      <div
        className="fixed inset-0 bg-slate-950/55 backdrop-blur-xs transition-opacity duration-200"
        onClick={onClose}
      />
      <div
        className={`fixed inset-y-0 left-0 z-10 h-full shadow-2xl transition-transform duration-300 ease-[cubic-bezier(0.22,1,0.36,1)] ${
          open ? 'translate-x-0' : '-translate-x-full'
        }`}
      >
        {content}
      </div>
    </div>,
    document.body
  );
}
