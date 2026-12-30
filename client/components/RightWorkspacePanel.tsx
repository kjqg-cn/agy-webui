import React, { useEffect, useLayoutEffect, useRef, useState } from 'react';
import {
  FolderGit2,
  FolderTree,
  GitBranch,
  ListTree,
  Maximize2,
  MessagesSquare,
  Minimize2,
  X,
} from 'lucide-react';
import type {
  FilePreviewRequest,
  GitStatusSummary,
  PendingElicitation,
  PendingPermission,
  SessionSnapshot,
  WorkspaceInfo,
} from '@shared/protocol';
import {
  clampWorkspacePanelWidth,
  evaluateWorkspacePanelDrag,
  isWorkspacePanelEffectivelyWide,
  WORKSPACE_PANEL_MAX_WIDTH,
  WORKSPACE_PANEL_MIN_WIDTH,
} from '../lib/panelLayout';
import { isSameWorkspacePath } from '../lib/sessionActivity';
import { formatWorkspaceAccentDisplay, getActiveChatOverlayCount } from '../lib/theme';
import type { SideChatBinding, WorkspacePanelTab } from '../lib/workspacePanel';
import { GitDiffPane, type GitDrawerTargetFile } from './GitDrawer';
import type { ImagePreviewTarget } from './ImageLightbox';
import {
  SessionOutlinePane,
  type SessionNavigatorModeRequest,
} from './SessionOutlineDrawer';
import { SideChatPane, type SideChatPromptRequest } from './SideChatPane';
import {
  WorkspaceFileTreePane,
  type WorkspaceFileQueryRequest,
} from './WorkspaceFileTreePane';

const NOOP = () => {};
const NOOP_ASYNC_FALSE = async () => false;

export interface RightWorkspacePanelProps {
  open: boolean;
  activeTab: WorkspacePanelTab;
  wide: boolean;
  /** Custom user-dragged desktop width (px); null falls back to responsive standard/wide presets. */
  customWidth?: number | null;
  /** Desktop left sidebar occupied width (px) used to enforce minimum middle chat width while resizing. */
  leftOccupiedWidth?: number;
  onChangeCustomWidth?: (width: number | null) => void;
  isMobileOverlay?: boolean;
  hasTopOverlay?: boolean;
  cwd: string;
  workspaceName: string;
  additionalDirectories?: string[];
  workspaces?: WorkspaceInfo[];
  activePanelCwd?: string;
  onSelectPanelCwd?: (nextCwd: string) => void;
  panelGitStatus?: GitStatusSummary | null;
  sessionId: string | null;
  sessionTitle?: string;
  sessionIsRunning?: boolean;
  sessionHasCompletedTurn?: boolean;
  sessionHasPlanMode?: boolean;
  totalMessages: number;
  loadedMessageIds: ReadonlySet<string>;
  activeJumpMessageId?: string | null;
  jumpingMessageId?: string | null;
  jumpError?: string | null;
  outlineModeReq?: SessionNavigatorModeRequest | null;
  fileQueryReq?: WorkspaceFileQueryRequest | null;
  sideChatPromptReq?: SideChatPromptRequest | null;
  sideChatSession?: SessionSnapshot | null;
  sideChatBinding?: SideChatBinding | null;
  sideChatLoading?: boolean;
  sideChatSending?: boolean;
  sideChatError?: string | null;
  pendingPermissions?: PendingPermission[];
  pendingElicitations?: PendingElicitation[];
  gitStatus: GitStatusSummary | null;
  gitTargetFile?: GitDrawerTargetFile | null;
  onSelectTab: (tab: WorkspacePanelTab) => void;
  onToggleWide: (nextWide?: boolean) => void;
  onJumpToMessage: (messageId: string) => void;
  onRefreshGitStatus: () => void;
  onOpenFile: (req: FilePreviewRequest, sourceEl?: HTMLElement) => void;
  onPreviewImage: (target: ImagePreviewTarget, sourceEl?: HTMLElement) => void;
  onOpenGitDiff: (filePath?: string, targetCwd?: string) => void;
  onEnsureSideChatLoaded?: () => Promise<boolean> | void;
  onSendSideChatPrompt?: (text: string) => Promise<boolean>;
  onCancelSideChatTurn?: () => void;
  onResetSideChat?: () => void;
  onPromoteSideChat?: () => void;
  onRespondPermission?: (
    sessionId: string,
    requestId: string,
    outcome: 'selected' | 'cancelled',
    optionId?: string
  ) => void;
  onRespondElicitation?: (
    sessionId: string,
    requestId: string,
    action: 'accept' | 'decline' | 'cancel',
    content?: Record<string, unknown>
  ) => void;
  onClose: () => void;
}

