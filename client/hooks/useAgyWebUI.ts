import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  SessionStateVersionTracker,
  WEBUI_BRIDGED_COMMANDS,
  type AcpConfigOption,
  type AcpModesState,
  type AppearanceConfig,
  type ChatMessage,
  type GitStatusSummary,
  type PendingElicitation,
  type PendingPermission,
  type PromptSnippet,
  type ServerWsMessage,
  type SessionSnapshot,
  type SessionSummary,
  type SystemStatus,
  type UsageSummary,
} from '@shared/protocol';
import { ApiError, ReconnectingWsClient, api } from '../lib/api';
import {
  DESKTOP_NOTIFICATION_STORAGE_KEY,
  parseDesktopNotificationEnabled,
  playNotificationChime,
  readStoredDesktopNotificationEnabled,
  readStoredNotificationVolume,
  showBrowserNotification,
  writeStoredDesktopNotificationEnabled,
  writeStoredNotificationVolume,
  type NotificationVolume,
} from '../lib/format';
import {
  applySessionListRefresh,
  applySessionRead,
  applySessionRunState,
  applySessionRunSync,
  clearSessionUnread,
  createInitialSessionActivity,
  filterSessionsForWorkspaceScope,
  isSameWorkspacePath,
  markSessionLocallyRunning,
  parseStoredUnreadSessions,
  removeStoredSessionUnread,
  resolveVisibleSessions,
  syncUnreadFromStorage,
  UNREAD_SESSIONS_STORAGE_KEY,
  writeStoredUnreadSessions,
  type SessionActivityState,
  type SessionsListScope,
  type UnreadFinishStatus,
} from '../lib/sessionActivity';
import {
  executeSnippetsRefresh,
  executeSnippetsSave,
  parseCachedPromptSnippetsState,
  PROMPT_SNIPPETS_STORAGE_KEY,
  readCachedPromptSnippetsState,
  SnippetsSyncCoordinator,
  writeCachedPromptSnippets,
  type SavePromptSnippetsOptions,
  type SavePromptSnippetsResult,
  type SnippetsSyncHost,
} from '../lib/promptSnippets';
import {
  AppearanceSyncCoordinator,
  executeAppearanceRefresh,
  executeAppearanceSave,
  parseCachedAppearanceState,
  readCachedAppearanceState,
  SYNCED_APPEARANCE_STORAGE_KEY,
  writeCachedAppearanceConfig,
  type AppearanceSaveInput,
  type AppearanceSaveOptions,
  type AppearanceSyncHost,
} from '../lib/theme';
import {
  applySessionDelta,
  mergeAroundMessagesPage,
  mergeIncomingSessionSnapshot,
  mergeNewerMessagesPage,
  mergeOlderMessagesPage,
  mergeReturnToLatestSnapshot,
  shouldApplyRunningFromPromptAck,
  type ClientSessionSnapshot,
} from '../lib/sessionWindow';

const MAX_TAIL_CATCHUP_ROUNDS = 2;

export interface BackgroundSessionNotice {
  id: string;
  sessionId: string;
  title: string;
  workspaceName?: string;
  cwd?: string;
  status: UnreadFinishStatus;
}

export type PromptSendStage =
  | { phase: 'uploading'; uploaded: number; total: number }
  | { phase: 'creating' }
  | { phase: 'sending' };

function getAdaptiveMessageLimit(): 'auto' | 'auto-desktop' {
  return typeof window !== 'undefined' && window.innerWidth >= 768 ? 'auto-desktop' : 'auto';
}

