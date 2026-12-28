import React, { useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  Bell,
  BellOff,
  Check,
  Copy,
  FolderGit2,
  FolderPlus,
  GitBranch,
  GitFork,
  Loader2,
  LogOut,
  Menu,
  Monitor,
  Moon,
  Palette,
  PanelRight,
  RefreshCw,
  ShieldAlert,
  SlidersHorizontal,
  Sun,
  Volume2,
  X,
} from 'lucide-react';
import {
  MAX_SESSION_ADDITIONAL_DIRECTORIES,
  type ColorModePreference,
  type ContextUsage,
  type GitStatusSummary,
  type SystemStatus,
  type ThemeAccentId,
  type ThemePresetId,
  type UsageSummary,
  type WorkspaceInfo,
} from '@shared/protocol';
import { useChatOverlayGuard, useThemeColorOverlay } from '../hooks/useChatOverlayGuard';
import { copyText } from '../lib/clipboard';
import {
  contextBarClass,
  formatResetCountdown,
  formatTokens,
  playNotificationChime,
  quotaColorClass,
  type NotificationVolume,
} from '../lib/format';
import { formatWorkspaceAccentDisplay, lockChromeEnterPace, THEME_ACCENTS, THEME_PRESETS } from '../lib/theme';
import { isSameWorkspacePath } from '../lib/sessionActivity';
import type { WorkspacePanelTab } from '../lib/workspacePanel';
import type { InfoModalTab } from '../hooks/useAgyWebUI';

const VOLUME_OPTIONS: ReadonlyArray<{ value: NotificationVolume; label: string }> = [
  { value: 'mute', label: '静音' },
  { value: 'low', label: '低' },
  { value: 'medium', label: '中' },
  { value: 'high', label: '高' },
];

const VOLUME_LABELS: Record<NotificationVolume, string> = {
  mute: '静音',
  low: '低',
  medium: '中',
  high: '高',
};

function buildPopoverStyle(pos: { top: number; left?: number } | null): React.CSSProperties | undefined {
  if (!pos) return undefined;
  const maxHeight = `calc(var(--app-height, 100dvh) - ${pos.top + 12}px - env(safe-area-inset-bottom, 0px))`;
  return pos.left !== undefined
    ? { top: `${pos.top}px`, left: `${pos.left}px`, right: 'auto', maxHeight }
    : { top: `${pos.top}px`, maxHeight };
}

function readNotificationPermission(): NotificationPermission | 'unsupported' {
  if (typeof Notification === 'undefined') return 'unsupported';
  return Notification.permission;
}

interface TopBarProps {
  status: SystemStatus | null;
  usage: UsageSummary | null;
  usageLoading: boolean;
  sessionLoading: boolean;
  sessionRunning?: boolean;
  forkingSession?: boolean;
  contextUsage: ContextUsage | null;
  gitStatus: GitStatusSummary | null;
  selectedWorkspaceName: string;
  selectedWorkspacePath: string;
  workspaces?: WorkspaceInfo[];
  additionalDirectories?: string[];
  canManageAdditionalDirectories?: boolean;
  updatingDirectories?: boolean;
  openInfoPopoverSeq?: number;
  sessionId: string | null;
  sessionTitle: string;
  wsConnected: boolean;
  dark: boolean;
  colorMode: ColorModePreference;
  themePreset: ThemePresetId;
  themeAccent: ThemeAccentId;
  soundVolume: NotificationVolume;
  desktopNotificationsEnabled: boolean;
  pendingPermissionCount: number;
  backgroundRunningCount?: number;
  unreadCompletedCount?: number;
  unreadFailedCount?: number;
  workspacePanelOpen?: boolean;
  workspacePanelTab?: WorkspacePanelTab;
  openContextPopoverSeq?: number;
  onToggleSidebar: () => void;
  onChangeColorMode: (mode: ColorModePreference, origin?: { x: number; y: number }) => void;
  onChangeThemePreset: (preset: ThemePresetId, origin?: { x: number; y: number }) => void;
  onChangeThemeAccent: (accent: ThemeAccentId, origin?: { x: number; y: number }) => void;
  onOpenAppearanceModal: () => void;
  onChangeSoundVolume: (volume: NotificationVolume) => void;
  onChangeDesktopNotificationsEnabled: (enabled: boolean) => void;
  onOpenGitDrawer: () => void;
  onToggleWorkspacePanel?: () => void;
  onOpenInfoModal: (tab: InfoModalTab) => void;
  onRefreshUsage: () => void;
  onSyncSession: () => void;
  onForkSession?: () => void;
  onUpdateAdditionalDirectories?: (dirs: string[]) => Promise<{ ok: boolean; error?: string }> | void;
  onLogout: (
    scope: 'current' | 'all',
    signal?: AbortSignal
  ) => Promise<{ ok: boolean; aborted?: boolean; error?: string }> | void;
}

