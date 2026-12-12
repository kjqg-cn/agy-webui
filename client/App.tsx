import React, { useEffect, useMemo, useRef, useState } from 'react';
import { AlertCircle, CheckCircle2, Loader2, X } from 'lucide-react';
import type { FilePreviewRequest } from '@shared/protocol';
import { ChatArea, type ChatJumpTarget } from './components/ChatArea';
import { Composer } from './components/Composer';
import { ElicitationBar } from './components/ElicitationBar';
import { FileViewerDrawer } from './components/FileViewerDrawer';
import { GitDrawer, type GitDrawerTargetFile } from './components/GitDrawer';
import { ImageLightbox, type ImagePreviewTarget } from './components/ImageLightbox';
import { InfoModal } from './components/InfoModal';
import { LoginScreen } from './components/LoginScreen';
import { PermissionBar } from './components/PermissionBar';
import { PromptSnippetsModal } from './components/PromptSnippetsModal';
import { SessionOutlineDrawer } from './components/SessionOutlineDrawer';
import { Sidebar } from './components/Sidebar';
import { TopBar } from './components/TopBar';
import { useAgyWebUI } from './hooks/useAgyWebUI';
import { mergeSessionUserHistory } from './lib/composerKeys';
import { computeNextQuotaTimerDelayMs, resolveDisplayUsage } from './lib/format';
import { applyDocumentTheme, readStoredDarkTheme } from './lib/theme';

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
  const [gitDrawerOpen, setGitDrawerOpen] = useState(false);
  const [gitDrawerMounted, setGitDrawerMounted] = useState(false);
  const [gitTargetFile, setGitTargetFile] = useState<GitDrawerTargetFile | null>(null);
  const gitTargetSeqRef = useRef(0);
  const [outlineDrawerOpen, setOutlineDrawerOpen] = useState(false);
  const [chatJumpTarget, setChatJumpTarget] = useState<ChatJumpTarget | null>(null);
  const [activeJumpMessageId, setActiveJumpMessageId] = useState<string | null>(null);
  const [jumpingMessageId, setJumpingMessageId] = useState<string | null>(null);
  const [jumpError, setJumpError] = useState<string | null>(null);
  const jumpReqSeqRef = useRef(0);
  const [filePreviewReq, setFilePreviewReq] = useState<FilePreviewRequest | null>(null);
  const [fileDrawerMounted, setFileDrawerMounted] = useState(false);
  const [previewImage, setPreviewImage] = useState<ImagePreviewTarget | null>(null);
  const [snippetsModalOpen, setSnippetsModalOpen] = useState(false);
  const activeCwdRef = useRef<string>('');
  const activeSessionIdRef = useRef<string | null>(null);
  const activeLoadedMsgIdsRef = useRef<Set<string>>(new Set());
  const fileReturnTargetRef = useRef<HTMLElement | null>(null);
  const flashedFileSourceRef = useRef<HTMLElement | null>(null);
  const fileReturnDelayTimerRef = useRef<number | null>(null);
  const fileReturnFlashTimerRef = useRef<number | null>(null);
  const currentActiveCwd = ui.activeSession?.cwd || ui.selectedWorkspace || '';
  useEffect(() => {
    activeCwdRef.current = currentActiveCwd;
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

  const openFilePreview = React.useCallback(
    (req: FilePreviewRequest, sourceEl?: HTMLElement) => {
      clearFileReturnFlash();
      setOutlineDrawerOpen(false);
      fileReturnTargetRef.current = sourceEl ?? null;
      setFileDrawerMounted(true);
      setFilePreviewReq({ ...req, cwd: req.cwd || activeCwdRef.current || undefined });
    },
    [clearFileReturnFlash]
  );
  const refreshGitStatus = ui.refreshGitStatus;
  const openGitDrawer = React.useCallback(
    (filePath?: string) => {
      const cwd = activeCwdRef.current;
      if (cwd) void refreshGitStatus(cwd);
      setOutlineDrawerOpen(false);
      gitTargetSeqRef.current += 1;
      setGitTargetFile({ path: filePath || null, seq: gitTargetSeqRef.current });
      setGitDrawerMounted(true);
      setGitDrawerOpen(true);
    },
    [refreshGitStatus]
  );
  const closeGitDrawer = React.useCallback(() => {
    setGitDrawerOpen(false);
  }, []);
  const toggleOutlineDrawer = React.useCallback(() => {
    setOutlineDrawerOpen((prev) => {
      const next = !prev;
      if (next) {
        setGitDrawerOpen(false);
        setJumpError(null);
      }
      return next;
    });
  }, []);
  const closeOutlineDrawer = React.useCallback(() => {
    setOutlineDrawerOpen(false);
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
        setOutlineDrawerOpen(false);
      }
    },
    [loadMessagesUntil]
  );
  const closeFilePreview = React.useCallback(() => {
    setFilePreviewReq(null);
    const targetEl = fileReturnTargetRef.current;
    fileReturnTargetRef.current = null;
    if (!targetEl || !targetEl.isConnected) return;
    clearFileReturnFlash();
    // Wait for drawer fade-out transition so the full two-pulse amber flash is clearly visible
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
    }, 180);
  }, [clearFileReturnFlash]);
  const closeImagePreview = React.useCallback(() => {
    setPreviewImage(null);
  }, []);
  const [dark, setDark] = useState<boolean>(readStoredDarkTheme);
  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const composerInputRef = useRef<HTMLTextAreaElement | null>(null);

  useEffect(() => {
    applyDocumentTheme(dark, true);
  }, [dark]);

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
    }
  }, [ui.authenticated]);

  const activeSessionId = ui.activeSession?.sessionId || null;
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
    if (!activeSessionId) {
      setOutlineDrawerOpen(false);
    }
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
        onToggleDark={() => setDark((v) => !v)}
        notice={ui.toastError}
        onDismissNotice={ui.dismissError}
      />
    );
  }

  const workspaces = ui.status?.workspaces || [];
  const activeCwd = ui.activeSession?.cwd || ui.selectedWorkspace;
  const activeWsInfo = workspaces.find((w) => w.path === activeCwd) || workspaces.find((w) => w.path === ui.selectedWorkspace);
  const selectedWorkspaceName = activeWsInfo?.name || activeCwd;

  const handleOpenResume = () => {
    setSidebarOpen(true);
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

  return (
    <div className="flex h-full w-full overflow-hidden bg-slate-50 text-slate-900 dark:bg-slate-950 dark:text-slate-100">
      <Sidebar
        open={sidebarOpen}
        onClose={() => setSidebarOpen(false)}
        webuiVersion={ui.status?.webuiVersion}
        agyVersion={ui.status?.agyVersion}
        workspaces={workspaces}
        selectedWorkspace={ui.selectedWorkspace}
        onSelectWorkspace={ui.setSelectedWorkspace}
        showAllWorkspacesSessions={ui.showAllWorkspacesSessions}
        onToggleShowAll={ui.setShowAllWorkspacesSessions}
        sessions={ui.sessions}
        sessionsLoading={ui.sessionsLoading}
        runningSessionIds={ui.runningSessionIds}
        unreadBySession={ui.unreadBySession}
        activeSessionId={activeSessionId}
        onRefreshSessions={() => void ui.refreshSessions(ui.selectedWorkspace, ui.showAllWorkspacesSessions, true)}
        onCreateSession={() => {
          ui.startDraftSession();
          window.setTimeout(() => composerInputRef.current?.focus(), 180);
        }}
        onOpenSession={(id, cwd) => void ui.openSession(id, cwd)}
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
          contextUsage={ui.activeSession?.usage || null}
          gitStatus={ui.gitStatus}
          selectedWorkspaceName={selectedWorkspaceName}
          selectedWorkspacePath={activeCwd}
          sessionId={ui.activeSession?.sessionId || null}
          sessionTitle={ui.activeSession?.title || ''}
          wsConnected={ui.wsConnected}
          dark={dark}
          soundVolume={ui.soundVolume}
          desktopNotificationsEnabled={ui.desktopNotificationsEnabled}
          pendingPermissionCount={ui.globalPermissions.length + ui.globalElicitations.length}
          backgroundRunningCount={sidebarBadgeCounts.backgroundRunningCount}
          unreadCompletedCount={sidebarBadgeCounts.unreadCompletedCount}
          unreadFailedCount={sidebarBadgeCounts.unreadFailedCount}
          outlineDrawerOpen={outlineDrawerOpen}
          onToggleSidebar={() => setSidebarOpen((v) => !v)}
          onToggleDark={() => setDark((v) => !v)}
          onChangeSoundVolume={ui.setSoundVolume}
          onChangeDesktopNotificationsEnabled={ui.setDesktopNotificationsEnabled}
          onOpenGitDrawer={() => openGitDrawer()}
          onToggleOutlineDrawer={toggleOutlineDrawer}
          onOpenInfoModal={ui.setInfoModalTab}
          onRefreshUsage={() => void ui.refreshUsage(true)}
          onSyncSession={() => void ui.syncActiveSession()}
          onLogout={(scope, signal) => ui.logout(scope, signal)}
        />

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

        {ui.backgroundNotice && (
          <div
            role="status"
            aria-live="polite"
            className="agy-pop-down pointer-events-auto absolute top-21 right-3 left-3 z-40 flex items-center gap-2.5 rounded-2xl border border-slate-300/90 bg-white/95 px-3.5 py-2.5 text-xs shadow-xl shadow-slate-900/15 backdrop-blur dark:border-slate-700 dark:bg-slate-900/95 dark:shadow-black/50 sm:top-14 sm:right-4 sm:left-auto sm:w-96"
          >
            {ui.backgroundNotice.status === 'failed' ? (
              <AlertCircle className="h-4 w-4 shrink-0 text-rose-500" />
            ) : (
              <CheckCircle2 className="h-4 w-4 shrink-0 text-emerald-500" />
            )}
            <div className="min-w-0 flex-1">
              <div className="flex items-center gap-1.5 font-semibold text-slate-900 dark:text-slate-100">
                <span>
                  {ui.backgroundNotice.status === 'failed' ? '后台会话执行出错' : '后台会话已完成'}
                </span>
                {ui.backgroundNotice.workspaceName && (
                  <span className="truncate rounded bg-slate-100 px-1.5 py-0.5 text-[10px] font-medium text-slate-500 dark:bg-slate-800 dark:text-slate-400">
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
              onClick={() => {
                const target = ui.backgroundNotice;
                ui.dismissBackgroundNotice();
                if (target) void ui.openSession(target.sessionId, target.cwd);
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

        <div className="flex min-h-0 flex-1">
          <div className="flex min-h-0 min-w-0 flex-1 flex-col">
            <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
              <ChatArea
                session={ui.activeSession}
                sessionLoading={ui.sessionLoading}
                loadingOlderMessages={ui.loadingOlderMessages}
                loadingNewerMessages={ui.loadingNewerMessages}
                clockOffsetMs={ui.clockOffsetMs}
                selectedWorkspaceName={selectedWorkspaceName}
                recentSessions={ui.sessions}
                jumpTarget={chatJumpTarget}
                pinBottomSeq={ui.pinBottomSeq}
                onFocusComposer={handleFocusComposer}
                onOpenSession={(id, cwd) => void ui.openSession(id, cwd)}
                onLoadOlderMessages={ui.loadOlderMessages}
                onLoadNewerMessages={ui.loadNewerMessages}
                onReturnToLatest={handleReturnToLatest}
                onOpenFile={openFilePreview}
                onPreviewImage={setPreviewImage}
                isGitRepo={Boolean(ui.gitStatus?.isRepo)}
                onOpenGitDiff={openGitDrawer}
              />

              <PermissionBar
                currentSessionId={ui.activeSession?.sessionId || null}
                allPermissions={ui.globalPermissions}
                onRespond={ui.respondPermission}
                onJumpToSession={(sid) => void ui.openSession(sid)}
              />

              <ElicitationBar
                currentSessionId={ui.activeSession?.sessionId || null}
                allElicitations={ui.globalElicitations}
                onRespond={ui.respondElicitation}
                onJumpToSession={(sid) => void ui.openSession(sid)}
              />
            </div>

            <Composer
              sessionId={ui.activeSession?.sessionId || null}
              cwd={activeCwd}
              isRunning={Boolean(ui.activeSession?.isRunning)}
              disabled={false}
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
              onPreviewImage={setPreviewImage}
              onOpenFile={openFilePreview}
              onError={ui.showError}
              inputRef={composerInputRef}
            />
          </div>

          <SessionOutlineDrawer
            open={outlineDrawerOpen && Boolean(activeSessionId)}
            sessionId={activeSessionId}
            cwd={activeCwd}
            totalMessages={ui.activeSession?.totalMessages ?? ui.activeSession?.messages.length ?? 0}
            loadedMessageIds={loadedMessageIds}
            activeJumpMessageId={activeJumpMessageId}
            jumpingMessageId={jumpingMessageId}
            jumpError={jumpError}
            onJumpToMessage={(msgId) => void handleJumpToMessage(msgId)}
            onClose={closeOutlineDrawer}
          />
        </div>
      </main>

      {gitDrawerMounted && (
        <GitDrawer
          open={gitDrawerOpen}
          cwd={activeCwd}
          gitStatus={ui.gitStatus}
          targetFile={gitTargetFile}
          onRefreshStatus={() => {
            if (activeCwd) void ui.refreshGitStatus(activeCwd);
          }}
          onClose={closeGitDrawer}
        />
      )}

      {fileDrawerMounted && (
        <FileViewerDrawer
          request={filePreviewReq}
          onClose={closeFilePreview}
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
      <ImageLightbox image={previewImage} onClose={closeImagePreview} />
    </div>
  );
}
