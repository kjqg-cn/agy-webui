import React, { useEffect, useMemo, useRef, useState } from 'react';
import { createPortal, flushSync } from 'react-dom';
import { AlertCircle, CheckCircle2, GitFork, Loader2, ShieldAlert, X } from 'lucide-react';
import {
  type AppearanceConfig,
  type ColorModePreference,
  type FilePreviewRequest,
  type GitStatusSummary,
  type SessionSummary,
  type ThemeAccentId,
  type ThemePresetId,
} from '@shared/protocol';
import { AppearanceModal } from './components/AppearanceModal';
import { ChatArea, type ChatJumpTarget } from './components/ChatArea';
import { Composer } from './components/Composer';
import { ElicitationBar } from './components/ElicitationBar';
import { FileViewerDrawer } from './components/FileViewerDrawer';
import type { GitDrawerTargetFile } from './components/GitDrawer';
import { ImageLightbox, type ImagePreviewTarget } from './components/ImageLightbox';
import { InfoModal } from './components/InfoModal';
import { LoginScreen } from './components/LoginScreen';
import { PermissionBar } from './components/PermissionBar';
import { PromptSnippetsModal } from './components/PromptSnippetsModal';
import { RightWorkspacePanel } from './components/RightWorkspacePanel';
import { DeleteSessionConfirmModal, RenameSessionModal } from './components/SessionActionModals';
import type { SessionNavigatorModeRequest } from './components/SessionOutlineDrawer';
import type { SideChatPromptRequest } from './components/SideChatPane';
import type { WorkspaceFileQueryRequest } from './components/WorkspaceFileTreePane';
import { Sidebar } from './components/Sidebar';
import { TopBar } from './components/TopBar';
import { useAgyWebUI } from './hooks/useAgyWebUI';
import { useChatOverlayGuard, useThemeColorOverlay } from './hooks/useChatOverlayGuard';
import { api } from './lib/api';
import { copyText } from './lib/clipboard';
import { mergeSessionUserHistory } from './lib/composerKeys';
import { toDisplayRelativePath } from './lib/fileLinks';
import { computeNextQuotaTimerDelayMs, resolveDisplayUsage } from './lib/format';
import { isSameWorkspacePath } from './lib/sessionActivity';
import {
  readStoredSidebarCollapsed,
  readStoredSidebarWidth,
  readStoredWorkspacePanelWidth,
  resolveDesktopPanelLayout,
  SIDEBAR_DEFAULT_WIDTH,
  writeStoredSidebarCollapsed,
  writeStoredSidebarWidth,
  writeStoredWorkspacePanelWidth,
} from './lib/panelLayout';
import { hasCompletedTurnBeforeActiveTurn } from './lib/sessionWindow';

const EMPTY_ADDITIONAL_DIRS: string[] = [];
import {
  readStoredWorkspacePanelTab,
  readStoredWorkspacePanelWide,
  resolvePlanToggleTarget,
  resolveWorkspaceLightboxTarget,
  sortSidebarSessions,
  writeStoredWorkspacePanelTab,
  writeStoredWorkspacePanelWide,
  type LocalExtraSlashAction,
  type WorkspacePanelTab,
} from './lib/workspacePanel';
import {
  applyAppearanceToDocument,
  buildCssPreviewConfirmSaveInput,
  cancelActiveWorkspaceTransition,
  createNextCssPreviewState,
  getSystemPrefersDark,
  hasActiveChatOverlay,
  isSafeThemeMode,
  migrateLegacyWorkspaceAccents,
  readLocalAppearancePrefs,
  resolveAppearanceSaveInput,
  resolveEffectiveAccent,
  resolveEffectiveDark,
  runWithThemeTransition,
  runWithWorkspaceTransition,
  shouldAutoMigrateLegacyWorkspaceAccents,
  THEME_ACCENTS,
  writeLocalAppearancePrefs,
  type AppearanceSaveInput,
  type LocalAppearancePrefs,
  type PendingCssPreviewState,
  type WorkspaceAccentTarget,
  type WorkspaceTransitionDirection,
} from './lib/theme';

function isElementClippedOutsideView(el: HTMLElement): boolean {
  const rect = el.getBoundingClientRect();
  if (rect.width <= 0 && rect.height <= 0) return false;

  let visibleTop = 0;
  let visibleBottom = window.innerHeight;
  let visibleLeft = 0;
  let visibleRight = window.innerWidth;

  let parent = el.parentElement;
  while (parent && parent !== document.documentElement) {
    const style = window.getComputedStyle(parent);
    const clipsY =
      style.overflowY === 'auto' ||
      style.overflowY === 'scroll' ||
      style.overflowY === 'hidden' ||
      style.overflowY === 'clip';
    const clipsX =
      style.overflowX === 'auto' ||
      style.overflowX === 'scroll' ||
      style.overflowX === 'hidden' ||
      style.overflowX === 'clip';
    if (clipsY || clipsX) {
      const parentRect = parent.getBoundingClientRect();
      if (clipsY) {
        visibleTop = Math.max(visibleTop, parentRect.top);
        visibleBottom = Math.min(visibleBottom, parentRect.bottom);
      }
      if (clipsX) {
        visibleLeft = Math.max(visibleLeft, parentRect.left);
        visibleRight = Math.min(visibleRight, parentRect.right);
      }
    }
    parent = parent.parentElement;
  }

  const visibleHeight = visibleBottom - visibleTop;
  const visibleWidth = visibleRight - visibleLeft;
  if (visibleHeight <= 0 || visibleWidth <= 0) return true;

  const clippedY =
    rect.height <= visibleHeight
      ? rect.top < visibleTop - 2 || rect.bottom > visibleBottom + 2
      : rect.bottom <= visibleTop + 4 || rect.top >= visibleBottom - 4;
  const clippedX =
    rect.width <= visibleWidth
      ? rect.left < visibleLeft - 2 || rect.right > visibleRight + 2
      : rect.right <= visibleLeft + 4 || rect.left >= visibleRight - 4;
  return clippedY || clippedX;
}

