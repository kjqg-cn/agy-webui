import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  AlertTriangle,
  Archive,
  ArchiveRestore,
  Bot,
  Check,
  ChevronDown,
  Copy,
  FolderGit2,
  FolderOpen,
  Gauge,
  GitFork,
  Loader2,
  MessageSquarePlus,
  MessagesSquare,
  MoreHorizontal,
  PanelLeftClose,
  PanelLeftOpen,
  Pencil,
  Pin,
  PinOff,
  RefreshCw,
  Search,
  Settings,
  Shield,
  Sparkles,
  Trash2,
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
import {
  clampSidebarWidth,
  evaluateSidebarDrag,
  SIDEBAR_DEFAULT_WIDTH,
  SIDEBAR_MAX_WIDTH,
  SIDEBAR_MINI_WIDTH,
  SIDEBAR_MIN_WIDTH,
} from '../lib/panelLayout';
import { sortSidebarSessions } from '../lib/workspacePanel';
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
  desktopCollapsed?: boolean;
  desktopWidth?: number;
  rightOccupiedWidth?: number;
  onChangeDesktopWidth?: (width: number) => void;
  onResetDesktopWidth?: () => void;
  onToggleDesktopCollapsed?: (collapsed: boolean) => void;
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
  forkingSession?: boolean;
  onRefreshSessions: () => void;
  onCreateSession: (origin?: { x: number; y: number }) => void;
  onOpenSession: (sessionId: string, cwd: string, origin?: { x: number; y: number }) => void;
  onTogglePinSession?: (session: SessionSummary) => void;
  onRequestRenameSession?: (session: SessionSummary, returnFocusEl?: HTMLElement | null) => void;
  onForkSidebarSession?: (session: SessionSummary, origin?: { x: number; y: number }) => void;
  onCopySessionId?: (session: SessionSummary) => void;
  onToggleArchiveSession?: (session: SessionSummary) => void;
  onRequestDeleteSession?: (session: SessionSummary, returnFocusEl?: HTMLElement | null) => void;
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
  desktopCollapsed = false,
  desktopWidth = SIDEBAR_DEFAULT_WIDTH,
  rightOccupiedWidth = 0,
  onChangeDesktopWidth,
  onResetDesktopWidth,
  onToggleDesktopCollapsed,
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
  forkingSession = false,
  onRefreshSessions,
  onCreateSession,
  onOpenSession,
  onTogglePinSession,
  onRequestRenameSession,
  onForkSidebarSession,
  onCopySessionId,
  onToggleArchiveSession,
  onRequestDeleteSession,
  usage,
  usageLoading,
  onRefreshUsage,
  onOpenInfoModal,
  searchInputRef,
}: SidebarProps) {
  const isDesktop = useIsDesktop();
  const [query, setQuery] = useState('');
  const [showSideChatSessions, setShowSideChatSessions] = useState(false);
  const [showArchivedSessions, setShowArchivedSessions] = useState(false);
  const [wsDropdownOpen, setWsDropdownOpen] = useState(false);
  const [miniPopover, setMiniPopover] = useState<'workspaces' | 'sessions' | null>(null);
  const [miniSessionQuery, setMiniSessionQuery] = useState('');
  const [resizing, setResizing] = useState(false);
  const [collapseArmed, setCollapseArmed] = useState(false);
  const [viewportWidth, setViewportWidth] = useState<number>(() =>
    typeof window !== 'undefined' ? window.innerWidth : 1440
  );
  const [menuState, setMenuState] = useState<{
    sessionId: string;
    left: number;
    top?: number;
    bottom?: number;
  } | null>(null);
  const internalRef = useRef<HTMLInputElement | null>(null);
  const wsDropdownRef = useRef<HTMLDivElement | null>(null);
  const actionMenuRef = useRef<HTMLDivElement | null>(null);
  const actionMenuTriggerRef = useRef<HTMLButtonElement | null>(null);
  const miniPopoverRef = useRef<HTMLDivElement | null>(null);
  const miniSessionInputRef = useRef<HTMLInputElement | null>(null);
  const desktopShellRef = useRef<HTMLDivElement | null>(null);
  const dragCleanupRef = useRef<(() => void) | null>(null);
  const mobileOverlayRef = useRef<HTMLDivElement | null>(null);
  const inputRef = searchInputRef || internalRef;

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const onResize = () => setViewportWidth(window.innerWidth);
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, []);

  useEffect(
    () => () => {
      dragCleanupRef.current?.();
    },
    []
  );

  const effectiveDesktopWidth = clampSidebarWidth(desktopWidth, viewportWidth, rightOccupiedWidth);

  // Re-sync imperative drag CSS variable after drag ends so fast drags or collapse never desync DOM from state
  useLayoutEffect(() => {
    const shellEl = desktopShellRef.current;
    if (!shellEl || resizing) return;
    shellEl.style.setProperty(
      '--agy-sidebar-w',
      `${desktopCollapsed ? SIDEBAR_MINI_WIDTH : effectiveDesktopWidth}px`
    );
  }, [desktopCollapsed, effectiveDesktopWidth, resizing]);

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

  const wsDropdownVisible = wsDropdownOpen && ((isDesktop && !desktopCollapsed) || (!isDesktop && open));
  const menuSession = useMemo(
    () => (menuState ? sessions.find((s) => s.sessionId === menuState.sessionId) ?? null : null),
    [menuState, sessions]
  );
  const actionMenuVisible = Boolean(menuSession) && ((isDesktop && !desktopCollapsed) || (!isDesktop && open));
  const miniPopoverVisible = isDesktop && desktopCollapsed && miniPopover !== null;
  useChatOverlayGuard(wsDropdownVisible);
  useChatOverlayGuard(actionMenuVisible);
  useChatOverlayGuard(miniPopoverVisible);

  useEffect(() => {
    if (!isDesktop && !open) {
      if (wsDropdownOpen) setWsDropdownOpen(false);
      if (menuState) setMenuState(null);
    }
  }, [isDesktop, open, wsDropdownOpen, menuState]);

  useEffect(() => {
    if (isDesktop && desktopCollapsed) {
      if (wsDropdownOpen) setWsDropdownOpen(false);
      if (menuState) setMenuState(null);
    } else if (miniPopover !== null) {
      setMiniPopover(null);
    }
  }, [isDesktop, desktopCollapsed, wsDropdownOpen, menuState, miniPopover]);

  useEffect(() => {
    if (!miniPopoverVisible) return;
    if (miniPopover === 'sessions') {
      const timer = window.setTimeout(() => miniSessionInputRef.current?.focus(), 20);
      return () => window.clearTimeout(timer);
    }
  }, [miniPopoverVisible, miniPopover]);

  useEffect(() => {
    if (!miniPopoverVisible) return;
    const onPointerDown = (e: PointerEvent) => {
      const target = e.target as HTMLElement | null;
      if (miniPopoverRef.current?.contains(target)) return;
      if (target?.closest('[data-mini-rail-trigger]')) return;
      setMiniPopover(null);
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        setMiniPopover(null);
      }
    };
    const onResize = () => setMiniPopover(null);
    document.addEventListener('pointerdown', onPointerDown);
    window.addEventListener('keydown', onKeyDown, true);
    window.addEventListener('resize', onResize);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown);
      window.removeEventListener('keydown', onKeyDown, true);
      window.removeEventListener('resize', onResize);
    };
  }, [miniPopoverVisible]);

  useEffect(() => {
    if (menuState && !menuSession) {
      setMenuState(null);
    }
  }, [menuState, menuSession]);

  useEffect(() => {
    if (!actionMenuVisible) return;
    const getMenuItems = (): HTMLButtonElement[] =>
      actionMenuRef.current
        ? Array.from(actionMenuRef.current.querySelectorAll<HTMLButtonElement>('[role="menuitem"]:not(:disabled)'))
        : [];
    const raf = window.requestAnimationFrame(() => {
      const items = getMenuItems();
      if (items.length > 0 && !actionMenuRef.current?.contains(document.activeElement)) {
        items[0].focus({ preventScroll: true });
      }
    });
    const onPointerDown = (e: PointerEvent) => {
      const target = e.target as HTMLElement | null;
      if (actionMenuRef.current?.contains(target)) return;
      if (target?.closest('[data-session-menu-trigger]')) return;
      setMenuState(null);
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        setMenuState(null);
        const trigger = actionMenuTriggerRef.current;
        if (trigger && trigger.isConnected) {
          trigger.focus({ preventScroll: true });
        }
        return;
      }
      const items = getMenuItems();
      if (items.length === 0) return;
      const activeIdx = items.findIndex((el) => el === document.activeElement);
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        e.stopPropagation();
        items[(activeIdx + 1 + items.length) % items.length].focus({ preventScroll: true });
      } else if (e.key === 'ArrowUp') {
        e.preventDefault();
        e.stopPropagation();
        items[(activeIdx <= 0 ? items.length - 1 : activeIdx - 1)].focus({ preventScroll: true });
      } else if (e.key === 'Home') {
        e.preventDefault();
        e.stopPropagation();
        items[0].focus({ preventScroll: true });
      } else if (e.key === 'End') {
        e.preventDefault();
        e.stopPropagation();
        items[items.length - 1].focus({ preventScroll: true });
      } else if (e.key === 'Tab') {
        e.preventDefault();
        e.stopPropagation();
        if (e.shiftKey) {
          items[activeIdx <= 0 ? items.length - 1 : activeIdx - 1].focus({ preventScroll: true });
        } else {
          items[(activeIdx + 1 + items.length) % items.length].focus({ preventScroll: true });
        }
      }
    };
    const onResize = () => setMenuState(null);
    const onScroll = (e: Event) => {
      const target = e.target;
      if (!target) return;
      if (target instanceof Node && actionMenuRef.current?.contains(target)) return;
      const trigger = actionMenuTriggerRef.current;
      // Only dismiss when scrolling the viewport or an ancestor container of the menu's anchor trigger
      // (e.g. `.agy-sidebar-session-list` or `.agy-sidebar` in landscape mode), NOT unrelated panes such as `.agy-chat`.
      if (
        target === window ||
        target === document ||
        target === document.documentElement ||
        target === document.body ||
        (trigger && target instanceof Node && target.contains(trigger))
      ) {
        setMenuState(null);
      }
    };
    document.addEventListener('pointerdown', onPointerDown);
    window.addEventListener('keydown', onKeyDown, true);
    window.addEventListener('resize', onResize);
    window.addEventListener('scroll', onScroll, true);
    return () => {
      window.cancelAnimationFrame(raf);
      document.removeEventListener('pointerdown', onPointerDown);
      window.removeEventListener('keydown', onKeyDown, true);
      window.removeEventListener('resize', onResize);
      window.removeEventListener('scroll', onScroll, true);
    };
  }, [actionMenuVisible]);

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

  const { archivedCount, hiddenArchivedActivity } = useMemo(() => {
    let count = 0;
    let hasCompleted = false;
    let hasRunning = false;
    let hasFailed = false;
    for (const s of sessions) {
      if (!s.archived) continue;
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
    return { archivedCount: count, hiddenArchivedActivity: activity };
  }, [sessions, activeSessionId, pendingSessionId, runningSessionIds, unreadBySession]);

  useEffect(() => {
    if (showArchivedSessions && archivedCount === 0) {
      setShowArchivedSessions(false);
    }
  }, [showArchivedSessions, archivedCount]);

  const { sideChatCount, hiddenSideChatActivity } = useMemo(() => {
    if (!sideChatBadgeIds || sideChatBadgeIds.size === 0) {
      return { sideChatCount: 0, hiddenSideChatActivity: null as 'failed' | 'completed' | 'running' | null };
    }
    let count = 0;
    let hasCompleted = false;
    let hasRunning = false;
    let hasFailed = false;
    for (const s of sessions) {
      if (showArchivedSessions ? !s.archived : Boolean(s.archived)) continue;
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
  }, [sessions, showArchivedSessions, sideChatBadgeIds, activeSessionId, pendingSessionId, runningSessionIds, unreadBySession]);

  const { filteredSessions, archivedMatchCount } = useMemo(() => {
    const q = query.trim().toLowerCase();
    const matchesQuery = (s: SessionSummary): boolean => {
      if (!q) return true;
      return (
        s.title.toLowerCase().includes(q) ||
        Boolean(s.originalTitle && s.originalTitle.toLowerCase().includes(q)) ||
        s.workspaceName.toLowerCase().includes(q) ||
        s.sessionId.toLowerCase().includes(q)
      );
    };

    const archiveScoped = sessions.filter((s) => (showArchivedSessions ? Boolean(s.archived) : !s.archived));
    const visibleBase =
      showSideChatSessions || !sideChatBadgeIds || sideChatBadgeIds.size === 0
        ? archiveScoped
        : archiveScoped.filter(
            (s) =>
              !sideChatBadgeIds.has(s.sessionId) ||
              s.sessionId === activeSessionId ||
              s.sessionId === pendingSessionId
          );

    const matched = q ? visibleBase.filter(matchesQuery) : visibleBase;
    const archivedMatches =
      !showArchivedSessions && q
        ? sessions.filter((s) => Boolean(s.archived) && matchesQuery(s)).length
        : 0;

    return {
      filteredSessions: sortSidebarSessions(matched),
      archivedMatchCount: archivedMatches,
    };
  }, [
    sessions,
    query,
    showArchivedSessions,
    showSideChatSessions,
    sideChatBadgeIds,
    activeSessionId,
    pendingSessionId,
  ]);

  const openSessionActionMenu = (session: SessionSummary, buttonEl: HTMLButtonElement) => {
    actionMenuTriggerRef.current = buttonEl;
    setMenuState((prev) => {
      if (prev?.sessionId === session.sessionId) return null;
      const rect = buttonEl.getBoundingClientRect();
      const menuWidth = 192;
      const estimatedHeight = 256;
      const margin = 8;
      const viewportW = window.innerWidth;
      const viewportH = window.innerHeight;
      const left = Math.min(viewportW - menuWidth - margin, Math.max(margin, rect.right - menuWidth));
      const spaceBelow = viewportH - rect.bottom;
      const spaceAbove = rect.top;
      if (spaceBelow < estimatedHeight + margin && spaceAbove > spaceBelow) {
        return {
          sessionId: session.sessionId,
          left,
          bottom: Math.max(margin, viewportH - rect.top + 4),
        };
      }
      return {
        sessionId: session.sessionId,
        left,
        top: Math.min(viewportH - margin, rect.bottom + 4),
      };
    });
  };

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

  const miniRailActivity = useMemo<'failed' | 'completed' | 'running' | null>(() => {
    let hasCompleted = false;
    let hasRunning = false;
    for (const [sid, status] of Object.entries(unreadBySession)) {
      if (sid === activeSessionId) continue;
      if (status === 'failed') return 'failed';
      hasCompleted = true;
    }
    for (const sid of Object.keys(runningSessionIds)) {
      if (sid === activeSessionId) continue;
      hasRunning = true;
    }
    for (const s of sessions) {
      if ((s.pendingPermissionCount || 0) + (s.pendingElicitationCount || 0) > 0) {
        return 'failed';
      }
    }
    if (hasCompleted) return 'completed';
    if (hasRunning) return 'running';
    return null;
  }, [sessions, unreadBySession, runningSessionIds, activeSessionId]);

  const miniPopoverSessions = useMemo(() => {
    const q = miniSessionQuery.trim().toLowerCase();
    const base = sessions.filter((s) => {
      if (s.archived) return false;
      if (sideChatBadgeIds?.has(s.sessionId) && s.sessionId !== activeSessionId) return false;
      if (!q) return true;
      return (
        s.title.toLowerCase().includes(q) ||
        Boolean(s.originalTitle && s.originalTitle.toLowerCase().includes(q)) ||
        s.workspaceName.toLowerCase().includes(q) ||
        s.sessionId.toLowerCase().includes(q)
      );
    });
    return sortSidebarSessions(base).slice(0, 30);
  }, [sessions, miniSessionQuery, sideChatBadgeIds, activeSessionId]);

  const handleSidebarResizePointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!isDesktop || desktopCollapsed || !onChangeDesktopWidth || e.button !== 0) return;
    e.preventDefault();
    e.stopPropagation();

    const shellEl = desktopShellRef.current;
    const pointerId = e.pointerId;
    try {
      e.currentTarget.setPointerCapture(pointerId);
    } catch {
      // ignore if capture unavailable
    }

    const startWidth = effectiveDesktopWidth;
    let latestWidth = startWidth;
    let armed = false;
    let rafId: number | null = null;

    setResizing(true);
    setCollapseArmed(false);
    document.documentElement.dataset.panelResizing = 'true';

    const applyVisualWidth = (w: number) => {
      if (!shellEl) return;
      shellEl.style.setProperty('--agy-sidebar-w', `${w}px`);
    };

    const onPointerMove = (ev: PointerEvent) => {
      const next = evaluateSidebarDrag(ev.clientX, window.innerWidth, rightOccupiedWidth);
      latestWidth = next.width;
      if (next.willCollapse !== armed) {
        armed = next.willCollapse;
        setCollapseArmed(armed);
      }
      if (rafId !== null) window.cancelAnimationFrame(rafId);
      rafId = window.requestAnimationFrame(() => {
        rafId = null;
        applyVisualWidth(latestWidth);
      });
    };

    const finishDrag = (commit: boolean) => {
      if (rafId !== null) {
        window.cancelAnimationFrame(rafId);
        rafId = null;
      }
      window.removeEventListener('pointermove', onPointerMove);
      window.removeEventListener('pointerup', onPointerUp);
      window.removeEventListener('pointercancel', onPointerCancel);
      delete document.documentElement.dataset.panelResizing;
      dragCleanupRef.current = null;
      setResizing(false);
      setCollapseArmed(false);

      if (!commit) {
        applyVisualWidth(effectiveDesktopWidth);
        return;
      }

      if (armed && onToggleDesktopCollapsed) {
        applyVisualWidth(effectiveDesktopWidth);
        onToggleDesktopCollapsed(true);
      } else {
        applyVisualWidth(latestWidth);
        if (latestWidth !== startWidth) {
          onChangeDesktopWidth(latestWidth);
        }
      }
    };

    const onPointerUp = () => finishDrag(true);
    const onPointerCancel = () => finishDrag(false);

    dragCleanupRef.current = () => {
      if (rafId !== null) window.cancelAnimationFrame(rafId);
      window.removeEventListener('pointermove', onPointerMove);
      window.removeEventListener('pointerup', onPointerUp);
      window.removeEventListener('pointercancel', onPointerCancel);
      delete document.documentElement.dataset.panelResizing;
    };

    window.addEventListener('pointermove', onPointerMove);
    window.addEventListener('pointerup', onPointerUp);
    window.addEventListener('pointercancel', onPointerCancel);
  };

  const content = (
    <aside
      className="agy-sidebar flex h-full w-[min(19rem,85vw)] flex-col border-r border-slate-200 bg-slate-50 dark:border-slate-800 dark:bg-slate-900 lg:w-full"
      onScroll={() => {
        if (menuState) setMenuState(null);
      }}
    >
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
            {onToggleDesktopCollapsed && (
              <button
                type="button"
                data-sidebar-collapse-btn="true"
                onClick={() => onToggleDesktopCollapsed(true)}
                className="hidden rounded-lg p-1.5 text-slate-500 transition hover:bg-slate-200 hover:text-slate-900 dark:text-slate-400 dark:hover:bg-slate-800 dark:hover:text-slate-100 lg:inline-flex"
                title="收起侧边栏"
                aria-label="收起侧边栏"
              >
                <PanelLeftClose className="h-4 w-4" />
              </button>
            )}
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
            {archivedCount > 0 && (
              <button
                type="button"
                onClick={() => setShowArchivedSessions((v) => !v)}
                aria-pressed={showArchivedSessions}
                aria-label={showArchivedSessions ? '返回主会话列表' : '查看已归档会话'}
                title={
                  showArchivedSessions
                    ? '退出归档视图，返回主会话列表'
                    : `查看 ${archivedCount} 条已归档会话`
                }
                className={`relative inline-flex shrink-0 items-center gap-1 rounded-lg px-2 py-1 text-[11px] font-medium transition ${
                  showArchivedSessions
                    ? 'bg-amber-500/15 text-amber-700 ring-1 ring-amber-500/35 dark:bg-amber-400/20 dark:text-amber-200 dark:ring-amber-400/35'
                    : 'text-slate-500 hover:bg-slate-200/80 hover:text-slate-800 dark:text-slate-400 dark:hover:bg-slate-800 dark:hover:text-slate-200'
                }`}
              >
                <span>归档</span>
                <span className="font-mono text-[10px] opacity-80">{archivedCount}</span>
                {!showArchivedSessions && hiddenArchivedActivity && (
                  <span
                    aria-label="已归档会话有新动态"
                    className={`absolute top-0.5 right-0.5 h-1.5 w-1.5 rounded-full ${
                      hiddenArchivedActivity === 'failed'
                        ? 'bg-rose-500'
                        : hiddenArchivedActivity === 'completed'
                          ? 'bg-emerald-500'
                          : 'motion-safe:animate-pulse bg-sky-400'
                    }`}
                  />
                )}
              </button>
            )}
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
      <div
        className="agy-sidebar-session-list flex-1 overflow-y-auto p-2"
        onScroll={() => {
          if (menuState) setMenuState(null);
        }}
      >
        {showArchivedSessions && (
          <div className="mb-2 flex items-center justify-between gap-2 rounded-xl border border-amber-500/25 bg-amber-500/10 px-2.5 py-1.5 text-[11px] text-amber-800 dark:border-amber-400/25 dark:bg-amber-400/10 dark:text-amber-200">
            <span className="flex items-center gap-1.5 font-medium">
              <Archive className="h-3.5 w-3.5 shrink-0" />
              已归档会话 ({archivedCount})
            </span>
            <button
              type="button"
              onClick={() => setShowArchivedSessions(false)}
              className="shrink-0 rounded-md px-1.5 py-0.5 text-[10px] font-medium hover:bg-amber-500/15 dark:hover:bg-amber-400/20"
            >
              返回列表
            </button>
          </div>
        )}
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
              {showArchivedSessions
                ? '没有匹配的已归档会话'
                : !query.trim() && sideChatCount > 0 && !showSideChatSessions
                  ? `暂无主会话（已隐藏 ${sideChatCount} 条侧聊）`
                  : !query.trim() && archivedCount > 0
                    ? `暂无活跃会话（${archivedCount} 条已归档）`
                    : '暂无匹配的历史会话'}
            </div>
            {!showArchivedSessions && !query.trim() && sideChatCount > 0 && !showSideChatSessions && (
              <button
                type="button"
                onClick={() => setShowSideChatSessions(true)}
                className="rounded-lg border border-slate-200 px-2.5 py-1 text-[11px] font-medium text-indigo-600 transition hover:bg-indigo-500/10 dark:border-slate-800 dark:text-sky-300"
              >
                展开查看侧聊
              </button>
            )}
            {!showArchivedSessions && archivedMatchCount > 0 && (
              <button
                type="button"
                onClick={() => setShowArchivedSessions(true)}
                className="rounded-lg border border-amber-500/35 px-2.5 py-1 text-[11px] font-medium text-amber-700 transition hover:bg-amber-500/10 dark:border-amber-400/35 dark:text-amber-300"
              >
                查看 {archivedMatchCount} 条已归档匹配
              </button>
            )}
          </div>
        ) : (
          <div
            key={`${showArchivedSessions ? 'archived' : 'active'}-${showAllWorkspacesSessions ? 'all-workspaces' : selectedWorkspace || 'none'}`}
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
              const isMenuOpen = menuState?.sessionId === s.sessionId;
              const hasSessionActions = Boolean(
                onTogglePinSession ||
                  onRequestRenameSession ||
                  onForkSidebarSession ||
                  onCopySessionId ||
                  onToggleArchiveSession ||
                  onRequestDeleteSession
              );
              const staggerStyle =
                idx < 8
                  ? ({ '--agy-stagger': `${idx * 26}ms` } as React.CSSProperties)
                  : undefined;
              return (
                <div
                  key={s.sessionId}
                  ref={idx < 8 ? lockItemEnterPace : undefined}
                  style={staggerStyle}
                  className={`agy-sidebar-session-row group relative ${idx < 8 ? 'agy-item-in' : ''}`}
                >
                  <a
                    href={`#s=${encodeURIComponent(s.sessionId)}`}
                    aria-current={isCommittedActive ? 'page' : undefined}
                    aria-busy={isSwitchingTo || undefined}
                    onClick={(e) => {
                      if (!isPlainLeftClick(e)) return;
                      e.preventDefault();
                      setMenuState(null);
                      const rect = e.currentTarget.getBoundingClientRect();
                      const origin =
                        e.clientX || e.clientY
                          ? { x: e.clientX, y: e.clientY }
                          : { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
                      onOpenSession(s.sessionId, s.cwd, origin);
                      onClose();
                    }}
                    data-has-actions={hasSessionActions ? 'true' : 'false'}
                    className={`agy-sidebar-session agy-session-row-link block w-full rounded-xl px-2.5 py-2 text-left transition ${
                      isActive
                        ? isSwitchingTo
                          ? 'bg-indigo-600/15 text-indigo-700 ring-1 ring-indigo-500/55 dark:bg-indigo-500/20 dark:text-indigo-200 dark:ring-indigo-400/55'
                          : 'bg-indigo-600/15 text-indigo-700 ring-1 ring-indigo-500/30 dark:bg-indigo-500/15 dark:text-indigo-200'
                        : isMenuOpen
                          ? 'bg-slate-200/80 text-slate-900 dark:bg-slate-800/90 dark:text-slate-100'
                          : 'text-slate-700 hover:bg-slate-200/70 dark:text-slate-300 dark:hover:bg-slate-800/80'
                    }`}
                  >
                    <div
                      data-pinned-quick={s.pinned && onTogglePinSession ? 'true' : 'false'}
                      className="agy-session-row-head flex items-start justify-between gap-2"
                    >
                      <span
                        className={`flex min-w-0 items-start gap-1 text-xs leading-snug ${
                          unreadStatus ? 'font-semibold text-slate-900 dark:text-white' : 'font-medium'
                        }`}
                      >
                        {s.pinned && (
                          <Pin
                            className="agy-session-title-pin mt-0.5 h-3 w-3 shrink-0 fill-current text-indigo-500 dark:text-sky-400"
                            aria-label="已置顶"
                          />
                        )}
                        <span className="line-clamp-2 break-words">{s.title}</span>
                      </span>
                      <div
                        data-session-status-badges={s.sessionId}
                        data-has-actions={hasSessionActions ? 'true' : 'false'}
                        data-menu-open={isMenuOpen ? 'true' : 'false'}
                        className="agy-session-status-badges flex shrink-0 items-center gap-1 pt-0.5 transition-opacity"
                      >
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
                  {hasSessionActions && (
                    <div className="pointer-events-none absolute top-1.5 right-1.5 z-10 flex items-center gap-0.5">
                      <button
                        type="button"
                        data-session-menu-trigger={s.sessionId}
                        data-menu-open={isMenuOpen ? 'true' : 'false'}
                        aria-label={`会话「${s.title}」更多操作`}
                        aria-haspopup="menu"
                        aria-expanded={isMenuOpen}
                        title="更多操作"
                        onClick={(e) => {
                          e.stopPropagation();
                          openSessionActionMenu(s, e.currentTarget);
                        }}
                        className={`agy-session-menu-trigger flex h-6 w-6 items-center justify-center rounded-lg border transition ${
                          isMenuOpen
                            ? 'border-indigo-400/50 bg-white text-indigo-600 shadow-xs dark:border-sky-400/50 dark:bg-slate-800 dark:text-sky-300'
                            : 'border-transparent bg-slate-100/90 text-slate-500 shadow-xs hover:border-slate-300/80 hover:bg-white hover:text-slate-800 dark:bg-slate-800/90 dark:text-slate-400 dark:hover:border-slate-600 dark:hover:bg-slate-700 dark:hover:text-slate-100'
                        }`}
                      >
                        <MoreHorizontal className="h-3.5 w-3.5" />
                      </button>
                      {onTogglePinSession && (
                        <button
                          type="button"
                          data-session-quick-pin={s.sessionId}
                          data-pinned={s.pinned ? 'true' : 'false'}
                          data-menu-open={isMenuOpen ? 'true' : 'false'}
                          aria-label={s.pinned ? `取消置顶会话「${s.title}」` : `置顶会话「${s.title}」`}
                          aria-pressed={Boolean(s.pinned)}
                          title={s.pinned ? '取消置顶' : '置顶会话'}
                          onClick={(e) => {
                            e.stopPropagation();
                            if (e.detail > 0) e.currentTarget.blur();
                            setMenuState(null);
                            onTogglePinSession(s);
                          }}
                          className={`agy-session-quick-pin h-6 w-6 items-center justify-center rounded-lg border transition ${
                            s.pinned
                              ? `border-transparent text-indigo-500 hover:border-indigo-400/50 hover:bg-white hover:text-indigo-600 dark:text-sky-400 dark:hover:border-sky-400/50 dark:hover:bg-slate-700 dark:hover:text-sky-300 ${
                                  isMenuOpen
                                    ? 'bg-white shadow-xs dark:bg-slate-800'
                                    : 'bg-transparent group-hover:bg-slate-100/90 group-hover:shadow-xs group-has-[:focus-visible]:bg-slate-100/90 dark:group-hover:bg-slate-800/90 dark:group-has-[:focus-visible]:bg-slate-800/90'
                                }`
                              : isMenuOpen
                                ? 'border-transparent bg-white text-slate-500 shadow-xs hover:border-slate-300/80 hover:text-indigo-600 dark:bg-slate-800 dark:text-slate-400 dark:hover:border-slate-600 dark:hover:bg-slate-700 dark:hover:text-sky-300'
                                : 'border-transparent bg-slate-100/90 text-slate-500 shadow-xs hover:border-slate-300/80 hover:bg-white hover:text-indigo-600 dark:bg-slate-800/90 dark:text-slate-400 dark:hover:border-slate-600 dark:hover:bg-slate-700 dark:hover:text-sky-300'
                          }`}
                        >
                          <Pin className={`h-3.5 w-3.5 ${s.pinned ? 'fill-current' : ''}`} />
                        </button>
                      )}
                    </div>
                  )}
                </div>
              );
            })}
            {!showArchivedSessions && archivedMatchCount > 0 && (
              <button
                type="button"
                onClick={() => setShowArchivedSessions(true)}
                className="mt-1.5 w-full rounded-xl border border-dashed border-amber-500/35 px-2.5 py-1.5 text-center text-[11px] font-medium text-amber-700 transition hover:bg-amber-500/10 dark:border-amber-400/30 dark:text-amber-300"
              >
                已归档中还有 {archivedMatchCount} 条匹配，点击查看
              </button>
            )}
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

  const menuIsRunning = menuSession
    ? Boolean(runningSessionIds[menuSession.sessionId] ?? menuSession.isRunning)
    : false;
  const menuPendingCount = menuSession
    ? (menuSession.pendingPermissionCount || 0) + (menuSession.pendingElicitationCount || 0)
    : 0;
  const menuDeleteBlocked = menuIsRunning || menuPendingCount > 0;

  const actionMenuPortal =
    actionMenuVisible && menuSession && menuState
      ? createPortal(
          <div
            ref={actionMenuRef}
            role="menu"
            data-session-action-menu={menuSession.sessionId}
            aria-label={`会话「${menuSession.title}」操作菜单`}
            style={{
              position: 'fixed',
              left: `${menuState.left}px`,
              ...(menuState.top !== undefined ? { top: `${menuState.top}px` } : {}),
              ...(menuState.bottom !== undefined ? { bottom: `${menuState.bottom}px` } : {}),
              width: '192px',
            }}
            className="agy-pop-down z-[60] rounded-xl border border-slate-200 bg-white/95 p-1 text-xs shadow-xl shadow-slate-900/20 backdrop-blur-md dark:border-slate-700/90 dark:bg-slate-900/95 dark:shadow-black/60"
          >
            {onTogglePinSession && (
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  const target = menuSession;
                  setMenuState(null);
                  onTogglePinSession(target);
                }}
                className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-slate-700 transition hover:bg-slate-100 dark:text-slate-200 dark:hover:bg-slate-800"
              >
                {menuSession.pinned ? (
                  <>
                    <PinOff className="h-3.5 w-3.5 shrink-0 text-slate-500 dark:text-slate-400" />
                    <span>取消置顶</span>
                  </>
                ) : (
                  <>
                    <Pin className="h-3.5 w-3.5 shrink-0 text-slate-500 dark:text-slate-400" />
                    <span>置顶会话</span>
                  </>
                )}
              </button>
            )}
            {onRequestRenameSession && (
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  const target = menuSession;
                  const triggerEl = actionMenuTriggerRef.current;
                  setMenuState(null);
                  onRequestRenameSession(target, triggerEl);
                }}
                className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-slate-700 transition hover:bg-slate-100 dark:text-slate-200 dark:hover:bg-slate-800"
              >
                <Pencil className="h-3.5 w-3.5 shrink-0 text-slate-500 dark:text-slate-400" />
                <span>重命名</span>
              </button>
            )}
            {onForkSidebarSession && (
              <button
                type="button"
                role="menuitem"
                disabled={forkingSession}
                onClick={(e) => {
                  const target = menuSession;
                  const rect = e.currentTarget.getBoundingClientRect();
                  const origin = { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
                  setMenuState(null);
                  onForkSidebarSession(target, origin);
                  onClose();
                }}
                className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-slate-700 transition hover:bg-slate-100 disabled:cursor-not-allowed disabled:opacity-45 dark:text-slate-200 dark:hover:bg-slate-800"
              >
                <GitFork className="h-3.5 w-3.5 shrink-0 text-slate-500 dark:text-slate-400" />
                <span>分叉会话</span>
              </button>
            )}

            {(onTogglePinSession || onRequestRenameSession || onForkSidebarSession) &&
              (onCopySessionId || onToggleArchiveSession || onRequestDeleteSession) && (
                <div className="my-1 border-t border-slate-200/80 dark:border-slate-800" />
              )}

            {onCopySessionId && (
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  const target = menuSession;
                  setMenuState(null);
                  onCopySessionId(target);
                }}
                className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-slate-700 transition hover:bg-slate-100 dark:text-slate-200 dark:hover:bg-slate-800"
              >
                <Copy className="h-3.5 w-3.5 shrink-0 text-slate-500 dark:text-slate-400" />
                <span>复制 Session ID</span>
              </button>
            )}
            {onToggleArchiveSession && (
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  const target = menuSession;
                  setMenuState(null);
                  onToggleArchiveSession(target);
                }}
                className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-slate-700 transition hover:bg-slate-100 dark:text-slate-200 dark:hover:bg-slate-800"
              >
                {menuSession.archived ? (
                  <>
                    <ArchiveRestore className="h-3.5 w-3.5 shrink-0 text-slate-500 dark:text-slate-400" />
                    <span>取消归档</span>
                  </>
                ) : (
                  <>
                    <Archive className="h-3.5 w-3.5 shrink-0 text-slate-500 dark:text-slate-400" />
                    <span>归档会话</span>
                  </>
                )}
              </button>
            )}
            {onRequestDeleteSession && (
              <button
                type="button"
                role="menuitem"
                disabled={menuDeleteBlocked}
                title={menuDeleteBlocked ? '运行中或存在待审批请求，请先停止后再删除' : '永久删除本地会话'}
                onClick={() => {
                  if (menuDeleteBlocked) return;
                  const target = menuSession;
                  const triggerEl = actionMenuTriggerRef.current;
                  setMenuState(null);
                  onRequestDeleteSession(target, triggerEl);
                }}
                className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-rose-600 transition hover:bg-rose-500/10 disabled:cursor-not-allowed disabled:opacity-40 dark:text-rose-400 dark:hover:bg-rose-500/15"
              >
                <Trash2 className="h-3.5 w-3.5 shrink-0" />
                <span>{menuDeleteBlocked ? '删除会话（运行中）' : '删除会话'}</span>
              </button>
            )}
          </div>,
          document.body
        )
      : null;

  const miniPopoverPortal =
    miniPopoverVisible && miniPopover
      ? createPortal(
          <div
            ref={miniPopoverRef}
            role="dialog"
            aria-label={miniPopover === 'workspaces' ? '切换工作空间' : '最近会话'}
            data-mini-rail-popover={miniPopover}
            style={{
              position: 'fixed',
              left: `${SIDEBAR_MINI_WIDTH + 8}px`,
              top: miniPopover === 'workspaces' ? '104px' : '148px',
            }}
            className="agy-pop-down z-[60] flex max-h-[min(70vh,500px)] w-80 max-w-[calc(100vw-80px)] flex-col overflow-hidden rounded-2xl border border-slate-200 bg-white/95 shadow-2xl shadow-slate-900/20 backdrop-blur-md dark:border-slate-700/90 dark:bg-slate-900/95 dark:shadow-black/60"
          >
            {miniPopover === 'workspaces' ? (
              <div className="flex flex-col overflow-hidden p-2">
                <div className="mb-1.5 flex items-center justify-between px-2 pt-0.5 text-[11px] font-semibold text-slate-500 dark:text-slate-400">
                  <span className="flex items-center gap-1.5">
                    <FolderOpen className="h-3.5 w-3.5" />
                    受信任工作空间 ({workspaces.length})
                  </span>
                </div>
                <div className="max-h-72 space-y-0.5 overflow-y-auto">
                  {workspaces.map((ws) => {
                    const isSelected = ws.path === selectedWorkspace || ws.normalizedPath === selectedWorkspace;
                    const accentMeta = resolveWsAccentMeta(ws);
                    const iconProps = getAccentIconProps(accentMeta, isSelected);
                    return (
                      <button
                        key={ws.id}
                        type="button"
                        disabled={!ws.exists}
                        onClick={(e) => {
                          const rect = e.currentTarget.getBoundingClientRect();
                          const origin = { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
                          setMiniPopover(null);
                          onSelectWorkspace(ws.path, origin);
                        }}
                        className={`flex w-full cursor-pointer items-center gap-2 rounded-xl px-2.5 py-2 text-left transition ${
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
                        >
                          <FolderGit2 className="h-3.5 w-3.5" />
                        </span>
                        <div className="min-w-0 flex-1">
                          <div className="truncate text-xs font-medium">{ws.name}</div>
                          <div className="truncate font-mono text-[10px] text-slate-400">{ws.path}</div>
                        </div>
                        {isSelected && <Check className="h-3.5 w-3.5 shrink-0 text-indigo-500 dark:text-indigo-300" />}
                      </button>
                    );
                  })}
                </div>
              </div>
            ) : (
              <div className="flex min-h-0 flex-col overflow-hidden">
                <div className="space-y-2 border-b border-slate-200/80 p-2.5 dark:border-slate-800">
                  <div className="flex items-center justify-between gap-2 px-0.5">
                    <span className="text-xs font-semibold text-slate-800 dark:text-slate-100">最近会话</span>
                    <div className="flex items-center gap-1">
                      <button
                        type="button"
                        onClick={() => onToggleShowAll(!showAllWorkspacesSessions)}
                        className="cursor-pointer rounded-md bg-slate-100 px-2 py-0.5 text-[10px] font-medium text-slate-600 transition hover:bg-slate-200 dark:bg-slate-800 dark:text-slate-300 dark:hover:bg-slate-700"
                      >
                        {showAllWorkspacesSessions ? '全部项目' : '当前项目'}
                      </button>
                      {onToggleDesktopCollapsed && (
                        <button
                          type="button"
                          onClick={() => {
                            setMiniPopover(null);
                            onToggleDesktopCollapsed(false);
                          }}
                          className="cursor-pointer rounded-md px-1.5 py-0.5 text-[10px] font-medium text-indigo-600 transition hover:bg-indigo-500/10 dark:text-sky-300 dark:hover:bg-sky-400/15"
                        >
                          展开侧栏
                        </button>
                      )}
                    </div>
                  </div>
                  <div className="relative">
                    <Search className="pointer-events-none absolute top-1/2 left-2.5 h-3.5 w-3.5 -translate-y-1/2 text-slate-400" />
                    <input
                      ref={miniSessionInputRef}
                      type="text"
                      value={miniSessionQuery}
                      onChange={(e) => setMiniSessionQuery(e.target.value)}
                      placeholder="搜索会话..."
                      className="w-full rounded-lg border border-slate-200 bg-slate-50 py-1.5 pr-3 pl-8 text-xs text-slate-800 outline-none focus:border-indigo-500 focus:bg-white dark:border-slate-700 dark:bg-slate-950 dark:text-slate-100 dark:focus:border-sky-400 dark:focus:bg-slate-950"
                    />
                  </div>
                </div>
                <div className="flex-1 space-y-0.5 overflow-y-auto p-1.5">
                  {miniPopoverSessions.length === 0 ? (
                    <div className="py-6 text-center text-xs text-slate-400">暂无匹配的会话</div>
                  ) : (
                    miniPopoverSessions.map((s) => {
                      const isActive = s.sessionId === (pendingSessionId ?? activeSessionId);
                      const isRunning = Boolean(runningSessionIds[s.sessionId] ?? s.isRunning);
                      const unreadStatus = !isActive && !isRunning ? unreadBySession[s.sessionId] : undefined;
                      return (
                        <button
                          key={s.sessionId}
                          type="button"
                          onClick={(e) => {
                            const rect = e.currentTarget.getBoundingClientRect();
                            const origin = { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
                            setMiniPopover(null);
                            onOpenSession(s.sessionId, s.cwd, origin);
                          }}
                          className={`flex w-full cursor-pointer flex-col rounded-xl px-2.5 py-2 text-left transition ${
                            isActive
                              ? 'bg-indigo-600/15 text-indigo-700 dark:bg-indigo-500/20 dark:text-indigo-200'
                              : 'text-slate-700 hover:bg-slate-100 dark:text-slate-200 dark:hover:bg-slate-800/90'
                          }`}
                        >
                          <div className="flex items-start justify-between gap-2">
                            <span className="flex min-w-0 items-start gap-1 text-xs font-medium leading-snug">
                              {s.pinned && (
                                <Pin className="mt-0.5 h-3 w-3 shrink-0 text-indigo-500 dark:text-sky-400" />
                              )}
                              <span className="line-clamp-1 break-words">{s.title}</span>
                            </span>
                            <span className="flex shrink-0 items-center gap-1 pt-0.5">
                              {isRunning && <Loader2 className="h-3 w-3 animate-spin text-sky-500" />}
                              {unreadStatus === 'failed' && <span className="h-2 w-2 rounded-full bg-rose-500" />}
                              {unreadStatus === 'completed' && <span className="h-2 w-2 rounded-full bg-emerald-500" />}
                            </span>
                          </div>
                          <div className="mt-0.5 flex items-center justify-between gap-2 text-[10px] text-slate-400">
                            <span className="truncate">{s.workspaceName}</span>
                            <span className="shrink-0 font-mono">{formatRelativeTime(s.updatedAt)}</span>
                          </div>
                        </button>
                      );
                    })
                  )}
                </div>
              </div>
            )}
          </div>,
          document.body
        )
      : null;

  if (isDesktop && desktopCollapsed) {
    return (
      <>
        <div
          ref={desktopShellRef}
          data-sidebar-collapsed="true"
          data-resizing="false"
          style={{ '--agy-sidebar-w': `${SIDEBAR_MINI_WIDTH}px` } as React.CSSProperties}
          className="agy-sidebar-desktop-shell"
        >
          <aside
            data-sidebar-mini-rail="true"
            aria-label="已收起的侧边栏（点击空白处展开）"
            title="点击展开侧边栏"
            onClick={() => {
              setMiniPopover(null);
              onToggleDesktopCollapsed?.(false);
            }}
            className="agy-sidebar group/rail flex h-full w-full cursor-e-resize flex-col items-center justify-between border-r border-slate-200 bg-slate-50 py-3 select-none dark:border-slate-800 dark:bg-slate-900"
          >
            <div className="flex flex-col items-center gap-2">
              <button
                type="button"
                data-sidebar-expand-btn="true"
                aria-label="展开侧边栏"
                title="展开侧边栏"
                onClick={(e) => {
                  e.stopPropagation();
                  setMiniPopover(null);
                  onToggleDesktopCollapsed?.(false);
                }}
                className="relative flex h-9 w-9 cursor-e-resize items-center justify-center rounded-xl transition hover:bg-slate-200/80 dark:hover:bg-slate-800/90"
              >
                <img
                  src="/icon.svg"
                  alt="AGY"
                  data-mini-rail-logo="true"
                  className="h-7 w-7 rounded-lg transition-opacity duration-150 group-hover/rail:opacity-0"
                />
                <PanelLeftOpen
                  data-mini-rail-expand-icon="true"
                  className="absolute h-4 w-4 text-slate-700 opacity-0 transition-opacity duration-150 group-hover/rail:opacity-100 dark:text-slate-200"
                />
              </button>

              <button
                type="button"
                data-mini-rail-action="new-session"
                aria-label="新建会话"
                title="新建会话"
                onClick={(e) => {
                  e.stopPropagation();
                  setMiniPopover(null);
                  const rect = e.currentTarget.getBoundingClientRect();
                  onCreateSession({ x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 });
                }}
                className="flex h-9 w-9 cursor-pointer items-center justify-center rounded-xl text-slate-600 transition hover:bg-slate-200/80 hover:text-slate-900 active:scale-95 dark:text-slate-300 dark:hover:bg-slate-800/90 dark:hover:text-white"
              >
                <MessageSquarePlus className="h-4 w-4" />
              </button>

              <button
                type="button"
                data-mini-rail-trigger="workspaces"
                aria-label={`切换工作空间（当前：${activeWs?.name || '未选择'}）`}
                aria-expanded={miniPopover === 'workspaces'}
                title={`切换工作空间：${activeWs?.name || '选择工作空间'}`}
                onClick={(e) => {
                  e.stopPropagation();
                  setMiniPopover((prev) => (prev === 'workspaces' ? null : 'workspaces'));
                }}
                className={`flex h-9 w-9 cursor-pointer items-center justify-center rounded-xl transition active:scale-95 ${
                  miniPopover === 'workspaces'
                    ? 'bg-indigo-600/15 text-indigo-600 ring-1 ring-indigo-500/40 dark:bg-sky-500/20 dark:text-sky-300 dark:ring-sky-400/40'
                    : 'text-slate-600 hover:bg-slate-200/80 hover:text-slate-900 dark:text-slate-300 dark:hover:bg-slate-800/90 dark:hover:text-white'
                }`}
                style={
                  activeWsAccentMeta && activeWsAccentMeta.id !== 'mono'
                    ? { color: activeWsAccentMeta.swatch }
                    : undefined
                }
              >
                <FolderGit2 className="h-4 w-4" />
              </button>

              <button
                type="button"
                data-mini-rail-trigger="sessions"
                aria-label="最近会话与搜索"
                aria-expanded={miniPopover === 'sessions'}
                title="最近会话与搜索"
                onClick={(e) => {
                  e.stopPropagation();
                  setMiniSessionQuery('');
                  setMiniPopover((prev) => (prev === 'sessions' ? null : 'sessions'));
                }}
                className={`relative flex h-9 w-9 cursor-pointer items-center justify-center rounded-xl transition active:scale-95 ${
                  miniPopover === 'sessions'
                    ? 'bg-indigo-600/15 text-indigo-600 ring-1 ring-indigo-500/40 dark:bg-sky-500/20 dark:text-sky-300 dark:ring-sky-400/40'
                    : 'text-slate-600 hover:bg-slate-200/80 hover:text-slate-900 dark:text-slate-300 dark:hover:bg-slate-800/90 dark:hover:text-white'
                }`}
              >
                <MessagesSquare className="h-4 w-4" />
                {miniRailActivity && (
                  <span
                    aria-label="后台会话有动态"
                    className={`absolute top-1.5 right-1.5 h-2 w-2 rounded-full ring-2 ring-slate-50 dark:ring-slate-900 ${
                      miniRailActivity === 'failed'
                        ? 'bg-rose-500'
                        : miniRailActivity === 'completed'
                          ? 'bg-emerald-500'
                          : 'motion-safe:animate-pulse bg-sky-400'
                    }`}
                  />
                )}
              </button>
            </div>

            <div className="flex flex-col items-center gap-1.5">
              <button
                type="button"
                data-mini-rail-action="usage"
                aria-label="查看 Gemini 额度"
                title={
                  usage?.gemini5h
                    ? `Gemini 额度（5H 剩余 ${usage.gemini5h.remainingPercent}%）`
                    : '查看 Gemini 额度'
                }
                onClick={(e) => {
                  e.stopPropagation();
                  setMiniPopover(null);
                  onOpenInfoModal('usage');
                }}
                className={`flex h-9 w-9 cursor-pointer items-center justify-center rounded-xl transition hover:bg-slate-200/80 dark:hover:bg-slate-800/90 ${
                  usage?.gemini5h ? quotaColorClass(usage.gemini5h.remainingPercent) : 'text-slate-500 dark:text-slate-400'
                }`}
              >
                <Gauge className="h-4 w-4" />
              </button>
              <button
                type="button"
                data-mini-rail-action="config"
                aria-label="打开配置与信息中心"
                title="配置与信息中心"
                onClick={(e) => {
                  e.stopPropagation();
                  setMiniPopover(null);
                  onOpenInfoModal('config');
                }}
                className="flex h-9 w-9 cursor-pointer items-center justify-center rounded-xl text-slate-500 transition hover:bg-slate-200/80 hover:text-slate-900 dark:text-slate-400 dark:hover:bg-slate-800/90 dark:hover:text-white"
              >
                <Settings className="h-4 w-4" />
              </button>
              <button
                type="button"
                data-mini-rail-action="updates"
                aria-label="检查更新"
                title={webuiVersion ? `AGY WebUI v${webuiVersion} · 检查更新` : '检查更新'}
                onClick={(e) => {
                  e.stopPropagation();
                  setMiniPopover(null);
                  onOpenInfoModal('updates');
                }}
                className="flex h-8 w-12 cursor-pointer items-center justify-center rounded-xl px-1 font-mono text-[10px] font-medium tracking-tight whitespace-nowrap text-slate-400 transition hover:bg-slate-200/80 hover:text-indigo-600 dark:text-slate-500 dark:hover:bg-slate-800/90 dark:hover:text-sky-300"
              >
                <span className="truncate">{webuiVersion ? `v${webuiVersion}` : '更新'}</span>
              </button>
            </div>
          </aside>
        </div>
        {miniPopoverPortal}
      </>
    );
  }

  if (isDesktop) {
    return (
      <>
        <div
          ref={desktopShellRef}
          data-sidebar-collapsed="false"
          data-resizing={resizing ? 'true' : 'false'}
          style={{ '--agy-sidebar-w': `${effectiveDesktopWidth}px` } as React.CSSProperties}
          className="agy-sidebar-desktop-shell"
        >
          {content}
          {onChangeDesktopWidth && (
            <div
              role="separator"
              aria-orientation="vertical"
              aria-label="拖拽调整左侧边栏宽度（双击恢复默认宽度，向左拖窄可自动收起）"
              aria-valuemin={SIDEBAR_MIN_WIDTH}
              aria-valuemax={SIDEBAR_MAX_WIDTH}
              aria-valuenow={effectiveDesktopWidth}
              data-sidebar-resize-handle="true"
              data-dragging={resizing ? 'true' : 'false'}
              data-collapse-armed={collapseArmed ? 'true' : 'false'}
              title={
                collapseArmed
                  ? '松开即可收起侧边栏'
                  : '拖拽调整侧栏宽度（双击恢复默认宽度，向左拖窄自动收起）'
              }
              onPointerDown={handleSidebarResizePointerDown}
              onDoubleClick={(e) => {
                e.stopPropagation();
                onResetDesktopWidth?.();
              }}
              className="agy-resize-handle -right-1 hidden lg:flex"
            />
          )}
        </div>
        {actionMenuPortal}
      </>
    );
  }

  return (
    <>
      {createPortal(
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
      )}
      {actionMenuPortal}
    </>
  );
}