export function TopBar({
  status,
  usage,
  usageLoading,
  sessionLoading,
  sessionRunning = false,
  forkingSession = false,
  contextUsage,
  gitStatus,
  selectedWorkspaceName,
  selectedWorkspacePath,
  workspaces = [],
  additionalDirectories = [],
  canManageAdditionalDirectories = false,
  updatingDirectories = false,
  openInfoPopoverSeq = 0,
  sessionId,
  sessionTitle,
  wsConnected,
  dark,
  colorMode,
  themePreset,
  themeAccent,
  soundVolume,
  desktopNotificationsEnabled,
  pendingPermissionCount,
  backgroundRunningCount = 0,
  unreadCompletedCount = 0,
  unreadFailedCount = 0,
  workspacePanelOpen = false,
  workspacePanelTab = 'files',
  openContextPopoverSeq = 0,
  onToggleSidebar,
  onChangeColorMode,
  onChangeThemePreset,
  onChangeThemeAccent,
  onOpenAppearanceModal,
  onChangeSoundVolume,
  onChangeDesktopNotificationsEnabled,
  onOpenGitDrawer,
  onToggleWorkspacePanel,
  onOpenInfoModal,
  onRefreshUsage,
  onSyncSession,
  onForkSession,
  onUpdateAdditionalDirectories,
  onLogout,
}: TopBarProps) {
  const [copiedField, setCopiedField] = useState<'id' | 'path' | 'title' | null>(null);
  const [infoPopoverOpen, setInfoPopoverOpen] = useState(false);
  const [addDirPickerOpen, setAddDirPickerOpen] = useState(false);
  const [soundPopoverOpen, setSoundPopoverOpen] = useState(false);
  const [ctxPopoverOpen, setCtxPopoverOpen] = useState(false);
  const [themePopoverOpen, setThemePopoverOpen] = useState(false);
  const [notificationPermission, setNotificationPermission] = useState<NotificationPermission | 'unsupported'>(() =>
    readNotificationPermission()
  );
  const [logoutModalOpen, setLogoutModalOpen] = useState(false);
  const hasContextUsage = Boolean(contextUsage && contextUsage.size > 0);
  const ctxPopoverVisible = ctxPopoverOpen && hasContextUsage;
  useChatOverlayGuard(
    infoPopoverOpen || soundPopoverOpen || ctxPopoverVisible || themePopoverOpen || logoutModalOpen
  );
  useThemeColorOverlay(
    logoutModalOpen
      ? 0.4
      : infoPopoverOpen || soundPopoverOpen || ctxPopoverVisible || themePopoverOpen
        ? 0.25
        : 0
  );
  const [logoutSubmittingScope, setLogoutSubmittingScope] = useState<'current' | 'all' | null>(null);
  const [logoutError, setLogoutError] = useState<string | null>(null);
  const logoutAbortRef = useRef<AbortController | null>(null);
  const [popoverPos, setPopoverPos] = useState<{ top: number; left?: number } | null>(null);
  const [soundPopoverPos, setSoundPopoverPos] = useState<{ top: number; left?: number } | null>(null);
  const [ctxPopoverPos, setCtxPopoverPos] = useState<{ top: number; left?: number } | null>(null);
  const [themePopoverPos, setThemePopoverPos] = useState<{ top: number; left?: number } | null>(null);
  const headerRef = useRef<HTMLElement | null>(null);
  const titleButtonRef = useRef<HTMLButtonElement | null>(null);
  const soundButtonRef = useRef<HTMLButtonElement | null>(null);
  const ctxButtonRef = useRef<HTMLButtonElement | null>(null);
  const setCtxButtonRef = useCallback((el: HTMLButtonElement | null) => {
    ctxButtonRef.current = el;
    lockChromeEnterPace(el);
  }, []);
  const themeButtonRef = useRef<HTMLButtonElement | null>(null);
  const g5h = usage?.gemini5h;
  const g7d = usage?.geminiWeekly;
  const isHealthy = wsConnected && Boolean(status?.acpConnected);
  const isMuted = soundVolume === 'mute';

  const computeMobilePopoverTop = useCallback((): { top: number } | null => {
    const rect = headerRef.current?.getBoundingClientRect();
    if (!rect || (rect.width === 0 && rect.height === 0)) return null;
    return { top: Math.round(rect.bottom + 8) };
  }, []);

  const computePopoverPos = useCallback((): { top: number; left?: number } | null => {
    if (typeof window === 'undefined') return null;
    if (window.innerWidth < 640) return computeMobilePopoverTop();
    const rect = titleButtonRef.current?.getBoundingClientRect();
    if (!rect || (rect.width === 0 && rect.height === 0)) return null;
    const popoverWidth = 384; // matches sm:w-96
    const maxLeft = Math.max(12, window.innerWidth - popoverWidth - 12);
    return {
      top: Math.round(rect.bottom + 8),
      left: Math.round(Math.max(12, Math.min(rect.left, maxLeft))),
    };
  }, [computeMobilePopoverTop]);

  const computeSoundPopoverPos = useCallback((): { top: number; left?: number } | null => {
    if (typeof window === 'undefined') return null;
    if (window.innerWidth < 640) return computeMobilePopoverTop();
    const rect = soundButtonRef.current?.getBoundingClientRect();
    if (!rect || (rect.width === 0 && rect.height === 0)) return null;
    const popoverWidth = 288; // matches sm:w-72
    const maxLeft = Math.max(12, window.innerWidth - popoverWidth - 12);
    return {
      top: Math.round(rect.bottom + 8),
      left: Math.round(Math.max(12, Math.min(rect.right - popoverWidth, maxLeft))),
    };
  }, [computeMobilePopoverTop]);

  const computeCtxPopoverPos = useCallback((): { top: number; left?: number } | null => {
    if (typeof window === 'undefined') return null;
    if (window.innerWidth < 640) return computeMobilePopoverTop();
    const rect = ctxButtonRef.current?.getBoundingClientRect();
    if (!rect || (rect.width === 0 && rect.height === 0)) return null;
    const popoverWidth = 288; // matches sm:w-72
    const maxLeft = Math.max(12, window.innerWidth - popoverWidth - 12);
    return {
      top: Math.round(rect.bottom + 8),
      left: Math.round(Math.max(12, Math.min(rect.right - popoverWidth, maxLeft))),
    };
  }, [computeMobilePopoverTop]);

  const computeThemePopoverPos = useCallback((): { top: number; left?: number } | null => {
    if (typeof window === 'undefined') return null;
    if (window.innerWidth < 640) return computeMobilePopoverTop();
    const rect = themeButtonRef.current?.getBoundingClientRect();
    if (!rect || (rect.width === 0 && rect.height === 0)) return null;
    const popoverWidth = 304;
    const maxLeft = Math.max(12, window.innerWidth - popoverWidth - 12);
    return {
      top: Math.round(rect.bottom + 8),
      left: Math.round(Math.max(12, Math.min(rect.right - popoverWidth, maxLeft))),
    };
  }, [computeMobilePopoverTop]);

  const closeInfoPopover = useCallback(() => {
    setInfoPopoverOpen(false);
    setAddDirPickerOpen(false);
    setPopoverPos(null);
  }, []);

  const closeSoundPopover = useCallback(() => {
    setSoundPopoverOpen(false);
    setSoundPopoverPos(null);
  }, []);

  const closeCtxPopover = useCallback(() => {
    setCtxPopoverOpen(false);
    setCtxPopoverPos(null);
  }, []);

  const closeThemePopover = useCallback(() => {
    setThemePopoverOpen(false);
    setThemePopoverPos(null);
  }, []);

  const toggleInfoPopover = useCallback(() => {
    const next = !infoPopoverOpen;
    if (next) {
      closeSoundPopover();
      closeCtxPopover();
      closeThemePopover();
    }
    setPopoverPos(next ? computePopoverPos() : null);
    setInfoPopoverOpen(next);
  }, [infoPopoverOpen, computePopoverPos, closeSoundPopover, closeCtxPopover, closeThemePopover]);

  const toggleSoundPopover = useCallback(() => {
    const next = !soundPopoverOpen;
    if (next) {
      closeInfoPopover();
      closeCtxPopover();
      closeThemePopover();
      setNotificationPermission(readNotificationPermission());
    }
    setSoundPopoverPos(next ? computeSoundPopoverPos() : null);
    setSoundPopoverOpen(next);
  }, [soundPopoverOpen, computeSoundPopoverPos, closeInfoPopover, closeCtxPopover, closeThemePopover]);

  const toggleCtxPopover = useCallback(() => {
    const next = !ctxPopoverOpen;
    if (next) {
      closeInfoPopover();
      closeSoundPopover();
      closeThemePopover();
    }
    setCtxPopoverPos(next ? computeCtxPopoverPos() : null);
    setCtxPopoverOpen(next);
  }, [ctxPopoverOpen, computeCtxPopoverPos, closeInfoPopover, closeSoundPopover, closeThemePopover]);

  const toggleThemePopover = useCallback(() => {
    const next = !themePopoverOpen;
    if (next) {
      closeInfoPopover();
      closeSoundPopover();
      closeCtxPopover();
    }
    setThemePopoverPos(next ? computeThemePopoverPos() : null);
    setThemePopoverOpen(next);
  }, [themePopoverOpen, computeThemePopoverPos, closeInfoPopover, closeSoundPopover, closeCtxPopover]);

  useEffect(() => {
    if (!infoPopoverOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') closeInfoPopover();
    };
    const onResize = () => {
      setPopoverPos(computePopoverPos());
    };
    document.addEventListener('keydown', onKey);
    window.addEventListener('resize', onResize);
    return () => {
      document.removeEventListener('keydown', onKey);
      window.removeEventListener('resize', onResize);
    };
  }, [infoPopoverOpen, computePopoverPos, closeInfoPopover]);

  useEffect(() => {
    if (!soundPopoverOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') closeSoundPopover();
    };
    const onResize = () => {
      setSoundPopoverPos(computeSoundPopoverPos());
    };
    document.addEventListener('keydown', onKey);
    window.addEventListener('resize', onResize);
    return () => {
      document.removeEventListener('keydown', onKey);
      window.removeEventListener('resize', onResize);
    };
  }, [soundPopoverOpen, computeSoundPopoverPos, closeSoundPopover]);

  useEffect(() => {
    setCtxPopoverOpen(false);
    setCtxPopoverPos(null);
  }, [sessionId]);

  useEffect(() => {
    if (!hasContextUsage && ctxPopoverOpen) {
      setCtxPopoverOpen(false);
      setCtxPopoverPos(null);
    }
  }, [hasContextUsage, ctxPopoverOpen]);

  const lastOpenInfoSeqRef = useRef(openInfoPopoverSeq);
  useEffect(() => {
    if (openInfoPopoverSeq === lastOpenInfoSeqRef.current) return;
    lastOpenInfoSeqRef.current = openInfoPopoverSeq;
    closeSoundPopover();
    closeCtxPopover();
    closeThemePopover();
    setPopoverPos(computePopoverPos());
    setInfoPopoverOpen(true);
    setAddDirPickerOpen(true);
  }, [
    openInfoPopoverSeq,
    closeSoundPopover,
    closeCtxPopover,
    closeThemePopover,
    computePopoverPos,
  ]);

  const lastOpenCtxSeqRef = useRef(openContextPopoverSeq);
  useEffect(() => {
    if (openContextPopoverSeq === lastOpenCtxSeqRef.current) return;
    lastOpenCtxSeqRef.current = openContextPopoverSeq;
    if (!hasContextUsage) return;
    closeInfoPopover();
    closeSoundPopover();
    closeThemePopover();
    setCtxPopoverPos(computeCtxPopoverPos());
    setCtxPopoverOpen(true);
  }, [
    openContextPopoverSeq,
    hasContextUsage,
    closeInfoPopover,
    closeSoundPopover,
    closeThemePopover,
    computeCtxPopoverPos,
  ]);

  useEffect(() => {
    if (!ctxPopoverVisible) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') closeCtxPopover();
    };
    const onResize = () => {
      setCtxPopoverPos(computeCtxPopoverPos());
    };
    document.addEventListener('keydown', onKey);
    window.addEventListener('resize', onResize);
    return () => {
      document.removeEventListener('keydown', onKey);
      window.removeEventListener('resize', onResize);
    };
  }, [ctxPopoverVisible, computeCtxPopoverPos, closeCtxPopover]);

  useEffect(() => {
    if (!themePopoverOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') closeThemePopover();
    };
    const onResize = () => {
      setThemePopoverPos(computeThemePopoverPos());
    };
    document.addEventListener('keydown', onKey);
    window.addEventListener('resize', onResize);
    return () => {
      document.removeEventListener('keydown', onKey);
      window.removeEventListener('resize', onResize);
    };
  }, [themePopoverOpen, computeThemePopoverPos, closeThemePopover]);

  const closeLogoutModal = useCallback(() => {
    logoutAbortRef.current?.abort();
    logoutAbortRef.current = null;
    setLogoutSubmittingScope(null);
    setLogoutError(null);
    setLogoutModalOpen(false);
  }, []);

  useEffect(() => () => logoutAbortRef.current?.abort(), []);

  useEffect(() => {
    if (!logoutModalOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        closeLogoutModal();
      }
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [logoutModalOpen, closeLogoutModal]);

  const handleConfirmLogout = (scope: 'current' | 'all') => {
    if (logoutSubmittingScope) return;
    const controller = new AbortController();
    logoutAbortRef.current = controller;
    setLogoutSubmittingScope(scope);
    setLogoutError(null);
    void Promise.resolve(onLogout(scope, controller.signal))
      .then((res) => {
        if (logoutAbortRef.current !== controller) return;
        logoutAbortRef.current = null;
        setLogoutSubmittingScope(null);
        if (res && !res.ok) {
          if (res.aborted) {
            setLogoutModalOpen(false);
          } else {
            setLogoutError(res.error || '未能确认服务端已撤销登录凭证，请检查网络后重试');
          }
          return;
        }
        setLogoutModalOpen(false);
      })
      .catch((err) => {
        if (logoutAbortRef.current !== controller) return;
        logoutAbortRef.current = null;
        setLogoutSubmittingScope(null);
        setLogoutError(err instanceof Error ? err.message : '退出失败，请检查网络后重试');
      });
  };

  const copyValue = (field: 'id' | 'path' | 'title', val: string) => {
    if (!val) return;
    void copyText(val).then((ok) => {
      if (!ok) return;
      setCopiedField(field);
      window.setTimeout(() => setCopiedField((c) => (c === field ? null : c)), 1500);
    });
  };

  const handleSelectVolume = (nextVolume: NotificationVolume) => {
    onChangeSoundVolume(nextVolume);
    if (nextVolume !== 'mute') {
      playNotificationChime('done', nextVolume);
    }
  };

  const handleRequestBrowserNotifications = () => {
    if (typeof Notification === 'undefined') {
      setNotificationPermission('unsupported');
      return;
    }
    void Notification.requestPermission()
      .then((perm) => {
        setNotificationPermission(perm);
        if (perm === 'granted') {
          onChangeDesktopNotificationsEnabled(true);
        }
      })
      .catch(() => setNotificationPermission(readNotificationPermission()));
  };

  return (
    <header ref={headerRef} className="agy-topbar relative z-30 shrink-0 border-b border-slate-200 bg-white/95 backdrop-blur dark:border-slate-800 dark:bg-slate-900/95">
      <div className="flex h-12 items-center justify-between gap-2 px-2.5 sm:px-4">
        {/* Left: Menu + Status + Workspace/Title */}
        <div className="flex min-w-0 items-center gap-2">
          <button
            type="button"
            onClick={onToggleSidebar}
            className="relative flex h-8 w-8 shrink-0 items-center justify-center rounded-lg text-slate-600 hover:bg-slate-100 dark:text-slate-300 dark:hover:bg-slate-800 lg:hidden"
            aria-label="展开侧边栏"
            title={
              pendingPermissionCount > 0
                ? `展开侧边栏（${pendingPermissionCount} 项待审批/回答）`
                : unreadFailedCount > 0
                  ? `展开侧边栏（${unreadFailedCount} 个后台会话出错未读）`
                  : unreadCompletedCount > 0
                    ? `展开侧边栏（${unreadCompletedCount} 个后台会话已完成未读）`
                    : backgroundRunningCount > 0
                      ? `展开侧边栏（${backgroundRunningCount} 个后台会话运行中）`
                      : '展开侧边栏'
            }
          >
            <Menu className="h-5 w-5" />
            {pendingPermissionCount > 0 ? (
              <span className="absolute -top-0.5 -right-0.5 flex h-4 min-w-4 items-center justify-center rounded-full bg-amber-500 px-1 text-[10px] font-bold text-slate-950">
                {pendingPermissionCount}
              </span>
            ) : unreadFailedCount > 0 ? (
              <span className="absolute top-1 right-1 h-2 w-2 rounded-full bg-rose-500 ring-2 ring-white dark:ring-slate-900" />
            ) : unreadCompletedCount > 0 ? (
              <span className="absolute top-1 right-1 h-2 w-2 rounded-full bg-emerald-500 ring-2 ring-white dark:ring-slate-900" />
            ) : backgroundRunningCount > 0 ? (
              <span className="absolute top-1 right-1 h-2 w-2 animate-pulse rounded-full bg-sky-400 ring-2 ring-white dark:ring-slate-900" />
            ) : null}
          </button>

          <div className="flex min-w-0 items-center gap-2">
            <span
              className={`h-2.5 w-2.5 shrink-0 rounded-full ${
                isHealthy
                  ? 'bg-emerald-500 shadow-[0_0_8px_rgba(16,185,129,0.7)]'
                  : wsConnected
                    ? 'bg-amber-400'
                    : 'bg-rose-500'
              }`}
              title={
                isHealthy
                  ? `ACP 已连接 (${status?.acpServerName})`
                  : wsConnected
                    ? 'ACP 初始化中...'
                    : 'WebSocket 断线重连中...'
              }
            />
            <button
              ref={titleButtonRef}
              type="button"
              onClick={toggleInfoPopover}
              aria-expanded={infoPopoverOpen}
              className={`min-w-0 truncate rounded-md px-1.5 py-0.5 text-left text-sm font-semibold transition active:scale-[0.99] ${
                infoPopoverOpen
                  ? 'bg-indigo-500/15 text-indigo-700 dark:bg-sky-500/20 dark:text-sky-200'
                  : 'text-slate-900 hover:bg-slate-100 dark:text-slate-100 dark:hover:bg-slate-800'
              }`}
              title={
                additionalDirectories.length > 0
                  ? `点击查看会话与工作空间详情（已挂载 ${additionalDirectories.length} 个附加目录）`
                  : '点击查看完整会话名称、ID 与工作空间路径'
              }
            >
              <span className="flex min-w-0 items-center gap-1.5">
                <span
                  key={sessionTitle || selectedWorkspaceName || 'AGY WebUI'}
                  ref={lockChromeEnterPace}
                  className="agy-chrome-in block truncate"
                >
                  {sessionTitle || selectedWorkspaceName || 'AGY WebUI'}
                </span>
                {additionalDirectories.length > 0 && (
                  <span
                    className="hidden shrink-0 rounded-md bg-indigo-500/12 px-1.5 py-0.5 font-mono text-[10px] font-semibold text-indigo-600 dark:bg-sky-500/18 dark:text-sky-300 sm:inline-flex"
                    title={`已挂载 ${additionalDirectories.length} 个附加目录`}
                  >
                    +{additionalDirectories.length}
                  </span>
                )}
              </span>
            </button>
          </div>
        </div>

        {/* Right: Metrics + Git + Actions */}
        <div className="flex shrink-0 items-center gap-1.5">
          {/* Context Window Indicator */}
          {contextUsage && contextUsage.size > 0 && (
            <button
              key={sessionId || 'ctx'}
              ref={setCtxButtonRef}
              type="button"
              onClick={toggleCtxPopover}
              className={`agy-chrome-in hidden items-center gap-1.5 rounded-lg border px-2 py-1 text-[11px] transition md:flex ${
                ctxPopoverVisible
                  ? 'border-indigo-500/60 bg-indigo-500/12 text-indigo-700 dark:border-sky-400/60 dark:bg-sky-500/15 dark:text-sky-200'
                  : contextUsage.staleAfterCompact
                    ? 'border-indigo-300/75 bg-indigo-50/75 text-indigo-700 hover:border-indigo-400/75 hover:bg-indigo-50 dark:border-sky-500/35 dark:bg-sky-500/10 dark:text-sky-200 dark:hover:border-sky-400/50 dark:hover:bg-sky-500/15'
                    : 'border-slate-200 bg-slate-50 hover:border-slate-300 hover:bg-slate-100 dark:border-slate-800 dark:bg-slate-950/70 dark:hover:border-slate-700 dark:hover:bg-slate-900'
              }`}
              title={
                contextUsage.staleAfterCompact
                  ? `会话已完成压缩，压缩前为 ${contextUsage.used.toLocaleString()} / ${contextUsage.size.toLocaleString()} tokens (${contextUsage.percentage}%)，发送下一条消息后刷新`
                  : `当前会话上下文：${contextUsage.used.toLocaleString()} / ${contextUsage.size.toLocaleString()} tokens (${contextUsage.percentage}%)`
              }
              aria-expanded={ctxPopoverVisible}
              data-ctx-stale={contextUsage.staleAfterCompact ? 'true' : undefined}
            >
              {contextUsage.staleAfterCompact ? (
                <>
                  <span
                    className="h-1.5 w-1.5 shrink-0 rounded-full bg-indigo-500 dark:bg-sky-400"
                    aria-hidden="true"
                  />
                  <span className="font-mono text-indigo-600/80 dark:text-sky-300/80">CTX</span>
                  <span className="font-medium">已压缩</span>
                </>
              ) : (
                <>
                  <span className="inline-flex items-center gap-1 text-slate-500 dark:text-slate-400">
                    CTX
                  </span>
                  <div className="h-1.5 w-12 overflow-hidden rounded-full bg-slate-200 dark:bg-slate-800">
                    <div
                      className={`h-full rounded-full transition-all ${contextBarClass(contextUsage.percentage)}`}
                      style={{ width: `${Math.min(100, Math.max(2, contextUsage.percentage))}%` }}
                    />
                  </div>
                  <span className="font-mono text-slate-700 dark:text-slate-200">
                    {formatTokens(contextUsage.used)}/{formatTokens(contextUsage.size)}
                  </span>
                </>
              )}
            </button>
          )}

          {/* 5H & 7D Quota Pills */}
          <button
            type="button"
            onClick={() => onOpenInfoModal('usage')}
            className="hidden items-center gap-2 rounded-lg border border-slate-200 bg-slate-50 px-2 py-1 text-[11px] transition hover:border-indigo-400/60 dark:border-slate-800 dark:bg-slate-950/70 sm:flex"
            title={
              g5h && g7d
                ? `Gemini 5H: ${g5h.remainingPercent}% (${formatResetCountdown(g5h.resetTime)}) | 7D: ${g7d.remainingPercent}% (${formatResetCountdown(g7d.resetTime)})`
                : '点击查看模型额度详情'
            }
          >
            <span>
              <span className="text-slate-400">5H </span>
              <span className={`font-mono font-semibold ${g5h ? quotaColorClass(g5h.remainingPercent) : 'text-slate-400'}`}>
                {g5h ? `${g5h.remainingPercent}%` : '--'}
              </span>
            </span>
            <span className="text-slate-300 dark:text-slate-700">|</span>
            <span>
              <span className="text-slate-400">7D </span>
              <span className={`font-mono font-semibold ${g7d ? quotaColorClass(g7d.remainingPercent) : 'text-slate-400'}`}>
                {g7d ? `${g7d.remainingPercent}%` : '--'}
              </span>
            </span>
          </button>

          <button
            type="button"
            onClick={onRefreshUsage}
            className="hidden h-8 w-8 items-center justify-center rounded-lg text-slate-500 hover:bg-slate-100 hover:text-slate-800 dark:text-slate-400 dark:hover:bg-slate-800 dark:hover:text-slate-200 sm:flex"
            title="刷新额度"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${usageLoading ? 'animate-spin' : ''}`} />
          </button>

          {/* Git Status / Diff Panel Button */}
          {gitStatus?.isRepo && (
            <button
              key={selectedWorkspacePath || gitStatus.branch || 'git'}
              ref={lockChromeEnterPace}
              type="button"
              onClick={() => {
                closeInfoPopover();
                closeCtxPopover();
                closeSoundPopover();
                closeThemePopover();
                onOpenGitDrawer();
              }}
              aria-expanded={workspacePanelOpen && workspacePanelTab === 'git'}
              className={`agy-chrome-in flex items-center gap-1 rounded-lg border px-2 py-1 text-xs font-medium transition ${
                workspacePanelOpen && workspacePanelTab === 'git'
                  ? 'border-indigo-500/60 bg-indigo-500/12 text-indigo-700 dark:border-sky-400/60 dark:bg-sky-500/15 dark:text-sky-200'
                  : 'border-slate-200 bg-slate-50 text-slate-700 hover:border-indigo-400/60 dark:border-slate-800 dark:bg-slate-950/70 dark:text-slate-200'
              }`}
              title="查看 Git 状态与代码 Diff"
            >
              <GitBranch className="h-3.5 w-3.5 text-sky-500" />
              <span className="max-w-20 truncate font-mono text-[11px]">{gitStatus.branch}</span>
              {gitStatus.changedCount > 0 && (
                <span className="rounded bg-amber-500/20 px-1 font-mono text-[10px] text-amber-600 dark:text-amber-300">
                  {gitStatus.changedCount}
                </span>
              )}
            </button>
          )}

          {/* Unified Right Workspace Panel Button (File Tree / Outline & Search / Git) */}
          {onToggleWorkspacePanel && (
            <button
              ref={lockChromeEnterPace}
              type="button"
              onClick={() => {
                closeInfoPopover();
                closeCtxPopover();
                closeSoundPopover();
                closeThemePopover();
                onToggleWorkspacePanel();
              }}
              className={`agy-chrome-in flex h-8 w-8 items-center justify-center rounded-lg transition ${
                workspacePanelOpen
                  ? 'bg-indigo-500/15 text-indigo-600 dark:bg-sky-500/20 dark:text-sky-300'
                  : 'text-slate-500 hover:bg-slate-100 hover:text-slate-800 dark:text-slate-400 dark:hover:bg-slate-800 dark:hover:text-slate-200'
              }`}
              title="工作区面板（文件树 / 目录与搜索 / Git）"
              aria-label="工作区面板"
              aria-expanded={workspacePanelOpen}
            >
              <PanelRight className="h-4 w-4" />
            </button>
          )}

          <button
            ref={soundButtonRef}
            type="button"
            onClick={toggleSoundPopover}
            className={`flex h-8 w-8 items-center justify-center rounded-lg transition ${
              soundPopoverOpen
                ? 'bg-indigo-500/15 text-indigo-600 dark:bg-sky-500/20 dark:text-sky-300'
                : 'text-slate-500 hover:bg-slate-100 hover:text-slate-800 dark:text-slate-400 dark:hover:bg-slate-800 dark:hover:text-slate-200'
            }`}
            title={`提示音：${VOLUME_LABELS[soundVolume]}（点击调整音量或试听）`}
            aria-label="提示音与通知设置"
            aria-expanded={soundPopoverOpen}
          >
            {isMuted ? <BellOff className="h-4 w-4 opacity-50" /> : <Bell className="h-4 w-4" />}
          </button>

          <button
            ref={themeButtonRef}
            type="button"
            onClick={toggleThemePopover}
            className={`flex h-8 w-8 items-center justify-center rounded-lg transition ${
              themePopoverOpen
                ? 'bg-indigo-500/15 text-indigo-600 dark:bg-sky-500/20 dark:text-sky-300'
                : 'text-slate-500 hover:bg-slate-100 hover:text-slate-800 dark:text-slate-400 dark:hover:bg-slate-800 dark:hover:text-slate-200'
            }`}
            title={
              colorMode === 'system'
                ? '外观主题：跟随系统（点击切换或自定义）'
                : colorMode === 'light'
                  ? '外观主题：浅色（点击切换或自定义）'
                  : '外观主题：深色（点击切换或自定义）'
            }
            aria-label="外观与主题设置"
            aria-expanded={themePopoverOpen}
          >
            {colorMode === 'system' ? (
              <Monitor className="h-4 w-4" />
            ) : colorMode === 'light' ? (
              <Sun className="h-4 w-4" />
            ) : (
              <Moon className="h-4 w-4" />
            )}
          </button>

          <button
            type="button"
            onClick={() => {
              closeInfoPopover();
              closeCtxPopover();
              closeSoundPopover();
              closeThemePopover();
              setLogoutError(null);
              setLogoutModalOpen(true);
            }}
            className="flex h-8 w-8 items-center justify-center rounded-lg text-slate-500 hover:bg-rose-500/10 hover:text-rose-500 dark:text-slate-400"
            title="退出登录"
            aria-label="退出登录"
          >
            <LogOut className="h-4 w-4" />
          </button>
        </div>
      </div>

      {/* Compact Mobile Telemetry Strip (< sm) */}
      <div className="flex items-center justify-between gap-2 overflow-x-auto border-t border-slate-100 px-3 py-1 text-[11px] text-slate-500 dark:border-slate-800/80 dark:text-slate-400 sm:hidden">
        <button
          type="button"
          onClick={toggleInfoPopover}
          aria-expanded={infoPopoverOpen}
          className={`flex min-w-0 max-w-44 items-center gap-1 rounded px-1 py-0.5 transition active:scale-[0.98] ${
            infoPopoverOpen
              ? 'bg-indigo-500/15 text-indigo-700 dark:bg-sky-500/20 dark:text-sky-200'
              : 'hover:bg-slate-100 dark:hover:bg-slate-800'
          }`}
          title="点击查看完整会话与工作空间信息"
        >
          <FolderGit2 className="h-3 w-3 shrink-0 text-indigo-400" />
          <span
            key={selectedWorkspaceName || 'ws'}
            ref={lockChromeEnterPace}
            className={`agy-chrome-in truncate font-medium ${
              infoPopoverOpen
                ? 'text-indigo-700 dark:text-sky-200'
                : 'text-slate-700 dark:text-slate-300'
            }`}
          >
            {selectedWorkspaceName}
          </span>
          {additionalDirectories.length > 0 && (
            <span className="shrink-0 rounded bg-indigo-500/12 px-1 font-mono text-[10px] font-semibold text-indigo-600 dark:bg-sky-500/18 dark:text-sky-300">
              +{additionalDirectories.length}
            </span>
          )}
        </button>
        <div className="flex shrink-0 items-center gap-2">
          {contextUsage && contextUsage.size > 0 && (
            <button
              key={sessionId || 'm-ctx'}
              ref={lockChromeEnterPace}
              type="button"
              onClick={toggleCtxPopover}
              className={`agy-chrome-in inline-flex items-center gap-1 rounded px-1 py-0.5 font-mono transition active:scale-[0.98] ${
                ctxPopoverVisible
                  ? 'bg-indigo-500/15 text-indigo-600 dark:bg-sky-500/20 dark:text-sky-300'
                  : contextUsage.staleAfterCompact
                    ? 'bg-indigo-500/10 text-indigo-600 hover:bg-indigo-500/15 dark:bg-sky-500/15 dark:text-sky-300 dark:hover:bg-sky-500/20'
                    : 'text-sky-500 hover:bg-slate-100 dark:text-sky-400 dark:hover:bg-slate-800'
              }`}
              aria-label="查看上下文精确用量"
              aria-expanded={ctxPopoverVisible}
              data-ctx-stale={contextUsage.staleAfterCompact ? 'true' : undefined}
            >
              {contextUsage.staleAfterCompact ? (
                <>
                  <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-indigo-500 dark:bg-sky-400" aria-hidden="true" />
                  <span className="font-sans font-medium">CTX 已压缩 · 待刷新</span>
                </>
              ) : (
                <span>
                  CTX {formatTokens(contextUsage.used)}/{formatTokens(contextUsage.size)} ({contextUsage.percentage}%)
                </span>
              )}
            </button>
          )}
          <button
            type="button"
            onClick={() => onOpenInfoModal('usage')}
            className="flex items-center gap-1.5 font-mono"
          >
            <span className={g5h ? quotaColorClass(g5h.remainingPercent) : ''}>
              5H:{g5h ? `${g5h.remainingPercent}%` : '--'}
            </span>
            <span className={g7d ? quotaColorClass(g7d.remainingPercent) : ''}>
              7D:{g7d ? `${g7d.remainingPercent}%` : '--'}
            </span>
          </button>
        </div>
      </div>

      {/* Portal-rendered Session & Workspace Info Popover (never clipped by ChatArea) */}
      {infoPopoverOpen &&
        createPortal(
          <div className="agy-fade-in fixed inset-0 z-50" onClick={closeInfoPopover}>
            <div className="fixed inset-0 bg-slate-950/25 backdrop-blur-[1px]" />
            <div
              onClick={(e) => e.stopPropagation()}
              style={buildPopoverStyle(popoverPos)}
              className="agy-pop-down fixed top-[calc(5.25rem+env(safe-area-inset-top,0px))] right-3 left-3 z-10 max-h-[calc(var(--app-height,100dvh)-6rem-env(safe-area-inset-top,0px)-env(safe-area-inset-bottom,0px))] space-y-3 overflow-y-auto overscroll-contain rounded-2xl border border-slate-300/90 bg-white p-4 text-xs shadow-2xl shadow-slate-900/20 ring-1 ring-slate-900/5 dark:border-slate-600 dark:bg-slate-800 dark:shadow-black/60 dark:ring-white/10 sm:top-[calc(3.5rem+env(safe-area-inset-top,0px))] sm:w-96"
            >
              <div className="flex items-center justify-between border-b border-slate-200 pb-2 dark:border-slate-700">
                <span className="text-xs font-semibold text-slate-900 dark:text-slate-100">
                  会话与工作空间详情
                </span>
                <button
                  type="button"
                  onClick={closeInfoPopover}
                  className="rounded-lg p-1 text-slate-400 hover:bg-slate-100 hover:text-slate-700 dark:hover:bg-slate-700 dark:hover:text-slate-200"
                  aria-label="关闭详情"
                >
                  <X className="h-3.5 w-3.5" />
                </button>
              </div>

              {sessionTitle && (
                <div>
                  <div className="mb-1 flex items-center justify-between text-[11px] font-medium text-slate-500 dark:text-slate-400">
                    <span>会话标题</span>
                    <button
                      type="button"
                      onClick={() => copyValue('title', sessionTitle)}
                      className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-indigo-600 hover:bg-indigo-500/10 dark:text-sky-300"
                    >
                      {copiedField === 'title' ? <Check className="h-3 w-3 text-emerald-500" /> : <Copy className="h-3 w-3" />}
                      <span>{copiedField === 'title' ? '已复制' : '复制'}</span>
                    </button>
                  </div>
                  <div className="break-words rounded-lg bg-slate-100 px-2.5 py-2 font-medium text-slate-900 dark:bg-slate-900/90 dark:text-slate-100">
                    {sessionTitle}
                  </div>
                </div>
              )}

              {selectedWorkspacePath && (
                <div>
                  <div className="mb-1 flex items-center justify-between text-[11px] font-medium text-slate-500 dark:text-slate-400">
                    <span>主工作空间（{selectedWorkspaceName}）</span>
                    <button
                      type="button"
                      onClick={() => copyValue('path', selectedWorkspacePath)}
                      className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-indigo-600 hover:bg-indigo-500/10 dark:text-sky-300"
                    >
                      {copiedField === 'path' ? <Check className="h-3 w-3 text-emerald-500" /> : <Copy className="h-3 w-3" />}
                      <span>{copiedField === 'path' ? '已复制' : '复制'}</span>
                    </button>
                  </div>
                  <div className="break-all rounded-lg bg-slate-100 px-2.5 py-2 font-mono text-[11px] text-slate-700 dark:bg-slate-900/90 dark:text-slate-200">
                    {selectedWorkspacePath}
                  </div>
                </div>
              )}

              {(additionalDirectories.length > 0 || canManageAdditionalDirectories) && (() => {
                const candidateWorkspaces = workspaces.filter(
                  (w) =>
                    w.exists &&
                    (!selectedWorkspacePath || !isSameWorkspacePath(w.path, selectedWorkspacePath)) &&
                    !additionalDirectories.some((d) => isSameWorkspacePath(d, w.path))
                );
                const dirEditLocked = Boolean(
                  updatingDirectories || (sessionId && (sessionRunning || sessionLoading))
                );
                const canAddMore =
                  canManageAdditionalDirectories &&
                  Boolean(onUpdateAdditionalDirectories) &&
                  candidateWorkspaces.length > 0 &&
                  additionalDirectories.length < MAX_SESSION_ADDITIONAL_DIRECTORIES;
                return (
                  <div className="space-y-2 border-t border-slate-200 pt-2.5 dark:border-slate-700">
                    <div className="flex items-center justify-between gap-2">
                      <span className="flex items-center gap-1.5 text-[11px] font-medium text-slate-500 dark:text-slate-400">
                        <FolderPlus className="h-3.5 w-3.5 text-indigo-500 dark:text-sky-400" />
                        <span>
                          附加工作区目录
                          {additionalDirectories.length > 0
                            ? ` (${additionalDirectories.length}/${MAX_SESSION_ADDITIONAL_DIRECTORIES})`
                            : ''}
                        </span>
                      </span>
                      {canAddMore && (
                        <button
                          type="button"
                          disabled={dirEditLocked}
                          onClick={() => setAddDirPickerOpen((v) => !v)}
                          className="inline-flex items-center gap-1 rounded-md border border-indigo-500/30 bg-indigo-500/10 px-2 py-0.5 text-[11px] font-medium text-indigo-600 transition hover:bg-indigo-500/20 disabled:cursor-not-allowed disabled:opacity-45 dark:border-sky-400/30 dark:bg-sky-500/12 dark:text-sky-300"
                        >
                          <span>{addDirPickerOpen ? '收起列表' : '+ 添加目录'}</span>
                        </button>
                      )}
                    </div>

                    {additionalDirectories.length > 0 ? (
                      <div className="space-y-1">
                        {additionalDirectories.map((dirPath) => {
                          const matchedWs = workspaces.find((w) => isSameWorkspacePath(w.path, dirPath));
                          const display = matchedWs
                            ? formatWorkspaceAccentDisplay(matchedWs, workspaces)
                            : { label: dirPath.replace(/\\/g, '/').split('/').pop() || dirPath, title: dirPath };
                          return (
                            <div
                              key={dirPath}
                              className="flex items-center justify-between gap-2 rounded-lg border border-slate-200/90 bg-slate-50 px-2.5 py-1.5 dark:border-slate-700/80 dark:bg-slate-900/80"
                            >
                              <div className="min-w-0 flex-1">
                                <div className="truncate font-medium text-slate-800 dark:text-slate-100" title={display.title}>
                                  {display.label}
                                </div>
                                <div className="truncate font-mono text-[10px] text-slate-400 dark:text-slate-500" title={dirPath}>
                                  {dirPath}
                                </div>
                              </div>
                              {canManageAdditionalDirectories && onUpdateAdditionalDirectories && (
                                <button
                                  type="button"
                                  disabled={dirEditLocked}
                                  onClick={() =>
                                    void onUpdateAdditionalDirectories(
                                      additionalDirectories.filter((d) => !isSameWorkspacePath(d, dirPath))
                                    )
                                  }
                                  className="shrink-0 rounded-md p-1 text-slate-400 transition hover:bg-rose-500/10 hover:text-rose-500 disabled:cursor-not-allowed disabled:opacity-40"
                                  title={`移除附加目录：${display.label}`}
                                  aria-label={`移除附加目录 ${display.label}`}
                                >
                                  <X className="h-3.5 w-3.5" />
                                </button>
                              )}
                            </div>
                          );
                        })}
                      </div>
                    ) : (
                      <div className="text-[11px] text-slate-400 dark:text-slate-500">
                        未挂载附加目录；仅可从受信任工作空间添加
                      </div>
                    )}

                    {addDirPickerOpen && canAddMore && (
                      <div className="max-h-40 space-y-1 overflow-y-auto rounded-xl border border-slate-200 bg-slate-50/90 p-1.5 dark:border-slate-700 dark:bg-slate-900/90">
                        {candidateWorkspaces.map((ws) => {
                          const display = formatWorkspaceAccentDisplay(ws, workspaces);
                          return (
                            <button
                              key={ws.id}
                              type="button"
                              disabled={dirEditLocked}
                              onClick={() =>
                                void onUpdateAdditionalDirectories?.([...additionalDirectories, ws.path])
                              }
                              className="flex w-full items-center justify-between gap-2 rounded-lg px-2 py-1.5 text-left transition hover:bg-indigo-500/10 hover:text-indigo-700 disabled:opacity-45 dark:hover:bg-sky-500/15 dark:hover:text-sky-200"
                              title={ws.path}
                            >
                              <div className="min-w-0 flex-1">
                                <div className="truncate text-[11px] font-medium text-slate-800 dark:text-slate-100">
                                  {display.label}
                                </div>
                                <div className="truncate font-mono text-[10px] text-slate-400 dark:text-slate-500">
                                  {ws.path}
                                </div>
                              </div>
                              <span className="shrink-0 rounded bg-indigo-500/12 px-1.5 py-0.5 text-[10px] font-medium text-indigo-600 dark:bg-sky-500/15 dark:text-sky-300">
                                添加
                              </span>
                            </button>
                          );
                        })}
                      </div>
                    )}

                    {updatingDirectories ? (
                      <div className="flex items-center gap-1.5 text-[11px] text-indigo-600 dark:text-sky-300">
                        <Loader2 className="h-3 w-3 animate-spin" />
                        <span>正在同步附加目录...</span>
                      </div>
                    ) : sessionId && !status?.capabilities?.resume && additionalDirectories.length > 0 ? (
                      <div className="text-[10px] text-slate-400 dark:text-slate-500">
                        当前 CLI 暂不支持在已有会话中热调整附加目录（可在新建会话时配置）
                      </div>
                    ) : sessionId && sessionRunning ? (
                      <div className="text-[10px] text-amber-600 dark:text-amber-300">
                        会话运行中，等待本轮结束后可调整附加目录
                      </div>
                    ) : null}
                  </div>
                );
              })()}

              {sessionId && (
                <>
                  <div>
                    <div className="mb-1 flex items-center justify-between text-[11px] font-medium text-slate-500 dark:text-slate-400">
                      <span>会话 ID</span>
                      <button
                        type="button"
                        onClick={() => copyValue('id', sessionId)}
                        className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-indigo-600 hover:bg-indigo-500/10 dark:text-sky-300"
                      >
                        {copiedField === 'id' ? <Check className="h-3 w-3 text-emerald-500" /> : <Copy className="h-3 w-3" />}
                        <span>{copiedField === 'id' ? '已复制' : '复制'}</span>
                      </button>
                    </div>
                    <div className="break-all rounded-lg bg-slate-100 px-2.5 py-2 font-mono text-[11px] text-slate-700 dark:bg-slate-900/90 dark:text-slate-200">
                      {sessionId}
                    </div>
                  </div>
                  <div className="space-y-2 border-t border-slate-200 pt-2.5 dark:border-slate-700">
                    <button
                      type="button"
                      disabled={sessionLoading}
                      onClick={() => {
                        setInfoPopoverOpen(false);
                        onSyncSession();
                      }}
                      className="flex w-full items-center justify-center gap-1.5 rounded-xl border border-indigo-500/30 bg-indigo-500/10 px-3 py-2 text-xs font-medium text-indigo-600 transition hover:bg-indigo-500/20 disabled:opacity-50 dark:text-sky-300"
                    >
                      <RefreshCw className={`h-3.5 w-3.5 ${sessionLoading ? 'animate-spin' : ''}`} />
                      <span>从本地 CLI 同步最新记录</span>
                    </button>
                    {onForkSession && (
                      <div>
                        <button
                          type="button"
                          disabled={sessionLoading || sessionRunning || forkingSession}
                          onClick={() => {
                            setInfoPopoverOpen(false);
                            onForkSession();
                          }}
                          className="flex w-full items-center justify-center gap-1.5 rounded-xl border border-slate-200 bg-slate-50 px-3 py-2 text-xs font-medium text-slate-700 transition hover:border-indigo-400/60 hover:bg-indigo-500/5 hover:text-indigo-600 disabled:opacity-50 dark:border-slate-700 dark:bg-slate-900/70 dark:text-slate-200 dark:hover:border-sky-400/50 dark:hover:text-sky-300"
                        >
                          {forkingSession ? (
                            <Loader2 className="h-3.5 w-3.5 animate-spin" />
                          ) : (
                            <GitFork className="h-3.5 w-3.5" />
                          )}
                          <span>{sessionRunning ? '分叉当前会话（等待回复结束）' : '分叉当前会话 (/fork)'}</span>
                        </button>
                        <div className="mt-1 text-center text-[10px] text-slate-400">
                          仅复制对话上下文，不改动原会话，共享同一本地工作目录（不回滚磁盘文件）
                        </div>
                      </div>
                    )}
                  </div>
                </>
              )}
            </div>
          </div>,
          document.body
        )}

      {/* Portal-rendered Context Window Detail Popover (mobile tap + desktop click) */}
      {ctxPopoverVisible &&
        contextUsage &&
        createPortal(
          <div className="agy-fade-in fixed inset-0 z-50" onClick={closeCtxPopover}>
            <div className="fixed inset-0 bg-slate-950/25 backdrop-blur-[1px]" />
            <div
              role="dialog"
              aria-label="当前会话上下文用量"
              onClick={(e) => e.stopPropagation()}
              style={buildPopoverStyle(ctxPopoverPos)}
              className="agy-pop-down fixed top-[calc(5.25rem+env(safe-area-inset-top,0px))] right-3 left-3 z-10 max-h-[calc(var(--app-height,100dvh)-6rem-env(safe-area-inset-top,0px)-env(safe-area-inset-bottom,0px))] space-y-2.5 overflow-y-auto overscroll-contain rounded-2xl border border-slate-300/90 bg-white p-3.5 text-xs shadow-2xl shadow-slate-900/20 ring-1 ring-slate-900/5 dark:border-slate-600 dark:bg-slate-800 dark:shadow-black/60 dark:ring-white/10 sm:top-[calc(3.5rem+env(safe-area-inset-top,0px))] sm:left-auto sm:w-72"
            >
              <div className="flex items-center justify-between border-b border-slate-200 pb-2 dark:border-slate-700">
                <span className="text-xs font-semibold text-slate-900 dark:text-slate-100">
                  当前会话上下文用量
                </span>
                <button
                  type="button"
                  onClick={closeCtxPopover}
                  className="rounded-lg p-1 text-slate-400 hover:bg-slate-100 hover:text-slate-700 dark:hover:bg-slate-700 dark:hover:text-slate-200"
                  aria-label="关闭上下文详情"
                >
                  <X className="h-3.5 w-3.5" />
                </button>
              </div>

              {contextUsage.staleAfterCompact && (
                <div className="rounded-xl border border-indigo-500/25 bg-indigo-500/8 px-3 py-2 text-[11px] leading-relaxed text-indigo-700 dark:border-sky-400/25 dark:bg-sky-500/10 dark:text-sky-200">
                  <span className="font-medium">会话已完成压缩：</span>
                  下方为压缩前的上下文用量参考，发送下一条消息后将自动刷新为压缩后的实际值。
                </div>
              )}

              <div className={`space-y-1.5 ${contextUsage.staleAfterCompact ? 'opacity-75' : ''}`}>
                <div className="flex items-center justify-between text-[11px]">
                  <span className="text-slate-500 dark:text-slate-400">
                    {contextUsage.staleAfterCompact ? '压缩前比例' : '已使用比例'}
                  </span>
                  <span className="font-mono font-semibold text-slate-900 dark:text-slate-100">
                    {contextUsage.percentage}%
                  </span>
                </div>
                <div className="h-2 w-full overflow-hidden rounded-full bg-slate-200 dark:bg-slate-700">
                  <div
                    className={`h-full rounded-full transition-all ${contextBarClass(contextUsage.percentage)}`}
                    style={{ width: `${Math.min(100, Math.max(2, contextUsage.percentage))}%` }}
                  />
                </div>
              </div>

              <div className="space-y-1 rounded-xl bg-slate-100/90 px-3 py-2 font-mono text-[11px] tabular-nums dark:bg-slate-900/80">
                <div className="flex items-center justify-between gap-2">
                  <span className="font-sans text-slate-500 dark:text-slate-400">
                    {contextUsage.staleAfterCompact ? '压缩前已使用' : '已使用'}
                  </span>
                  <span className="font-medium text-slate-900 dark:text-slate-100">
                    {contextUsage.used.toLocaleString()} tokens
                  </span>
                </div>
                <div className="flex items-center justify-between gap-2">
                  <span className="font-sans text-slate-500 dark:text-slate-400">窗口上限</span>
                  <span className="text-slate-700 dark:text-slate-200">
                    {contextUsage.size.toLocaleString()} tokens
                  </span>
                </div>
                <div className="flex items-center justify-between gap-2">
                  <span className="font-sans text-slate-500 dark:text-slate-400">
                    {contextUsage.staleAfterCompact ? '压缩前剩余' : '剩余可用'}
                  </span>
                  <span className="text-emerald-600 dark:text-emerald-400">
                    {Math.max(0, contextUsage.size - contextUsage.used).toLocaleString()} tokens
                  </span>
                </div>
              </div>

              <p className="text-[11px] leading-relaxed text-slate-400 dark:text-slate-500">
                注：此处为模型标称上下文上限；实际自动压缩由 CLI 按各模型策略提前触发（通常低于上限）。
              </p>
            </div>
          </div>,
          document.body
        )}

      {/* Portal-rendered Notification Sound & Volume Popover */}
      {soundPopoverOpen &&
        createPortal(
          <div className="agy-fade-in fixed inset-0 z-50" onClick={closeSoundPopover}>
            <div className="fixed inset-0 bg-slate-950/25 backdrop-blur-[1px]" />
            <div
              onClick={(e) => e.stopPropagation()}
              style={buildPopoverStyle(soundPopoverPos)}
              className="agy-pop-down fixed top-[calc(5.25rem+env(safe-area-inset-top,0px))] right-3 left-3 z-10 max-h-[calc(var(--app-height,100dvh)-6rem-env(safe-area-inset-top,0px)-env(safe-area-inset-bottom,0px))] space-y-3 overflow-y-auto overscroll-contain rounded-2xl border border-slate-300/90 bg-white p-4 text-xs shadow-2xl shadow-slate-900/20 ring-1 ring-slate-900/5 dark:border-slate-600 dark:bg-slate-800 dark:shadow-black/60 dark:ring-white/10 sm:top-[calc(3.5rem+env(safe-area-inset-top,0px))] sm:left-auto sm:w-72"
            >
              <div className="flex items-center justify-between border-b border-slate-200 pb-2 dark:border-slate-700">
                <span className="flex items-center gap-1.5 text-xs font-semibold text-slate-900 dark:text-slate-100">
                  <Volume2 className="h-3.5 w-3.5 text-indigo-500 dark:text-sky-400" />
                  提示音与通知
                </span>
                <button
                  type="button"
                  onClick={closeSoundPopover}
                  className="rounded-lg p-1 text-slate-400 hover:bg-slate-100 hover:text-slate-700 dark:hover:bg-slate-700 dark:hover:text-slate-200"
                  aria-label="关闭声音设置"
                >
                  <X className="h-3.5 w-3.5" />
                </button>
              </div>

              <div className="space-y-2">
                <div className="flex items-center justify-between text-[11px] font-medium text-slate-500 dark:text-slate-400">
                  <span>提示声音量</span>
                  <span className="font-mono text-slate-700 dark:text-slate-200">
                    {VOLUME_LABELS[soundVolume]}
                  </span>
                </div>
                <div className="grid grid-cols-4 gap-1 rounded-xl bg-slate-100 p-1 dark:bg-slate-900/90">
                  {VOLUME_OPTIONS.map((opt) => {
                    const active = soundVolume === opt.value;
                    return (
                      <button
                        key={opt.value}
                        type="button"
                        onClick={() => handleSelectVolume(opt.value)}
                        aria-pressed={active}
                        className={`rounded-lg py-1.5 text-xs font-medium transition ${
                          active
                            ? 'bg-indigo-600 text-white shadow-xs'
                            : 'text-slate-600 hover:bg-white/80 hover:text-slate-900 dark:text-slate-300 dark:hover:bg-slate-800 dark:hover:text-slate-100'
                        }`}
                      >
                        {opt.label}
                      </button>
                    );
                  })}
                </div>
              </div>

              <div className="space-y-1.5">
                <div className="text-[11px] font-medium text-slate-500 dark:text-slate-400">试听提示音</div>
                <div className="grid grid-cols-2 gap-1.5">
                  <button
                    type="button"
                    disabled={isMuted}
                    onClick={() => playNotificationChime('done', soundVolume)}
                    className="inline-flex items-center justify-center gap-1 rounded-xl border border-slate-200 bg-slate-50 px-2.5 py-2 text-[11px] font-medium text-slate-700 transition hover:border-indigo-400/60 hover:bg-indigo-500/5 active:scale-[0.98] disabled:cursor-not-allowed disabled:opacity-45 dark:border-slate-700 dark:bg-slate-900/80 dark:text-slate-200 dark:hover:border-sky-400/50"
                  >
                    <Volume2 className="h-3.5 w-3.5 text-emerald-500" />
                    <span>任务完成</span>
                  </button>
                  <button
                    type="button"
                    disabled={isMuted}
                    onClick={() => playNotificationChime('permission', soundVolume)}
                    className="inline-flex items-center justify-center gap-1 rounded-xl border border-slate-200 bg-slate-50 px-2.5 py-2 text-[11px] font-medium text-slate-700 transition hover:border-amber-400/60 hover:bg-amber-500/5 active:scale-[0.98] disabled:cursor-not-allowed disabled:opacity-45 dark:border-slate-700 dark:bg-slate-900/80 dark:text-slate-200 dark:hover:border-amber-400/50"
                  >
                    <Volume2 className="h-3.5 w-3.5 text-amber-500" />
                    <span>审批 / 提问</span>
                  </button>
                </div>
                {isMuted && (
                  <div className="text-[10px] text-slate-400 dark:text-slate-500">
                    当前为静音状态，切换至低/中/高档位即可试听
                  </div>
                )}
              </div>

              <div className="border-t border-slate-200 pt-2.5 dark:border-slate-700">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-[11px] font-medium text-slate-600 dark:text-slate-300">
                    浏览器桌面通知
                  </span>
                  {notificationPermission === 'granted' ? (
                    <button
                      type="button"
                      role="switch"
                      aria-checked={desktopNotificationsEnabled}
                      onClick={() => onChangeDesktopNotificationsEnabled(!desktopNotificationsEnabled)}
                      className="inline-flex items-center gap-1.5 rounded-lg px-1.5 py-0.5 text-[11px] font-medium transition hover:bg-slate-100 dark:hover:bg-slate-700/70"
                      title={desktopNotificationsEnabled ? '点击关闭系统桌面通知' : '点击开启系统桌面通知'}
                    >
                      <span
                        className={
                          desktopNotificationsEnabled
                            ? 'text-emerald-600 dark:text-emerald-300'
                            : 'text-slate-400 dark:text-slate-500'
                        }
                      >
                        {desktopNotificationsEnabled ? '已开启' : '已关闭'}
                      </span>
                      <span
                        className={`relative inline-flex h-4 w-7 items-center rounded-full transition-colors ${
                          desktopNotificationsEnabled
                            ? 'bg-emerald-500'
                            : 'bg-slate-300 dark:bg-slate-600'
                        }`}
                      >
                        <span
                          className={`inline-block h-3 w-3 rounded-full bg-white shadow-xs transition-transform ${
                            desktopNotificationsEnabled ? 'translate-x-3.5' : 'translate-x-0.5'
                          }`}
                        />
                      </span>
                    </button>
                  ) : notificationPermission === 'denied' ? (
                    <span className="rounded-md bg-amber-500/15 px-1.5 py-0.5 text-[10px] font-medium text-amber-600 dark:text-amber-300">
                      已被拦截
                    </span>
                  ) : notificationPermission === 'default' ? (
                    <button
                      type="button"
                      onClick={handleRequestBrowserNotifications}
                      className="rounded-lg bg-indigo-600 px-2 py-1 text-[11px] font-medium text-white transition hover:bg-indigo-500"
                    >
                      立即授权
                    </button>
                  ) : (
                    <span className="text-[10px] text-slate-400">不支持</span>
                  )}
                </div>
                <div className="mt-1 text-[10px] leading-relaxed text-slate-400 dark:text-slate-500">
                  {notificationPermission === 'denied'
                    ? '请在浏览器站点设置中重新允许通知权限；提示音不受影响'
                    : notificationPermission === 'unsupported'
                      ? '当前浏览器环境不支持桌面通知，页面提示音仍可正常使用'
                      : notificationPermission === 'granted' && !desktopNotificationsEnabled
                        ? '已关闭系统桌面通知，仅保留页面内提示音与顶部浮层提示'
                        : '切到后台标签页时，回合结束或待审批将弹出浏览器通知'}
                </div>
              </div>
            </div>
          </div>,
          document.body
        )}

      {/* Portal-rendered Quick Theme & Accent Popover */}
      {themePopoverOpen &&
        createPortal(
          <div className="agy-fade-in fixed inset-0 z-50" onClick={closeThemePopover}>
            <div className="fixed inset-0 bg-slate-950/25 backdrop-blur-[1px]" />
            <div
              onClick={(e) => e.stopPropagation()}
              style={buildPopoverStyle(themePopoverPos)}
              className="agy-pop-down fixed top-[calc(5.25rem+env(safe-area-inset-top,0px))] right-3 left-3 z-10 max-h-[calc(var(--app-height,100dvh)-6rem-env(safe-area-inset-top,0px)-env(safe-area-inset-bottom,0px))] space-y-3 overflow-y-auto overscroll-contain rounded-2xl border border-slate-300/90 bg-white p-3.5 text-xs shadow-2xl shadow-slate-900/20 ring-1 ring-slate-900/5 dark:border-slate-600 dark:bg-slate-800 dark:shadow-black/60 dark:ring-white/10 sm:top-[calc(3.5rem+env(safe-area-inset-top,0px))] sm:left-auto sm:w-[304px]"
            >
              <div className="flex items-center justify-between border-b border-slate-200 pb-2 dark:border-slate-700">
                <span className="flex items-center gap-1.5 text-xs font-semibold text-slate-900 dark:text-slate-100">
                  <Palette className="h-3.5 w-3.5 text-indigo-500" />
                  外观与主题
                </span>
                <button
                  type="button"
                  onClick={closeThemePopover}
                  className="rounded-lg p-1 text-slate-400 hover:bg-slate-100 hover:text-slate-700 dark:hover:bg-slate-700 dark:hover:text-slate-200"
                  aria-label="关闭主题设置"
                >
                  <X className="h-3.5 w-3.5" />
                </button>
              </div>

              <div className="grid grid-cols-3 gap-1 rounded-xl bg-slate-100 p-1 dark:bg-slate-900/90">
                {[
                  { value: 'system' as ColorModePreference, label: '跟随系统', icon: Monitor },
                  { value: 'light' as ColorModePreference, label: '浅色', icon: Sun },
                  { value: 'dark' as ColorModePreference, label: '深色', icon: Moon },
                ].map(({ value, label, icon: Icon }) => {
                  const active = colorMode === value;
                  return (
                    <button
                      key={value}
                      type="button"
                      onClick={(e) =>
                        onChangeColorMode(value, { x: e.clientX, y: e.clientY })
                      }
                      className={`inline-flex items-center justify-center gap-1 rounded-lg py-1.5 text-[11px] font-medium transition ${
                        active
                          ? 'bg-indigo-600 text-white shadow-xs'
                          : 'text-slate-600 hover:bg-white/80 hover:text-slate-900 dark:text-slate-300 dark:hover:bg-slate-800'
                      }`}
                    >
                      <Icon className="h-3 w-3" />
                      <span>{label}</span>
                    </button>
                  );
                })}
              </div>

              <div className="space-y-1.5">
                <div className="text-[11px] font-medium text-slate-500 dark:text-slate-400">视觉风格</div>
                <div className="grid grid-cols-2 gap-1.5">
                  {THEME_PRESETS.map((preset) => {
                    const active = themePreset === preset.id;
                    const swatch = dark ? preset.darkSwatch : preset.lightSwatch;
                    return (
                      <button
                        key={preset.id}
                        type="button"
                        onClick={(e) =>
                          onChangeThemePreset(preset.id, { x: e.clientX, y: e.clientY })
                        }
                        className={`flex items-center justify-between gap-1.5 rounded-xl border px-2.5 py-1.5 text-left transition ${
                          active
                            ? 'border-indigo-500 bg-indigo-500/12 text-indigo-700 dark:text-indigo-200'
                            : 'border-slate-200 bg-slate-50/80 text-slate-700 hover:border-slate-300 dark:border-slate-700 dark:bg-slate-900/70 dark:text-slate-200'
                        }`}
                      >
                        <span className="truncate text-[11px] font-medium">{preset.label}</span>
                        <span className="flex shrink-0 items-center gap-0.5">
                          {swatch.slice(0, 2).map((hex, i) => (
                            <span
                              key={i}
                              style={{ backgroundColor: hex }}
                              className="h-2.5 w-2.5 rounded-full border border-slate-400/40"
                            />
                          ))}
                        </span>
                      </button>
                    );
                  })}
                </div>
              </div>

              <div className="space-y-1.5">
                <div className="text-[11px] font-medium text-slate-500 dark:text-slate-400">强调色</div>
                <div className="flex items-center justify-between gap-1.5">
                  {THEME_ACCENTS.map((item) => {
                    const active = themeAccent === item.id;
                    return (
                      <button
                        key={item.id}
                        type="button"
                        onClick={(e) =>
                          onChangeThemeAccent(item.id, { x: e.clientX, y: e.clientY })
                        }
                        title={item.label}
                        aria-label={`强调色：${item.label}`}
                        className={`flex h-7 w-7 items-center justify-center rounded-full border transition ${
                          active
                            ? 'scale-110 border-slate-900 ring-2 ring-indigo-500/40 dark:border-white'
                            : 'border-transparent hover:scale-105'
                        }`}
                      >
                        <span
                          style={{ backgroundColor: item.swatch }}
                          className="h-5 w-5 rounded-full shadow-xs"
                        />
                      </button>
                    );
                  })}
                </div>
              </div>

              <button
                type="button"
                onClick={() => {
                  closeThemePopover();
                  onOpenAppearanceModal();
                }}
                className="flex w-full items-center justify-center gap-1.5 rounded-xl border border-slate-200 bg-slate-50 px-3 py-2 text-xs font-medium text-slate-700 transition hover:border-indigo-400/60 hover:bg-indigo-500/8 hover:text-indigo-700 dark:border-slate-700 dark:bg-slate-900/80 dark:text-slate-200 dark:hover:border-indigo-400/60 dark:hover:text-indigo-300"
              >
                <SlidersHorizontal className="h-3.5 w-3.5" />
                <span>更多外观、主题包与自定义 CSS</span>
              </button>
            </div>
          </div>,
          document.body
        )}

      {/* Logout Confirmation Modal (prevents accidental logout & lets user pick current vs all devices) */}
      {logoutModalOpen &&
        createPortal(
          <div
            className="agy-fade-in fixed inset-0 z-50 flex items-center justify-center p-4"
            onClick={closeLogoutModal}
          >
            <div className="fixed inset-0 bg-slate-950/40 backdrop-blur-[2px]" />
            <div
              role="dialog"
              aria-modal="true"
              aria-labelledby="agy-logout-dialog-title"
              onClick={(e) => e.stopPropagation()}
              className="agy-pop-down relative z-10 w-full max-w-sm space-y-3.5 rounded-2xl border border-slate-300/90 bg-white p-4 text-xs shadow-2xl shadow-slate-900/25 ring-1 ring-slate-900/5 dark:border-slate-700 dark:bg-slate-900 dark:shadow-black/60 dark:ring-white/10"
            >
              <div className="flex items-center justify-between border-b border-slate-200 pb-2.5 dark:border-slate-800">
                <span
                  id="agy-logout-dialog-title"
                  className="flex items-center gap-1.5 text-sm font-semibold text-slate-900 dark:text-slate-100"
                >
                  <LogOut className="h-4 w-4 text-slate-500 dark:text-slate-400" />
                  退出登录
                </span>
                <button
                  type="button"
                  onClick={closeLogoutModal}
                  className="rounded-lg p-1 text-slate-400 hover:bg-slate-100 hover:text-slate-700 dark:hover:bg-slate-800 dark:hover:text-slate-200"
                  aria-label="取消退出"
                >
                  <X className="h-4 w-4" />
                </button>
              </div>

              <p className="text-xs leading-relaxed text-slate-500 dark:text-slate-400">
                请选择退出范围，避免误触导致其他已连接设备掉线：
              </p>

              {logoutError && (
                <div
                  role="alert"
                  className="rounded-xl border border-rose-500/35 bg-rose-500/10 px-3 py-2 text-[11px] leading-relaxed text-rose-600 dark:text-rose-300"
                >
                  {logoutError}
                </div>
              )}

              <div className="space-y-2">
                <button
                  type="button"
                  disabled={logoutSubmittingScope !== null}
                  onClick={() => handleConfirmLogout('current')}
                  className="flex w-full items-start gap-2.5 rounded-xl border border-slate-200 bg-slate-50 px-3 py-2.5 text-left transition hover:border-indigo-400/70 hover:bg-indigo-500/5 active:scale-[0.99] disabled:opacity-50 dark:border-slate-700/80 dark:bg-slate-800/70 dark:hover:border-indigo-500/60 dark:hover:bg-indigo-500/10"
                >
                  {logoutSubmittingScope === 'current' ? (
                    <Loader2 className="mt-0.5 h-4 w-4 shrink-0 animate-spin text-indigo-500 dark:text-sky-400" />
                  ) : (
                    <LogOut className="mt-0.5 h-4 w-4 shrink-0 text-indigo-500 dark:text-sky-400" />
                  )}
                  <div className="min-w-0 flex-1">
                    <div className="font-semibold text-slate-900 dark:text-slate-100">
                      {logoutSubmittingScope === 'current' ? '正在退出当前设备...' : '仅退出当前设备'}
                    </div>
                    <div className="mt-0.5 text-[11px] leading-snug text-slate-500 dark:text-slate-400">
                      仅撤销当前浏览器的登录凭证并断开本端连接，不影响手机/电脑等其他已登录设备
                    </div>
                  </div>
                </button>

                <button
                  type="button"
                  disabled={logoutSubmittingScope !== null}
                  onClick={() => handleConfirmLogout('all')}
                  className="flex w-full items-start gap-2.5 rounded-xl border border-rose-500/30 bg-rose-500/5 px-3 py-2.5 text-left transition hover:border-rose-500/60 hover:bg-rose-500/10 active:scale-[0.99] disabled:opacity-50 dark:border-rose-500/35 dark:bg-rose-500/10 dark:hover:bg-rose-500/15"
                >
                  {logoutSubmittingScope === 'all' ? (
                    <Loader2 className="mt-0.5 h-4 w-4 shrink-0 animate-spin text-rose-500 dark:text-rose-400" />
                  ) : (
                    <ShieldAlert className="mt-0.5 h-4 w-4 shrink-0 text-rose-500 dark:text-rose-400" />
                  )}
                  <div className="min-w-0 flex-1">
                    <div className="font-semibold text-rose-600 dark:text-rose-300">
                      {logoutSubmittingScope === 'all' ? '正在退出所有设备...' : '退出所有设备'}
                    </div>
                    <div className="mt-0.5 text-[11px] leading-snug text-slate-500 dark:text-slate-400">
                      立即作废全部设备的登录凭证并强制断开所有 WebSocket 连接（适用于公共设备或凭证泄露）
                    </div>
                  </div>
                </button>
              </div>

              <div className="flex justify-end pt-1">
                <button
                  type="button"
                  onClick={closeLogoutModal}
                  className="rounded-lg px-3 py-1.5 text-xs font-medium text-slate-600 transition hover:bg-slate-100 dark:text-slate-300 dark:hover:bg-slate-800"
                >
                  {logoutSubmittingScope !== null ? '取消请求' : '取消'}
                </button>
              </div>
            </div>
          </div>,
          document.body
        )}
    </header>
  );
}