export default function App() {
  const ui = useAgyWebUI();
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const [desktopSidebarWidth, setDesktopSidebarWidth] = useState<number>(readStoredSidebarWidth);
  const [desktopSidebarCollapsed, setDesktopSidebarCollapsed] = useState<boolean>(readStoredSidebarCollapsed);
  const [workspacePanelOpen, setWorkspacePanelOpen] = useState(false);
  const [workspacePanelTab, setWorkspacePanelTab] = useState<WorkspacePanelTab>(readStoredWorkspacePanelTab);
  const [workspacePanelWide, setWorkspacePanelWide] = useState<boolean>(readStoredWorkspacePanelWide);
  const [workspacePanelCustomWidth, setWorkspacePanelCustomWidth] = useState<number | null>(
    readStoredWorkspacePanelWidth
  );
  const [desktopViewportWidth, setDesktopViewportWidth] = useState<number>(() =>
    typeof window !== 'undefined' ? window.innerWidth : 1440
  );
  const [panelPrioritySide, setPanelPrioritySide] = useState<'left' | 'right' | null>(null);
  const [panelTransientCaps, setPanelTransientCaps] = useState<{ left?: number; right?: number }>({});
  useEffect(() => {
    if (typeof window === 'undefined') return;
    const onResize = () => {
      setDesktopViewportWidth(window.innerWidth);
      setPanelPrioritySide(null);
      setPanelTransientCaps({});
    };
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, []);
  const [gitTargetFile, setGitTargetFile] = useState<GitDrawerTargetFile | null>(null);
  const gitTargetSeqRef = useRef(0);
  const [outlineModeReq, setOutlineModeReq] = useState<SessionNavigatorModeRequest | null>(null);
  const outlineModeSeqRef = useRef(0);
  const [fileQueryReq, setFileQueryReq] = useState<WorkspaceFileQueryRequest | null>(null);
  const fileQuerySeqRef = useRef(0);
  const [sideChatPromptReq, setSideChatPromptReq] = useState<SideChatPromptRequest | null>(null);
  const sideChatPromptSeqRef = useRef(0);
  const [openContextPopoverSeq, setOpenContextPopoverSeq] = useState(0);
  const [openInfoPopoverSeq, setOpenInfoPopoverSeq] = useState(0);
  const [panelCwdOverride, setPanelCwdOverride] = useState<string | null>(null);
  const [panelExtraGitStatusByCwd, setPanelExtraGitStatusByCwd] = useState<Record<string, GitStatusSummary>>({});
  const panelGitReqIdRef = useRef(0);
  const [localNotice, setLocalNotice] = useState<{ id: number; message: string } | null>(null);
  const localNoticeTimerRef = useRef<number | null>(null);
  const showLocalNotice = React.useCallback((message: string, durationMs = 3000) => {
    if (localNoticeTimerRef.current !== null) {
      window.clearTimeout(localNoticeTimerRef.current);
      localNoticeTimerRef.current = null;
    }
    const id = Date.now() + Math.random();
    setLocalNotice({ id, message });
    localNoticeTimerRef.current = window.setTimeout(() => {
      localNoticeTimerRef.current = null;
      setLocalNotice((curr) => (curr && curr.id === id ? null : curr));
    }, durationMs);
  }, []);
  const dismissLocalNotice = React.useCallback(() => {
    if (localNoticeTimerRef.current !== null) {
      window.clearTimeout(localNoticeTimerRef.current);
      localNoticeTimerRef.current = null;
    }
    setLocalNotice(null);
  }, []);
  useEffect(
    () => () => {
      if (localNoticeTimerRef.current !== null) {
        window.clearTimeout(localNoticeTimerRef.current);
      }
    },
    []
  );
  const workspacePanelStateRef = useRef({ open: false, tab: workspacePanelTab });
  const [chatJumpTarget, setChatJumpTarget] = useState<ChatJumpTarget | null>(null);
  const [activeJumpMessageId, setActiveJumpMessageId] = useState<string | null>(null);
  const [jumpingMessageId, setJumpingMessageId] = useState<string | null>(null);
  const [jumpError, setJumpError] = useState<string | null>(null);
  const jumpReqSeqRef = useRef(0);
  const [filePreviewReq, setFilePreviewReq] = useState<FilePreviewRequest | null>(null);
  const [fileDrawerMounted, setFileDrawerMounted] = useState(false);
  const [previewImage, setPreviewImage] = useState<ImagePreviewTarget | null>(null);
  const previewImageRef = useRef<ImagePreviewTarget | null>(null);
  const deferredRevokeBlobUrlsRef = useRef<Set<string>>(new Set());
  const setPreviewImageSync = React.useCallback((next: ImagePreviewTarget | null) => {
    const prevSrc = previewImageRef.current?.src;
    previewImageRef.current = next;
    setPreviewImage(next);
    if (prevSrc && prevSrc !== next?.src && deferredRevokeBlobUrlsRef.current.has(prevSrc)) {
      deferredRevokeBlobUrlsRef.current.delete(prevSrc);
      URL.revokeObjectURL(prevSrc);
    }
  }, []);
  const scheduleRevokeBlobUrl = React.useCallback((url: string) => {
    if (!url || !url.startsWith('blob:')) return;
    if (previewImageRef.current?.src === url) {
      deferredRevokeBlobUrlsRef.current.add(url);
      return;
    }
    URL.revokeObjectURL(url);
  }, []);
  useEffect(() => {
    const deferred = deferredRevokeBlobUrlsRef.current;
    return () => {
      for (const url of deferred) {
        URL.revokeObjectURL(url);
      }
      deferred.clear();
    };
  }, []);
  const [snippetsModalOpen, setSnippetsModalOpen] = useState(false);
  const [appearanceModalOpen, setAppearanceModalOpen] = useState(false);
  const [renamingSession, setRenamingSession] = useState<SessionSummary | null>(null);
  const [renamingSaving, setRenamingSaving] = useState(false);
  const [renamingError, setRenamingError] = useState<string | null>(null);
  const renamingSessionRef = useRef<SessionSummary | null>(null);
  const renameModalSeqRef = useRef(0);
  const renameReturnFocusRef = useRef<HTMLElement | null>(null);
  const [deletingSession, setDeletingSession] = useState<SessionSummary | null>(null);
  const [deletingBusy, setDeletingBusy] = useState(false);
  const [deletingError, setDeletingError] = useState<string | null>(null);
  const deletingSessionRef = useRef<SessionSummary | null>(null);
  const deleteModalSeqRef = useRef(0);
  const activeDeleteReqRef = useRef<{ seq: number; sessionId: string } | null>(null);
  const deleteReturnFocusRef = useRef<HTMLElement | null>(null);
  const lastHandledDeletedEventSeqRef = useRef(0);
  const [safeThemeMode, setSafeThemeMode] = useState<boolean>(() => isSafeThemeMode());
  const cssPreviewSeqRef = useRef(0);
  const confirmingCssPreviewRef = useRef(false);
  const [pendingCssPreview, setPendingCssPreview] = useState<PendingCssPreviewState | null>(null);
  const [confirmingCssPreview, setConfirmingCssPreview] = useState(false);
  const activeCwdRef = useRef<string>('');
  const activeSessionIdRef = useRef<string | null>(null);
  const activeLoadedMsgIdsRef = useRef<Set<string>>(new Set());
  const fileReturnTargetRef = useRef<HTMLElement | null>(null);
  const imageReturnTargetRef = useRef<HTMLElement | null>(null);
  const flashedFileSourceRef = useRef<HTMLElement | null>(null);
  const fileReturnDelayTimerRef = useRef<number | null>(null);
  const fileReturnFlashTimerRef = useRef<number | null>(null);
  const currentActiveCwd = ui.activeSession?.cwd || ui.selectedWorkspace || '';
  useEffect(() => {
    const prevCwd = activeCwdRef.current;
    activeCwdRef.current = currentActiveCwd;
    if (prevCwd && prevCwd !== currentActiveCwd) {
      setGitTargetFile(null);
    }
  }, [currentActiveCwd]);

  const clearFileReturnFlash = React.useCallback(() => {
    if (fileReturnDelayTimerRef.current !== null) {
      window.clearTimeout(fileReturnDelayTimerRef.current);
      fileReturnDelayTimerRef.current = null;
    }
    if (fileReturnFlashTimerRef.current !== null) {
      window.clearTimeout(fileReturnFlashTimerRef.current);
      fileReturnFlashTimerRef.current = null;
    }
    if (flashedFileSourceRef.current) {
      flashedFileSourceRef.current.classList.remove('agy-return-flash');
      flashedFileSourceRef.current = null;
    }
  }, []);

  useEffect(() => clearFileReturnFlash, [clearFileReturnFlash]);

  const triggerReturnFlash = React.useCallback(
    (targetEl: HTMLElement | null, delayMs: number) => {
      if (!targetEl || !targetEl.isConnected) return;
      clearFileReturnFlash();
      fileReturnDelayTimerRef.current = window.setTimeout(() => {
        fileReturnDelayTimerRef.current = null;
        if (!targetEl.isConnected) return;
        if (isElementClippedOutsideView(targetEl)) {
          targetEl.scrollIntoView({ block: 'center', inline: 'nearest' });
        }
        targetEl.classList.remove('agy-return-flash');
        void targetEl.offsetWidth;
        targetEl.classList.add('agy-return-flash');
        flashedFileSourceRef.current = targetEl;
        fileReturnFlashTimerRef.current = window.setTimeout(() => {
          targetEl.classList.remove('agy-return-flash');
          if (flashedFileSourceRef.current === targetEl) flashedFileSourceRef.current = null;
          fileReturnFlashTimerRef.current = null;
        }, 1550);
      }, delayMs);
    },
    [clearFileReturnFlash]
  );

  const openImagePreview = React.useCallback(
    (target: ImagePreviewTarget, sourceEl?: HTMLElement) => {
      clearFileReturnFlash();
      imageReturnTargetRef.current = sourceEl ?? null;
      setPreviewImageSync(target);
    },
    [clearFileReturnFlash, setPreviewImageSync]
  );

  const openFilePreview = React.useCallback(
    (req: FilePreviewRequest, sourceEl?: HTMLElement) => {
      const effectiveCwd = req.cwd || activeCwdRef.current || undefined;
      if (!req.localContent && !req.attachmentId && !req.startLine && req.resolvedPreviewKind !== 'text') {
        const hasResolvedKind = Boolean(req.resolvedPreviewKind);
        const lightboxTarget = resolveWorkspaceLightboxTarget({
          path: req.path,
          cwd: effectiveCwd,
          name: toDisplayRelativePath(req.path, effectiveCwd),
          copyPath: req.path,
          ...(hasResolvedKind
            ? {
                isImage: req.resolvedPreviewKind === 'image',
                mediaKind:
                  req.resolvedPreviewKind && req.resolvedPreviewKind !== 'image'
                    ? req.resolvedPreviewKind
                    : null,
                strictResolvedMeta: true,
              }
            : {}),
        });
        if (lightboxTarget) {
          openImagePreview(lightboxTarget, sourceEl);
          return;
        }
      }
      clearFileReturnFlash();
      fileReturnTargetRef.current = sourceEl ?? null;
      setFileDrawerMounted(true);
      setFilePreviewReq({ ...req, cwd: effectiveCwd });
    },
    [clearFileReturnFlash, openImagePreview]
  );
  const refreshGitStatus = ui.refreshGitStatus;
  const setSideChatVisible = ui.setSideChatVisible;
  const setWorkspacePanelSync = React.useCallback(
    (open: boolean, tab?: WorkspacePanelTab) => {
      const nextTab = tab ?? workspacePanelStateRef.current.tab;
      workspacePanelStateRef.current = { open, tab: nextTab };
      setSideChatVisible(open && nextTab === 'sidechat');
      setWorkspacePanelOpen(open);
      if (tab !== undefined) {
        setWorkspacePanelTab(tab);
        writeStoredWorkspacePanelTab(tab);
      }
    },
    [setSideChatVisible]
  );

  React.useLayoutEffect(() => {
    setSideChatVisible(ui.authenticated && workspacePanelOpen && workspacePanelTab === 'sidechat');
  }, [setSideChatVisible, ui.authenticated, workspacePanelOpen, workspacePanelTab]);

  const selectWorkspacePanelTab = React.useCallback(
    (tab: WorkspacePanelTab) => {
      setWorkspacePanelSync(workspacePanelStateRef.current.open, tab);
      if (tab === 'git') {
        const cwd = activeCwdRef.current;
        if (cwd) void refreshGitStatus(cwd);
      }
    },
    [refreshGitStatus, setWorkspacePanelSync]
  );

  const openWorkspacePanel = React.useCallback(
    (tab: WorkspacePanelTab, opts?: { outlineMode?: 'outline' | 'search'; query?: string }) => {
      setJumpError(null);
      if (tab === 'files' && opts?.query !== undefined) {
        fileQuerySeqRef.current += 1;
        setFileQueryReq({ query: opts.query, seq: fileQuerySeqRef.current });
      }
      if (tab === 'sidechat' && opts?.query !== undefined) {
        sideChatPromptSeqRef.current += 1;
        setSideChatPromptReq({ prompt: opts.query, seq: sideChatPromptSeqRef.current });
      }
      if (tab === 'outline' && (opts?.outlineMode || opts?.query !== undefined)) {
        outlineModeSeqRef.current += 1;
        setOutlineModeReq({
          mode: opts?.outlineMode || 'outline',
          query: opts?.query,
          seq: outlineModeSeqRef.current,
        });
      }
      if (tab === 'git') {
        const cwd = activeCwdRef.current;
        if (cwd) void refreshGitStatus(cwd);
        if (opts && 'query' in opts) {
          gitTargetSeqRef.current += 1;
          setGitTargetFile({ path: opts.query || null, seq: gitTargetSeqRef.current });
        }
      }
      setWorkspacePanelSync(true, tab);
    },
    [refreshGitStatus, setWorkspacePanelSync]
  );

  const refreshPanelExtraGitStatus = React.useCallback(async (targetCwd: string) => {
    if (!targetCwd) return;
    const reqId = ++panelGitReqIdRef.current;
    try {
      const st = await api.getGitStatus(targetCwd);
      if (panelGitReqIdRef.current !== reqId) return;
      setPanelExtraGitStatusByCwd((prev) => ({ ...prev, [targetCwd]: st }));
    } catch {
      // ignore transient git status failure for additional directory
    }
  }, []);

  const openGitDrawer = React.useCallback(
    (filePath?: string, targetCwd?: string) => {
      const primaryCwd = activeCwdRef.current;
      const isTargetingExtra = Boolean(
        targetCwd && primaryCwd && !isSameWorkspacePath(targetCwd, primaryCwd)
      );
      // Clicking the TopBar Git branch button while Git tab is already open toggles the panel closed
      if (!filePath && !targetCwd && workspacePanelStateRef.current.open && workspacePanelStateRef.current.tab === 'git') {
        setWorkspacePanelSync(false);
        return;
      }
      if (isTargetingExtra && targetCwd) {
        setPanelCwdOverride(targetCwd);
        void refreshPanelExtraGitStatus(targetCwd);
      } else if (targetCwd || !filePath) {
        setPanelCwdOverride(null);
        if (primaryCwd) void refreshGitStatus(primaryCwd);
      } else if (primaryCwd) {
        void refreshGitStatus(primaryCwd);
      }
      gitTargetSeqRef.current += 1;
      setGitTargetFile({ path: filePath || null, seq: gitTargetSeqRef.current });
      setWorkspacePanelSync(true, 'git');
    },
    [refreshGitStatus, refreshPanelExtraGitStatus, setWorkspacePanelSync]
  );

  const toggleWorkspacePanel = React.useCallback(() => {
    const nextOpen = !workspacePanelStateRef.current.open;
    if (nextOpen) {
      setJumpError(null);
      if (workspacePanelStateRef.current.tab === 'git') {
        const cwd = activeCwdRef.current;
        if (cwd) void refreshGitStatus(cwd);
      }
    }
    setWorkspacePanelSync(nextOpen);
  }, [refreshGitStatus, setWorkspacePanelSync]);

  const closeWorkspacePanel = React.useCallback(() => {
    setWorkspacePanelSync(false);
  }, [setWorkspacePanelSync]);

  const desktopPanelLayoutRef = useRef({
    sidebarWidth: desktopSidebarWidth,
    workspacePanelWidth: 0,
    sidebarCompressed: false,
    workspacePanelCompressed: false,
  });

  const handleChangeDesktopSidebarWidth = React.useCallback((nextWidth: number) => {
    const curr = desktopPanelLayoutRef.current;
    if (curr.sidebarCompressed && nextWidth === curr.sidebarWidth) {
      return;
    }
    setPanelPrioritySide('left');
    setPanelTransientCaps((prev) => ({
      right:
        curr.workspacePanelCompressed && curr.workspacePanelWidth > 0
          ? curr.workspacePanelWidth
          : prev.right,
    }));
    setDesktopSidebarWidth(nextWidth);
    writeStoredSidebarWidth(nextWidth);
  }, []);

  const handleResetDesktopSidebarWidth = React.useCallback(() => {
    setPanelPrioritySide('left');
    setPanelTransientCaps((prev) => (prev.right !== undefined ? { right: prev.right } : {}));
    setDesktopSidebarWidth(SIDEBAR_DEFAULT_WIDTH);
    writeStoredSidebarWidth(null);
  }, []);

  const handleToggleDesktopSidebarCollapsed = React.useCallback((collapsed: boolean) => {
    setDesktopSidebarCollapsed(collapsed);
    writeStoredSidebarCollapsed(collapsed);
  }, []);

  const handleChangeWorkspacePanelCustomWidth = React.useCallback((nextWidth: number | null) => {
    const curr = desktopPanelLayoutRef.current;
    if (nextWidth !== null && curr.workspacePanelCompressed && nextWidth === curr.workspacePanelWidth) {
      return;
    }
    setPanelPrioritySide('right');
    setPanelTransientCaps((prev) => ({
      left: curr.sidebarCompressed && curr.sidebarWidth > 0 ? curr.sidebarWidth : prev.left,
    }));
    setWorkspacePanelCustomWidth(nextWidth);
    writeStoredWorkspacePanelWidth(nextWidth);
    if (nextWidth === null) {
      setWorkspacePanelWide(false);
      writeStoredWorkspacePanelWide(false);
    }
  }, []);

  const toggleWorkspacePanelWide = React.useCallback((nextWide?: boolean) => {
    setPanelPrioritySide('right');
    setPanelTransientCaps((prev) => (prev.left !== undefined ? { left: prev.left } : {}));
    setWorkspacePanelCustomWidth(null);
    writeStoredWorkspacePanelWidth(null);
    setWorkspacePanelWide((prev) => {
      const target = typeof nextWide === 'boolean' ? nextWide : !prev;
      writeStoredWorkspacePanelWide(target);
      return target;
    });
  }, []);
  const loadMessagesUntil = ui.loadMessagesUntil;
  const returnToLatest = ui.returnToLatest;
  const handleReturnToLatest = React.useCallback(async () => {
    jumpReqSeqRef.current += 1;
    setChatJumpTarget(null);
    setActiveJumpMessageId(null);
    setJumpingMessageId(null);
    setJumpError(null);
    return returnToLatest();
  }, [returnToLatest]);
  const handleJumpToMessage = React.useCallback(
    async (messageId: string) => {
      const targetSid = activeSessionIdRef.current;
      if (!targetSid || !messageId) return;
      const reqSeq = ++jumpReqSeqRef.current;
      setJumpError(null);
      setActiveJumpMessageId(messageId);
      // Set jumpTarget up front so ChatArea unpins immediately before any cross-page prepend commits
      setChatJumpTarget({ messageId, seq: reqSeq });

      const alreadyLoaded = activeLoadedMsgIdsRef.current.has(messageId);
      if (!alreadyLoaded) {
        setJumpingMessageId(messageId);
        const res = await loadMessagesUntil(messageId);
        if (jumpReqSeqRef.current !== reqSeq || activeSessionIdRef.current !== targetSid) {
          return;
        }
        setJumpingMessageId(null);
        if (!res.ok) {
          setChatJumpTarget(null);
          if (!res.aborted && res.error) {
            setJumpError(res.error);
          }
          return;
        }
      }

      if (jumpReqSeqRef.current !== reqSeq || activeSessionIdRef.current !== targetSid) {
        return;
      }
      // Mobile (< lg): auto-close drawer so jumped message is immediately visible; desktop stays open for rapid browsing
      if (typeof window !== 'undefined' && window.innerWidth < 1024) {
        setWorkspacePanelSync(false);
      }
    },
    [loadMessagesUntil, setWorkspacePanelSync]
  );
  const closeFilePreview = React.useCallback(() => {
    setFilePreviewReq(null);
    const targetEl = fileReturnTargetRef.current;
    fileReturnTargetRef.current = null;
    // Wait for drawer fade-out transition so the full two-pulse amber flash is clearly visible
    triggerReturnFlash(targetEl, 180);
  }, [triggerReturnFlash]);
  const closeImagePreview = React.useCallback(() => {
    setPreviewImageSync(null);
    const targetEl = imageReturnTargetRef.current;
    imageReturnTargetRef.current = null;
    triggerReturnFlash(targetEl, 60);
  }, [setPreviewImageSync, triggerReturnFlash]);
  const [localAppearance, setLocalAppearance] = useState<LocalAppearancePrefs>(readLocalAppearancePrefs);
  const [systemPrefersDark, setSystemPrefersDark] = useState<boolean>(getSystemPrefersDark);
  const [wsCurtainFx, setWsCurtainFx] = useState<{
    id: number;
    color: string;
    durationMs: number;
    vtCaptured: boolean;
  } | null>(null);
  const [wsRippleFx, setWsRippleFx] = useState<{
    id: number;
    x: number;
    y: number;
    diameter: number;
    color: string;
    durationMs: number;
    vtCaptured: boolean;
  } | null>(null);
  const [draftEnteredViaVt, setDraftEnteredViaVt] = useState(false);
  const wsFxSeqRef = useRef(0);
  const wsFxTimerRef = useRef<number | null>(null);
  const dark = resolveEffectiveDark(localAppearance.colorMode, systemPrefersDark);

  useEffect(() => {
    return () => {
      if (wsFxTimerRef.current !== null) {
        window.clearTimeout(wsFxTimerRef.current);
      }
      cancelActiveWorkspaceTransition();
    };
  }, []);

  // Dismiss any active top-layer chat View Transition snapshot synchronously before a mobile sidebar
  // or modal/drawer paints, and hold an overlay lock so delayed session loads commit directly without
  // painting chat snapshots / wave overlays over the visible dialog or drawer.
  const [isMobileViewport, setIsMobileViewport] = useState<boolean>(() =>
    typeof window !== 'undefined' ? window.innerWidth < 1024 : false
  );
  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return;
    const mq = window.matchMedia('(max-width: 1023px)');
    const onChange = (e: MediaQueryListEvent) => setIsMobileViewport(e.matches);
    setIsMobileViewport(mq.matches);
    mq.addEventListener('change', onChange);
    return () => mq.removeEventListener('change', onChange);
  }, []);
  const hasTopOverlayOverPanel =
    appearanceModalOpen ||
    Boolean(ui.infoModalTab) ||
    snippetsModalOpen ||
    Boolean(filePreviewReq) ||
    Boolean(previewImage);
  const hasBlockingOverlayOpen =
    (sidebarOpen && isMobileViewport) ||
    (workspacePanelOpen && isMobileViewport) ||
    hasTopOverlayOverPanel;
  useChatOverlayGuard(hasBlockingOverlayOpen);
  const statusBarScrimAlpha = !ui.authenticated
    ? 0
    : previewImage
      ? 0.9
      : appearanceModalOpen || Boolean(ui.infoModalTab) || snippetsModalOpen
        ? 0.65
        : 0;
  useThemeColorOverlay(statusBarScrimAlpha);
  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const composerInputRef = useRef<HTMLTextAreaElement | null>(null);

  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return;
    const mq = window.matchMedia('(prefers-color-scheme: dark)');
    const onChange = (e: MediaQueryListEvent) => setSystemPrefersDark(e.matches);
    setSystemPrefersDark(mq.matches);
    mq.addEventListener('change', onChange);
    return () => mq.removeEventListener('change', onChange);
  }, []);

  const workspaces = useMemo(() => ui.status?.workspaces || [], [ui.status?.workspaces]);
  const hasActiveSession = Boolean(ui.activeSession);
  const activeSessionAdditionalDirs = ui.activeSession?.additionalDirectories;
  const activeCwd = ui.activeSession?.cwd || ui.selectedWorkspace;
  const effectiveAdditionalDirs = useMemo(() => {
    if (!hasActiveSession) return ui.draftAdditionalDirectories;
    return activeSessionAdditionalDirs && activeSessionAdditionalDirs.length > 0
      ? activeSessionAdditionalDirs
      : EMPTY_ADDITIONAL_DIRS;
  }, [hasActiveSession, activeSessionAdditionalDirs, ui.draftAdditionalDirectories]);
  const canManageAdditionalDirectories = useMemo(() => {
    const caps = ui.status?.capabilities;
    if (!caps?.additionalDirectories) return false;
    if (hasActiveSession && !caps.resume) return false;
    return workspaces.filter((w) => w.exists).length > 1;
  }, [ui.status?.capabilities, hasActiveSession, workspaces]);
  const effectivePanelCwd =
    panelCwdOverride && effectiveAdditionalDirs.some((d) => isSameWorkspacePath(d, panelCwdOverride))
      ? panelCwdOverride
      : activeCwd;
  const isViewingExtraPanelDir = Boolean(
    effectivePanelCwd && activeCwd && !isSameWorkspacePath(effectivePanelCwd, activeCwd)
  );
  const panelExtraGitStatus = isViewingExtraPanelDir
    ? (panelExtraGitStatusByCwd[effectivePanelCwd] ?? null)
    : null;

  useEffect(() => {
    if (
      !ui.authenticated ||
      !workspacePanelOpen ||
      (workspacePanelTab !== 'files' && workspacePanelTab !== 'git') ||
      !isViewingExtraPanelDir ||
      !effectivePanelCwd
    ) {
      return;
    }
    void refreshPanelExtraGitStatus(effectivePanelCwd);
  }, [
    ui.authenticated,
    ui.turnFinishSeq,
    workspacePanelOpen,
    workspacePanelTab,
    isViewingExtraPanelDir,
    effectivePanelCwd,
    refreshPanelExtraGitStatus,
  ]);
  const activeWsInfo = useMemo(
    () =>
      workspaces.find((w) => w.path === activeCwd || w.normalizedPath === activeCwd) ||
      workspaces.find((w) => w.path === ui.selectedWorkspace || w.normalizedPath === ui.selectedWorkspace) ||
      null,
    [workspaces, activeCwd, ui.selectedWorkspace]
  );
  const selectedWorkspaceName = activeWsInfo?.name || activeCwd;
  const activeWorkspaceTarget: WorkspaceAccentTarget | null = useMemo(
    () =>
      activeWsInfo
        ? { id: activeWsInfo.id, name: activeWsInfo.name, path: activeWsInfo.path }
        : activeCwd
          ? { name: activeCwd, path: activeCwd }
          : null,
    [activeWsInfo, activeCwd]
  );

  const activeAppearanceConfig = pendingCssPreview ? pendingCssPreview.config : ui.appearanceConfig;
  const effectiveThemeAccent = resolveEffectiveAccent(
    activeAppearanceConfig,
    activeWorkspaceTarget,
    workspaces
  );

  useEffect(() => {
    applyAppearanceToDocument({
      config: activeAppearanceConfig,
      local: localAppearance,
      isDark: dark,
      activeWorkspaceName: ui.authenticated ? selectedWorkspaceName : '',
      activeWorkspace: ui.authenticated ? activeWorkspaceTarget : null,
      workspaces: ui.authenticated ? workspaces : null,
      safeMode: safeThemeMode,
      previewCustomCss:
        pendingCssPreview && pendingCssPreview.config.customCssEnabled
          ? pendingCssPreview.config.customCss
          : undefined,
    });
  }, [
    activeAppearanceConfig,
    localAppearance,
    dark,
    ui.authenticated,
    selectedWorkspaceName,
    activeWorkspaceTarget,
    workspaces,
    safeThemeMode,
    pendingCssPreview,
  ]);

  const isActiveSessionRunning = Boolean(ui.authenticated && ui.activeSession?.isRunning);
  const hasPendingApproval = Boolean(
    ui.authenticated && ui.globalPermissions.length + ui.globalElicitations.length > 0
  );
  useEffect(() => {
    if (typeof document === 'undefined') return;
    document.documentElement.dataset.agentRunning = isActiveSessionRunning ? 'true' : 'false';
    document.documentElement.dataset.pendingPermission = hasPendingApproval ? 'true' : 'false';
  }, [isActiveSessionRunning, hasPendingApproval]);

  const showUiError = ui.showError;
  const saveUiAppearance = ui.saveAppearance;
  const migratedWsAccentsSigRef = useRef<string>('');

  // Auto-migrate legacy basename workspaceAccents keys to stable workspace.id ONLY after the
  // current login's server appearance sync has succeeded and only for uniquely matched names (R49-04, R50-01).
  // Runs non-optimistically without 404 local fallback so a failed migration PUT never marks
  // localStorage pendingSync=true or overwrites newer settings saved on another device (P2-01).
  useEffect(() => {
    if (!ui.authenticated) {
      migratedWsAccentsSigRef.current = '';
      return;
    }
    if (
      !shouldAutoMigrateLegacyWorkspaceAccents({
        authenticated: ui.authenticated,
        appearanceSynced: ui.appearanceSynced,
        workspaces,
        workspaceAccents: ui.appearanceConfig.workspaceAccents,
        hasPendingCssPreview: Boolean(pendingCssPreview),
        confirmingCssPreview,
      })
    ) {
      return;
    }
    const sig = `${ui.appearanceSyncSeq}:${JSON.stringify(Object.keys(ui.appearanceConfig.workspaceAccents).sort())}`;
    if (migratedWsAccentsSigRef.current === sig) return;
    migratedWsAccentsSigRef.current = sig;
    void saveUiAppearance(
      (base) => {
        const nextMig = migrateLegacyWorkspaceAccents(base.workspaceAccents, workspaces);
        return nextMig.changed ? { ...base, workspaceAccents: nextMig.workspaceAccents } : base;
      },
      { optimistic: false, allowLocalFallback: false }
    );
  }, [
    ui.authenticated,
    ui.appearanceSynced,
    ui.appearanceSyncSeq,
    ui.appearanceConfig.workspaceAccents,
    workspaces,
    pendingCssPreview,
    confirmingCssPreview,
    saveUiAppearance,
  ]);

  const handleExitSafeThemeMode = React.useCallback(() => {
    setSafeThemeMode(false);
    if (typeof window !== 'undefined') {
      try {
        const url = new URL(window.location.href);
        url.searchParams.delete('safe-theme');
        url.searchParams.delete('reset-theme');
        window.history.replaceState(null, '', url.toString());
      } catch {
        // ignore history errors
      }
    }
  }, []);

  const revertPendingCssPreview = React.useCallback(
    (target: { id?: number; restoreSafeMode: boolean } | null, errorMsg?: string) => {
      setPendingCssPreview((curr) => {
        if (!curr) return null;
        if (target?.id !== undefined && curr.id !== target.id) return curr;
        return null;
      });
      if (target?.restoreSafeMode) {
        setSafeThemeMode(true);
      }
      if (errorMsg) {
        showUiError(errorMsg);
      }
    },
    [showUiError]
  );

  // 10-second automatic rollback safeguard bound to a fixed preview deadline (prevents UI lock-out).
  // Partial edits (e.g. TopBar preset/accent) keep the same preview id & deadline so they cannot extend rollback,
  // while explicit confirm saves pause countdown while the PUT is in flight.
  const pendingPreviewId = pendingCssPreview?.id ?? null;
  const pendingPreviewDeadlineMs = pendingCssPreview?.deadlineMs ?? null;
  const pendingPreviewRestoreSafeMode = pendingCssPreview?.restoreSafeMode ?? false;
  useEffect(() => {
    if (pendingPreviewId === null || pendingPreviewDeadlineMs === null || confirmingCssPreview) return;
    let reverted = false;
    const tick = () => {
      if (reverted) return;
      const leftMs = pendingPreviewDeadlineMs - Date.now();
      if (leftMs <= 0) {
        reverted = true;
        revertPendingCssPreview(
          { id: pendingPreviewId, restoreSafeMode: pendingPreviewRestoreSafeMode },
          '自定义 CSS 10 秒内未确认，已自动回滚至先前安全样式'
        );
        return;
      }
      const nextSec = Math.ceil(leftMs / 1000);
      setPendingCssPreview((curr) =>
        curr && curr.id === pendingPreviewId && curr.remainingSec !== nextSec
          ? { ...curr, remainingSec: nextSec }
          : curr
      );
    };
    tick();
    const timer = window.setInterval(tick, 200);
    return () => window.clearInterval(timer);
  }, [
    pendingPreviewId,
    pendingPreviewDeadlineMs,
    pendingPreviewRestoreSafeMode,
    confirmingCssPreview,
    revertPendingCssPreview,
  ]);

  const handleUpdateLocalAppearance = React.useCallback(
    (patch: Partial<LocalAppearancePrefs>, origin?: { x: number; y: number }) => {
      const next: LocalAppearancePrefs = { ...localAppearance, ...patch };
      writeLocalAppearancePrefs(next);
      const nextDark = resolveEffectiveDark(next.colorMode, systemPrefersDark);
      const applyDomAndState = () => {
        applyAppearanceToDocument({
          config: activeAppearanceConfig,
          local: next,
          isDark: nextDark,
          activeWorkspaceName: ui.authenticated ? selectedWorkspaceName : '',
          activeWorkspace: ui.authenticated ? activeWorkspaceTarget : null,
          workspaces: ui.authenticated ? workspaces : null,
          safeMode: safeThemeMode,
          previewCustomCss:
            pendingCssPreview && pendingCssPreview.config.customCssEnabled
              ? pendingCssPreview.config.customCss
              : undefined,
        });
        setLocalAppearance(next);
      };
      if (patch.colorMode !== undefined) {
        runWithThemeTransition(applyDomAndState, origin, ui.appearanceConfig.viewTransition);
      } else {
        applyDomAndState();
      }
    },
    [
      localAppearance,
      systemPrefersDark,
      activeAppearanceConfig,
      ui.authenticated,
      ui.appearanceConfig.viewTransition,
      selectedWorkspaceName,
      activeWorkspaceTarget,
      workspaces,
      safeThemeMode,
      pendingCssPreview,
    ]
  );

  const handleSaveAppearanceConfig = React.useCallback(
    async (
      nextInput: AppearanceSaveInput,
      origin?: { x: number; y: number },
      options?: { endCssPreview?: boolean }
    ) => {
      const shouldEndPreview = Boolean(
        pendingCssPreview &&
          !confirmingCssPreview &&
          (typeof nextInput !== 'function' || options?.endCssPreview)
      );
      const nextSafeMode =
        shouldEndPreview && pendingCssPreview?.restoreSafeMode ? true : safeThemeMode;
      const domBaseConfig = shouldEndPreview ? ui.appearanceConfig : activeAppearanceConfig;
      const previewForDom = resolveAppearanceSaveInput(nextInput, domBaseConfig);
      let savePromise: Promise<{ ok: boolean; localOnly?: boolean; error?: string }> | null = null;
      const ensureSave = () => {
        if (!savePromise) {
          savePromise = saveUiAppearance(nextInput);
        }
        return savePromise;
      };
      const applyDomAndSave = () => {
        if (shouldEndPreview) {
          // Explicitly terminate unconfirmed CSS preview & restore prior safeThemeMode before applying new config
          revertPendingCssPreview(pendingCssPreview);
        } else if (typeof nextInput === 'function') {
          // Keep live custom CSS preview in sync with partial edits while preserving original id & deadlineMs
          setPendingCssPreview((curr) =>
            curr ? { ...curr, config: resolveAppearanceSaveInput(nextInput, curr.config) } : null
          );
        }
        applyAppearanceToDocument({
          config: previewForDom,
          local: localAppearance,
          isDark: dark,
          activeWorkspaceName: ui.authenticated ? selectedWorkspaceName : '',
          activeWorkspace: ui.authenticated ? activeWorkspaceTarget : null,
          workspaces: ui.authenticated ? workspaces : null,
          safeMode: nextSafeMode,
          previewCustomCss:
            !shouldEndPreview &&
            typeof nextInput === 'function' &&
            pendingCssPreview &&
            previewForDom.customCssEnabled
              ? previewForDom.customCss
              : undefined,
        });
        ensureSave();
      };
      if (origin && previewForDom.viewTransition) {
        return new Promise<{ ok: boolean; localOnly?: boolean; error?: string }>((resolve) => {
          runWithThemeTransition(
            () => {
              applyDomAndSave();
              void ensureSave().then(resolve);
            },
            origin,
            true
          );
        });
      }
      applyDomAndSave();
      return ensureSave();
    },
    [
      activeAppearanceConfig,
      ui.appearanceConfig,
      confirmingCssPreview,
      pendingCssPreview,
      revertPendingCssPreview,
      saveUiAppearance,
      ui.authenticated,
      localAppearance,
      dark,
      selectedWorkspaceName,
      activeWorkspaceTarget,
      workspaces,
      safeThemeMode,
    ]
  );

  const handleStartCustomCssPreview = React.useCallback(
    (nextConfig: AppearanceConfig, successLabel: string, options?: { replaceAll?: boolean }): boolean => {
      if (confirmingCssPreviewRef.current || confirmingCssPreview) return false;
      const nextPreview = createNextCssPreviewState({
        id: ++cssPreviewSeqRef.current,
        current: pendingCssPreview,
        confirming: false,
        safeThemeMode,
        nextConfig,
        successLabel,
        replaceAll: options?.replaceAll,
      });
      if (!nextPreview) return false;
      setSafeThemeMode(false);
      setPendingCssPreview(nextPreview);
      return true;
    },
    [safeThemeMode, pendingCssPreview, confirmingCssPreview]
  );

  const handleConfirmCustomCssPreview = React.useCallback(async () => {
    if (!pendingCssPreview || confirmingCssPreviewRef.current || confirmingCssPreview) return;
    confirmingCssPreviewRef.current = true;
    setConfirmingCssPreview(true);
    try {
      const target = pendingCssPreview;
      const saveInput = buildCssPreviewConfirmSaveInput(target);
      // Defer formal state/localStorage commit until PUT succeeds so a 5xx/network failure truly rolls back
      const res = await saveUiAppearance(saveInput, { optimistic: false });
      if (!res.ok) {
        revertPendingCssPreview(target, res.error || '保存自定义 CSS 失败，已自动回滚');
        return;
      }
      setPendingCssPreview((curr) => (curr && curr.id === target.id ? null : curr));
      if (target.restoreSafeMode) {
        handleExitSafeThemeMode();
      }
    } finally {
      confirmingCssPreviewRef.current = false;
      setConfirmingCssPreview(false);
    }
  }, [pendingCssPreview, confirmingCssPreview, saveUiAppearance, revertPendingCssPreview, handleExitSafeThemeMode]);

  const handleRevertCustomCssPreview = React.useCallback(() => {
    if (confirmingCssPreviewRef.current || confirmingCssPreview) return;
    revertPendingCssPreview(pendingCssPreview);
  }, [pendingCssPreview, confirmingCssPreview, revertPendingCssPreview]);

  const handleQuickChangeColorMode = React.useCallback(
    (mode: ColorModePreference, origin?: { x: number; y: number }) => {
      handleUpdateLocalAppearance({ colorMode: mode }, origin);
    },
    [handleUpdateLocalAppearance]
  );

  const handleQuickChangePreset = React.useCallback(
    (preset: ThemePresetId, origin?: { x: number; y: number }) => {
      void handleSaveAppearanceConfig((base) => ({ ...base, preset }), origin);
    },
    [handleSaveAppearanceConfig]
  );

  const handleQuickChangeAccent = React.useCallback(
    (accent: ThemeAccentId, origin?: { x: number; y: number }) => {
      void handleSaveAppearanceConfig((base) => ({ ...base, accent }), origin);
    },
    [handleSaveAppearanceConfig]
  );

  const handleDisableCustomCssFromSafeMode = React.useCallback(async () => {
    const res = await saveUiAppearance(
      (base) => ({ ...base, customCssEnabled: false, customTokens: {} }),
      { optimistic: false }
    );
    if (!res.ok) {
      showUiError(res.error || '停用自定义样式失败，请重试');
      return;
    }
    handleExitSafeThemeMode();
  }, [saveUiAppearance, showUiError, handleExitSafeThemeMode]);

  const activeSessionTitle = ui.authenticated ? ui.activeSession?.title?.trim() || '' : '';
  useEffect(() => {
    document.title = activeSessionTitle ? `${activeSessionTitle} - AGY WebUI` : 'AGY WebUI';
  }, [activeSessionTitle]);

  const [quotaNowMs, setQuotaNowMs] = useState<number>(() => Date.now());
  const fetchedUsageMs = ui.usage?.fetchedAt ? Date.parse(ui.usage.fetchedAt) : NaN;
  const effectiveQuotaNowMs = Math.max(
    quotaNowMs,
    ui.usageUpdatedAtMs,
    Number.isFinite(fetchedUsageMs) ? fetchedUsageMs : 0
  );
  const displayUsageState = useMemo(
    () => resolveDisplayUsage(ui.usage, effectiveQuotaNowMs),
    [ui.usage, effectiveQuotaNowMs]
  );

  useEffect(() => {
    if (ui.infoModalTab === 'usage') {
      setQuotaNowMs(Date.now());
    }
  }, [ui.infoModalTab]);

  useEffect(() => {
    const onVisibility = () => {
      if (document.visibilityState === 'visible') {
        setQuotaNowMs(Date.now());
      }
    };
    document.addEventListener('visibilitychange', onVisibility);
    return () => document.removeEventListener('visibilitychange', onVisibility);
  }, []);

  useEffect(() => {
    const delay = computeNextQuotaTimerDelayMs(displayUsageState.nextResetAtMs, Date.now());
    if (delay === null) return;
    const timer = window.setTimeout(() => {
      setQuotaNowMs(Date.now());
    }, delay);
    return () => window.clearTimeout(timer);
  }, [displayUsageState.nextResetAtMs, effectiveQuotaNowMs]);

  useEffect(() => {
    if (!ui.authenticated) {
      setSnippetsModalOpen(false);
      setAppearanceModalOpen(false);
      setRenamingSession(null);
      setRenamingSaving(false);
      setRenamingError(null);
      setDeletingSession(null);
      setDeletingBusy(false);
      setDeletingError(null);
      setSidebarOpen(false);
      setPreviewImageSync(null);
      setFilePreviewReq(null);
      setFileDrawerMounted(false);
      setGitTargetFile(null);
      fileReturnTargetRef.current = null;
      imageReturnTargetRef.current = null;
      setWorkspacePanelSync(false);
    }
  }, [ui.authenticated, setPreviewImageSync, setWorkspacePanelSync]);

  const activeSessionId = ui.activeSession?.sessionId || null;
  const parentHasCompletedTurn = useMemo(
    () => hasCompletedTurnBeforeActiveTurn(ui.activeSession),
    [ui.activeSession]
  );
  const parentHasPlanMode = useMemo(
    () => Boolean(ui.activeSession?.modes?.availableModes.some((m) => m.id === 'plan')),
    [ui.activeSession?.modes]
  );
  const activeSessionMessages = ui.activeSession?.messages;
  const loadedMessageIds = useMemo(
    () => new Set((activeSessionMessages || []).map((m) => m.id)),
    [activeSessionMessages]
  );
  useEffect(() => {
    activeLoadedMsgIdsRef.current = loadedMessageIds;
  }, [loadedMessageIds]);
  useEffect(() => {
    activeSessionIdRef.current = activeSessionId;
    jumpReqSeqRef.current += 1;
    setChatJumpTarget(null);
    setActiveJumpMessageId(null);
    setJumpingMessageId(null);
    setJumpError(null);
  }, [activeSessionId]);

  const sidebarBadgeCounts = useMemo(() => {
    let backgroundRunningCount = 0;
    let unreadCompletedCount = 0;
    let unreadFailedCount = 0;
    for (const sid of Object.keys(ui.runningSessionIds)) {
      if (sid !== activeSessionId) backgroundRunningCount += 1;
    }
    for (const [sid, status] of Object.entries(ui.unreadBySession)) {
      if (sid === activeSessionId || ui.runningSessionIds[sid]) continue;
      if (status === 'failed') unreadFailedCount += 1;
      else unreadCompletedCount += 1;
    }
    return { backgroundRunningCount, unreadCompletedCount, unreadFailedCount };
  }, [ui.runningSessionIds, ui.unreadBySession, activeSessionId]);

  const activeRecentUserPrompts = ui.activeSession?.recentUserPrompts;
  const activeHasNewerMessages = Boolean(ui.activeSession?.hasNewerMessages);
  const activeUserHistory = useMemo(
    () =>
      mergeSessionUserHistory(activeRecentUserPrompts, activeSessionMessages, {
        hasNewerMessages: activeHasNewerMessages,
      }),
    [activeRecentUserPrompts, activeSessionMessages, activeHasNewerMessages]
  );

  const selectUiWorkspace = ui.selectWorkspace;
  const openUiSession = ui.openSession;
  const startDraftUiSession = ui.startDraftSession;
  const activeSessionCwd = ui.activeSession?.cwd || '';
  const wsTransitionCtxRef = useRef({
    selectedWorkspace: ui.selectedWorkspace,
    authenticated: ui.authenticated,
    workspaces,
    sessions: ui.sessions,
    activeAppearanceConfig,
    sidebarOpen,
    localAppearance,
    dark,
    safeThemeMode,
    pendingCssPreview,
  });
  useEffect(() => {
    wsTransitionCtxRef.current = {
      selectedWorkspace: ui.selectedWorkspace,
      authenticated: ui.authenticated,
      workspaces,
      sessions: ui.sessions,
      activeAppearanceConfig,
      sidebarOpen,
      localAppearance,
      dark,
      safeThemeMode,
      pendingCssPreview,
    };
  }, [
    ui.selectedWorkspace,
    ui.authenticated,
    workspaces,
    ui.sessions,
    activeAppearanceConfig,
    sidebarOpen,
    localAppearance,
    dark,
    safeThemeMode,
    pendingCssPreview,
  ]);

  const runWorkspaceVisualTransition = React.useCallback(
    (
      nextPath: string,
      commitState: () => boolean | void,
      options?: { origin?: { x: number; y: number }; direction?: WorkspaceTransitionDirection }
    ) => {
      const origin = options?.origin;
      const ctx = wsTransitionCtxRef.current;
      const prevIdx = ctx.workspaces.findIndex(
        (w) =>
          isSameWorkspacePath(w.path, ctx.selectedWorkspace) ||
          isSameWorkspacePath(w.normalizedPath, ctx.selectedWorkspace)
      );
      const nextIdx = ctx.workspaces.findIndex(
        (w) => isSameWorkspacePath(w.path, nextPath) || isSameWorkspacePath(w.normalizedPath, nextPath)
      );
      const direction: WorkspaceTransitionDirection =
        options?.direction ?? (prevIdx >= 0 && nextIdx >= 0 && nextIdx < prevIdx ? 'backward' : 'forward');
      const nextWsInfo = nextIdx >= 0 ? ctx.workspaces[nextIdx] : null;
      const nextWsName = nextWsInfo?.name || nextPath;
      const nextTarget: WorkspaceAccentTarget = nextWsInfo
        ? { id: nextWsInfo.id, name: nextWsInfo.name, path: nextWsInfo.path }
        : { name: nextPath, path: nextPath };
      const nextAccent = resolveEffectiveAccent(ctx.activeAppearanceConfig, nextTarget, ctx.workspaces);
      const nextAccentMeta = THEME_ACCENTS.find((a) => a.id === nextAccent) ?? THEME_ACCENTS[0];
      const style = ctx.localAppearance.workspaceTransitionStyle;
      const durationMs = ctx.localAppearance.workspaceTransitionDurationMs;
      const isMobileOverlayOpen =
        ctx.sidebarOpen && typeof window !== 'undefined' && window.innerWidth < 1024;
      const overlayBlocking = isMobileOverlayOpen || hasActiveChatOverlay();
      const prefersReduced =
        typeof window !== 'undefined' &&
        Boolean(window.matchMedia?.('(prefers-reduced-motion: reduce)').matches);

      const vtEnabled = style !== 'none' && !overlayBlocking;
      const willUseVt =
        vtEnabled &&
        !prefersReduced &&
        typeof document !== 'undefined' &&
        typeof (document as Document & { startViewTransition?: unknown }).startViewTransition === 'function';

      let activeFxId: number | null = null;
      const clearOverlayFx = () => {
        if (activeFxId === null) return;
        const targetId = activeFxId;
        activeFxId = null;
        if (wsFxTimerRef.current !== null) {
          window.clearTimeout(wsFxTimerRef.current);
          wsFxTimerRef.current = null;
        }
        setWsCurtainFx((curr) => (curr?.id === targetId ? null : curr));
        setWsRippleFx((curr) => (curr?.id === targetId ? null : curr));
      };
      const stageOverlayFx = () => {
        const liveMobileOverlayOpen =
          wsTransitionCtxRef.current.sidebarOpen &&
          typeof window !== 'undefined' &&
          window.innerWidth < 1024;
        if (
          prefersReduced ||
          style === 'none' ||
          overlayBlocking ||
          liveMobileOverlayOpen ||
          hasActiveChatOverlay()
        ) {
          return;
        }
        if (wsFxTimerRef.current !== null) {
          window.clearTimeout(wsFxTimerRef.current);
          wsFxTimerRef.current = null;
        }
        const fxId = ++wsFxSeqRef.current;
        activeFxId = fxId;
        if (style === 'curtain') {
          setWsRippleFx(null);
          setWsCurtainFx({ id: fxId, color: nextAccentMeta.swatch, durationMs, vtCaptured: willUseVt });
          wsFxTimerRef.current = window.setTimeout(clearOverlayFx, durationMs + 110);
        } else if (style === 'ripple' && typeof window !== 'undefined') {
          const rx = origin?.x ?? window.innerWidth / 2;
          const ry = origin?.y ?? window.innerHeight / 2;
          const radius = Math.hypot(
            Math.max(rx, window.innerWidth - rx),
            Math.max(ry, window.innerHeight - ry)
          );
          setWsCurtainFx(null);
          setWsRippleFx({
            id: fxId,
            x: rx,
            y: ry,
            diameter: Math.ceil(radius * 2),
            color: nextAccentMeta.swatch,
            durationMs,
            vtCaptured: willUseVt,
          });
          wsFxTimerRef.current = window.setTimeout(clearOverlayFx, durationMs + 110);
        } else {
          activeFxId = null;
          setWsCurtainFx(null);
          setWsRippleFx(null);
        }
      };

      runWithWorkspaceTransition(
        () => {
          let committed = true;
          flushSync(() => {
            if (commitState() === false) {
              committed = false;
              return;
            }
            setDraftEnteredViaVt(willUseVt);
            stageOverlayFx();
          });
          if (!committed) return false;
          applyAppearanceToDocument({
            config: ctx.activeAppearanceConfig,
            local: ctx.localAppearance,
            isDark: ctx.dark,
            activeWorkspaceName: ctx.authenticated ? nextWsName : '',
            activeWorkspace: ctx.authenticated ? nextTarget : null,
            workspaces: ctx.authenticated ? ctx.workspaces : null,
            safeMode: ctx.safeThemeMode,
            previewCustomCss:
              ctx.pendingCssPreview && ctx.pendingCssPreview.config.customCssEnabled
                ? ctx.pendingCssPreview.config.customCss
                : undefined,
          });
          return true;
        },
        {
          style,
          durationMs,
          direction,
          origin,
          enabled: vtEnabled,
          onFinished: clearOverlayFx,
        }
      );
    },
    []
  );

  const handleSelectWorkspace = React.useCallback(
    (nextPath: string, origin?: { x: number; y: number }) => {
      if (!nextPath) return;
      const wsChanged = !ui.selectedWorkspace || !isSameWorkspacePath(nextPath, ui.selectedWorkspace);
      const activeDiffers = Boolean(activeSessionCwd && !isSameWorkspacePath(activeSessionCwd, nextPath));
      if (!wsChanged && !activeDiffers) {
        selectUiWorkspace(nextPath);
        return;
      }
      runWorkspaceVisualTransition(nextPath, () => selectUiWorkspace(nextPath), { origin });
    },
    [ui.selectedWorkspace, activeSessionCwd, selectUiWorkspace, runWorkspaceVisualTransition]
  );

  const handleOpenSession = React.useCallback(
    (sessionId: string, cwd?: string, origin?: { x: number; y: number }) => {
      void openUiSession(sessionId, cwd, false, {
        wrapWorkspaceCommit: (targetCwd, commit) => {
          runWorkspaceVisualTransition(targetCwd, commit, { origin });
        },
        wrapSessionCommit: (commit) => {
          const ctx = wsTransitionCtxRef.current;
          const prevSid = activeSessionIdRef.current;
          const prevIdx = prevSid ? ctx.sessions.findIndex((s) => s.sessionId === prevSid) : -1;
          const nextIdx = ctx.sessions.findIndex((s) => s.sessionId === sessionId);
          const direction: WorkspaceTransitionDirection =
            prevIdx >= 0 && nextIdx >= 0 && nextIdx < prevIdx ? 'backward' : 'forward';
          runWorkspaceVisualTransition(cwd || ctx.selectedWorkspace, commit, { origin, direction });
        },
      });
    },
    [openUiSession, runWorkspaceVisualTransition]
  );

  const handleCreateSession = React.useCallback(
    (origin?: { x: number; y: number }) => {
      if (activeSessionIdRef.current) {
        runWorkspaceVisualTransition(
          wsTransitionCtxRef.current.selectedWorkspace,
          () => startDraftUiSession(),
          { origin, direction: 'backward' }
        );
      } else {
        startDraftUiSession();
      }
      window.setTimeout(() => composerInputRef.current?.focus(), 180);
    },
    [runWorkspaceVisualTransition, startDraftUiSession]
  );

  const forkActiveUiSession = ui.forkActiveSession;
  const promoteSideChatUi = ui.promoteSideChatToMain;

  const handleForkSessionDetailed = React.useCallback(
    async (opts?: {
      messageId?: string;
      initialPrompt?: string;
    }): Promise<{
      ok: boolean;
      sessionId?: string;
      switchedToFork?: boolean;
      followUpSent?: boolean;
      followUpStatus?: 'none' | 'sent' | 'failed' | 'not_sent';
    }> => {
      const res = await forkActiveUiSession({
        messageId: opts?.messageId,
        initialPrompt: opts?.initialPrompt,
        wrapSessionCommit: (commit) => {
          const ctx = wsTransitionCtxRef.current;
          runWorkspaceVisualTransition(activeCwdRef.current || ctx.selectedWorkspace, commit, {
            direction: 'forward',
          });
        },
      });
      return {
        ok: res.ok,
        sessionId: res.sessionId,
        switchedToFork: res.switchedToFork,
        followUpSent: res.followUpSent,
        followUpStatus: res.followUpStatus,
      };
    },
    [forkActiveUiSession, runWorkspaceVisualTransition]
  );

  const handleForkSession = React.useCallback(
    async (opts?: { messageId?: string; initialPrompt?: string }): Promise<boolean> => {
      const res = await handleForkSessionDetailed(opts);
      return res.ok;
    },
    [handleForkSessionDetailed]
  );

  const handleForkFromMessage = React.useCallback(
    (acpMessageId: string) => handleForkSession({ messageId: acpMessageId }),
    [handleForkSession]
  );

  const forkSessionByIdUi = ui.forkSessionById;
  const updateSessionMetaUi = ui.updateSessionMeta;
  const deleteSessionUi = ui.deleteSession;

  const handleTogglePinSession = React.useCallback(
    (session: SessionSummary) => {
      const nextPinned = !session.pinned;
      void updateSessionMetaUi(session.sessionId, { pinned: nextPinned }).then((res) => {
        if (res.ok) {
          showLocalNotice(nextPinned ? `已置顶会话「${res.data?.title || session.title}」` : '已取消置顶');
        }
      });
    },
    [updateSessionMetaUi, showLocalNotice]
  );

  const handleRequestRenameSession = React.useCallback(
    (session: SessionSummary, returnFocusEl?: HTMLElement | null) => {
      renameModalSeqRef.current += 1;
      renameReturnFocusRef.current =
        returnFocusEl ?? (document.activeElement instanceof HTMLElement ? document.activeElement : null);
      renamingSessionRef.current = session;
      setRenamingSaving(false);
      setRenamingError(null);
      setRenamingSession(session);
    },
    []
  );

  const handleCloseRenameModal = React.useCallback(() => {
    if (renamingSaving) return;
    renameModalSeqRef.current += 1;
    renamingSessionRef.current = null;
    setRenamingSession(null);
    setRenamingError(null);
  }, [renamingSaving]);

  const handleSubmitRenameSession = React.useCallback(
    async (nextTitle: string | null) => {
      const target = renamingSessionRef.current;
      if (!target) return;
      const reqSeq = renameModalSeqRef.current;
      setRenamingSaving(true);
      setRenamingError(null);
      try {
        const res = await updateSessionMetaUi(target.sessionId, { title: nextTitle });
        if (renameModalSeqRef.current !== reqSeq || renamingSessionRef.current?.sessionId !== target.sessionId) {
          return;
        }
        if (!res.ok) {
          setRenamingError(res.error || '保存会话名称失败');
          return;
        }
        renameModalSeqRef.current += 1;
        renamingSessionRef.current = null;
        setRenamingSession(null);
        setRenamingError(null);
        setRenamingSaving(false);
        showLocalNotice(nextTitle ? `已重命名为「${res.data?.title || nextTitle}」` : '已恢复原 CLI 标题');
      } finally {
        if (renameModalSeqRef.current === reqSeq) {
          setRenamingSaving(false);
        }
      }
    },
    [updateSessionMetaUi, showLocalNotice]
  );

  const handleForkSidebarSession = React.useCallback(
    (session: SessionSummary, origin?: { x: number; y: number }) => {
      const isRunning = Boolean(ui.runningSessionIds[session.sessionId] ?? session.isRunning);
      void forkSessionByIdUi(session.sessionId, session.cwd, {
        isRunning,
        wrapSessionCommit: (commit) => {
          runWorkspaceVisualTransition(session.cwd || wsTransitionCtxRef.current.selectedWorkspace, commit, {
            origin,
            direction: 'forward',
          });
        },
      });
    },
    [forkSessionByIdUi, runWorkspaceVisualTransition, ui.runningSessionIds]
  );

  const handleCopySessionId = React.useCallback(
    (session: SessionSummary) => {
      void copyText(session.sessionId).then((ok) => {
        if (ok) {
          showLocalNotice(`已复制 Session ID：${session.sessionId}`);
        } else {
          showUiError('复制 Session ID 失败，请手动选择复制');
        }
      });
    },
    [showLocalNotice, showUiError]
  );

  const handleToggleArchiveSession = React.useCallback(
    (session: SessionSummary) => {
      const nextArchived = !session.archived;
      void updateSessionMetaUi(session.sessionId, { archived: nextArchived }).then((res) => {
        if (res.ok) {
          showLocalNotice(nextArchived ? `已归档会话「${session.title}」` : `已取消归档「${session.title}」`);
        }
      });
    },
    [updateSessionMetaUi, showLocalNotice]
  );

  const handleRequestDeleteSession = React.useCallback(
    (session: SessionSummary, returnFocusEl?: HTMLElement | null) => {
      deleteModalSeqRef.current += 1;
      activeDeleteReqRef.current = null;
      deleteReturnFocusRef.current =
        returnFocusEl ?? (document.activeElement instanceof HTMLElement ? document.activeElement : null);
      deletingSessionRef.current = session;
      setDeletingBusy(false);
      setDeletingError(null);
      setDeletingSession(session);
    },
    []
  );

  const handleCloseDeleteModal = React.useCallback(() => {
    if (deletingBusy) return;
    deleteModalSeqRef.current += 1;
    activeDeleteReqRef.current = null;
    deletingSessionRef.current = null;
    setDeletingSession(null);
    setDeletingError(null);
  }, [deletingBusy]);

  const handleConfirmDeleteSession = React.useCallback(
    async (confirmSessionId: string) => {
      const target = deletingSessionRef.current;
      if (!target) return;
      const reqSeq = deleteModalSeqRef.current;
      activeDeleteReqRef.current = { seq: reqSeq, sessionId: target.sessionId };
      setDeletingBusy(true);
      setDeletingError(null);
      try {
        const res = await deleteSessionUi(target.sessionId, confirmSessionId);
        // Ignore stale HTTP completion if WS `session_deleted` already closed this modal or user opened another modal (P2-01)
        if (deleteModalSeqRef.current !== reqSeq || deletingSessionRef.current?.sessionId !== target.sessionId) {
          return;
        }
        if (!res.ok) {
          setDeletingError(res.error || '删除会话失败');
          return;
        }
        deleteModalSeqRef.current += 1;
        activeDeleteReqRef.current = null;
        deletingSessionRef.current = null;
        setDeletingSession(null);
        setDeletingError(null);
        setDeletingBusy(false);
        showLocalNotice(`已永久删除会话「${target.title}」`);
      } finally {
        if (activeDeleteReqRef.current?.seq === reqSeq) {
          activeDeleteReqRef.current = null;
        }
        if (deleteModalSeqRef.current === reqSeq) {
          setDeletingBusy(false);
        }
      }
    },
    [deleteSessionUi, showLocalNotice]
  );

  const lastDeletedSession = ui.lastDeletedSession;
  useEffect(() => {
    if (!lastDeletedSession || lastDeletedSession.seq === lastHandledDeletedEventSeqRef.current) return;
    lastHandledDeletedEventSeqRef.current = lastDeletedSession.seq;
    const deletedId = lastDeletedSession.sessionId;

    const currentRename = renamingSessionRef.current;
    if (currentRename && currentRename.sessionId === deletedId) {
      renameModalSeqRef.current += 1;
      renamingSessionRef.current = null;
      setRenamingSaving(false);
      setRenamingError(null);
      setRenamingSession(null);
      showLocalNotice('该会话已被删除，已关闭重命名窗口');
    }

    const currentDelete = deletingSessionRef.current;
    if (currentDelete && currentDelete.sessionId === deletedId) {
      const isOwnInFlightDelete = activeDeleteReqRef.current?.sessionId === deletedId;
      deleteModalSeqRef.current += 1;
      activeDeleteReqRef.current = null;
      deletingSessionRef.current = null;
      setDeletingBusy(false);
      setDeletingError(null);
      setDeletingSession(null);
      showLocalNotice(
        isOwnInFlightDelete
          ? `已永久删除会话「${currentDelete.title}」`
          : '该会话已被其他终端删除，已关闭删除确认窗口'
      );
    }
  }, [lastDeletedSession, showLocalNotice]);

  const draftRecentSessions = useMemo(
    () => sortSidebarSessions(ui.sessions.filter((s) => !s.archived)),
    [ui.sessions]
  );

  const wideChatReservePx = localAppearance.contentWidth === 'wide' ? 1612 : 1260;
  const desktopPanelLayout = useMemo(
    () =>
      isMobileViewport
        ? {
            sidebarWidth: 0,
            workspacePanelWidth: 0,
            workspacePanelCustomWidth: null,
            sidebarCompressed: false,
            workspacePanelCompressed: false,
            chatWidth: desktopViewportWidth,
          }
        : resolveDesktopPanelLayout({
            viewportWidth: desktopViewportWidth,
            sidebarCollapsed: desktopSidebarCollapsed,
            sidebarPreferredWidth: desktopSidebarWidth,
            workspacePanelOpen,
            workspacePanelWide,
            workspacePanelCustomWidth,
            wideChatReservePx,
            prioritySide: panelPrioritySide,
            sidebarTransientCap: panelTransientCaps.left ?? null,
            workspacePanelTransientCap: panelTransientCaps.right ?? null,
          }),
    [
      isMobileViewport,
      desktopViewportWidth,
      desktopSidebarCollapsed,
      desktopSidebarWidth,
      workspacePanelOpen,
      workspacePanelWide,
      workspacePanelCustomWidth,
      wideChatReservePx,
      panelPrioritySide,
      panelTransientCaps,
    ]
  );

  useEffect(() => {
    desktopPanelLayoutRef.current = {
      sidebarWidth: desktopPanelLayout.sidebarWidth,
      workspacePanelWidth: desktopPanelLayout.workspacePanelWidth,
      sidebarCompressed: desktopPanelLayout.sidebarCompressed,
      workspacePanelCompressed: desktopPanelLayout.workspacePanelCompressed,
    };
  }, [desktopPanelLayout]);

  const handleForkFromComposer = React.useCallback(
    (initialPrompt?: string) => handleForkSessionDetailed({ initialPrompt }),
    [handleForkSessionDetailed]
  );

  const handlePromoteSideChat = React.useCallback(() => {
    void promoteSideChatUi({
      wrapSessionCommit: (commit) => {
        const ctx = wsTransitionCtxRef.current;
        runWorkspaceVisualTransition(activeCwdRef.current || ctx.selectedWorkspace, commit, {
          direction: 'forward',
        });
      },
      onPromoted: () => {
        if (typeof window !== 'undefined' && window.innerWidth < 1024) {
          setWorkspacePanelSync(false);
        }
      },
    });
  }, [promoteSideChatUi, runWorkspaceVisualTransition, setWorkspacePanelSync]);

  if (!ui.authChecked) {
    return (
      <div className="flex h-full w-full items-center justify-center bg-slate-50 text-slate-400 dark:bg-slate-950">
        <Loader2 className="h-6 w-6 animate-spin text-indigo-500" />
      </div>
    );
  }

  if (!ui.authenticated) {
    return (
      <LoginScreen
        onLogin={ui.login}
        dark={dark}
        onToggleDark={() => handleUpdateLocalAppearance({ colorMode: dark ? 'light' : 'dark' })}
        notice={ui.toastError}
        onDismissNotice={ui.dismissError}
      />
    );
  }

  const handleOpenResume = () => {
    setSidebarOpen(true);
    if (desktopSidebarCollapsed) {
      handleToggleDesktopSidebarCollapsed(false);
    }
    window.setTimeout(() => {
      searchInputRef.current?.focus();
    }, 100);
  };

  const handleFocusComposer = () => {
    composerInputRef.current?.focus();
  };

  const effectiveConfigOptions =
    ui.activeSession && ui.activeSession.configOptions.length > 0
      ? ui.activeSession.configOptions
      : ui.draftConfigOptions;
  const effectiveModes = ui.activeSession?.modes || ui.draftModes;
  const effectiveCommands =
    ui.activeSession && ui.activeSession.availableCommands.length > 0
      ? ui.activeSession.availableCommands
      : ui.draftCommands;

  const handleLocalSlashAction = (action: LocalExtraSlashAction) => {
    if (action.kind === 'new') {
      handleCreateSession();
      return;
    }
    if (action.kind === 'theme') {
      setAppearanceModalOpen(true);
      void ui.refreshAppearance();
      return;
    }
    if (action.kind === 'context') {
      const usage = ui.activeSession?.usage;
      if (usage && usage.size > 0) {
        setOpenContextPopoverSeq((n) => n + 1);
      } else {
        showLocalNotice('当前会话暂无上下文用量数据（发送首条消息后即可查看）');
      }
      return;
    }
    if (action.kind === 'add_dir') {
      if (!ui.status?.capabilities?.additionalDirectories) {
        showLocalNotice('当前本机 agy CLI 版本暂不支持多目录工作区（additionalDirectories）');
        return;
      }
      if (ui.activeSession && !ui.status?.capabilities?.resume) {
        showLocalNotice('当前本机 agy CLI 版本暂不支持在已有会话中热调整附加目录（请在新建会话时配置）');
        return;
      }
      if (workspaces.filter((w) => w.exists).length <= 1) {
        showLocalNotice('当前仅配置了 1 个受信任工作空间，请先在 settings.json 的 trustedWorkspaces 或 EXTRA_WORKSPACES 中添加更多目录');
        return;
      }
      setOpenInfoPopoverSeq((n) => n + 1);
      return;
    }
    if (action.kind === 'copy') {
      const msgs = ui.activeSession?.messages || [];
      let latestText = '';
      for (let i = msgs.length - 1; i >= 0; i -= 1) {
        const m = msgs[i];
        if (m.role !== 'assistant') continue;
        const joined = m.blocks
          .filter(
            (b): b is Extract<(typeof m.blocks)[number], { kind: 'text' }> =>
              b.kind === 'text' && Boolean(b.text.trim())
          )
          .map((b) => b.text)
          .join('\n\n')
          .trim();
        if (joined) {
          latestText = joined;
          break;
        }
      }
      if (!latestText) {
        showLocalNotice('当前会话暂无可复制的助手回复');
        return;
      }
      void copyText(latestText).then((ok) => {
        showLocalNotice(ok ? '已复制本会话最后一条助手回复' : '复制失败，请检查浏览器剪贴板权限');
      });
      return;
    }
    if (action.kind === 'plan_mode') {
      const target = resolvePlanToggleTarget(effectiveModes);
      if (target.kind === 'unsupported') {
        showLocalNotice('当前会话不支持 Plan 模式');
        return;
      }
      if (target.kind === 'already_only_plan') {
        showLocalNotice('当前已处于 Plan 模式');
        return;
      }
      if (ui.setMode(target.modeId)) {
        showLocalNotice(
          target.enteringPlan
            ? '已切换至 Plan（只读规划）模式'
            : `已退出 Plan 模式，切换至 ${target.modeName}`
        );
      } else {
        dismissLocalNotice();
      }
      return;
    }
    if (action.kind === 'config_select') {
      const label = action.configKey === 'model' ? '模型' : '思考强度';
      const cmdName = action.configKey === 'model' ? 'model' : 'effort';
      const opt = effectiveConfigOptions.find(
        (o) => o.id === action.configKey || o.category === action.configKey
      );
      if (!opt || opt.options.length === 0) {
        showLocalNotice(`当前会话暂未加载可用${label}选项`);
        return;
      }
      if (!action.value) {
        const currentLabel = opt.options.find((c) => c.value === opt.currentValue)?.name || opt.currentValue;
        const choices = opt.options.map((c) => c.value).join(' / ');
        showLocalNotice(
          `当前${label}：${currentLabel}（可在底部切换，或输入 /${cmdName} <值>；可选：${choices}）`,
          8000
        );
        return;
      }
      const needle = action.value.trim().toLowerCase();
      const exact = opt.options.find(
        (c) => c.value.toLowerCase() === needle || c.name.toLowerCase() === needle
      );
      const partialMatches = exact
        ? [exact]
        : opt.options.filter(
            (c) => c.value.toLowerCase().includes(needle) || c.name.toLowerCase().includes(needle)
          );
      if (partialMatches.length === 1) {
        const chosen = partialMatches[0];
        if (ui.setConfigOption(opt.id, chosen.value)) {
          showLocalNotice(`已将${label}切换为 ${chosen.name}`);
        } else {
          dismissLocalNotice();
        }
      } else if (partialMatches.length > 1) {
        showLocalNotice(
          `匹配到多个${label}选项，请输入更精确名称：${partialMatches.map((c) => c.value).join(' / ')}`,
          8000
        );
      } else {
        showLocalNotice(
          `未匹配到${label}「${action.value}」，可选：${opt.options.map((c) => c.value).join(' / ')}`,
          8000
        );
      }
    }
  };

  return (
    <div className="agy-app-shell flex h-full w-full overflow-hidden bg-slate-50 text-slate-900 dark:bg-slate-950 dark:text-slate-100">
      <Sidebar
        open={sidebarOpen}
        onClose={() => setSidebarOpen(false)}
        desktopCollapsed={desktopSidebarCollapsed}
        desktopWidth={desktopPanelLayout.sidebarWidth || desktopSidebarWidth}
        rightOccupiedWidth={desktopPanelLayout.workspacePanelWidth}
        onChangeDesktopWidth={handleChangeDesktopSidebarWidth}
        onResetDesktopWidth={handleResetDesktopSidebarWidth}
        onToggleDesktopCollapsed={handleToggleDesktopSidebarCollapsed}
        webuiVersion={ui.status?.webuiVersion}
        agyVersion={ui.status?.agyVersion}
        workspaces={workspaces}
        selectedWorkspace={ui.selectedWorkspace}
        workspaceAccents={activeAppearanceConfig.workspaceAccents}
        onSelectWorkspace={handleSelectWorkspace}
        showAllWorkspacesSessions={ui.showAllWorkspacesSessions}
        onToggleShowAll={ui.setShowAllWorkspacesSessions}
        sessions={ui.sessions}
        sessionsLoading={ui.sessionsLoading}
        runningSessionIds={ui.runningSessionIds}
        unreadBySession={ui.unreadBySession}
        sideChatBadgeIds={ui.sideChatBadgeIds}
        activeSessionId={activeSessionId}
        pendingSessionId={ui.pendingSessionId}
        forkingSession={ui.forkingSession}
        onRefreshSessions={() => void ui.refreshSessions(ui.selectedWorkspace, ui.showAllWorkspacesSessions, true)}
        onCreateSession={handleCreateSession}
        onOpenSession={handleOpenSession}
        onTogglePinSession={handleTogglePinSession}
        onRequestRenameSession={handleRequestRenameSession}
        onForkSidebarSession={handleForkSidebarSession}
        onCopySessionId={handleCopySessionId}
        onToggleArchiveSession={handleToggleArchiveSession}
        onRequestDeleteSession={handleRequestDeleteSession}
        usage={displayUsageState.usage}
        usageLoading={ui.usageLoading}
        onRefreshUsage={() => void ui.refreshUsage(true)}
        onOpenInfoModal={ui.setInfoModalTab}
        searchInputRef={searchInputRef}
      />

      <main className="relative flex min-w-0 flex-1 flex-col overflow-hidden">
        <TopBar
          status={ui.status}
          usage={displayUsageState.usage}
          usageLoading={ui.usageLoading}
          sessionLoading={ui.sessionLoading}
          sessionRunning={Boolean(ui.activeSession?.isRunning)}
          forkingSession={ui.forkingSession}
          contextUsage={ui.activeSession?.usage || null}
          gitStatus={ui.gitStatus}
          selectedWorkspaceName={selectedWorkspaceName}
          selectedWorkspacePath={activeCwd}
          workspaces={workspaces}
          additionalDirectories={effectiveAdditionalDirs}
          canManageAdditionalDirectories={canManageAdditionalDirectories}
          updatingDirectories={ui.updatingDirectories}
          openInfoPopoverSeq={openInfoPopoverSeq}
          sessionId={ui.activeSession?.sessionId || null}
          sessionTitle={ui.activeSession?.title || ''}
          wsConnected={ui.wsConnected}
          dark={dark}
          colorMode={localAppearance.colorMode}
          themePreset={activeAppearanceConfig.preset}
          themeAccent={effectiveThemeAccent}
          soundVolume={ui.soundVolume}
          desktopNotificationsEnabled={ui.desktopNotificationsEnabled}
          pendingPermissionCount={ui.globalPermissions.length + ui.globalElicitations.length}
          backgroundRunningCount={sidebarBadgeCounts.backgroundRunningCount}
          unreadCompletedCount={sidebarBadgeCounts.unreadCompletedCount}
          unreadFailedCount={sidebarBadgeCounts.unreadFailedCount}
          workspacePanelOpen={workspacePanelOpen}
          workspacePanelTab={workspacePanelTab}
          openContextPopoverSeq={openContextPopoverSeq}
          onToggleSidebar={() => setSidebarOpen((v) => !v)}
          onChangeColorMode={handleQuickChangeColorMode}
          onChangeThemePreset={handleQuickChangePreset}
          onChangeThemeAccent={handleQuickChangeAccent}
          onOpenAppearanceModal={() => {
            setAppearanceModalOpen(true);
            void ui.refreshAppearance();
          }}
          onChangeSoundVolume={ui.setSoundVolume}
          onChangeDesktopNotificationsEnabled={ui.setDesktopNotificationsEnabled}
          onOpenGitDrawer={() => openGitDrawer()}
          onToggleWorkspacePanel={toggleWorkspacePanel}
          onOpenInfoModal={ui.setInfoModalTab}
          onRefreshUsage={() => void ui.refreshUsage(true)}
          onSyncSession={() => void ui.syncActiveSession()}
          onForkSession={() => handleForkSession()}
          onUpdateAdditionalDirectories={ui.updateSessionDirectories}
          onLogout={(scope, signal) => ui.logout(scope, signal)}
        />

        {safeThemeMode && (
          <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-amber-500/35 bg-amber-500/15 px-3 py-1.5 text-xs text-amber-900 dark:text-amber-200">
            <span className="flex items-center gap-1.5">
              <ShieldAlert className="h-3.5 w-3.5 shrink-0 text-amber-600 dark:text-amber-400" />
              <span>已进入外观安全模式（跳过自定义 CSS 与 Token 覆盖）</span>
            </span>
            <div className="flex items-center gap-1.5">
              <button
                type="button"
                onClick={() => void handleDisableCustomCssFromSafeMode()}
                className="rounded-md bg-amber-600 px-2 py-0.5 text-[11px] font-medium text-white hover:bg-amber-500"
              >
                永久停用自定义样式
              </button>
              <button
                type="button"
                onClick={handleExitSafeThemeMode}
                className="rounded-md border border-amber-500/40 px-2 py-0.5 text-[11px] font-medium hover:bg-amber-500/15"
              >
                退出安全模式
              </button>
            </div>
          </div>
        )}

        {ui.toastError && (
          <div className="flex shrink-0 items-center justify-between gap-2 bg-rose-600 px-4 py-2 text-xs text-white">
            <span className="truncate">{ui.toastError}</span>
            <button
              type="button"
              onClick={ui.dismissError}
              className="rounded p-0.5 hover:bg-rose-500"
              aria-label="关闭错误提示"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </div>
        )}

        <div className="flex min-h-0 flex-1">
          <div className="relative flex min-h-0 min-w-0 flex-1 flex-col">
            {(ui.forkNotice || localNotice) && (
              <div
                className={`pointer-events-none absolute inset-x-3 z-30 flex flex-col items-center gap-2 transition-[top] duration-150 ${
                  ui.sessionLoading && !ui.sessionBlockingLoad ? 'top-14' : 'top-3.5'
                }`}
              >
                {ui.forkNotice && (
                  <div
                    key={ui.forkNotice.id}
                    role="status"
                    aria-live="polite"
                    data-fork-notice-pill="true"
                    className="agy-pop-down pointer-events-auto flex max-w-[min(34rem,100%)] items-center gap-2 rounded-full border border-slate-200/90 bg-white/90 py-1.5 pr-2 pl-3.5 text-xs font-medium text-slate-700 shadow-lg shadow-slate-900/10 backdrop-blur-md dark:border-slate-700/80 dark:bg-slate-900/90 dark:text-slate-100 dark:shadow-black/45"
                  >
                    <GitFork className="h-3.5 w-3.5 shrink-0 text-emerald-500 dark:text-emerald-400" />
                    <span className="min-w-0 truncate" title={ui.forkNotice.message}>
                      {ui.forkNotice.message}
                    </span>
                    {ui.forkNotice.targetSessionId && (
                      <button
                        type="button"
                        onClick={(e) => {
                          const targetSid = ui.forkNotice?.targetSessionId;
                          const targetCwd = ui.forkNotice?.targetCwd || activeCwd;
                          const rect = e.currentTarget.getBoundingClientRect();
                          const origin =
                            e.clientX || e.clientY
                              ? { x: e.clientX, y: e.clientY }
                              : { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
                          ui.dismissForkNotice();
                          if (targetSid) {
                            handleOpenSession(targetSid, targetCwd, origin);
                          }
                        }}
                        className="shrink-0 rounded-full bg-indigo-600 px-2.5 py-0.5 text-[11px] font-medium text-white transition hover:bg-indigo-500 active:scale-95 dark:bg-sky-500 dark:text-slate-950 dark:hover:bg-sky-400"
                      >
                        切换到该分叉
                      </button>
                    )}
                    <button
                      type="button"
                      onClick={ui.dismissForkNotice}
                      className="shrink-0 rounded-full p-0.5 text-slate-400 transition hover:bg-slate-200/70 hover:text-slate-700 dark:text-slate-500 dark:hover:bg-slate-700/70 dark:hover:text-slate-200"
                      aria-label="关闭分叉提示"
                    >
                      <X className="h-3.5 w-3.5" />
                    </button>
                  </div>
                )}

                {localNotice && !ui.forkNotice && (
                  <div
                    key={localNotice.id}
                    role="status"
                    aria-live="polite"
                    data-local-slash-notice="true"
                    className={`agy-pop-down pointer-events-auto flex max-w-[min(32rem,100%)] items-start gap-2 border border-slate-200/90 bg-white/90 py-1.5 pr-2 pl-3.5 text-xs font-medium text-slate-700 shadow-lg shadow-slate-900/10 backdrop-blur-md dark:border-slate-700/80 dark:bg-slate-900/90 dark:text-slate-100 dark:shadow-black/45 ${
                      localNotice.message.length > 48 ? 'rounded-2xl' : 'rounded-full'
                    }`}
                  >
                    <CheckCircle2 className="mt-[1px] h-3.5 w-3.5 shrink-0 text-emerald-500 dark:text-emerald-400" />
                    <span className="min-w-0 break-words leading-snug">{localNotice.message}</span>
                    <button
                      type="button"
                      onClick={dismissLocalNotice}
                      className="-my-0.5 shrink-0 rounded-full p-0.5 text-slate-400 transition hover:bg-slate-200/70 hover:text-slate-700 dark:text-slate-500 dark:hover:bg-slate-700/70 dark:hover:text-slate-200"
                      aria-label="关闭操作提示"
                    >
                      <X className="h-3.5 w-3.5" />
                    </button>
                  </div>
                )}
              </div>
            )}
            {ui.backgroundNotice && (
              <div
                role="status"
                aria-live="polite"
                className="agy-pop-down pointer-events-auto absolute top-2 right-3 left-3 z-40 flex items-center gap-2.5 rounded-2xl border border-slate-300/90 bg-white/95 px-3.5 py-2.5 text-xs shadow-xl shadow-slate-900/15 backdrop-blur dark:border-slate-700 dark:bg-slate-900/95 dark:shadow-black/50 sm:top-3 sm:right-4 sm:left-auto sm:w-96 sm:max-w-[calc(100%-2rem)]"
              >
                {ui.backgroundNotice.status === 'failed' ? (
                  <AlertCircle className="h-4 w-4 shrink-0 text-rose-500" />
                ) : (
                  <CheckCircle2 className="h-4 w-4 shrink-0 text-emerald-500" />
                )}
                <div className="min-w-0 flex-1">
                  <div className="flex min-w-0 items-center gap-1.5 font-semibold text-slate-900 dark:text-slate-100">
                    <span className="truncate">
                      {ui.backgroundNotice.status === 'failed' ? '后台会话执行出错' : '后台会话已完成'}
                    </span>
                    {ui.backgroundNotice.workspaceName && (
                      <span className="min-w-0 truncate rounded bg-slate-100 px-1.5 py-0.5 text-[10px] font-medium text-slate-500 dark:bg-slate-800 dark:text-slate-400">
                        {ui.backgroundNotice.workspaceName}
                      </span>
                    )}
                  </div>
                  <div className="mt-0.5 truncate text-[11px] text-slate-500 dark:text-slate-400">
                    {ui.backgroundNotice.title}
                  </div>
                </div>
                <button
                  type="button"
                  onClick={(e) => {
                    const target = ui.backgroundNotice;
                    const rect = e.currentTarget.getBoundingClientRect();
                    const origin =
                      e.clientX || e.clientY
                        ? { x: e.clientX, y: e.clientY }
                        : { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
                    ui.dismissBackgroundNotice();
                    if (!target) return;
                    if (ui.sideChatBinding?.sideSessionId === target.sessionId) {
                      openWorkspacePanel('sidechat');
                    } else {
                      handleOpenSession(target.sessionId, target.cwd, origin);
                    }
                  }}
                  className={`shrink-0 rounded-lg px-2.5 py-1 text-[11px] font-medium text-white transition active:scale-95 ${
                    ui.backgroundNotice.status === 'failed'
                      ? 'bg-rose-600 hover:bg-rose-500'
                      : 'bg-indigo-600 hover:bg-indigo-500'
                  }`}
                >
                  查看
                </button>
                <button
                  type="button"
                  onClick={ui.dismissBackgroundNotice}
                  className="shrink-0 rounded-lg p-1 text-slate-400 hover:bg-slate-100 hover:text-slate-700 dark:hover:bg-slate-800 dark:hover:text-slate-200"
                  aria-label="关闭后台完成提示"
                >
                  <X className="h-3.5 w-3.5" />
                </button>
              </div>
            )}
            <div className="agy-chat-stage relative flex min-h-0 flex-1 flex-col overflow-hidden">
              {wsCurtainFx && (
                <div
                  key={wsCurtainFx.id}
                  aria-hidden="true"
                  data-vt-captured={wsCurtainFx.vtCaptured ? 'true' : 'false'}
                  className="agy-ws-curtain-sweep"
                  style={
                    {
                      '--agy-ws-sweep-color': wsCurtainFx.color,
                      '--agy-ws-duration': `${wsCurtainFx.durationMs}ms`,
                    } as React.CSSProperties
                  }
                />
              )}
              <ChatArea
                session={ui.activeSession}
                sessionLoading={ui.sessionLoading}
                sessionBlockingLoad={ui.sessionBlockingLoad}
                pendingSessionId={ui.pendingSessionId}
                sessionsLoading={ui.sessionsLoading}
                loadingOlderMessages={ui.loadingOlderMessages}
                loadingNewerMessages={ui.loadingNewerMessages}
                clockOffsetMs={ui.clockOffsetMs}
                selectedWorkspaceName={selectedWorkspaceName}
                selectedWorkspacePath={activeCwd}
                workspaces={workspaces}
                additionalDirectories={effectiveAdditionalDirs}
                canManageAdditionalDirectories={canManageAdditionalDirectories}
                onUpdateAdditionalDirectories={ui.updateSessionDirectories}
                recentSessions={draftRecentSessions}
                sideChatBadgeIds={ui.sideChatBadgeIds}
                draftEnteredViaVt={draftEnteredViaVt}
                jumpTarget={chatJumpTarget}
                pinBottomSeq={ui.pinBottomSeq}
                onFocusComposer={handleFocusComposer}
                onOpenSession={handleOpenSession}
                onLoadOlderMessages={ui.loadOlderMessages}
                onLoadNewerMessages={ui.loadNewerMessages}
                onReturnToLatest={handleReturnToLatest}
                onOpenFile={openFilePreview}
                onPreviewImage={openImagePreview}
                isGitRepo={Boolean(ui.gitStatus?.isRepo)}
                onOpenGitDiff={openGitDrawer}
                forkingSession={ui.forkingSession}
                onForkFromMessage={handleForkFromMessage}
              />
            </div>

            {(() => {
              const activeVisibleSideChatId =
                workspacePanelOpen &&
                workspacePanelTab === 'sidechat' &&
                ui.sideChatSession &&
                ui.sideChatBinding?.sideSessionId === ui.sideChatSession.sessionId &&
                ui.sideChatSession.sessionId !== ui.activeSession?.sessionId
                  ? ui.sideChatSession.sessionId
                  : null;
              return (
                <>
                  <PermissionBar
                    currentSessionId={ui.activeSession?.sessionId || null}
                    allPermissions={
                      activeVisibleSideChatId
                        ? ui.globalPermissions.filter((p) => p.sessionId !== activeVisibleSideChatId)
                        : ui.globalPermissions
                    }
                    onRespond={ui.respondPermission}
                    onJumpToSession={(sid) => {
                      if (ui.sideChatBinding?.sideSessionId === sid) {
                        openWorkspacePanel('sidechat');
                      } else {
                        handleOpenSession(sid);
                      }
                    }}
                  />

                  <ElicitationBar
                    currentSessionId={ui.activeSession?.sessionId || null}
                    allElicitations={
                      activeVisibleSideChatId
                        ? ui.globalElicitations.filter((e) => e.sessionId !== activeVisibleSideChatId)
                        : ui.globalElicitations
                    }
                    onRespond={ui.respondElicitation}
                    onJumpToSession={(sid) => {
                      if (ui.sideChatBinding?.sideSessionId === sid) {
                        openWorkspacePanel('sidechat');
                      } else {
                        handleOpenSession(sid);
                      }
                    }}
                  />
                </>
              );
            })()}

            <Composer
              sessionId={ui.activeSession?.sessionId || null}
              cwd={activeCwd}
              additionalDirectories={effectiveAdditionalDirs}
              workspaces={workspaces}
              isRunning={Boolean(ui.activeSession?.isRunning)}
              disabled={false}
              submitDisabled={ui.sessionLoading}
              configOptions={effectiveConfigOptions}
              modes={effectiveModes}
              availableCommands={effectiveCommands}
              userHistory={activeUserHistory}
              promptSnippets={ui.promptSnippets}
              promptSnippetsSynced={ui.promptSnippetsSynced}
              onOpenSnippetsManager={() => {
                setSnippetsModalOpen(true);
                void ui.refreshPromptSnippets();
              }}
              onSend={ui.sendPrompt}
              onCancel={ui.cancelTurn}
              onSetConfig={ui.setConfigOption}
              onSetMode={ui.setMode}
              onOpenResume={handleOpenResume}
              onForkSession={handleForkFromComposer}
              pendingForkFollowUp={ui.pendingForkFollowUp}
              onStorePendingForkFollowUp={ui.setPendingForkFollowUp}
              onConsumePendingForkFollowUp={ui.clearPendingForkFollowUp}
              onOpenWorkspacePanel={openWorkspacePanel}
              onLocalSlashAction={handleLocalSlashAction}
              onPreviewImage={openImagePreview}
              onRevokePreviewUrl={scheduleRevokeBlobUrl}
              onOpenFile={openFilePreview}
              onError={ui.showError}
              inputRef={composerInputRef}
            />
          </div>

          <RightWorkspacePanel
            open={workspacePanelOpen}
            activeTab={workspacePanelTab}
            wide={workspacePanelWide}
            customWidth={desktopPanelLayout.workspacePanelCustomWidth}
            leftOccupiedWidth={desktopPanelLayout.sidebarWidth}
            onChangeCustomWidth={handleChangeWorkspacePanelCustomWidth}
            isMobileOverlay={isMobileViewport}
            hasTopOverlay={hasTopOverlayOverPanel}
            cwd={activeCwd}
            workspaceName={selectedWorkspaceName}
            additionalDirectories={effectiveAdditionalDirs}
            workspaces={workspaces}
            activePanelCwd={effectivePanelCwd}
            onSelectPanelCwd={(nextCwd) => {
              if (!nextCwd || isSameWorkspacePath(nextCwd, activeCwd)) {
                setPanelCwdOverride(null);
              } else {
                setPanelCwdOverride(nextCwd);
                void refreshPanelExtraGitStatus(nextCwd);
              }
            }}
            panelGitStatus={panelExtraGitStatus}
            sessionId={activeSessionId}
            sessionTitle={ui.activeSession?.title || ''}
            sessionIsRunning={Boolean(ui.activeSession?.isRunning)}
            sessionHasCompletedTurn={parentHasCompletedTurn}
            sessionHasPlanMode={parentHasPlanMode}
            totalMessages={ui.activeSession?.totalMessages ?? ui.activeSession?.messages.length ?? 0}
            loadedMessageIds={loadedMessageIds}
            activeJumpMessageId={activeJumpMessageId}
            jumpingMessageId={jumpingMessageId}
            jumpError={jumpError}
            outlineModeReq={outlineModeReq}
            fileQueryReq={fileQueryReq}
            sideChatPromptReq={sideChatPromptReq}
            sideChatSession={ui.sideChatSession}
            sideChatBinding={ui.sideChatBinding}
            sideChatLoading={ui.sideChatLoading}
            sideChatSending={ui.sideChatSending}
            sideChatError={ui.sideChatError}
            pendingPermissions={ui.globalPermissions}
            pendingElicitations={ui.globalElicitations}
            gitStatus={ui.gitStatus}
            gitTargetFile={gitTargetFile}
            onSelectTab={selectWorkspacePanelTab}
            onToggleWide={toggleWorkspacePanelWide}
            onJumpToMessage={(msgId) => void handleJumpToMessage(msgId)}
            onRefreshGitStatus={() => {
              if (isViewingExtraPanelDir && effectivePanelCwd) {
                void refreshPanelExtraGitStatus(effectivePanelCwd);
              } else if (activeCwd) {
                void ui.refreshGitStatus(activeCwd);
              }
            }}
            onOpenFile={openFilePreview}
            onPreviewImage={openImagePreview}
            onOpenGitDiff={openGitDrawer}
            onEnsureSideChatLoaded={ui.ensureSideChatLoaded}
            onSendSideChatPrompt={ui.sendSideChatPrompt}
            onCancelSideChatTurn={ui.cancelSideChatTurn}
            onResetSideChat={ui.resetSideChat}
            onPromoteSideChat={handlePromoteSideChat}
            onRespondPermission={ui.respondPermission}
            onRespondElicitation={ui.respondElicitation}
            onClose={closeWorkspacePanel}
          />
        </div>
      </main>

      {fileDrawerMounted && (
        <FileViewerDrawer
          request={filePreviewReq}
          onClose={closeFilePreview}
          onPreviewImage={openImagePreview}
        />
      )}

      {ui.infoModalTab && (
        <InfoModal
          tab={ui.infoModalTab}
          bootId={ui.status?.bootId}
          usage={displayUsageState.usage}
          usageLocalReset={displayUsageState.hasLocalReset}
          usageNowMs={effectiveQuotaNowMs}
          usageLoading={ui.usageLoading}
          onSelectTab={ui.setInfoModalTab}
          onEnsureUsage={() => void ui.refreshUsage(false)}
          onRefreshUsage={() => void ui.refreshUsage(true)}
          onRefreshStatus={ui.refreshStatus}
        />
      )}
      <PromptSnippetsModal
        open={snippetsModalOpen}
        snippets={ui.promptSnippets}
        synced={ui.promptSnippetsSynced}
        syncing={ui.promptSnippetsSyncing}
        syncError={ui.promptSnippetsSyncError}
        onSaveSnippets={ui.savePromptSnippets}
        onClose={() => setSnippetsModalOpen(false)}
      />
      <AppearanceModal
        open={appearanceModalOpen}
        config={activeAppearanceConfig}
        localPrefs={localAppearance}
        effectiveDark={dark}
        synced={ui.appearanceSynced}
        safeMode={safeThemeMode}
        cssConfirming={confirmingCssPreview}
        activeWorkspace={activeWorkspaceTarget}
        workspaces={workspaces}
        onUpdateLocalPrefs={handleUpdateLocalAppearance}
        onSaveConfig={handleSaveAppearanceConfig}
        onStartCustomCssPreview={handleStartCustomCssPreview}
        onClose={() => setAppearanceModalOpen(false)}
      />
      {pendingCssPreview &&
        createPortal(
          <div
            role="alertdialog"
            aria-label="自定义 CSS 预览确认"
            style={{
              position: 'fixed',
              top: '14px',
              left: '50%',
              transform: 'translateX(-50%)',
              zIndex: 2147483647,
              display: 'flex',
              alignItems: 'center',
              gap: '12px',
              flexWrap: 'wrap',
              maxWidth: 'calc(100vw - 24px)',
              padding: '10px 14px',
              borderRadius: '14px',
              backgroundColor: '#0f172a',
              color: '#f8fafc',
              border: '1px solid rgba(251, 191, 36, 0.7)',
              boxShadow: '0 16px 40px rgba(0, 0, 0, 0.45)',
              fontSize: '12px',
              opacity: 1,
              visibility: 'visible',
              pointerEvents: 'auto',
            }}
          >
            <span style={{ fontWeight: 500 }}>
              自定义样式预览中（{pendingCssPreview.remainingSec}s 后自动回滚）— 页面显示正常吗？
            </span>
            <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
              <button
                type="button"
                disabled={confirmingCssPreview}
                onClick={() => void handleConfirmCustomCssPreview()}
                style={{
                  padding: '5px 12px',
                  borderRadius: '8px',
                  backgroundColor: '#10b981',
                  color: '#ffffff',
                  fontWeight: 600,
                  border: 'none',
                  cursor: confirmingCssPreview ? 'wait' : 'pointer',
                }}
              >
                {confirmingCssPreview ? '保存中...' : '保留并保存'}
              </button>
              <button
                type="button"
                disabled={confirmingCssPreview}
                onClick={handleRevertCustomCssPreview}
                style={{
                  padding: '5px 10px',
                  borderRadius: '8px',
                  backgroundColor: 'rgba(255, 255, 255, 0.12)',
                  color: '#f8fafc',
                  fontWeight: 500,
                  border: '1px solid rgba(255, 255, 255, 0.25)',
                  cursor: 'pointer',
                }}
              >
                立即撤销
              </button>
            </div>
          </div>,
          document.body
        )}
      {wsRippleFx &&
        createPortal(
          <div
            key={wsRippleFx.id}
            aria-hidden="true"
            data-vt-captured={wsRippleFx.vtCaptured ? 'true' : 'false'}
            className="agy-ws-ripple-ring"
            style={
              {
                left: `${wsRippleFx.x}px`,
                top: `${wsRippleFx.y}px`,
                width: `${wsRippleFx.diameter}px`,
                height: `${wsRippleFx.diameter}px`,
                '--agy-ws-sweep-color': wsRippleFx.color,
                '--agy-ws-duration': `${wsRippleFx.durationMs}ms`,
              } as React.CSSProperties
            }
          />,
          document.body
        )}
      <ImageLightbox image={previewImage} onClose={closeImagePreview} />
      <RenameSessionModal
        session={renamingSession}
        saving={renamingSaving}
        error={renamingError}
        returnFocusTargetRef={renameReturnFocusRef}
        onSubmit={handleSubmitRenameSession}
        onClose={handleCloseRenameModal}
      />
      <DeleteSessionConfirmModal
        session={deletingSession}
        deleting={deletingBusy}
        error={deletingError}
        returnFocusTargetRef={deleteReturnFocusRef}
        onConfirmDelete={handleConfirmDeleteSession}
        onClose={handleCloseDeleteModal}
      />
    </div>
  );
}