export function RightWorkspacePanel({
  open,
  activeTab,
  wide,
  customWidth = null,
  leftOccupiedWidth = 304,
  onChangeCustomWidth,
  isMobileOverlay = false,
  hasTopOverlay = false,
  cwd,
  workspaceName,
  additionalDirectories = [],
  workspaces = [],
  activePanelCwd,
  onSelectPanelCwd,
  panelGitStatus,
  sessionId,
  sessionTitle = '',
  sessionIsRunning = false,
  sessionHasCompletedTurn = true,
  sessionHasPlanMode = false,
  totalMessages,
  loadedMessageIds,
  activeJumpMessageId = null,
  jumpingMessageId = null,
  jumpError = null,
  outlineModeReq = null,
  fileQueryReq = null,
  sideChatPromptReq = null,
  sideChatSession = null,
  sideChatBinding = null,
  sideChatLoading = false,
  sideChatSending = false,
  sideChatError = null,
  pendingPermissions = [],
  pendingElicitations = [],
  gitStatus,
  gitTargetFile = null,
  onSelectTab,
  onToggleWide,
  onJumpToMessage,
  onRefreshGitStatus,
  onOpenFile,
  onPreviewImage,
  onOpenGitDiff,
  onEnsureSideChatLoaded,
  onSendSideChatPrompt,
  onCancelSideChatTurn,
  onResetSideChat,
  onPromoteSideChat,
  onRespondPermission,
  onRespondElicitation,
  onClose,
}: RightWorkspacePanelProps) {
  const shellRef = useRef<HTMLDivElement | null>(null);
  const asideRef = useRef<HTMLElement | null>(null);
  const previousFocusRef = useRef<HTMLElement | null>(null);
  const dragCleanupRef = useRef<(() => void) | null>(null);
  const [resizing, setResizing] = useState(false);
  const [collapseArmed, setCollapseArmed] = useState(false);
  const [dragWidePreview, setDragWidePreview] = useState<boolean | null>(null);
  const [viewportWidth, setViewportWidth] = useState<number>(() =>
    typeof window !== 'undefined' ? window.innerWidth : 1440
  );

  useEffect(() => () => {
    dragCleanupRef.current?.();
  }, []);

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const onResize = () => setViewportWidth(window.innerWidth);
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, []);

  const effectiveCustomWidth =
    !isMobileOverlay && typeof customWidth === 'number'
      ? clampWorkspacePanelWidth(customWidth, viewportWidth, leftOccupiedWidth)
      : null;
  const effectiveWide =
    dragWidePreview ?? isWorkspacePanelEffectivelyWide(wide, effectiveCustomWidth, viewportWidth);

  // Re-sync imperative drag attributes/CSS vars whenever dragging ends or props change
  // so React's virtual DOM and the real DOM never diverge (e.g. after drag-to-close).
  useLayoutEffect(() => {
    const shellEl = shellRef.current;
    if (!shellEl || resizing) return;
    if (effectiveCustomWidth !== null) {
      shellEl.setAttribute('data-custom-width', 'true');
      shellEl.style.setProperty('--agy-workspace-panel-custom-w', `${effectiveCustomWidth}px`);
    } else {
      shellEl.setAttribute('data-custom-width', 'false');
      shellEl.style.removeProperty('--agy-workspace-panel-custom-w');
    }
  }, [effectiveCustomWidth, resizing, open]);

  const handleResizePointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (isMobileOverlay || !open || !onChangeCustomWidth || e.button !== 0) return;
    e.preventDefault();
    e.stopPropagation();

    const shellEl = shellRef.current;
    const pointerId = e.pointerId;
    try {
      e.currentTarget.setPointerCapture(pointerId);
    } catch {
      // ignore if capture unavailable
    }

    const startWidth =
      effectiveCustomWidth ?? Math.round(shellEl?.getBoundingClientRect().width || WORKSPACE_PANEL_MIN_WIDTH);
    let latestWidth = startWidth;
    let armed = false;
    let previewWide = isWorkspacePanelEffectivelyWide(wide, effectiveCustomWidth, window.innerWidth);
    let rafId: number | null = null;

    setResizing(true);
    setCollapseArmed(false);
    setDragWidePreview(previewWide);
    document.documentElement.dataset.panelResizing = 'true';

    const applyVisualWidth = (w: number) => {
      if (!shellEl) return;
      shellEl.setAttribute('data-custom-width', 'true');
      shellEl.style.setProperty('--agy-workspace-panel-custom-w', `${w}px`);
    };

    const onPointerMove = (ev: PointerEvent) => {
      const next = evaluateWorkspacePanelDrag(ev.clientX, window.innerWidth, leftOccupiedWidth);
      latestWidth = next.width;
      if (next.willCollapse !== armed) {
        armed = next.willCollapse;
        setCollapseArmed(armed);
      }
      const nextPreviewWide = isWorkspacePanelEffectivelyWide(wide, next.width, window.innerWidth);
      if (nextPreviewWide !== previewWide) {
        previewWide = nextPreviewWide;
        setDragWidePreview(previewWide);
      }
      if (rafId !== null) window.cancelAnimationFrame(rafId);
      rafId = window.requestAnimationFrame(() => {
        rafId = null;
        applyVisualWidth(latestWidth);
      });
    };

    const restoreShellToCommitted = () => {
      if (!shellEl) return;
      if (effectiveCustomWidth !== null) {
        shellEl.setAttribute('data-custom-width', 'true');
        shellEl.style.setProperty('--agy-workspace-panel-custom-w', `${effectiveCustomWidth}px`);
      } else {
        shellEl.setAttribute('data-custom-width', 'false');
        shellEl.style.removeProperty('--agy-workspace-panel-custom-w');
      }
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
      setDragWidePreview(null);

      if (!commit) {
        restoreShellToCommitted();
        return;
      }

      if (armed) {
        restoreShellToCommitted();
        onClose();
      } else if (latestWidth !== startWidth) {
        applyVisualWidth(latestWidth);
        onChangeCustomWidth(latestWidth);
      } else {
        restoreShellToCommitted();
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

  useLayoutEffect(() => {
    const el = shellRef.current as (HTMLDivElement & { inert?: boolean }) | null;
    if (el) {
      el.inert = !open;
    }
  }, [open]);

  // Manage focus when rendered as a modal overlay on mobile/tablet (< lg)
  useEffect(() => {
    if (!open || !isMobileOverlay) return;
    previousFocusRef.current =
      document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const raf = window.requestAnimationFrame(() => {
      if (asideRef.current && !asideRef.current.contains(document.activeElement)) {
        asideRef.current.focus({ preventScroll: true });
      }
    });
    return () => {
      window.cancelAnimationFrame(raf);
      const prev = previousFocusRef.current;
      previousFocusRef.current = null;
      if (prev && prev.isConnected) {
        prev.focus({ preventScroll: true });
      }
    };
  }, [open, isMobileOverlay]);

  const hasTopOverlayRef = useRef(hasTopOverlay);
  const ownLockCountRef = useRef(isMobileOverlay ? 1 : 0);
  const onCloseRef = useRef(onClose);

  useLayoutEffect(() => {
    hasTopOverlayRef.current = hasTopOverlay;
    ownLockCountRef.current = isMobileOverlay ? 1 : 0;
    onCloseRef.current = onClose;
  }, [hasTopOverlay, isMobileOverlay, onClose]);

  // Close panel on Escape ONLY when no higher overlay/popover/menu is open.
  // Keep listeners mounted across the entire `open` lifetime (do NOT re-register on `hasTopOverlay`
  // changes): when a higher overlay like FileViewerDrawer closes on `document` keydown, React 19
  // can flush `hasTopOverlay: true -> false` before the same Escape event bubbles to `window`.
  // Snapshotting both `hasTopOverlayRef` and `getActiveChatOverlayCount()` in the window CAPTURE
  // phase (before any #root/document listener runs) guarantees a single Escape never cascades.
  useEffect(() => {
    if (!open) return;
    const escapeBlockedByEvent = new WeakMap<KeyboardEvent, boolean>();
    const onKeyDownCapture = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      const blocked =
        hasTopOverlayRef.current || getActiveChatOverlayCount() > ownLockCountRef.current;
      escapeBlockedByEvent.set(e, blocked);
    };
    const onKeyDownBubble = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.defaultPrevented) return;
      // Ignore events whose capture phase we did not observe (e.g. panel opened mid-event)
      if (!escapeBlockedByEvent.has(e)) return;
      if (escapeBlockedByEvent.get(e)) return;
      if (hasTopOverlayRef.current || getActiveChatOverlayCount() > ownLockCountRef.current) return;
      onCloseRef.current();
    };
    window.addEventListener('keydown', onKeyDownCapture, true);
    window.addEventListener('keydown', onKeyDownBubble, false);
    return () => {
      window.removeEventListener('keydown', onKeyDownCapture, true);
      window.removeEventListener('keydown', onKeyDownBubble, false);
    };
  }, [open]);

  const panelDirRoots = cwd ? [cwd, ...additionalDirectories] : additionalDirectories;
  const effectivePanelCwd =
    activePanelCwd && panelDirRoots.some((d) => isSameWorkspacePath(d, activePanelCwd))
      ? activePanelCwd
      : cwd;
  const isViewingExtraDir = Boolean(
    effectivePanelCwd && cwd && !isSameWorkspacePath(effectivePanelCwd, cwd)
  );
  const effectivePanelWorkspaceName = isViewingExtraDir
    ? (() => {
        const ws = workspaces.find((w) => isSameWorkspacePath(w.path, effectivePanelCwd));
        return ws
          ? formatWorkspaceAccentDisplay(ws, workspaces).label
          : effectivePanelCwd.replace(/\\/g, '/').split('/').pop() || effectivePanelCwd;
      })()
    : workspaceName;
  const effectivePanelGitStatus = isViewingExtraDir ? (panelGitStatus ?? null) : gitStatus;
  const gitChangedCount = effectivePanelGitStatus?.isRepo ? effectivePanelGitStatus.changedCount : 0;
  const showDirSwitcher =
    additionalDirectories.length > 0 && (activeTab === 'files' || activeTab === 'git');

  return (
    <div
      ref={shellRef}
      data-open={open ? 'true' : 'false'}
      data-workspace-panel-wide={wide ? 'true' : 'false'}
      data-custom-width={effectiveCustomWidth !== null ? 'true' : 'false'}
      data-resizing={resizing ? 'true' : 'false'}
      style={
        effectiveCustomWidth !== null
          ? ({ '--agy-workspace-panel-custom-w': `${effectiveCustomWidth}px` } as React.CSSProperties)
          : undefined
      }
      className="agy-workspace-panel-shell"
      aria-hidden={!open}
    >
      {/* Dimmed backdrop on mobile/tablet (< lg); hidden on desktop where panel docks beside chat */}
      <div
        aria-hidden="true"
        onClick={onClose}
        className="agy-workspace-panel-backdrop bg-slate-950/45"
      />

      <aside
        ref={asideRef}
        role={isMobileOverlay ? 'dialog' : 'complementary'}
        aria-modal={isMobileOverlay && open ? true : undefined}
        aria-label="工作区面板"
        tabIndex={isMobileOverlay ? -1 : undefined}
        data-workspace-panel-tab={activeTab}
        data-workspace-panel-wide={wide ? 'true' : 'false'}
        className="agy-workspace-panel relative z-10 flex h-full w-full max-w-md flex-col border-l border-slate-200 bg-white shadow-2xl outline-none dark:border-slate-800 dark:bg-slate-900 sm:w-96 lg:shadow-none"
      >
        {/* Desktop left-edge resize handle (only active when open on desktop) */}
        {!isMobileOverlay && open && onChangeCustomWidth && (
          <div
            role="separator"
            aria-orientation="vertical"
            aria-label="拖拽调整右侧工作区面板宽度（双击恢复默认宽度，拖窄自动收起）"
            aria-valuemin={WORKSPACE_PANEL_MIN_WIDTH}
            aria-valuemax={WORKSPACE_PANEL_MAX_WIDTH}
            aria-valuenow={effectiveCustomWidth ?? undefined}
            data-workspace-panel-resize-handle="true"
            data-dragging={resizing ? 'true' : 'false'}
            data-collapse-armed={collapseArmed ? 'true' : 'false'}
            title={
              collapseArmed
                ? '松开即可收起工作区面板'
                : '拖拽调整面板宽度（双击恢复默认宽度，向右拖窄可自动收起）'
            }
            onPointerDown={handleResizePointerDown}
            onDoubleClick={(e) => {
              e.stopPropagation();
              onChangeCustomWidth(null);
            }}
            className="agy-resize-handle -left-1 hidden lg:flex"
          />
        )}
        {/* Unified Panel Header */}
        <div className="flex shrink-0 items-center justify-between gap-1.5 border-b border-slate-200 px-2.5 py-2 dark:border-slate-800 xl:gap-2 xl:px-3">
          <div
            role="tablist"
            aria-label="工作区面板页签"
            className="flex min-w-0 max-w-full items-center gap-0.5 overflow-x-auto rounded-xl bg-slate-100 p-1 dark:bg-slate-950/90"
          >
            <button
              type="button"
              role="tab"
              aria-selected={activeTab === 'files'}
              onClick={() => onSelectTab('files')}
              className={`inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded-lg px-1.5 py-1 text-xs font-medium transition xl:px-2 ${
                activeTab === 'files'
                  ? 'bg-white text-indigo-600 shadow-xs dark:bg-slate-800 dark:text-sky-300'
                  : 'text-slate-600 hover:text-slate-900 dark:text-slate-400 dark:hover:text-slate-200'
              }`}
            >
              <FolderTree className="h-3.5 w-3.5 shrink-0" />
              <span>文件</span>
            </button>

            <button
              type="button"
              role="tab"
              aria-selected={activeTab === 'outline'}
              onClick={() => onSelectTab('outline')}
              className={`inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded-lg px-1.5 py-1 text-xs font-medium transition xl:px-2 ${
                activeTab === 'outline'
                  ? 'bg-white text-indigo-600 shadow-xs dark:bg-slate-800 dark:text-sky-300'
                  : 'text-slate-600 hover:text-slate-900 dark:text-slate-400 dark:hover:text-slate-200'
              }`}
            >
              <ListTree className="h-3.5 w-3.5 shrink-0" />
              <span>目录</span>
            </button>

            <button
              type="button"
              role="tab"
              aria-selected={activeTab === 'git'}
              onClick={() => onSelectTab('git')}
              className={`inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded-lg px-1.5 py-1 text-xs font-medium transition xl:px-2 ${
                activeTab === 'git'
                  ? 'bg-white text-indigo-600 shadow-xs dark:bg-slate-800 dark:text-sky-300'
                  : 'text-slate-600 hover:text-slate-900 dark:text-slate-400 dark:hover:text-slate-200'
              }`}
            >
              <GitBranch className="h-3.5 w-3.5 shrink-0" />
              <span>Git</span>
              {gitChangedCount > 0 && (
                <span className="rounded bg-amber-500/20 px-1 font-mono text-[10px] font-semibold text-amber-700 dark:text-amber-300">
                  {gitChangedCount}
                </span>
              )}
            </button>

            <button
              type="button"
              role="tab"
              aria-selected={activeTab === 'sidechat'}
              onClick={() => onSelectTab('sidechat')}
              className={`inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded-lg px-1.5 py-1 text-xs font-medium transition xl:px-2 ${
                activeTab === 'sidechat'
                  ? 'bg-white text-indigo-600 shadow-xs dark:bg-slate-800 dark:text-sky-300'
                  : 'text-slate-600 hover:text-slate-900 dark:text-slate-400 dark:hover:text-slate-200'
              }`}
              title="临时侧聊 (/btw)"
            >
              <MessagesSquare className="h-3.5 w-3.5 shrink-0" />
              <span>侧聊</span>
              {sideChatSession?.isRunning && (
                <span className="h-1.5 w-1.5 shrink-0 animate-pulse rounded-full bg-sky-500" />
              )}
            </button>
          </div>

          <div className="flex shrink-0 items-center gap-0.5 xl:gap-1">
            <button
              type="button"
              onClick={() => onToggleWide(!effectiveWide)}
              data-workspace-panel-wide-btn={effectiveWide ? 'collapse' : 'expand'}
              className="hidden h-7 w-7 items-center justify-center rounded-lg text-slate-400 transition hover:bg-slate-100 hover:text-slate-700 dark:hover:bg-slate-800 dark:hover:text-slate-200 lg:flex"
              title={effectiveWide ? '恢复标准宽度' : '加宽面板（适合查看 Git Diff）'}
              aria-label={effectiveWide ? '恢复工作区面板标准宽度' : '加宽工作区面板'}
            >
              {effectiveWide ? <Minimize2 className="h-3.5 w-3.5" /> : <Maximize2 className="h-3.5 w-3.5" />}
            </button>
            <button
              type="button"
              onClick={onClose}
              className="flex h-7 w-7 items-center justify-center rounded-lg text-slate-400 transition hover:bg-slate-100 hover:text-slate-700 dark:hover:bg-slate-800 dark:hover:text-slate-200"
              title="关闭工作区面板 (Esc)"
              aria-label="关闭工作区面板"
            >
              <X className="h-4 w-4" />
            </button>
          </div>
        </div>

        {/* Compact Multi-Directory Scope Switcher (only shown when additionalDirectories are attached) */}
        {showDirSwitcher && (
          <div
            role="group"
            aria-label="切换浏览目录"
            className="flex shrink-0 items-center gap-1 overflow-x-auto border-b border-slate-200/80 bg-slate-50/80 px-2.5 py-1.5 dark:border-slate-800 dark:bg-slate-950/60"
          >
            <FolderGit2 className="h-3.5 w-3.5 shrink-0 text-slate-400 dark:text-slate-500" />
            {panelDirRoots.map((dirPath, idx) => {
              const isPrimary = idx === 0 && Boolean(cwd);
              const activeRoot = isSameWorkspacePath(dirPath, effectivePanelCwd);
              const matchedWs = workspaces.find((w) => isSameWorkspacePath(w.path, dirPath));
              const display = matchedWs
                ? formatWorkspaceAccentDisplay(matchedWs, workspaces)
                : { label: dirPath.replace(/\\/g, '/').split('/').pop() || dirPath, title: dirPath };
              return (
                <button
                  key={dirPath}
                  type="button"
                  aria-pressed={activeRoot}
                  onClick={() => onSelectPanelCwd?.(dirPath)}
                  title={isPrimary ? `主工作空间：${display.title}` : `附加目录：${display.title}`}
                  className={`inline-flex shrink-0 items-center gap-1 rounded-lg border px-2 py-0.5 text-[11px] font-medium transition ${
                    activeRoot
                      ? 'border-indigo-500/60 bg-indigo-500/12 text-indigo-700 dark:border-sky-400/60 dark:bg-sky-500/18 dark:text-sky-200'
                      : 'border-slate-200/90 bg-white text-slate-600 hover:border-slate-300 hover:text-slate-900 dark:border-slate-700/80 dark:bg-slate-900 dark:text-slate-300 dark:hover:border-slate-600'
                  }`}
                >
                  <span className="max-w-32 truncate">{display.label}</span>
                  {isPrimary && (
                    <span className="rounded bg-slate-200/80 px-1 text-[9px] text-slate-500 dark:bg-slate-800 dark:text-slate-400">
                      主
                    </span>
                  )}
                </button>
              );
            })}
          </div>
        )}

        {/* Keep panes mounted so switching tabs or opening FileViewerDrawer preserves expanded tree / Git state */}
        <div className={activeTab === 'files' ? 'flex min-h-0 flex-1 flex-col' : 'hidden'}>
          <WorkspaceFileTreePane
            active={open && activeTab === 'files'}
            cwd={effectivePanelCwd}
            workspaceName={effectivePanelWorkspaceName}
            gitStatus={effectivePanelGitStatus}
            requestedQuery={fileQueryReq}
            onOpenFile={onOpenFile}
            onPreviewImage={onPreviewImage}
            onOpenGitDiff={(filePath) => onOpenGitDiff(filePath, effectivePanelCwd)}
          />
        </div>

        <div className={activeTab === 'outline' ? 'flex min-h-0 flex-1 flex-col' : 'hidden'}>
          <SessionOutlinePane
            active={open && activeTab === 'outline'}
            sessionId={sessionId}
            cwd={cwd}
            totalMessages={totalMessages}
            loadedMessageIds={loadedMessageIds}
            activeJumpMessageId={activeJumpMessageId}
            jumpingMessageId={jumpingMessageId}
            jumpError={jumpError}
            requestedMode={outlineModeReq}
            onJumpToMessage={onJumpToMessage}
          />
        </div>

        <div className={activeTab === 'git' ? 'flex min-h-0 flex-1 flex-col' : 'hidden'}>
          <GitDiffPane
            active={open && activeTab === 'git'}
            cwd={effectivePanelCwd}
            gitStatus={effectivePanelGitStatus}
            targetFile={gitTargetFile}
            onRefreshStatus={onRefreshGitStatus}
            onOpenFile={onOpenFile}
          />
        </div>

        <div className={activeTab === 'sidechat' ? 'flex min-h-0 flex-1 flex-col' : 'hidden'}>
          <SideChatPane
            active={open && activeTab === 'sidechat'}
            parentSessionId={sessionId}
            parentSessionTitle={sessionTitle}
            parentIsRunning={sessionIsRunning}
            parentHasCompletedTurn={sessionHasCompletedTurn}
            parentHasPlanMode={sessionHasPlanMode}
            cwd={cwd}
            sideChatSession={sideChatSession}
            binding={sideChatBinding}
            loading={sideChatLoading}
            sending={sideChatSending}
            error={sideChatError}
            requestedPrompt={sideChatPromptReq}
            pendingPermissions={pendingPermissions}
            pendingElicitations={pendingElicitations}
            onEnsureLoaded={onEnsureSideChatLoaded ?? NOOP}
            onSendPrompt={onSendSideChatPrompt ?? NOOP_ASYNC_FALSE}
            onCancelTurn={onCancelSideChatTurn ?? NOOP}
            onResetSideChat={onResetSideChat ?? NOOP}
            onPromoteToMain={onPromoteSideChat ?? NOOP}
            onRespondPermission={onRespondPermission ?? NOOP}
            onRespondElicitation={onRespondElicitation ?? NOOP}
            onOpenFile={onOpenFile}
            onPreviewImage={onPreviewImage}
          />
        </div>
      </aside>
    </div>
  );
}