function readSessionIdFromHash(): string | null {
  const m = window.location.hash.match(/^#s=([a-zA-Z0-9_-]{8,})$/);
  return m ? m[1] : null;
}

function writeSessionIdToHash(sessionId: string | null): void {
  const target = sessionId ? `#s=${sessionId}` : `${window.location.pathname}${window.location.search}`;
  try {
    window.history.replaceState(null, '', target);
  } catch {
    // ignore
  }
}

export type InfoModalTab =
  | 'usage'
  | 'config'
  | 'mcp'
  | 'permissions'
  | 'skills'
  | 'agents'
  | 'plugin'
  | 'hooks'
  | 'changelog'
  | 'updates'
  | 'help'
  | null;

const LAST_USAGE_STORAGE_KEY = 'agy_webui_last_usage';
const SESSION_CONFIG_PREFS_STORAGE_KEY = 'agy_webui_session_config_prefs';
const MAX_STORED_SESSION_PREFS = 100;

interface StoredConfigPrefs {
  model?: string;
  thoughtLevel?: string;
}

interface StoredSessionPrefEntry extends StoredConfigPrefs {
  updatedAt: number;
}

function readAllSessionConfigPrefs(): Record<string, StoredSessionPrefEntry> {
  try {
    const raw = localStorage.getItem(SESSION_CONFIG_PREFS_STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const out: Record<string, StoredSessionPrefEntry> = {};
    for (const [sid, val] of Object.entries(parsed)) {
      if (!val || typeof val !== 'object' || Array.isArray(val)) continue;
      const obj = val as Record<string, unknown>;
      const model = typeof obj.model === 'string' && obj.model.trim() ? obj.model.trim() : undefined;
      const thoughtLevel =
        typeof obj.thoughtLevel === 'string' && obj.thoughtLevel.trim() ? obj.thoughtLevel.trim() : undefined;
      if (!model && !thoughtLevel) continue;
      out[sid] = {
        model,
        thoughtLevel,
        updatedAt: typeof obj.updatedAt === 'number' && Number.isFinite(obj.updatedAt) ? obj.updatedAt : 0,
      };
    }
    return out;
  } catch {
    return {};
  }
}

function readSessionConfigPrefs(sessionId: string): StoredConfigPrefs {
  if (!sessionId) return {};
  const entry = readAllSessionConfigPrefs()[sessionId];
  return entry ? { model: entry.model, thoughtLevel: entry.thoughtLevel } : {};
}

function writeSessionConfigPrefs(sessionId: string, patch: Partial<StoredConfigPrefs>): void {
  if (!sessionId) return;
  try {
    const all = readAllSessionConfigPrefs();
    const prev = all[sessionId];
    const merged: StoredSessionPrefEntry = {
      model: patch.model !== undefined ? patch.model : prev?.model,
      thoughtLevel: patch.thoughtLevel !== undefined ? patch.thoughtLevel : prev?.thoughtLevel,
      updatedAt: Date.now(),
    };
    if (!merged.model && !merged.thoughtLevel) return;
    all[sessionId] = merged;

    const entries = Object.entries(all);
    if (entries.length > MAX_STORED_SESSION_PREFS) {
      entries.sort((a, b) => b[1].updatedAt - a[1].updatedAt);
      const pruned = Object.fromEntries(entries.slice(0, MAX_STORED_SESSION_PREFS));
      localStorage.setItem(SESSION_CONFIG_PREFS_STORAGE_KEY, JSON.stringify(pruned));
    } else {
      localStorage.setItem(SESSION_CONFIG_PREFS_STORAGE_KEY, JSON.stringify(all));
    }
  } catch {
    // ignore storage errors
  }
}

function readStoredUsage(): UsageSummary | null {
  try {
    const raw = localStorage.getItem(LAST_USAGE_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as UsageSummary;
    return parsed && typeof parsed === 'object' && Array.isArray(parsed.groups) ? parsed : null;
  } catch {
    return null;
  }
}

function writeStoredUsage(usage: UsageSummary | null): void {
  try {
    if (!usage) {
      localStorage.removeItem(LAST_USAGE_STORAGE_KEY);
    } else if (!usage.error && usage.groups.length > 0) {
      localStorage.setItem(LAST_USAGE_STORAGE_KEY, JSON.stringify(usage));
    }
  } catch {
    // ignore storage errors
  }
}

function pickNewerUsage(a: UsageSummary | null, b: UsageSummary | null): UsageSummary | null {
  if (!a) return b;
  if (!b) return a;
  const ta = Date.parse(a.fetchedAt || '');
  const tb = Date.parse(b.fetchedAt || '');
  if (Number.isFinite(tb) && (!Number.isFinite(ta) || tb >= ta)) return b;
  return a;
}

export function useAgyWebUI() {
  const [authChecked, setAuthChecked] = useState(false);
  const [authenticated, setAuthenticated] = useState(false);
  const [status, setStatus] = useState<SystemStatus | null>(null);
  const [usage, setUsage] = useState<UsageSummary | null>(() => readStoredUsage());
  const [usageUpdatedAtMs, setUsageUpdatedAtMs] = useState<number>(() => Date.now());
  const [usageLoading, setUsageLoading] = useState(false);
  const [selectedWorkspace, setSelectedWorkspace] = useState<string>('');
  const [showAllWorkspacesSessions, setShowAllWorkspacesSessions] = useState(false);
  const [sessions, setSessions] = useState<SessionSummary[]>([]);
  const [sessionsScope, setSessionsScope] = useState<SessionsListScope | null>(null);
  const [sessionsLoading, setSessionsLoading] = useState(false);
  const [sessionActivity, setSessionActivity] = useState<SessionActivityState>(() =>
    createInitialSessionActivity()
  );
  const [activeSession, setActiveSession] = useState<ClientSessionSnapshot | null>(null);
  const [sessionLoading, setSessionLoading] = useState(false);
  const [sessionBlockingLoad, setSessionBlockingLoad] = useState(false);
  const [pendingSessionId, setPendingSessionId] = useState<string | null>(null);
  const sessionLoadingRef = useRef(false);
  const setSessionLoadingSync = useCallback(
    (loading: boolean, blocking = false, nextPendingSessionId: string | null = null) => {
      sessionLoadingRef.current = loading;
      setSessionLoading(loading);
      setSessionBlockingLoad(loading ? blocking : false);
      setPendingSessionId(loading ? nextPendingSessionId : null);
    },
    []
  );
  const [loadingOlderMessages, setLoadingOlderMessages] = useState(false);
  const [loadingNewerMessages, setLoadingNewerMessages] = useState(false);
  const [pinBottomSeq, setPinBottomSeq] = useState(0);
  const [clockOffsetMs, setClockOffsetMs] = useState(0);
  const [draftConfigOptions, setDraftConfigOptions] = useState<AcpConfigOption[]>([]);
  const [draftModes, setDraftModes] = useState<AcpModesState | null>(null);
  const [globalPermissions, setGlobalPermissions] = useState<PendingPermission[]>([]);
  const [globalElicitations, setGlobalElicitations] = useState<PendingElicitation[]>([]);
  const [gitStatus, setGitStatus] = useState<GitStatusSummary | null>(null);
  const [wsConnected, setWsConnected] = useState(false);
  const [toastError, setToastError] = useState<string | null>(null);
  const [backgroundNotice, setBackgroundNotice] = useState<BackgroundSessionNotice | null>(null);
  const [infoModalTab, setInfoModalTab] = useState<InfoModalTab>(null);
  const [soundVolume, setSoundVolume] = useState<NotificationVolume>(() => readStoredNotificationVolume());
  const [desktopNotificationsEnabled, setDesktopNotificationsEnabled] = useState<boolean>(() =>
    readStoredDesktopNotificationEnabled()
  );
  const [initialSnippetsState] = useState(() => readCachedPromptSnippetsState());
  const [promptSnippets, setPromptSnippets] = useState<PromptSnippet[]>(() => initialSnippetsState.snippets);
  const [promptSnippetsSynced, setPromptSnippetsSynced] = useState(false);
  const [promptSnippetsSyncing, setPromptSnippetsSyncing] = useState(false);
  const [promptSnippetsSyncError, setPromptSnippetsSyncError] = useState<string | null>(null);

  const snippetsCoordinatorRef = useRef<SnippetsSyncCoordinator>(new SnippetsSyncCoordinator());
  const promptSnippetsRef = useRef<PromptSnippet[]>(initialSnippetsState.snippets);
  const snippetsPendingSyncRef = useRef<boolean>(initialSnippetsState.pendingSync);
  const promptSnippetsSyncErrorRef = useRef<string | null>(null);

  const [initialAppearanceState] = useState(() => readCachedAppearanceState());
  const [appearanceConfig, setAppearanceConfig] = useState<AppearanceConfig>(() => initialAppearanceState.config);
  const [appearanceSynced, setAppearanceSynced] = useState(false);
  const [appearanceSyncSeq, setAppearanceSyncSeq] = useState(0);

  const appearanceCoordinatorRef = useRef<AppearanceSyncCoordinator>(new AppearanceSyncCoordinator());
  const appearanceConfigRef = useRef<AppearanceConfig>(initialAppearanceState.config);
  const appearancePendingSyncRef = useRef<boolean>(initialAppearanceState.pendingSync);

  const wsRef = useRef<ReconnectingWsClient | null>(null);
  const sessionsRef = useRef<SessionSummary[]>(sessions);
  const sessionActivityRef = useRef<SessionActivityState>(sessionActivity);
  const backgroundNoticeTimerRef = useRef<number | null>(null);
  const lastMarkReadSentRef = useRef<{ sessionId: string; atMs: number } | null>(null);
  const openSessionRef = useRef<((sessionId: string, cwd?: string) => Promise<void>) | null>(null);
  const activeSessionRef = useRef<ClientSessionSnapshot | null>(activeSession);
  const activeSessionIdRef = useRef<string | null>(null);
  const activeSessionMetaRef = useRef<{ title: string; cwd: string }>({ title: '', cwd: '' });
  const activeSessionConfigRef = useRef<AcpConfigOption[]>([]);
  const selectedWorkspaceRef = useRef<string>('');
  const showAllWorkspacesRef = useRef<boolean>(false);
  const openRequestIdRef = useRef(0);
  const draftWorkspaceEpochRef = useRef(0);
  const sessionsReqIdRef = useRef(0);
  const runStateEpochRef = useRef(0);
  const runStateSyncEpochRef = useRef(0);
  const runStateSessionEpochRef = useRef<Map<string, number>>(new Map());
  const gitStatusReqIdRef = useRef(0);
  const loadingOlderRef = useRef(false);
  const olderMessagesReqIdRef = useRef(0);
  const loadingNewerRef = useRef(false);
  const newerMessagesReqIdRef = useRef(0);
  const clockOffsetMsRef = useRef(0);
  const hasClockCalibrationRef = useRef(false);
  const soundVolumeRef = useRef<NotificationVolume>(soundVolume);
  const desktopNotificationsEnabledRef = useRef<boolean>(desktopNotificationsEnabled);
  const prevRunningRef = useRef(false);
  const versionTrackerRef = useRef<SessionStateVersionTracker>(new SessionStateVersionTracker());
  const wsBootEpochRef = useRef(0);
  const pendingPromptAttemptRef = useRef<{
    clientMessageId: string;
    sessionId: string;
    cwd?: string;
    attachmentIds: string[];
  } | null>(null);
  const inFlightPromptAcksRef = useRef<
    Map<
      string,
      {
        sessionId: string;
        expectedText: string;
        expectedAttachmentCount: number;
        confirm: (
          message: ChatMessage,
          meta?: { bootId?: string; stateVersion?: number; isRunning?: boolean }
        ) => void;
      }
    >
  >(new Map());
  const statusDefaultsRef = useRef<{ configOptions: AcpConfigOption[]; modes: AcpModesState | null }>({
    configOptions: [],
    modes: null,
  });
  const draftOverridesRef = useRef<StoredConfigPrefs>({});

  const invalidateOlderMessagesLoad = useCallback(() => {
    olderMessagesReqIdRef.current += 1;
    loadingOlderRef.current = false;
    setLoadingOlderMessages(false);
    newerMessagesReqIdRef.current += 1;
    loadingNewerRef.current = false;
    setLoadingNewerMessages(false);
  }, []);

  const confirmInFlightPrompt = useCallback(
    (
      sessionId: string,
      message: ChatMessage,
      meta?: { bootId?: string; stateVersion?: number; isRunning?: boolean },
      allowLiveContentFallback = false
    ) => {
      if (inFlightPromptAcksRef.current.size === 0) return;
      const cmid = message.clientMessageId;
      if (cmid) {
        const waiter = inFlightPromptAcksRef.current.get(cmid);
        if (waiter && waiter.sessionId === sessionId) {
          inFlightPromptAcksRef.current.delete(cmid);
          waiter.confirm(message, meta);
        }
        return;
      }
      // Backwards-compatible fallback for live WS message_append before a server restart adds clientMessageId
      if (!allowLiveContentFallback || message.role !== 'user') return;
      const msgText = message.blocks
        .filter((b): b is Extract<ChatMessage['blocks'][number], { kind: 'text' }> => b.kind === 'text')
        .map((b) => b.text)
        .join('\n')
        .trim();
      const msgAttachmentCount = message.blocks.filter((b) => b.kind === 'image' || b.kind === 'file').length;
      for (const [key, waiter] of inFlightPromptAcksRef.current.entries()) {
        if (
          waiter.sessionId === sessionId &&
          waiter.expectedText === msgText &&
          waiter.expectedAttachmentCount === msgAttachmentCount
        ) {
          inFlightPromptAcksRef.current.delete(key);
          waiter.confirm(message, meta);
          return;
        }
      }
    },
    []
  );

  const updateClockOffset = useCallback((serverNow?: string) => {
    if (!serverNow) return;
    const serverMs = Date.parse(serverNow);
    if (!Number.isFinite(serverMs)) return;
    const nextOffset = Date.now() - serverMs;
    if (!hasClockCalibrationRef.current || Math.abs(nextOffset - clockOffsetMsRef.current) >= 500) {
      hasClockCalibrationRef.current = true;
      clockOffsetMsRef.current = nextOffset;
      setClockOffsetMs(nextOffset);
    }
  }, []);

  const recordSessionRunEpoch = useCallback((sessionId?: string) => {
    const seq = ++runStateEpochRef.current;
    if (sessionId) {
      const map = runStateSessionEpochRef.current;
      map.delete(sessionId);
      map.set(sessionId, seq);
      if (map.size > 500) {
        const oldest = map.keys().next().value;
        if (oldest !== undefined) map.delete(oldest);
      }
    } else {
      runStateSyncEpochRef.current = seq;
    }
  }, []);

  const updateSessionActivity = useCallback(
    (updater: (prev: SessionActivityState) => SessionActivityState): SessionActivityState => {
      const next = updater(sessionActivityRef.current);
      if (next === sessionActivityRef.current) return next;
      sessionActivityRef.current = next;
      setSessionActivity(next);
      return next;
    },
    []
  );

  const dismissBackgroundNotice = useCallback(() => {
    if (backgroundNoticeTimerRef.current !== null) {
      window.clearTimeout(backgroundNoticeTimerRef.current);
      backgroundNoticeTimerRef.current = null;
    }
    setBackgroundNotice(null);
  }, []);

  const showBackgroundNotice = useCallback((notice: Omit<BackgroundSessionNotice, 'id'>) => {
    if (backgroundNoticeTimerRef.current !== null) {
      window.clearTimeout(backgroundNoticeTimerRef.current);
    }
    const id = `${notice.sessionId}:${Date.now()}`;
    setBackgroundNotice({ ...notice, id });
    backgroundNoticeTimerRef.current = window.setTimeout(() => {
      backgroundNoticeTimerRef.current = null;
      setBackgroundNotice((curr) => (curr?.id === id ? null : curr));
    }, 7000);
  }, []);

  useEffect(
    () => () => {
      if (backgroundNoticeTimerRef.current !== null) {
        window.clearTimeout(backgroundNoticeTimerRef.current);
        backgroundNoticeTimerRef.current = null;
      }
    },
    []
  );

  const notifySessionRead = useCallback((sessionId: string | null | undefined, force = false) => {
    if (!sessionId) return;
    if (typeof document !== 'undefined' && document.hidden) return;
    const now = Date.now();
    const last = lastMarkReadSentRef.current;
    if (!force && last && last.sessionId === sessionId && now - last.atMs < 400) {
      return;
    }
    if (wsRef.current?.send({ type: 'mark_read', sessionId })) {
      lastMarkReadSentRef.current = { sessionId, atMs: now };
    }
  }, []);

  const syncActiveSessionRefs = useCallback((next: ClientSessionSnapshot | null) => {
    activeSessionRef.current = next;
    activeSessionIdRef.current = next?.sessionId || null;
    activeSessionConfigRef.current = next?.configOptions || [];
    activeSessionMetaRef.current = next ? { title: next.title, cwd: next.cwd } : { title: '', cwd: '' };
  }, []);

  const updateActiveSession = useCallback(
    (updater: (prev: ClientSessionSnapshot | null) => ClientSessionSnapshot | null): ClientSessionSnapshot | null => {
      const next = updater(activeSessionRef.current);
      if (next === activeSessionRef.current) return next;
      syncActiveSessionRefs(next);
      setActiveSession(next);
      return next;
    },
    [syncActiveSessionRefs]
  );

  const setActiveSessionSync = useCallback(
    (snap: SessionSnapshot | null) => {
      invalidateOlderMessagesLoad();
      if (snap?.serverNow) {
        updateClockOffset(snap.serverNow);
      }
      const nextSnap: ClientSessionSnapshot | null = snap
        ? { ...snap, detachedTailEntries: undefined, tailObservationSeq: 0 }
        : null;
      syncActiveSessionRefs(nextSnap);
      if (nextSnap?.sessionId) {
        updateSessionActivity((prev) => clearSessionUnread(prev, nextSnap.sessionId));
        removeStoredSessionUnread(nextSnap.sessionId);
        notifySessionRead(nextSnap.sessionId);
        setBackgroundNotice((curr) => (curr?.sessionId === nextSnap.sessionId ? null : curr));
      }
      setActiveSession(nextSnap);
    },
    [invalidateOlderMessagesLoad, notifySessionRead, syncActiveSessionRefs, updateClockOffset, updateSessionActivity]
  );

  const syncPendingFromSnapshot = useCallback((snap: SessionSnapshot) => {
    setGlobalPermissions((prev) => {
      const others = prev.filter((p) => p.sessionId !== snap.sessionId);
      return [...others, ...snap.pendingPermissions];
    });
    setGlobalElicitations((prev) => {
      const others = prev.filter((e) => e.sessionId !== snap.sessionId);
      return [...others, ...(snap.pendingElicitations || [])];
    });
  }, []);

  useEffect(() => {
    sessionsRef.current = sessions;
  }, [sessions]);

  useEffect(() => {
    writeStoredUnreadSessions(sessionActivity.unreadBySession, undefined, sessionActivity.unreadAtBySession);
  }, [sessionActivity.unreadBySession, sessionActivity.unreadAtBySession]);

  useEffect(() => {
    soundVolumeRef.current = soundVolume;
    writeStoredNotificationVolume(soundVolume);
  }, [soundVolume]);

  useEffect(() => {
    desktopNotificationsEnabledRef.current = desktopNotificationsEnabled;
    writeStoredDesktopNotificationEnabled(desktopNotificationsEnabled);
  }, [desktopNotificationsEnabled]);

  useEffect(() => {
    if (usage) {
      writeStoredUsage(usage);
    }
  }, [usage]);

  const showError = useCallback((msg: string) => {
    setToastError(msg);
    window.setTimeout(() => {
      setToastError((curr) => (curr === msg ? null : curr));
    }, 6000);
  }, []);

  const setSelectedWorkspaceSync = useCallback((next: string | ((prev: string) => string)) => {
    const prev = selectedWorkspaceRef.current;
    const resolved = typeof next === 'function' ? next(prev) : next;
    if (resolved !== prev) {
      selectedWorkspaceRef.current = resolved;
      draftWorkspaceEpochRef.current += 1;
      sessionsReqIdRef.current += 1;
      gitStatusReqIdRef.current += 1;
      if (!resolved || !prev || !isSameWorkspacePath(resolved, prev)) {
        setGitStatus(null);
      }
      // Clear stale workspace sessions immediately in single-workspace mode so pending/failed loads
      // never leave another workspace's clickable entries in Sidebar or draft Recent Sessions (P2-01).
      if (!showAllWorkspacesRef.current && (!resolved || !prev || !isSameWorkspacePath(resolved, prev))) {
        sessionsRef.current = [];
        setSessions([]);
        setSessionsScope(null);
        setSessionsLoading(Boolean(resolved));
      }
    }
    setSelectedWorkspace(resolved);
  }, []);

  const setShowAllWorkspacesSessionsSync = useCallback((next: boolean | ((prev: boolean) => boolean)) => {
    const prev = showAllWorkspacesRef.current;
    const resolved = typeof next === 'function' ? next(prev) : next;
    if (resolved !== prev) {
      showAllWorkspacesRef.current = resolved;
      sessionsReqIdRef.current += 1;
      if (!resolved) {
        const targetWs = selectedWorkspaceRef.current;
        const scoped = filterSessionsForWorkspaceScope(sessionsRef.current, {
          selectedWorkspace: targetWs,
          showAllWorkspaces: false,
        });
        sessionsRef.current = scoped;
        setSessions((curr) =>
          filterSessionsForWorkspaceScope(curr, {
            selectedWorkspace: targetWs,
            showAllWorkspaces: false,
          })
        );
        setSessionsScope(targetWs ? { all: false, workspace: targetWs } : null);
        if (scoped.length === 0) {
          setSessionsLoading(Boolean(targetWs));
        }
      }
    }
    setShowAllWorkspacesSessions(resolved);
  }, []);

  const refreshGitStatus = useCallback(async (cwd: string) => {
    if (!cwd) {
      if (!selectedWorkspaceRef.current) {
        gitStatusReqIdRef.current += 1;
        setGitStatus(null);
      }
      return;
    }
    // Check active workspace scope BEFORE bumping sequence so out-of-scope refreshes never invalidate current requests (R13-03)
    if (selectedWorkspaceRef.current && selectedWorkspaceRef.current !== cwd) {
      return;
    }
    const reqId = ++gitStatusReqIdRef.current;
    try {
      const gs = await api.getGitStatus(cwd);
      if (gitStatusReqIdRef.current !== reqId) return;
      if (selectedWorkspaceRef.current && selectedWorkspaceRef.current !== cwd) return;
      setGitStatus(gs);
    } catch {
      if (gitStatusReqIdRef.current !== reqId) return;
      if (selectedWorkspaceRef.current && selectedWorkspaceRef.current !== cwd) return;
      setGitStatus(null);
    }
  }, []);

  const refreshSessions = useCallback(
    async (workspace?: string, all = showAllWorkspacesRef.current, force = false) => {
      // Check active scope BEFORE bumping sequence or toggling loading state (R13-03)
      if (showAllWorkspacesRef.current !== all) return;
      if (!all && selectedWorkspaceRef.current && workspace !== selectedWorkspaceRef.current) {
        return;
      }
      const reqId = ++sessionsReqIdRef.current;
      const runEpochBefore = runStateEpochRef.current;
      setSessionsLoading(true);
      try {
        const res = await api.listSessions(all ? undefined : workspace, force);
        if (sessionsReqIdRef.current !== reqId) return;
        if (showAllWorkspacesRef.current !== all) return;
        if (!all && selectedWorkspaceRef.current && workspace !== selectedWorkspaceRef.current) {
          return;
        }
        const skipRunStateMerge = runStateSyncEpochRef.current > runEpochBefore;
        const protectedSessionIds = new Set<string>();
        if (!skipRunStateMerge) {
          for (const [sid, seq] of runStateSessionEpochRef.current.entries()) {
            if (seq > runEpochBefore) protectedSessionIds.add(sid);
          }
        }
        const currentId = activeSessionIdRef.current;
        const nextActivity = updateSessionActivity((prev) =>
          applySessionListRefresh(prev, res.sessions, {
            isAllWorkspaces: all,
            activeSessionId: currentId,
            protectedSessionIds,
            skipRunStateMerge,
          })
        );
        const nextSessions = res.sessions.map((s) => {
          const liveRunning = Boolean(nextActivity.runningIds[s.sessionId]);
          return s.isRunning === liveRunning ? s : { ...s, isRunning: liveRunning };
        });
        sessionsRef.current = nextSessions;
        setSessions(nextSessions);
        setSessionsScope({ all, workspace: all ? '' : workspace || '' });
        if (currentId) {
          const matched = res.sessions.find((s) => s.sessionId === currentId);
          if (matched?.title) {
            updateActiveSession((prev) =>
              prev && prev.sessionId === currentId && prev.title !== matched.title
                ? { ...prev, title: matched.title }
                : prev
            );
          }
        }
      } catch (err) {
        if (sessionsReqIdRef.current !== reqId) return;
        if (err instanceof ApiError && err.status === 401) {
          setAuthenticated(false);
        }
      } finally {
        if (sessionsReqIdRef.current === reqId) {
          setSessionsLoading(false);
        }
      }
    },
    [updateActiveSession, updateSessionActivity]
  );

  const refreshStatus = useCallback(async () => {
    const wsEpochBefore = wsBootEpochRef.current;
    try {
      const st = await api.getStatus();
      if (wsBootEpochRef.current === wsEpochBefore) {
        versionTrackerRef.current.syncBootId(st.bootId);
      }
      setStatus(st);
    } catch {
      // Ignore transient status refresh errors
    }
  }, []);

  const refreshUsage = useCallback(async (force = false) => {
    setUsageLoading(true);
    try {
      const u = await api.getUsage(force);
      setUsage(u);
      setUsageUpdatedAtMs(Date.now());
    } catch {
      // keep previous cached value
    } finally {
      setUsageLoading(false);
    }
  }, []);

  const buildSnippetsSyncHost = useCallback(
    (): SnippetsSyncHost => ({
      coordinator: snippetsCoordinatorRef.current,
      getSnippets: () => api.getSnippets(),
      saveSnippets: (next) => api.saveSnippets(next),
      readLocalState: () => readCachedPromptSnippetsState(),
      getCurrentState: () => ({
        snippets: promptSnippetsRef.current,
        pendingSync: snippetsPendingSyncRef.current,
      }),
      commitSynced: (next) => {
        promptSnippetsRef.current = next;
        snippetsPendingSyncRef.current = false;
        promptSnippetsSyncErrorRef.current = null;
        setPromptSnippets(next);
        setPromptSnippetsSynced(true);
        setPromptSnippetsSyncError(null);
        writeCachedPromptSnippets(next, undefined, { pendingSync: false });
      },
      commitLocalFallback: (next) => {
        promptSnippetsRef.current = next;
        snippetsPendingSyncRef.current = true;
        promptSnippetsSyncErrorRef.current = null;
        setPromptSnippets(next);
        setPromptSnippetsSynced(false);
        setPromptSnippetsSyncError(null);
        writeCachedPromptSnippets(next, undefined, { pendingSync: true });
      },
      commitConflict: (localSnippets, errorMessage) => {
        promptSnippetsRef.current = localSnippets;
        snippetsPendingSyncRef.current = true;
        setPromptSnippets(localSnippets);
        setPromptSnippetsSynced(false);
        writeCachedPromptSnippets(localSnippets, undefined, { pendingSync: true });
        setPromptSnippetsSyncError(errorMessage);
        if (promptSnippetsSyncErrorRef.current !== errorMessage) {
          promptSnippetsSyncErrorRef.current = errorMessage;
          showError(errorMessage);
        }
      },
      markUnsynced: (preservePending = false) => {
        if (preservePending) {
          snippetsPendingSyncRef.current = true;
        }
        setPromptSnippetsSynced(false);
      },
      setSyncing: (syncing) => {
        setPromptSnippetsSyncing(syncing);
      },
      onUnauthorized: () => {
        setAuthenticated(false);
      },
      getErrorStatus: (err) => (err instanceof ApiError ? err.status : null),
    }),
    [showError]
  );

  const refreshPromptSnippets = useCallback(async () => {
    await executeSnippetsRefresh(buildSnippetsSyncHost());
  }, [buildSnippetsSyncHost]);

  const savePromptSnippets = useCallback(
    async (
      nextSnippets: PromptSnippet[],
      options?: SavePromptSnippetsOptions
    ): Promise<SavePromptSnippetsResult> =>
      executeSnippetsSave(buildSnippetsSyncHost(), nextSnippets, options),
    [buildSnippetsSyncHost]
  );

  const buildAppearanceSyncHost = useCallback(
    (): AppearanceSyncHost => ({
      coordinator: appearanceCoordinatorRef.current,
      getAppearance: () => api.getAppearance(),
      saveAppearance: (next) => api.saveAppearance(next),
      readLocalState: () => readCachedAppearanceState(),
      getCurrentState: () => ({
        config: appearanceConfigRef.current,
        pendingSync: appearancePendingSyncRef.current,
      }),
      commitOptimistic: (next) => {
        appearanceConfigRef.current = next;
        appearancePendingSyncRef.current = true;
        setAppearanceConfig(next);
        writeCachedAppearanceConfig(next, undefined, { pendingSync: true });
      },
      commitSynced: (next) => {
        appearanceConfigRef.current = next;
        appearancePendingSyncRef.current = false;
        setAppearanceConfig(next);
        setAppearanceSynced(true);
        setAppearanceSyncSeq((seq) => seq + 1);
        writeCachedAppearanceConfig(next, undefined, { pendingSync: false });
      },
      commitLocalFallback: (next) => {
        appearanceConfigRef.current = next;
        appearancePendingSyncRef.current = true;
        setAppearanceConfig(next);
        setAppearanceSynced(false);
        writeCachedAppearanceConfig(next, undefined, { pendingSync: true });
      },
      markUnsynced: (preservePending = false) => {
        if (preservePending) {
          appearancePendingSyncRef.current = true;
        }
        setAppearanceSynced(false);
      },
      onUnauthorized: () => {
        setAuthenticated(false);
      },
      getErrorStatus: (err) => (err instanceof ApiError ? err.status : null),
    }),
    []
  );

  const refreshAppearance = useCallback(async () => {
    await executeAppearanceRefresh(buildAppearanceSyncHost());
  }, [buildAppearanceSyncHost]);

  const saveAppearance = useCallback(
    async (
      nextInput: AppearanceSaveInput,
      options?: AppearanceSaveOptions
    ): Promise<{ ok: boolean; localOnly?: boolean; error?: string }> =>
      executeAppearanceSave(buildAppearanceSyncHost(), nextInput, options),
    [buildAppearanceSyncHost]
  );

  const refreshBootstrap = useCallback(async () => {
    void refreshPromptSnippets();
    void refreshAppearance();
    // Claim loading lock up front whenever restoring a direct #s=<id> hash session so sending
    // cannot create a stray draft session while /api/status or /api/sessions/:id/load is pending (R49-01).
    const initialHashSid = !activeSessionIdRef.current ? readSessionIdFromHash() : null;
    const bootstrapReqId = initialHashSid ? ++openRequestIdRef.current : null;
    if (initialHashSid) {
      setSessionLoadingSync(true, true);
    }
    try {
      const wsEpochBefore = wsBootEpochRef.current;
      const st = await api.getStatus();
      if (wsBootEpochRef.current === wsEpochBefore) {
        versionTrackerRef.current.syncBootId(st.bootId);
      }
      setStatus(st);
      statusDefaultsRef.current = {
        configOptions: st.defaultConfigOptions || [],
        modes: st.defaultModes || null,
      };
      if (st.cachedUsage) {
        setUsage((curr) => pickNewerUsage(curr, st.cachedUsage || null));
      }
      setUsageUpdatedAtMs(Date.now());
      // New/draft sessions always start from settings.json defaults provided by /api/status
      setDraftConfigOptions((curr) => (curr.length > 0 ? curr : st.defaultConfigOptions || []));
      setDraftModes((curr) => curr || st.defaultModes || null);
      const savedWs = (() => {
        try {
          return localStorage.getItem('agy_webui_workspace') || '';
        } catch {
          return '';
        }
      })();
      const validSaved = st.workspaces.find((w) => w.path === savedWs && w.exists);
      const defaultWs = validSaved?.path || st.workspaces.find((w) => w.exists)?.path || st.workspaces[0]?.path || '';
      setSelectedWorkspaceSync((curr) => (curr && st.workspaces.some((w) => w.path === curr) ? curr : defaultWs));

      // Restore active session across browser refresh if hash #s=<id> is present (lightweight load, no ACP recycle)
      const hashSid = initialHashSid || readSessionIdFromHash();
      if (hashSid && !activeSessionIdRef.current) {
        if (bootstrapReqId !== null && openRequestIdRef.current !== bootstrapReqId) {
          return;
        }
        const reqId = bootstrapReqId ?? ++openRequestIdRef.current;
        if (bootstrapReqId === null) {
          setSessionLoadingSync(true, true);
        }
        try {
          const snap = await api.loadSession(
            hashSid,
            undefined,
            false,
            readSessionConfigPrefs(hashSid),
            getAdaptiveMessageLimit()
          );
          if (openRequestIdRef.current !== reqId) return;
          if (!versionTrackerRef.current.shouldApplySnapshot(snap.sessionId, snap.stateVersion, snap.bootId)) {
            return;
          }
          setActiveSessionSync(snap);
          syncPendingFromSnapshot(snap);
          prevRunningRef.current = snap.isRunning;
          const workspaceChanged = Boolean(snap.cwd && snap.cwd !== selectedWorkspaceRef.current);
          if (snap.cwd) setSelectedWorkspaceSync(snap.cwd);
          // Receive fresh post-subscribe snapshot so streaming deltas in the HTTP->WS gap are never lost (R49-02)
          wsRef.current?.send({
            type: 'subscribe',
            sessionId: snap.sessionId,
            messageLimit: getAdaptiveMessageLimit(),
          });
          if (!workspaceChanged) {
            void refreshGitStatus(snap.cwd);
          }
        } catch {
          if (openRequestIdRef.current === reqId) {
            writeSessionIdToHash(null);
          }
        } finally {
          if (openRequestIdRef.current === reqId) {
            setSessionLoadingSync(false);
          }
        }
      }
    } finally {
      if (bootstrapReqId !== null && openRequestIdRef.current === bootstrapReqId) {
        setSessionLoadingSync(false);
      }
    }
  }, [
    refreshAppearance,
    refreshGitStatus,
    refreshPromptSnippets,
    setActiveSessionSync,
    setSelectedWorkspaceSync,
    setSessionLoadingSync,
    syncPendingFromSnapshot,
  ]);

  // Initial auth check
  useEffect(() => {
    void api
      .checkAuth()
      .then((res) => {
        setAuthenticated(res.authenticated);
        if (res.authenticated) {
          setUsageUpdatedAtMs(Date.now());
        }
      })
      .catch(() => setAuthenticated(false))
      .finally(() => setAuthChecked(true));
  }, []);

  // Bootstrap + WebSocket lifecycle when authenticated
  useEffect(() => {
    if (!authenticated) {
      openRequestIdRef.current += 1;
      sessionsReqIdRef.current += 1;
      setSessionLoadingSync(false);
      setSessionsLoading(false);
      sessionsRef.current = [];
      setSessions([]);
      setSessionsScope(null);
      setAppearanceSynced(false);
      setAppearanceSyncSeq(0);
      wsRef.current?.disconnect();
      wsRef.current = null;
      return;
    }

    void refreshBootstrap().catch((err) => {
      showError(err instanceof Error ? err.message : String(err));
    });

    const handleWsMessage = (msg: ServerWsMessage) => {
      switch (msg.type) {
        case 'pong':
          break;
        case 'acp_status':
          if (msg.bootId) {
            wsBootEpochRef.current += 1;
            versionTrackerRef.current.syncBootId(msg.bootId);
          }
          setStatus((prev) =>
            prev
              ? {
                  ...prev,
                  acpConnected: msg.connected,
                  agyVersion: msg.version || prev.agyVersion,
                  ...(msg.bootId ? { bootId: msg.bootId } : {}),
                }
              : prev
          );
          if (msg.error) showError(msg.error);
          break;
        case 'quota_updated':
          setUsage((curr) => pickNewerUsage(curr, msg.usage));
          setUsageUpdatedAtMs(Date.now());
          break;
        case 'pending_sync': {
          setGlobalPermissions(msg.permissions);
          setGlobalElicitations(msg.elicitations);
          const permBySession = new Map<string, number>();
          for (const p of msg.permissions) {
            permBySession.set(p.sessionId, (permBySession.get(p.sessionId) || 0) + 1);
          }
          const elicitBySession = new Map<string, number>();
          for (const e of msg.elicitations) {
            elicitBySession.set(e.sessionId, (elicitBySession.get(e.sessionId) || 0) + 1);
          }
          setSessions((prev) =>
            prev.map((s) => ({
              ...s,
              pendingPermissionCount: permBySession.get(s.sessionId) || 0,
              pendingElicitationCount: elicitBySession.get(s.sessionId) || 0,
            }))
          );
          updateActiveSession((prev) => {
            if (!prev) return prev;
            return {
              ...prev,
              pendingPermissions: msg.permissions.filter((p) => p.sessionId === prev.sessionId),
              pendingElicitations: msg.elicitations.filter((e) => e.sessionId === prev.sessionId),
            };
          });
          break;
        }
        case 'session_snapshot':
          if (
            !versionTrackerRef.current.shouldApplySnapshot(
              msg.snapshot.sessionId,
              msg.snapshot.stateVersion,
              msg.bootId ?? msg.snapshot.bootId
            )
          ) {
            break;
          }
          if (msg.snapshot.serverNow) {
            updateClockOffset(msg.snapshot.serverNow);
          }
          if (msg.snapshot.sessionId === activeSessionIdRef.current) {
            invalidateOlderMessagesLoad();
            updateActiveSession((prev) => {
              const merged = mergeIncomingSessionSnapshot(prev, msg.snapshot);
              activeSessionIdRef.current = merged.sessionId;
              activeSessionMetaRef.current = { title: merged.title, cwd: merged.cwd };
              activeSessionConfigRef.current = merged.configOptions || [];
              return merged;
            });
            prevRunningRef.current = msg.snapshot.isRunning;
            // Reconcile stored per-session prefs with authoritative server snapshot (clears any rejected optimistic write)
            const stored = readSessionConfigPrefs(msg.snapshot.sessionId);
            if ((stored.model || stored.thoughtLevel) && msg.snapshot.configOptions.length > 0) {
              const authModel = msg.snapshot.configOptions.find(
                (o) => o.id === 'model' || o.category === 'model'
              )?.currentValue;
              const authThought = msg.snapshot.configOptions.find(
                (o) => o.id === 'thought_level' || o.category === 'thought_level'
              )?.currentValue;
              if (
                (stored.model && authModel && stored.model !== authModel) ||
                (stored.thoughtLevel && authThought && stored.thoughtLevel !== authThought)
              ) {
                writeSessionConfigPrefs(msg.snapshot.sessionId, {
                  model: stored.model ? authModel : undefined,
                  thoughtLevel: stored.thoughtLevel ? authThought : undefined,
                });
              }
            }
          }
          setSessions((prev) =>
            prev.map((s) =>
              s.sessionId === msg.snapshot.sessionId
                ? {
                    ...s,
                    title: msg.snapshot.title || s.title,
                    isRunning: msg.snapshot.isRunning,
                    pendingPermissionCount: msg.snapshot.pendingPermissions.length,
                    pendingElicitationCount: (msg.snapshot.pendingElicitations || []).length,
                  }
                : s
            )
          );
          syncPendingFromSnapshot(msg.snapshot);
          if (inFlightPromptAcksRef.current.size > 0) {
            const snapBootId = msg.bootId ?? msg.snapshot.bootId;
            for (const m of msg.snapshot.messages) {
              if (m.clientMessageId) {
                confirmInFlightPrompt(msg.snapshot.sessionId, m, {
                  bootId: snapBootId,
                  stateVersion: msg.snapshot.stateVersion,
                  isRunning: msg.snapshot.isRunning,
                });
              }
            }
          }
          break;
        case 'session_delta': {
          const isCurrent = msg.sessionId === activeSessionIdRef.current;
          const deltaStateVersion =
            msg.patch.kind === 'running_state' && typeof msg.patch.stateVersion === 'number'
              ? msg.patch.stateVersion
              : undefined;
          if (!versionTrackerRef.current.shouldApplyDelta(msg.sessionId, deltaStateVersion, msg.bootId)) {
            break;
          }
          if (isCurrent) {
            if (msg.patch.kind === 'metadata_update' && msg.patch.title) {
              activeSessionMetaRef.current = { ...activeSessionMetaRef.current, title: msg.patch.title };
            }
            const turnJustFinished =
              msg.patch.kind === 'running_state' && prevRunningRef.current && !msg.patch.isRunning;
            if (msg.patch.kind === 'running_state') {
              prevRunningRef.current = msg.patch.isRunning;
              if (msg.patch.serverNow) {
                updateClockOffset(msg.patch.serverNow);
              }
            }
            updateActiveSession((prev) => {
              if (!prev || prev.sessionId !== msg.sessionId) return prev;
              return applySessionDelta(prev, msg.patch);
            });
            if (msg.patch.kind === 'message_append') {
              confirmInFlightPrompt(msg.sessionId, msg.patch.message, { bootId: msg.bootId }, true);
            }
            if (turnJustFinished) {
              const turnError =
                msg.patch.kind === 'running_state' && msg.patch.lastError ? msg.patch.lastError : null;
              if (!document.hidden) {
                notifySessionRead(msg.sessionId, true);
              }
              playNotificationChime(turnError ? 'permission' : 'done', soundVolumeRef.current);
              if (document.hidden && desktopNotificationsEnabledRef.current) {
                showBrowserNotification(
                  turnError ? 'AGY 执行出错' : 'AGY 任务完成',
                  turnError || activeSessionMetaRef.current.title || '会话已执行完成'
                );
              }
              if (activeSessionMetaRef.current.cwd) {
                void refreshGitStatus(activeSessionMetaRef.current.cwd);
              }
            }
          }
          if (msg.patch.kind === 'metadata_update' && msg.patch.title) {
            const newTitle = msg.patch.title;
            setSessions((prev) =>
              prev.map((s) => (s.sessionId === msg.sessionId ? { ...s, title: newTitle } : s))
            );
          }
          if (msg.patch.kind === 'running_state') {
            recordSessionRunEpoch(msg.sessionId);
            const running = msg.patch.isRunning;
            setSessions((prev) =>
              prev.map((s) => (s.sessionId === msg.sessionId ? { ...s, isRunning: running } : s))
            );
          }
          break;
        }
        case 'session_run_sync': {
          recordSessionRunEpoch();
          const synced = updateSessionActivity((prev) =>
            applySessionRunSync(
              prev,
              {
                runningSessionIds: msg.runningSessionIds,
                recentFinishes: msg.recentFinishes,
                recentReads: msg.recentReads,
                bootId: msg.bootId,
              },
              activeSessionIdRef.current
            )
          );
          setSessions((prev) =>
            prev.map((s) => {
              const running = Boolean(synced.runningIds[s.sessionId]);
              return s.isRunning === running ? s : { ...s, isRunning: running };
            })
          );
          break;
        }
        case 'session_read': {
          recordSessionRunEpoch(msg.sessionId);
          updateSessionActivity((prev) =>
            applySessionRead(prev, { sessionId: msg.sessionId, readAt: msg.readAt })
          );
          removeStoredSessionUnread(msg.sessionId);
          setBackgroundNotice((curr) => (curr?.sessionId === msg.sessionId ? null : curr));
          break;
        }
        case 'session_run_state': {
          recordSessionRunEpoch(msg.sessionId);
          const activeId = activeSessionIdRef.current;
          const prevActivity = sessionActivityRef.current;
          const { next, newlyUnreadStatus } = applySessionRunState(
            prevActivity,
            {
              sessionId: msg.sessionId,
              isRunning: msg.isRunning,
              turnStatus: msg.turnStatus,
              updatedAt: msg.updatedAt,
              bootId: msg.bootId,
            },
            activeId
          );
          if (next !== prevActivity) {
            sessionActivityRef.current = next;
            setSessionActivity(next);
          }
          setSessions((prev) =>
            prev.map((s) =>
              s.sessionId === msg.sessionId
                ? {
                    ...s,
                    isRunning: msg.isRunning,
                    ...(msg.updatedAt ? { updatedAt: msg.updatedAt } : {}),
                  }
                : s
            )
          );
          // Background session finished (non-active session only; active session chimes via session_delta)
          if (newlyUnreadStatus && msg.sessionId !== activeId) {
            const matched = sessionsRef.current.find((s) => s.sessionId === msg.sessionId);
            const resolvedTitle = matched?.title || msg.title || '后台会话';
            const resolvedWsName = matched?.workspaceName || msg.workspaceName;
            showBackgroundNotice({
              sessionId: msg.sessionId,
              title: resolvedTitle,
              workspaceName: resolvedWsName,
              cwd: matched?.cwd,
              status: newlyUnreadStatus,
            });
            playNotificationChime(newlyUnreadStatus === 'failed' ? 'permission' : 'done', soundVolumeRef.current);
            if (document.hidden && desktopNotificationsEnabledRef.current) {
              showBrowserNotification(
                newlyUnreadStatus === 'failed' ? 'AGY 后台任务出错' : 'AGY 后台任务完成',
                resolvedWsName ? `${resolvedWsName} · ${resolvedTitle}` : resolvedTitle,
                () => {
                  void openSessionRef.current?.(msg.sessionId, matched?.cwd);
                }
              );
            }
          }
          break;
        }
        case 'permission_requested':
          setGlobalPermissions((prev) => {
            if (prev.some((p) => p.requestId === msg.permission.requestId)) return prev;
            return [...prev, msg.permission];
          });
          setSessions((prev) =>
            prev.map((s) =>
              s.sessionId === msg.permission.sessionId
                ? { ...s, pendingPermissionCount: (s.pendingPermissionCount || 0) + 1 }
                : s
            )
          );
          updateActiveSession((prev) => {
            if (!prev || prev.sessionId !== msg.permission.sessionId) return prev;
            if (prev.pendingPermissions.some((p) => p.requestId === msg.permission.requestId)) return prev;
            return { ...prev, pendingPermissions: [...prev.pendingPermissions, msg.permission] };
          });
          playNotificationChime('permission', soundVolumeRef.current);
          if (desktopNotificationsEnabledRef.current) {
            showBrowserNotification(
              'AGY 需要权限审批',
              msg.permission.toolCall.title || '请确认是否允许执行该操作'
            );
          }
          break;
        case 'permission_resolved':
          setGlobalPermissions((prev) => prev.filter((p) => p.requestId !== msg.requestId));
          setSessions((prev) =>
            prev.map((s) =>
              s.sessionId === msg.sessionId
                ? { ...s, pendingPermissionCount: Math.max(0, (s.pendingPermissionCount || 1) - 1) }
                : s
            )
          );
          updateActiveSession((prev) => {
            if (!prev || prev.sessionId !== msg.sessionId) return prev;
            return {
              ...prev,
              pendingPermissions: prev.pendingPermissions.filter((p) => p.requestId !== msg.requestId),
            };
          });
          break;
        case 'elicitation_requested':
          setGlobalElicitations((prev) => {
            if (prev.some((e) => e.requestId === msg.elicitation.requestId)) return prev;
            return [...prev, msg.elicitation];
          });
          setSessions((prev) =>
            prev.map((s) =>
              s.sessionId === msg.elicitation.sessionId
                ? { ...s, pendingElicitationCount: (s.pendingElicitationCount || 0) + 1 }
                : s
            )
          );
          updateActiveSession((prev) => {
            if (!prev || prev.sessionId !== msg.elicitation.sessionId) return prev;
            if ((prev.pendingElicitations || []).some((e) => e.requestId === msg.elicitation.requestId)) {
              return prev;
            }
            return {
              ...prev,
              pendingElicitations: [...(prev.pendingElicitations || []), msg.elicitation],
            };
          });
          playNotificationChime('permission', soundVolumeRef.current);
          if (desktopNotificationsEnabledRef.current) {
            showBrowserNotification(
              'AGY 需要你回答问题',
              msg.elicitation.message || '请在控制台选择或填写回答'
            );
          }
          break;
        case 'elicitation_resolved':
          setGlobalElicitations((prev) => prev.filter((e) => e.requestId !== msg.requestId));
          setSessions((prev) =>
            prev.map((s) =>
              s.sessionId === msg.sessionId
                ? { ...s, pendingElicitationCount: Math.max(0, (s.pendingElicitationCount || 1) - 1) }
                : s
            )
          );
          updateActiveSession((prev) => {
            if (!prev || prev.sessionId !== msg.sessionId) return prev;
            return {
              ...prev,
              pendingElicitations: (prev.pendingElicitations || []).filter(
                (e) => e.requestId !== msg.requestId
              ),
            };
          });
          break;
        case 'error':
          showError(msg.message);
          break;
      }
    };

    const client = new ReconnectingWsClient(
      handleWsMessage,
      (connected) => {
        setWsConnected(connected);
        if (connected && activeSessionIdRef.current) {
          // Auto-resubscribe on mobile wake/reconnect to recover buffered stream, pending approvals, & session prefs
          client.send({
            type: 'subscribe',
            sessionId: activeSessionIdRef.current,
            messageLimit: getAdaptiveMessageLimit(),
            preferredConfig: readSessionConfigPrefs(activeSessionIdRef.current),
          });
          notifySessionRead(activeSessionIdRef.current);
        }
      },
      () => {
        // After repeated WS handshake failures, check whether session cookie expired/revoked
        void api
          .checkAuth()
          .then((res) => {
            if (!res.authenticated) {
              setAuthenticated(false);
            }
          })
          .catch(() => {});
      }
    );
    wsRef.current = client;
    client.connect();

    // Also re-sync snapshot & cached quota immediately when mobile/desktop tab returns to foreground
    const onVisibility = () => {
      if (document.hidden) return;
      client.probeOrReconnect();
      client.send({ type: 'sync_quota' });
      void refreshPromptSnippets();
      void refreshAppearance();
      if (activeSessionIdRef.current) {
        updateSessionActivity((prev) => clearSessionUnread(prev, activeSessionIdRef.current));
        removeStoredSessionUnread(activeSessionIdRef.current);
        notifySessionRead(activeSessionIdRef.current);
        client.send({
          type: 'subscribe',
          sessionId: activeSessionIdRef.current,
          messageLimit: getAdaptiveMessageLimit(),
          preferredConfig: readSessionConfigPrefs(activeSessionIdRef.current),
        });
      }
    };
    const onWindowFocus = () => {
      if (activeSessionIdRef.current) {
        updateSessionActivity((prev) => clearSessionUnread(prev, activeSessionIdRef.current));
        removeStoredSessionUnread(activeSessionIdRef.current);
        notifySessionRead(activeSessionIdRef.current);
      }
    };
    const onStorage = (e: StorageEvent) => {
      if (e.key === PROMPT_SNIPPETS_STORAGE_KEY && e.newValue && !snippetsCoordinatorRef.current.isWriteInFlight()) {
        const parsed = parseCachedPromptSnippetsState(e.newValue);
        if (parsed) {
          promptSnippetsRef.current = parsed.snippets;
          snippetsPendingSyncRef.current = parsed.pendingSync;
          setPromptSnippets(parsed.snippets);
          if (parsed.pendingSync) {
            setPromptSnippetsSynced(false);
          } else {
            promptSnippetsSyncErrorRef.current = null;
            setPromptSnippetsSyncError(null);
          }
        }
      }
      if (
        e.key === SYNCED_APPEARANCE_STORAGE_KEY &&
        e.newValue &&
        !appearanceCoordinatorRef.current.isWriteInFlight()
      ) {
        const parsed = parseCachedAppearanceState(e.newValue);
        if (parsed) {
          appearanceConfigRef.current = parsed.config;
          appearancePendingSyncRef.current = parsed.pendingSync;
          setAppearanceConfig(parsed.config);
          if (parsed.pendingSync) {
            setAppearanceSynced(false);
          }
        }
      }
      if (e.key === DESKTOP_NOTIFICATION_STORAGE_KEY || e.key === null) {
        const nextEnabled = parseDesktopNotificationEnabled(e.newValue);
        desktopNotificationsEnabledRef.current = nextEnabled;
        setDesktopNotificationsEnabled(nextEnabled);
      }
      if (e.key !== null && e.key !== UNREAD_SESSIONS_STORAGE_KEY) return;
      const incoming = parseStoredUnreadSessions(e.newValue);
      const activeId = activeSessionIdRef.current;
      const { next, shouldClearActiveInStorage } = syncUnreadFromStorage(
        sessionActivityRef.current,
        incoming,
        { activeSessionId: activeId, isDocumentVisible: !document.hidden }
      );
      if (next !== sessionActivityRef.current) {
        sessionActivityRef.current = next;
        setSessionActivity(next);
      }
      if (shouldClearActiveInStorage && activeId) {
        removeStoredSessionUnread(activeId);
      }
      setBackgroundNotice((curr) => (curr && !(curr.sessionId in incoming) ? null : curr));
    };
    document.addEventListener('visibilitychange', onVisibility);
    window.addEventListener('focus', onWindowFocus);
    window.addEventListener('storage', onStorage);

    return () => {
      document.removeEventListener('visibilitychange', onVisibility);
      window.removeEventListener('focus', onWindowFocus);
      window.removeEventListener('storage', onStorage);
      client.disconnect();
      wsRef.current = null;
    };
  }, [
    authenticated,
    confirmInFlightPrompt,
    invalidateOlderMessagesLoad,
    notifySessionRead,
    recordSessionRunEpoch,
    refreshBootstrap,
    refreshGitStatus,
    refreshPromptSnippets,
    refreshAppearance,
    setActiveSessionSync,
    setSessionLoadingSync,
    showBackgroundNotice,
    showError,
    syncPendingFromSnapshot,
    updateActiveSession,
    updateClockOffset,
    updateSessionActivity,
  ]);

  // Reload sessions + git status whenever workspace or filter changes
  // (selectedWorkspaceRef & showAllWorkspacesRef are kept in sync synchronously by *Sync setters;
  // never overwrite them from a passive useEffect or fast switches can rewind newer ref values)
  useEffect(() => {
    if (!authenticated) return;
    if (!selectedWorkspace) {
      sessionsReqIdRef.current += 1;
      gitStatusReqIdRef.current += 1;
      if (!showAllWorkspacesSessions) {
        sessionsRef.current = [];
        setSessions([]);
        setSessionsScope(null);
      }
      setSessionsLoading(false);
      setGitStatus(null);
      return;
    }
    try {
      localStorage.setItem('agy_webui_workspace', selectedWorkspace);
    } catch {
      // ignore
    }
    void refreshSessions(selectedWorkspace, showAllWorkspacesSessions);
    void refreshGitStatus(selectedWorkspace);
  }, [authenticated, selectedWorkspace, showAllWorkspacesSessions, refreshSessions, refreshGitStatus]);

  const login = useCallback(async (token: string) => {
    await api.login(token);
    setToastError(null);
    setAuthenticated(true);
    setUsageUpdatedAtMs(Date.now());
  }, []);

  const logout = useCallback(
    async (
      scope: 'current' | 'all' = 'current',
      signal?: AbortSignal
    ): Promise<{ ok: boolean; aborted?: boolean; error?: string }> => {
      let postLogoutWarning: string | null = null;
      try {
        await api.logout(scope, 10_000, signal);
      } catch (err) {
        if (signal?.aborted || (err instanceof DOMException && err.name === 'AbortError')) {
          return { ok: false, aborted: true };
        }
        if (err instanceof ApiError && err.status === 401) {
          // Server already treats this session as invalid; proceed to clear local state cleanly
        } else if (err instanceof ApiError && err.status === 500 && err.persisted === false) {
          // Server revoked in-process signing key, closed WS, and cleared cookie; surface epoch persistence warning on LoginScreen
          postLogoutWarning = err.message;
        } else {
          const msg =
            err instanceof Error && err.message
              ? err.message
              : '退出请求失败，未能确认服务端已撤销登录凭证（请检查网络后重试）';
          return { ok: false, error: msg };
        }
      }
      openRequestIdRef.current += 1;
      sessionsReqIdRef.current += 1;
      gitStatusReqIdRef.current += 1;
      setSessionsLoading(false);
      invalidateOlderMessagesLoad();
      setAuthenticated(false);
      setActiveSessionSync(null);
      setStatus(null);
      setUsage(null);
      setUsageUpdatedAtMs(Date.now());
      writeStoredUsage(null);
      setDraftConfigOptions([]);
      setDraftModes(null);
      statusDefaultsRef.current = { configOptions: [], modes: null };
      draftOverridesRef.current = {};
      sessionsRef.current = [];
      setSessions([]);
      setSessionsScope(null);
      runStateSessionEpochRef.current.clear();
      recordSessionRunEpoch();
      updateSessionActivity(() => ({ runningIds: {}, unreadBySession: {}, bootId: null }));
      writeStoredUnreadSessions({});
      dismissBackgroundNotice();
      setGlobalPermissions([]);
      setGlobalElicitations([]);
      setGitStatus(null);
      setInfoModalTab(null);
      prevRunningRef.current = false;
      versionTrackerRef.current.reset();
      pendingPromptAttemptRef.current = null;
      writeSessionIdToHash(null);
      if (postLogoutWarning) {
        showError(postLogoutWarning);
      }
      return { ok: true };
    },
    [dismissBackgroundNotice, invalidateOlderMessagesLoad, recordSessionRunEpoch, setActiveSessionSync, showError, updateSessionActivity]
  );

  /**
   * Enters a local draft session without calling ACP `session/new` yet,
   * preventing empty/zombie sessions from piling up until the first message is actually sent.
   */
  const startDraftSession = useCallback(() => {
    openRequestIdRef.current += 1;
    // Clear any in-flight history-load indicator immediately so draft view & composer unlock (R49-03)
    setSessionLoadingSync(false);
    invalidateOlderMessagesLoad();
    pendingPromptAttemptRef.current = null;
    const prevId = activeSessionIdRef.current;
    if (prevId) {
      wsRef.current?.send({ type: 'unsubscribe', sessionId: prevId });
    }
    setActiveSessionSync(null);
    prevRunningRef.current = false;
    draftOverridesRef.current = {};
    // Reset draft selectors to settings.json defaults so previous session overrides never bleed into new sessions
    if (statusDefaultsRef.current.configOptions.length > 0) {
      setDraftConfigOptions(statusDefaultsRef.current.configOptions);
    }
    if (statusDefaultsRef.current.modes) {
      setDraftModes(statusDefaultsRef.current.modes);
    }
    writeSessionIdToHash(null);
  }, [invalidateOlderMessagesLoad, setActiveSessionSync, setSessionLoadingSync]);

  const selectWorkspace = useCallback(
    (nextPath: string) => {
      if (!nextPath) return;
      const prevSelected = selectedWorkspaceRef.current;
      const changed = !prevSelected || !isSameWorkspacePath(nextPath, prevSelected);
      if (changed || nextPath !== prevSelected) {
        setSelectedWorkspaceSync(nextPath);
      }
      const activeCwd = activeSessionMetaRef.current.cwd;
      const activeDiffersFromTarget = Boolean(
        activeSessionIdRef.current && activeCwd && !isSameWorkspacePath(activeCwd, nextPath)
      );
      if (changed || activeDiffersFromTarget) {
        startDraftSession();
      }
    },
    [setSelectedWorkspaceSync, startDraftSession]
  );

  const openSession = useCallback(
    async (
      sessionId: string,
      cwd?: string,
      forceReload = false,
      options?: {
        wrapWorkspaceCommit?: (targetCwd: string, commit: () => boolean) => void;
        wrapSessionCommit?: (commit: () => boolean) => void;
      }
    ) => {
      if (!forceReload && activeSessionIdRef.current === sessionId) {
        openRequestIdRef.current += 1;
        setSessionLoadingSync(false);
        if (window.location.hash !== `#s=${sessionId}`) {
          writeSessionIdToHash(sessionId);
        }
        return;
      }
      const reqId = ++openRequestIdRef.current;
      invalidateOlderMessagesLoad();
      const targetPendingId = activeSessionIdRef.current !== sessionId ? sessionId : null;
      setSessionLoadingSync(true, false, targetPendingId);
      let deferredCommit = false;
      try {
        let snap = await api.loadSession(
          sessionId,
          cwd,
          forceReload,
          readSessionConfigPrefs(sessionId),
          getAdaptiveMessageLimit()
        );
        if (openRequestIdRef.current !== reqId) return;
        if (!versionTrackerRef.current.shouldApplySnapshot(snap.sessionId, snap.stateVersion, snap.bootId)) {
          // Validate snapshot BEFORE unsubscribing the current visible session or clearing pending state (R12-04).
          // Retry once on the active server generation; if still stale, keep the current session intact.
          const retrySnap = await api.loadSession(
            sessionId,
            cwd,
            forceReload,
            readSessionConfigPrefs(sessionId),
            getAdaptiveMessageLimit()
          );
          if (openRequestIdRef.current !== reqId) return;
          if (
            !versionTrackerRef.current.shouldApplySnapshot(
              retrySnap.sessionId,
              retrySnap.stateVersion,
              retrySnap.bootId
            )
          ) {
            showError('会话快照已过期，切换未完成，请稍后重试');
            return;
          }
          snap = retrySnap;
        }
        const prevId = activeSessionIdRef.current;
        const prevSelected = selectedWorkspaceRef.current;
        const workspaceChanged = Boolean(
          snap.cwd && (!prevSelected || !isSameWorkspacePath(snap.cwd, prevSelected))
        );
        const sessionChanged = prevId !== snap.sessionId;
        const commitLoadedSession = (): boolean => {
          if (openRequestIdRef.current !== reqId) return false;
          if (prevId && prevId !== snap.sessionId) {
            wsRef.current?.send({ type: 'unsubscribe', sessionId: prevId });
            pendingPromptAttemptRef.current = null;
          }
          setActiveSessionSync(snap);
          syncPendingFromSnapshot(snap);
          prevRunningRef.current = snap.isRunning;
          writeSessionIdToHash(snap.sessionId);
          if (workspaceChanged) {
            setSelectedWorkspaceSync(snap.cwd);
          }
          setSessionLoadingSync(false);
          // Receive fresh post-subscribe snapshot so streaming deltas in the HTTP->WS gap are never lost (R49-02)
          wsRef.current?.send({
            type: 'subscribe',
            sessionId: snap.sessionId,
            messageLimit: getAdaptiveMessageLimit(),
          });
          if (!workspaceChanged) {
            void refreshGitStatus(snap.cwd);
          }
          return true;
        };

        if (workspaceChanged && options?.wrapWorkspaceCommit && snap.cwd) {
          deferredCommit = true;
          options.wrapWorkspaceCommit(snap.cwd, commitLoadedSession);
        } else if (sessionChanged && options?.wrapSessionCommit) {
          deferredCommit = true;
          options.wrapSessionCommit(commitLoadedSession);
        } else {
          commitLoadedSession();
        }
      } catch (err) {
        if (openRequestIdRef.current === reqId) {
          showError(err instanceof Error ? err.message : String(err));
        }
      } finally {
        if (!deferredCommit && openRequestIdRef.current === reqId) {
          setSessionLoadingSync(false);
        }
      }
    },
    [
      invalidateOlderMessagesLoad,
      refreshGitStatus,
      setActiveSessionSync,
      setSelectedWorkspaceSync,
      setSessionLoadingSync,
      showError,
      syncPendingFromSnapshot,
    ]
  );

  /**
   * Explicitly reloads the currently open session from disk (recycling idle ACP if needed)
   * to pull new turns written by an external local `agy` CLI terminal.
   */
  const syncActiveSession = useCallback(async () => {
    const sid = activeSessionIdRef.current;
    if (!sid) return;
    await openSession(sid, activeSessionMetaRef.current.cwd || undefined, true);
  }, [openSession]);

  useEffect(() => {
    openSessionRef.current = openSession;
  }, [openSession]);

  const loadOlderMessages = useCallback(async (): Promise<boolean> => {
    if (loadingOlderRef.current) return false;
    const current = activeSessionRef.current;
    if (!current || !current.hasMoreMessages || current.messages.length === 0) return false;

    const reqId = ++olderMessagesReqIdRef.current;
    const targetSessionId = current.sessionId;
    const oldestId = current.messages[0].id;
    const baseBootId = current.bootId;
    loadingOlderRef.current = true;
    setLoadingOlderMessages(true);
    try {
      const page = await api.getOlderMessages(targetSessionId, oldestId, 10, current.cwd);
      if (olderMessagesReqIdRef.current !== reqId || activeSessionIdRef.current !== targetSessionId) {
        return false;
      }
      const bootChanged = Boolean(page.bootId && baseBootId && page.bootId !== baseBootId);
      if (page.cursorExpired || bootChanged) {
        // Server restarted or reloaded session with fresh message IDs: refresh snapshot to restore a valid cursor
        const fresh = await api.loadSession(
          targetSessionId,
          current.cwd,
          false,
          readSessionConfigPrefs(targetSessionId),
          getAdaptiveMessageLimit()
        );
        if (olderMessagesReqIdRef.current !== reqId || activeSessionIdRef.current !== targetSessionId) {
          return false;
        }
        if (!versionTrackerRef.current.shouldApplySnapshot(fresh.sessionId, fresh.stateVersion, fresh.bootId)) {
          return false;
        }
        setActiveSessionSync(fresh);
        syncPendingFromSnapshot(fresh);
        prevRunningRef.current = fresh.isRunning;
        return true;
      }
      updateActiveSession((prev) => {
        if (olderMessagesReqIdRef.current !== reqId) return prev;
        if (!prev || prev.sessionId !== targetSessionId) return prev;
        if (prev.messages[0]?.id !== oldestId) return prev;
        if (page.bootId && prev.bootId && page.bootId !== prev.bootId) return prev;
        return mergeOlderMessagesPage(prev, page);
      });
      return true;
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) {
        setAuthenticated(false);
      } else if (olderMessagesReqIdRef.current === reqId && activeSessionIdRef.current === targetSessionId) {
        showError(err instanceof Error ? err.message : String(err));
      }
      return false;
    } finally {
      if (olderMessagesReqIdRef.current === reqId) {
        loadingOlderRef.current = false;
        setLoadingOlderMessages(false);
      }
    }
  }, [setActiveSessionSync, showError, syncPendingFromSnapshot, updateActiveSession]);

  const loadNewerMessages = useCallback(async (): Promise<boolean> => {
    if (loadingNewerRef.current) return false;
    const current = activeSessionRef.current;
    if (!current || !current.hasNewerMessages || current.messages.length === 0) return false;

    const reqId = ++newerMessagesReqIdRef.current;
    const targetSessionId = current.sessionId;
    let newestId = current.messages[current.messages.length - 1].id;
    const baseBootId = current.bootId;
    loadingNewerRef.current = true;
    setLoadingNewerMessages(true);
    try {
      for (let catchupRound = 0; catchupRound <= MAX_TAIL_CATCHUP_ROUNDS; catchupRound += 1) {
        const reqBaseTailSeq = activeSessionRef.current?.tailObservationSeq ?? 0;
        const page = await api.getNewerMessages(targetSessionId, newestId, 10, current.cwd);
        if (newerMessagesReqIdRef.current !== reqId || activeSessionIdRef.current !== targetSessionId) {
          return false;
        }
        const bootChanged = Boolean(page.bootId && baseBootId && page.bootId !== baseBootId);
        if (page.cursorExpired || bootChanged) {
          const fresh = await api.loadSession(
            targetSessionId,
            current.cwd,
            false,
            readSessionConfigPrefs(targetSessionId),
            getAdaptiveMessageLimit()
          );
          if (newerMessagesReqIdRef.current !== reqId || activeSessionIdRef.current !== targetSessionId) {
            return false;
          }
          if (!versionTrackerRef.current.shouldApplySnapshot(fresh.sessionId, fresh.stateVersion, fresh.bootId)) {
            return false;
          }
          setActiveSessionSync(fresh);
          syncPendingFromSnapshot(fresh);
          prevRunningRef.current = fresh.isRunning;
          return true;
        }
        let mergedSnapshot: ClientSessionSnapshot | null = null;
        let didMerge = false;
        updateActiveSession((prev) => {
          if (newerMessagesReqIdRef.current !== reqId) return prev;
          if (!prev || prev.sessionId !== targetSessionId) return prev;
          if (prev.messages[prev.messages.length - 1]?.id !== newestId) return prev;
          if (page.bootId && prev.bootId && page.bootId !== prev.bootId) return prev;
          didMerge = true;
          mergedSnapshot = mergeNewerMessagesPage(prev, page, reqBaseTailSeq);
          return mergedSnapshot;
        });
        if (!didMerge || !mergedSnapshot) {
          return true;
        }
        const applied: ClientSessionSnapshot = mergedSnapshot;
        // If server reached its end-of-session but WS delivered newer message(s) while this page was
        // in flight (R38-01), immediately run a bounded catch-up fetch before leaving detached mode.
        if (!page.hasNewerMessages && applied.hasNewerMessages && catchupRound < MAX_TAIL_CATCHUP_ROUNDS) {
          const nextNewestId = applied.messages[applied.messages.length - 1]?.id;
          if (nextNewestId) {
            newestId = nextNewestId;
            continue;
          }
        }
        return true;
      }
      return true;
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) {
        setAuthenticated(false);
      } else if (newerMessagesReqIdRef.current === reqId && activeSessionIdRef.current === targetSessionId) {
        showError(err instanceof Error ? err.message : String(err));
      }
      return false;
    } finally {
      if (newerMessagesReqIdRef.current === reqId) {
        loadingNewerRef.current = false;
        setLoadingNewerMessages(false);
      }
    }
  }, [setActiveSessionSync, showError, syncPendingFromSnapshot, updateActiveSession]);

  const returnToLatest = useCallback(async (): Promise<boolean> => {
    const current = activeSessionRef.current;
    if (!current) return false;
    const targetSessionId = current.sessionId;
    const targetCwd = current.cwd;
    const reqId = ++newerMessagesReqIdRef.current;
    olderMessagesReqIdRef.current += 1;
    loadingOlderRef.current = false;
    setLoadingOlderMessages(false);
    loadingNewerRef.current = true;
    setLoadingNewerMessages(true);
    const reqBaseTailSeq = current.tailObservationSeq ?? 0;
    try {
      const fresh = await api.loadSession(
        targetSessionId,
        targetCwd,
        false,
        readSessionConfigPrefs(targetSessionId),
        getAdaptiveMessageLimit()
      );
      if (newerMessagesReqIdRef.current !== reqId || activeSessionIdRef.current !== targetSessionId) {
        return false;
      }
      if (!versionTrackerRef.current.shouldApplySnapshot(fresh.sessionId, fresh.stateVersion, fresh.bootId)) {
        return false;
      }
      if (fresh.serverNow) {
        updateClockOffset(fresh.serverNow);
      }
      updateActiveSession((prev) => {
        const merged = mergeReturnToLatestSnapshot(prev, fresh, reqBaseTailSeq);
        activeSessionIdRef.current = merged.sessionId;
        activeSessionMetaRef.current = { title: merged.title, cwd: merged.cwd };
        activeSessionConfigRef.current = merged.configOptions || [];
        return merged;
      });
      syncPendingFromSnapshot(fresh);
      prevRunningRef.current = fresh.isRunning;
      updateSessionActivity((prev) => clearSessionUnread(prev, fresh.sessionId));
      removeStoredSessionUnread(fresh.sessionId);
      notifySessionRead(fresh.sessionId);
      setBackgroundNotice((curr) => (curr?.sessionId === fresh.sessionId ? null : curr));

      // Catch up if a WS message_append arrived while loadSession was in flight (R38-01, R39-01)
      for (let catchupRound = 0; catchupRound < MAX_TAIL_CATCHUP_ROUNDS; catchupRound += 1) {
        const snap = activeSessionRef.current;
        if (!snap || snap.sessionId !== targetSessionId || !snap.hasNewerMessages) break;
        const tailId = snap.messages[snap.messages.length - 1]?.id;
        if (!tailId) break;
        const catchupBaseTailSeq = snap.tailObservationSeq ?? 0;
        try {
          const page = await api.getNewerMessages(targetSessionId, tailId, 10, targetCwd);
          if (newerMessagesReqIdRef.current !== reqId || activeSessionIdRef.current !== targetSessionId) {
            return false;
          }
          if (page.cursorExpired || (page.bootId && snap.bootId && page.bootId !== snap.bootId)) {
            break;
          }
          updateActiveSession((prev) => {
            if (newerMessagesReqIdRef.current !== reqId) return prev;
            if (!prev || prev.sessionId !== targetSessionId) return prev;
            if (prev.messages[prev.messages.length - 1]?.id !== tailId) return prev;
            if (page.bootId && prev.bootId && page.bootId !== prev.bootId) return prev;
            return mergeNewerMessagesPage(prev, page, catchupBaseTailSeq);
          });
        } catch {
          break;
        }
      }

      // Explicitly signal ChatArea to pin to bottom even when old detached window overlapped the tail (R38-03)
      setPinBottomSeq((n) => n + 1);
      return true;
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) {
        setAuthenticated(false);
      } else if (newerMessagesReqIdRef.current === reqId && activeSessionIdRef.current === targetSessionId) {
        showError(err instanceof Error ? err.message : String(err));
      }
      return false;
    } finally {
      if (newerMessagesReqIdRef.current === reqId) {
        loadingNewerRef.current = false;
        setLoadingNewerMessages(false);
      }
    }
  }, [
    notifySessionRead,
    showError,
    syncPendingFromSnapshot,
    updateActiveSession,
    updateClockOffset,
    updateSessionActivity,
  ]);

  const loadMessagesUntil = useCallback(
    async (targetMessageId: string): Promise<{ ok: boolean; aborted?: boolean; error?: string }> => {
      if (!targetMessageId) return { ok: false, error: '无效的目标消息' };
      const current = activeSessionRef.current;
      if (!current) return { ok: false, error: '当前没有打开的会话' };
      if (current.messages.some((m) => m.id === targetMessageId)) {
        return { ok: true };
      }
      if ((!current.hasMoreMessages && !current.hasNewerMessages) || current.messages.length === 0) {
        return { ok: false, error: '当前会话中未找到目标消息' };
      }

      // Supersede any passive top/bottom page load so jump loading stays single-flight and bounded O(1)
      const reqId = ++olderMessagesReqIdRef.current;
      newerMessagesReqIdRef.current += 1;
      loadingNewerRef.current = false;
      setLoadingNewerMessages(false);
      const targetSessionId = current.sessionId;
      const targetCwd = current.cwd;
      const initialOldestId = current.messages[0].id;
      const initialNewestId = current.messages[current.messages.length - 1].id;
      const wasDetached = Boolean(current.hasNewerMessages);
      const baseBootId = current.bootId;
      const reqBaseTailSeq = current.tailObservationSeq ?? 0;
      loadingOlderRef.current = true;
      setLoadingOlderMessages(true);

      try {
        const page = await api.getMessagesUntil(targetSessionId, initialOldestId, targetMessageId, {
          after: wasDetached ? initialNewestId : undefined,
          cwd: targetCwd,
        });
        if (olderMessagesReqIdRef.current !== reqId || activeSessionIdRef.current !== targetSessionId) {
          return { ok: false, aborted: true };
        }
        const bootChanged = Boolean(page.bootId && baseBootId && page.bootId !== baseBootId);
        if (page.cursorExpired || bootChanged) {
          const fresh = await api.loadSession(
            targetSessionId,
            targetCwd,
            false,
            readSessionConfigPrefs(targetSessionId),
            getAdaptiveMessageLimit()
          );
          if (olderMessagesReqIdRef.current !== reqId || activeSessionIdRef.current !== targetSessionId) {
            return { ok: false, aborted: true };
          }
          if (!versionTrackerRef.current.shouldApplySnapshot(fresh.sessionId, fresh.stateVersion, fresh.bootId)) {
            return { ok: false, error: '会话快照已过期，请刷新后重试' };
          }
          setActiveSessionSync(fresh);
          syncPendingFromSnapshot(fresh);
          prevRunningRef.current = fresh.isRunning;
          if (fresh.messages.some((m) => m.id === targetMessageId)) {
            return { ok: true };
          }
          return { ok: false, error: '会话记录已重新同步，请刷新目录或搜索结果后重试' };
        }

        if (page.windowMode === 'around') {
          updateActiveSession((prev) => {
            if (olderMessagesReqIdRef.current !== reqId) return prev;
            if (!prev || prev.sessionId !== targetSessionId) return prev;
            if (page.bootId && prev.bootId && page.bootId !== prev.bootId) return prev;
            return mergeAroundMessagesPage(prev, page, reqBaseTailSeq);
          });
        } else if (page.messages.length > 0 && page.direction === 'after') {
          updateActiveSession((prev) => {
            if (olderMessagesReqIdRef.current !== reqId) return prev;
            if (!prev || prev.sessionId !== targetSessionId) return prev;
            if (prev.messages[prev.messages.length - 1]?.id !== initialNewestId) return prev;
            if (page.bootId && prev.bootId && page.bootId !== prev.bootId) return prev;
            return mergeNewerMessagesPage(prev, page, reqBaseTailSeq);
          });
        } else if (page.messages.length > 0) {
          updateActiveSession((prev) => {
            if (olderMessagesReqIdRef.current !== reqId) return prev;
            if (!prev || prev.sessionId !== targetSessionId) return prev;
            if (prev.messages[0]?.id !== initialOldestId) return prev;
            if (page.bootId && prev.bootId && page.bootId !== prev.bootId) return prev;
            return mergeOlderMessagesPage(prev, page);
          });
        }

        const latest = activeSessionRef.current;
        const found =
          Boolean(page.reachedTarget) ||
          page.messages.some((m) => m.id === targetMessageId) ||
          Boolean(latest?.sessionId === targetSessionId && latest.messages.some((m) => m.id === targetMessageId));
        if (!found) {
          return { ok: false, error: '未能定位到目标消息，请刷新目录或搜索结果后重试' };
        }
        return { ok: true };
      } catch (err) {
        if (err instanceof ApiError && err.status === 401) {
          setAuthenticated(false);
          return { ok: false, error: '登录会话已过期，请重新登录' };
        }
        if (olderMessagesReqIdRef.current !== reqId || activeSessionIdRef.current !== targetSessionId) {
          return { ok: false, aborted: true };
        }
        const msg = err instanceof Error ? err.message : String(err);
        showError(msg);
        return { ok: false, error: msg };
      } finally {
        if (olderMessagesReqIdRef.current === reqId) {
          loadingOlderRef.current = false;
          setLoadingOlderMessages(false);
        }
      }
    },
    [setActiveSessionSync, showError, syncPendingFromSnapshot, updateActiveSession]
  );

  const sendPrompt = useCallback(
    async (
      text: string,
      files: File[] = [],
      clientMessageId?: string,
      onStage?: (stage: PromptSendStage) => void
    ): Promise<boolean> => {
      const trimmed = text.trim();
      // Intercept WebUI bridged slash commands directly
      if (trimmed.startsWith('/') && files.length === 0) {
        const firstToken = trimmed.split(/\s+/)[0].slice(1).toLowerCase();
        const modalMap: Record<string, InfoModalTab> = {
          usage: 'usage',
          quota: 'usage',
          credits: 'usage',
          config: 'config',
          settings: 'config',
          mcp: 'mcp',
          permissions: 'permissions',
          skills: 'skills',
          agents: 'agents',
          plugin: 'plugin',
          hooks: 'hooks',
          changelog: 'changelog',
          update: 'updates',
          updates: 'updates',
          help: 'help',
        };
        if (firstToken in modalMap) {
          setInfoModalTab(modalMap[firstToken]);
          return true;
        }
      }

      // Block message submission while a session switch or #s=<id> hash restore is still loading
      // so drafts never misdeliver to the previous session or spawn a stray draft session (R49-01).
      if (sessionLoadingRef.current) {
        showError('会话正在加载中，请等待加载完成后再发送');
        return false;
      }

      // Snapshot target session & draft context BEFORE async uploads so switching sessions mid-upload never misdelivers
      const initialSessionId = activeSessionIdRef.current;
      const initialCwd = activeSessionMetaRef.current.cwd || selectedWorkspace || undefined;
      const initialWorkspace = selectedWorkspace;
      const initialOpenReqId = openRequestIdRef.current;
      const initialDraftWorkspaceEpoch = draftWorkspaceEpochRef.current;
      const initialDraftModel = draftConfigOptions.find((o) => o.id === 'model' || o.category === 'model')?.currentValue;
      const initialDraftThought = draftConfigOptions.find(
        (o) => o.id === 'thought_level' || o.category === 'thought_level'
      )?.currentValue;
      const initialDraftMode = draftModes?.currentModeId;
      const initialDraftOverrides = { ...draftOverridesRef.current };

      // Reuse already-created session & uploaded attachmentIds ONLY when retrying the exact same
      // clientMessageId on the matching target session (or draft) so switching sessions never misdelivers (R14-02).
      const cachedAttempt =
        clientMessageId &&
        pendingPromptAttemptRef.current?.clientMessageId === clientMessageId &&
        (!initialSessionId || pendingPromptAttemptRef.current.sessionId === initialSessionId)
          ? pendingPromptAttemptRef.current
          : null;

      let attachmentIds: string[] = cachedAttempt ? cachedAttempt.attachmentIds : [];
      if (!cachedAttempt && files.length > 0) {
        onStage?.({ phase: 'uploading', uploaded: 0, total: files.length });
        try {
          let uploadedCount = 0;
          const uploaded = await Promise.all(
            files.map(async (f) => {
              const res = await api.uploadAttachment(f);
              uploadedCount += 1;
              onStage?.({ phase: 'uploading', uploaded: uploadedCount, total: files.length });
              return res;
            })
          );
          attachmentIds = uploaded.map((u) => u.attachmentId);
          if (clientMessageId) {
            pendingPromptAttemptRef.current = {
              clientMessageId,
              sessionId: initialSessionId || '',
              cwd: initialCwd || initialWorkspace,
              attachmentIds,
            };
          }
        } catch (err) {
          if (err instanceof ApiError && err.status === 401) {
            setAuthenticated(false);
            showError('登录会话已过期，请重新登录后重发（内容已保留）');
          } else {
            showError(err instanceof Error ? err.message : '附件上传失败');
          }
          return false;
        }
      }

      let sid = cachedAttempt?.sessionId || initialSessionId;
      let targetCwd = cachedAttempt ? cachedAttempt.cwd : initialCwd;
      if (!sid) {
        if (!initialWorkspace) {
          showError('请先选择一个工作空间');
          return false;
        }
        onStage?.({ phase: 'creating' });
        try {
          const snap = await api.createSession(
            initialWorkspace,
            {
              model: initialDraftModel,
              thoughtLevel: initialDraftThought,
              mode: initialDraftMode,
            },
            clientMessageId
          );
          if (initialDraftOverrides.model || initialDraftOverrides.thoughtLevel) {
            writeSessionConfigPrefs(snap.sessionId, initialDraftOverrides);
          }
          draftOverridesRef.current = {};
          if (statusDefaultsRef.current.configOptions.length > 0) {
            setDraftConfigOptions(statusDefaultsRef.current.configOptions);
          }
          if (statusDefaultsRef.current.modes) {
            setDraftModes(statusDefaultsRef.current.modes);
          }
          sid = snap.sessionId;
          targetCwd = snap.cwd || initialWorkspace;
          const canApplyCreatedSnapshot = versionTrackerRef.current.shouldApplySnapshot(
            snap.sessionId,
            snap.stateVersion,
            snap.bootId
          );
          // Only take over active view if the user stayed on the SAME workspace's draft screen (R13-03)
          const stayedInOriginalDraft =
            canApplyCreatedSnapshot &&
            openRequestIdRef.current === initialOpenReqId &&
            draftWorkspaceEpochRef.current === initialDraftWorkspaceEpoch &&
            !activeSessionIdRef.current &&
            (!selectedWorkspaceRef.current || selectedWorkspaceRef.current === initialWorkspace);
          if (stayedInOriginalDraft) {
            setActiveSessionSync(snap);
            writeSessionIdToHash(snap.sessionId);
            // Request snapshot on new-session first subscribe so if HTTP POST /prompt outruns WS subscribe,
            // any early assistant chunks or turn completion are recovered atomically (R50-02).
            wsRef.current?.send({
              type: 'subscribe',
              sessionId: sid,
              messageLimit: getAdaptiveMessageLimit(),
            });
          }
          if (showAllWorkspacesRef.current) {
            void refreshSessions(selectedWorkspaceRef.current, true);
          } else {
            void refreshSessions(initialWorkspace, false);
          }
        } catch (err) {
          if (err instanceof ApiError && err.status === 401) {
            setAuthenticated(false);
            showError('登录会话已过期，请重新登录后重发（内容已保留）');
          } else {
            if (
              err instanceof ApiError &&
              err.status >= 400 &&
              err.status < 500 &&
              pendingPromptAttemptRef.current?.clientMessageId === clientMessageId
            ) {
              pendingPromptAttemptRef.current = null;
            }
            showError(err instanceof Error ? err.message : String(err));
          }
          return false;
        }
      }

      if (clientMessageId) {
        pendingPromptAttemptRef.current = {
          clientMessageId,
          sessionId: sid,
          cwd: targetCwd,
          attachmentIds,
        };
      }

      const preferredConfig = readSessionConfigPrefs(sid);
      onStage?.({ phase: 'sending' });
      const httpAbort = new AbortController();
      let confirmedByWs: {
        message: ChatMessage;
        bootId?: string;
        stateVersion?: number;
        isRunning?: boolean;
      } | null = null;
      const wsConfirmPromise = clientMessageId
        ? new Promise<{
            ok: true;
            message: ChatMessage;
            bootId?: string;
            stateVersion?: number;
            fromWs: true;
          }>((resolve) => {
            inFlightPromptAcksRef.current.set(clientMessageId, {
              sessionId: sid,
              expectedText: trimmed,
              expectedAttachmentCount: attachmentIds.length,
              confirm: (message, meta) => {
                confirmedByWs = {
                  message,
                  bootId: meta?.bootId,
                  stateVersion: meta?.stateVersion,
                  isRunning: meta?.isRunning,
                };
                httpAbort.abort();
                resolve({
                  ok: true,
                  message,
                  bootId: meta?.bootId,
                  stateVersion: meta?.stateVersion,
                  fromWs: true,
                });
              },
            });
          })
        : null;

      let ack: {
        ok: true;
        message: ChatMessage;
        reloaded?: boolean;
        stateVersion?: number;
        bootId?: string;
        fromWs?: boolean;
      };
      try {
        const httpPromise = api.sendPrompt(
          sid,
          {
            text,
            attachmentIds,
            cwd: targetCwd,
            preferredConfig:
              preferredConfig.model || preferredConfig.thoughtLevel ? preferredConfig : undefined,
            clientMessageId,
          },
          45_000,
          httpAbort.signal
        );
        if (wsConfirmPromise) {
          const guardedHttp = httpPromise.catch((err: unknown) => {
            if (confirmedByWs) {
              return {
                ok: true as const,
                message: confirmedByWs.message,
                bootId: confirmedByWs.bootId,
                stateVersion: confirmedByWs.stateVersion,
                fromWs: true as const,
              };
            }
            throw err;
          });
          ack = await Promise.race([guardedHttp, wsConfirmPromise]);
        } else {
          ack = await httpPromise;
        }
      } catch (err) {
        // Recover cleanly if a mobile HTTP connection reset raced with a WS message_append already received
        const existingFromWs =
          clientMessageId &&
          !(err instanceof ApiError) &&
          activeSessionRef.current?.sessionId === sid
            ? activeSessionRef.current.messages.find((m) => m.clientMessageId === clientMessageId)
            : undefined;
        if (existingFromWs) {
          ack = {
            ok: true,
            message: existingFromWs,
            stateVersion: activeSessionRef.current?.stateVersion,
            bootId: activeSessionRef.current?.bootId,
            fromWs: true,
          };
        } else {
          if (err instanceof ApiError && err.status === 401) {
            setAuthenticated(false);
            showError('登录会话已过期，请重新登录后重发（内容已保留）');
          } else if (err instanceof ApiError) {
            // Clear cached upload IDs on deterministic 4xx (e.g., expired attachment) so retry re-uploads cleanly
            if (err.status >= 400 && err.status < 500 && pendingPromptAttemptRef.current?.clientMessageId === clientMessageId) {
              pendingPromptAttemptRef.current = null;
            }
            showError(err.message);
          } else {
            const msg = err instanceof Error ? err.message : '';
            showError(
              msg.includes('发送超时')
                ? msg
                : '网络连接异常，消息未送达（内容已保留，请检查网络后重试）'
            );
          }
          return false;
        }
      } finally {
        if (clientMessageId) {
          inFlightPromptAcksRef.current.delete(clientMessageId);
        }
      }

      if (pendingPromptAttemptRef.current?.clientMessageId === clientMessageId) {
        pendingPromptAttemptRef.current = null;
      }

      const acceptedMessage = ack.message;
      const ackVer = typeof ack.stateVersion === 'number' ? ack.stateVersion : -1;
      const activeBootId = versionTrackerRef.current.getBootId();
      const ackBootMismatch = Boolean(ack.bootId && activeBootId && ack.bootId !== activeBootId);
      // Validate strictly against the active bootId generation (never let a stale ACK switch bootId, R11-05).
      // WS-confirmed prompts (snapshot or live delta) already receive authoritative running_state from WS;
      // never re-mark an already-completed snapshot as running (R41-03).
      const shouldApplyRunningFromAck = shouldApplyRunningFromPromptAck(
        versionTrackerRef.current,
        sid,
        ack
      );

      // Immediately reflect server-accepted message (deduped by message.id against WS message_append);
      // skip mutating React state when ACK comes from a mismatched boot generation and trigger live re-sync.
      if (ackBootMismatch) {
        void refreshStatus();
      } else if (activeSessionIdRef.current === sid) {
        const wasDetachedWindow = Boolean(activeSessionRef.current?.hasNewerMessages);
        if (shouldApplyRunningFromAck) {
          prevRunningRef.current = true;
        }
        updateActiveSession((prev) => {
          if (!prev || prev.sessionId !== sid) return prev;
          const withMsg = applySessionDelta(prev, {
            kind: 'message_append',
            message: acceptedMessage,
          });
          if (!shouldApplyRunningFromAck) return withMsg;
          return applySessionDelta(withMsg, {
            kind: 'running_state',
            isRunning: true,
            lastError: null,
            stateVersion: ackVer >= 0 ? ackVer : undefined,
            turnStartedAt: withMsg.turnStartedAt || acceptedMessage.timestamp || new Date().toISOString(),
          });
        });
        if (wasDetachedWindow) {
          void returnToLatest();
        }
        // Guarantee WS subscription exists (critical when server auto-loaded an evicted/restarted session)
        wsRef.current?.send({
          type: 'subscribe',
          sessionId: sid,
          skipSnapshot: !ack.reloaded,
          messageLimit: getAdaptiveMessageLimit(),
          preferredConfig:
            preferredConfig.model || preferredConfig.thoughtLevel ? preferredConfig : undefined,
        });
      }
      if (!ackBootMismatch && shouldApplyRunningFromAck) {
        recordSessionRunEpoch(sid);
        updateSessionActivity((prev) => markSessionLocallyRunning(prev, sid));
        removeStoredSessionUnread(sid);
        setSessions((prev) =>
          prev.map((s) => (s.sessionId === sid ? { ...s, isRunning: true } : s))
        );
      }
      // Probe or immediately reconnect WS so streaming deltas arrive promptly
      wsRef.current?.probeOrReconnect();

      // Pin the session's active model & thought_level on first sent prompt so future settings.json
      // default changes don't retroactively overwrite a session you already conversed in.
      const existingSaved = readSessionConfigPrefs(sid);
      if (
        activeSessionIdRef.current === sid &&
        (!existingSaved.model || !existingSaved.thoughtLevel) &&
        activeSessionConfigRef.current.length > 0
      ) {
        const m = activeSessionConfigRef.current.find((o) => o.id === 'model' || o.category === 'model')?.currentValue;
        const t = activeSessionConfigRef.current.find(
          (o) => o.id === 'thought_level' || o.category === 'thought_level'
        )?.currentValue;
        if (m || t) {
          writeSessionConfigPrefs(sid, {
            model: existingSaved.model || m,
            thoughtLevel: existingSaved.thoughtLevel || t,
          });
        }
      }
      return true;
    },
    [
      selectedWorkspace,
      draftConfigOptions,
      draftModes,
      refreshSessions,
      refreshStatus,
      recordSessionRunEpoch,
      returnToLatest,
      setActiveSessionSync,
      showError,
      updateActiveSession,
      updateSessionActivity,
    ]
  );

  const cancelTurn = useCallback(() => {
    const sid = activeSessionIdRef.current;
    if (!sid) return;
    void api
      .cancelTurn(sid)
      .then(() => {
        wsRef.current?.probeOrReconnect();
      })
      .catch((err) => {
        // Graceful fallback to WS if running backend predates HTTP control routes (e.g. rebuild before server restart)
        if (err instanceof ApiError && err.status === 404) {
          if (wsRef.current?.send({ type: 'cancel', sessionId: sid })) {
            wsRef.current?.probeOrReconnect();
            return;
          }
        }
        wsRef.current?.probeOrReconnect();
        if (err instanceof ApiError && err.status === 401) {
          setAuthenticated(false);
          showError('登录会话已过期，请重新登录');
        } else {
          showError(err instanceof Error ? err.message : '中断请求发送失败，请重试');
        }
      });
  }, [showError]);

  const setConfigOption = useCallback(
    (configId: string, value: string) => {
      const sid = activeSessionIdRef.current;
      if (sid) {
        const sent = wsRef.current?.send({ type: 'set_config', sessionId: sid, configId, value });
        if (!sent) {
          showError('WebSocket 尚未连接，配置未生效，请稍后重试');
          return;
        }
        if (configId === 'model') {
          writeSessionConfigPrefs(sid, { model: value });
        } else if (configId === 'thought_level') {
          writeSessionConfigPrefs(sid, { thoughtLevel: value });
        }
        updateActiveSession((prev) =>
          prev
            ? {
                ...prev,
                configOptions: prev.configOptions.map((opt) =>
                  opt.id === configId ? { ...opt, currentValue: value } : opt
                ),
              }
            : prev
        );
        return;
      }

      // Draft screen (new session not created yet): store temporary override without touching any existing session
      if (configId === 'model') {
        draftOverridesRef.current = { ...draftOverridesRef.current, model: value };
      } else if (configId === 'thought_level') {
        draftOverridesRef.current = { ...draftOverridesRef.current, thoughtLevel: value };
      }
      setDraftConfigOptions((prev) =>
        prev.map((opt) => (opt.id === configId ? { ...opt, currentValue: value } : opt))
      );
    },
    [showError, updateActiveSession]
  );

  const setMode = useCallback(
    (modeId: string) => {
      const sid = activeSessionIdRef.current;
      if (sid) {
        const sent = wsRef.current?.send({ type: 'set_mode', sessionId: sid, modeId });
        if (!sent) {
          showError('WebSocket 尚未连接，执行模式未生效，请稍后重试');
          return;
        }
        updateActiveSession((prev) =>
          prev && prev.modes ? { ...prev, modes: { ...prev.modes, currentModeId: modeId } } : prev
        );
        return;
      }
      setDraftModes((prev) => (prev ? { ...prev, currentModeId: modeId } : prev));
    },
    [showError, updateActiveSession]
  );

  const respondPermission = useCallback(
    (sessionId: string, requestId: string, outcome: 'selected' | 'cancelled', optionId?: string) => {
      const clearLocalPermission = () => {
        setGlobalPermissions((prev) => prev.filter((p) => p.requestId !== requestId));
        updateActiveSession((prev) =>
          prev && prev.sessionId === sessionId
            ? { ...prev, pendingPermissions: prev.pendingPermissions.filter((p) => p.requestId !== requestId) }
            : prev
        );
      };
      void api
        .respondPermission(sessionId, requestId, outcome, optionId)
        .then(() => {
          clearLocalPermission();
          wsRef.current?.probeOrReconnect();
        })
        .catch((err) => {
          // Graceful fallback to WS if running backend predates HTTP permission routes
          if (err instanceof ApiError && err.status === 404) {
            if (wsRef.current?.send({ type: 'permission_response', sessionId, requestId, outcome, optionId })) {
              clearLocalPermission();
              wsRef.current?.probeOrReconnect();
              return;
            }
          }
          wsRef.current?.probeOrReconnect();
          if (err instanceof ApiError && err.status === 401) {
            setAuthenticated(false);
            showError('登录会话已过期，请重新登录');
          } else {
            showError(err instanceof Error ? err.message : '权限响应发送失败，请重试');
          }
        });
    },
    [showError, updateActiveSession]
  );

  const respondElicitation = useCallback(
    (
      sessionId: string,
      requestId: string,
      action: 'accept' | 'decline' | 'cancel',
      content?: Record<string, unknown>
    ) => {
      const clearLocalElicitation = () => {
        setGlobalElicitations((prev) => prev.filter((e) => e.requestId !== requestId));
        updateActiveSession((prev) =>
          prev && prev.sessionId === sessionId
            ? {
                ...prev,
                pendingElicitations: (prev.pendingElicitations || []).filter((e) => e.requestId !== requestId),
              }
            : prev
        );
      };
      void api
        .respondElicitation(sessionId, requestId, action, content)
        .then(() => {
          clearLocalElicitation();
          wsRef.current?.probeOrReconnect();
        })
        .catch((err) => {
          // Graceful fallback to WS if running backend predates HTTP elicitation routes
          if (err instanceof ApiError && err.status === 404) {
            if (wsRef.current?.send({ type: 'elicitation_response', sessionId, requestId, action, content })) {
              clearLocalElicitation();
              wsRef.current?.probeOrReconnect();
              return;
            }
          }
          wsRef.current?.probeOrReconnect();
          if (err instanceof ApiError && err.status === 401) {
            setAuthenticated(false);
            showError('登录会话已过期，请重新登录');
          } else {
            showError(err instanceof Error ? err.message : '回答提交失败，请重试');
          }
        });
    },
    [showError, updateActiveSession]
  );

  const visibleSessions = useMemo(
    () =>
      resolveVisibleSessions(sessions, sessionsScope, {
        selectedWorkspace,
        showAllWorkspaces: showAllWorkspacesSessions,
      }),
    [sessions, sessionsScope, selectedWorkspace, showAllWorkspacesSessions]
  );

  return {
    authChecked,
    authenticated,
    login,
    logout,
    status,
    refreshStatus,
    usage,
    usageUpdatedAtMs,
    usageLoading,
    refreshUsage,
    selectedWorkspace,
    setSelectedWorkspace: setSelectedWorkspaceSync,
    selectWorkspace,
    showAllWorkspacesSessions,
    setShowAllWorkspacesSessions: setShowAllWorkspacesSessionsSync,
    sessions: visibleSessions,
    sessionsLoading,
    refreshSessions,
    runningSessionIds: sessionActivity.runningIds,
    unreadBySession: sessionActivity.unreadBySession,
    activeSession,
    sessionLoading,
    sessionBlockingLoad,
    pendingSessionId,
    loadingOlderMessages,
    loadingNewerMessages,
    pinBottomSeq,
    loadOlderMessages,
    loadNewerMessages,
    returnToLatest,
    loadMessagesUntil,
    clockOffsetMs,
    draftConfigOptions,
    draftModes,
    draftCommands: WEBUI_BRIDGED_COMMANDS,
    startDraftSession,
    openSession,
    syncActiveSession,
    sendPrompt,
    cancelTurn,
    setConfigOption,
    setMode,
    globalPermissions,
    respondPermission,
    globalElicitations,
    respondElicitation,
    gitStatus,
    refreshGitStatus,
    wsConnected,
    toastError,
    showError,
    dismissError: () => setToastError(null),
    backgroundNotice,
    dismissBackgroundNotice,
    infoModalTab,
    setInfoModalTab,
    soundVolume,
    setSoundVolume,
    desktopNotificationsEnabled,
    setDesktopNotificationsEnabled,
    promptSnippets,
    promptSnippetsSynced,
    promptSnippetsSyncing,
    promptSnippetsSyncError,
    refreshPromptSnippets,
    savePromptSnippets,
    appearanceConfig,
    appearanceSynced,
    appearanceSyncSeq,
    refreshAppearance,
    saveAppearance,
  };
}
