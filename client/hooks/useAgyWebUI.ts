import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  MAX_SESSION_ADDITIONAL_DIRECTORIES,
  SessionStateVersionTracker,
  WEBUI_BRIDGED_COMMANDS,
  type AcpConfigOption,
  type AcpModesState,
  type AcpSessionCapabilities,
  type AppearanceConfig,
  type ChatMessage,
  type GitStatusSummary,
  type PendingElicitation,
  type PendingPermission,
  type PromptSnippet,
  type ServerWsMessage,
  type SessionMetaPatchRequest,
  type SessionMetaUpdateResponse,
  type SessionSnapshot,
  type SessionSummary,
  type SystemStatus,
  type UsageSummary,
} from '@shared/protocol';
import { ApiError, ReconnectingWsClient, api } from '../lib/api';
import { clearPdfBytesCache } from '../lib/pdfCache';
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
  reconcileIncomingDirectories,
  shouldApplyRunningFromPromptAck,
  type ClientSessionSnapshot,
} from '../lib/sessionWindow';
import {
  parseSideChatStore,
  promoteSideChatSession,
  readSideChatStore,
  recordSideChatBinding,
  removeDeletedSessionFromSideChatStore,
  SIDECHAT_BINDINGS_STORAGE_KEY,
  unbindSideChatForParent,
  type SideChatBinding,
  type SideChatStoreData,
} from '../lib/workspacePanel';

function createLocalClientRequestId(prefix = 'req'): string {
  try {
    if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
      return `${prefix}_${crypto.randomUUID().replace(/-/g, '')}`;
    }
  } catch {
    // fallback
  }
  return `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 12)}`;
}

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

function buildNormalizedAdditionalDirsKey(
  dirs: readonly string[],
  primaryCwd?: string
): string {
  const seen = new Set<string>();
  const normalized: string[] = [];
  for (const raw of dirs) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    if (primaryCwd && isSameWorkspacePath(trimmed, primaryCwd)) continue;
    let norm = trimmed.replace(/\\/g, '/');
    if (/^\/[A-Za-z]:\//.test(norm)) norm = norm.slice(1);
    if (norm.length > 1 && !/^[A-Za-z]:\/$/.test(norm)) {
      norm = norm.replace(/\/+$/, '');
    }
    const key = /^[A-Za-z]:\//.test(norm) ? norm.toLowerCase() : norm;
    if (!seen.has(key)) {
      seen.add(key);
      normalized.push(key);
    }
  }
  normalized.sort();
  return normalized.join('\0');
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
  const pendingSessionIdRef = useRef<string | null>(null);
  const startDraftSessionRef = useRef<(() => void) | null>(null);
  const refreshSessionsRef = useRef<((workspace?: string, all?: boolean, force?: boolean) => Promise<void>) | null>(null);
  const [lastDeletedSession, setLastDeletedSession] = useState<{ sessionId: string; seq: number } | null>(null);
  const deletedSessionSeqRef = useRef(0);
  const deletedSessionIdsRef = useRef<Set<string>>(new Set());
  const metaMutationSeqRef = useRef(0);
  const sessionMetaEpochRef = useRef<
    Map<
      string,
      {
        metaVersion?: number;
        localSeq: number;
        title: string;
        customTitle: string | null;
        originalTitle?: string;
        pinned: boolean;
        archived: boolean;
        titleFromLiveDelta?: boolean;
      }
    >
  >(new Map());
  const sessionLoadingRef = useRef(false);
  const setSessionLoadingSync = useCallback(
    (loading: boolean, blocking = false, nextPendingSessionId: string | null = null) => {
      const resolvedPending = loading ? nextPendingSessionId : null;
      sessionLoadingRef.current = loading;
      pendingSessionIdRef.current = resolvedPending;
      setSessionLoading(loading);
      setSessionBlockingLoad(loading ? blocking : false);
      setPendingSessionId(resolvedPending);
    },
    []
  );
  const [loadingOlderMessages, setLoadingOlderMessages] = useState(false);
  const [loadingNewerMessages, setLoadingNewerMessages] = useState(false);
  const [pinBottomSeq, setPinBottomSeq] = useState(0);
  const [turnFinishSeq, setTurnFinishSeq] = useState(0);
  const [clockOffsetMs, setClockOffsetMs] = useState(0);
  const [draftConfigOptions, setDraftConfigOptions] = useState<AcpConfigOption[]>([]);
  const [draftModes, setDraftModes] = useState<AcpModesState | null>(null);
  const [draftAdditionalDirectories, setDraftAdditionalDirectories] = useState<string[]>([]);
  const [updatingDirectories, setUpdatingDirectories] = useState(false);
  const draftAdditionalDirsRef = useRef<string[]>([]);
  const draftAdditionalDirsRevRef = useRef(0);
  const setDraftAdditionalDirsSync = useCallback((next: string[]) => {
    draftAdditionalDirsRevRef.current += 1;
    draftAdditionalDirsRef.current = next;
    setDraftAdditionalDirectories(next);
  }, []);
  const [globalPermissions, setGlobalPermissions] = useState<PendingPermission[]>([]);
  const [globalElicitations, setGlobalElicitations] = useState<PendingElicitation[]>([]);
  const [gitStatus, setGitStatus] = useState<GitStatusSummary | null>(null);
  const [wsConnected, setWsConnected] = useState(false);
  const [toastError, setToastError] = useState<string | null>(null);
  const [forkNotice, setForkNotice] = useState<{
    id: number;
    message: string;
    targetSessionId?: string;
    targetCwd?: string;
  } | null>(null);
  const [pendingForkFollowUpBySession, setPendingForkFollowUpBySession] = useState<Record<string, string>>({});
  const [forkingSession, setForkingSession] = useState(false);
  const [sideChatStore, setSideChatStore] = useState<SideChatStoreData>(() => readSideChatStore());
  const [sideChatSession, setSideChatSession] = useState<ClientSessionSnapshot | null>(null);
  const [sideChatLoading, setSideChatLoading] = useState(false);
  const [sideChatSendingParents, setSideChatSendingParents] = useState<Set<string>>(() => new Set());
  const [sideChatErrorState, setSideChatErrorState] = useState<{
    parentId: string | null;
    message: string;
  } | null>(null);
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
  const lastMarkReadSentRef = useRef<Map<string, number>>(new Map());
  const openSessionRef = useRef<((sessionId: string, cwd?: string) => Promise<boolean>) | null>(null);
  const activeSessionRef = useRef<ClientSessionSnapshot | null>(activeSession);
  const activeSessionIdRef = useRef<string | null>(null);
  const activeSessionMetaRef = useRef<{ title: string; cwd: string }>({ title: '', cwd: '' });
  const activeSessionConfigRef = useRef<AcpConfigOption[]>([]);
  const forkingSessionRef = useRef(false);
  const forkNoticeTimerRef = useRef<number | null>(null);
  const sideChatStoreRef = useRef<SideChatStoreData>(sideChatStore);
  const sideChatSessionRef = useRef<ClientSessionSnapshot | null>(null);
  const sideChatSessionIdRef = useRef<string | null>(null);
  const sideChatVisibleRef = useRef(false);
  const sideChatPrevRunningRef = useRef(false);
  const sideChatLoadReqIdRef = useRef(0);
  const sideChatLoadInFlightRef = useRef<{
    parentId: string;
    sideSessionId: string;
    promise: Promise<boolean>;
  } | null>(null);
  const sideChatModeRestoreRef = useRef<Map<string, Promise<AcpModesState | null>>>(new Map());
  const sideChatSendingParentsRef = useRef<Set<string>>(new Set());
  const setSideChatErrorForParent = useCallback((parentId: string | null, message: string | null) => {
    if (!message) {
      setSideChatErrorState((prev) => {
        if (!prev) return null;
        if (parentId !== null && prev.parentId !== null && prev.parentId !== parentId) return prev;
        return null;
      });
      return;
    }
    if (parentId !== null && activeSessionIdRef.current !== parentId) return;
    setSideChatErrorState({ parentId, message });
  }, []);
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
  const prevAcpConnectedRef = useRef(false);
  const prevAcpVersionRef = useRef('');
  const wsAcpStatusEpochRef = useRef(0);
  const latestWsAcpStatusRef = useRef<{
    connected: boolean;
    version: string;
    capabilities?: AcpSessionCapabilities;
  } | null>(null);
  const dirUpdateObservedSeqRef = useRef<Map<string, number>>(new Map());
  const pendingPromptAttemptRef = useRef<{
    clientMessageId: string;
    sessionId: string;
    cwd?: string;
    attachmentIds: string[];
    additionalDirectoriesKey?: string;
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
    const lastSentAt = lastMarkReadSentRef.current.get(sessionId);
    if (!force && lastSentAt !== undefined && now - lastSentAt < 400) {
      return;
    }
    if (wsRef.current?.send({ type: 'mark_read', sessionId })) {
      const map = lastMarkReadSentRef.current;
      map.delete(sessionId);
      map.set(sessionId, now);
      if (map.size > 64) {
        const oldest = map.keys().next().value;
        if (oldest !== undefined) map.delete(oldest);
      }
    }
  }, []);

  const markSessionViewed = useCallback(
    (sessionId: string | null | undefined, force = false) => {
      if (!sessionId) return;
      if (typeof document !== 'undefined' && document.hidden) return;
      updateSessionActivity((prev) => clearSessionUnread(prev, sessionId));
      removeStoredSessionUnread(sessionId);
      notifySessionRead(sessionId, force);
      setBackgroundNotice((curr) => (curr?.sessionId === sessionId ? null : curr));
    },
    [notifySessionRead, updateSessionActivity]
  );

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
      const prev = activeSessionRef.current;
      const bootChanged = Boolean(prev && snap?.bootId && prev.bootId && snap.bootId !== prev.bootId);
      const sameGenerationSession = Boolean(prev && snap && prev.sessionId === snap.sessionId && !bootChanged);
      const reconciledSnap = snap ? reconcileIncomingDirectories(prev, snap, sameGenerationSession) : null;
      const nextSnap: ClientSessionSnapshot | null = reconciledSnap
        ? { ...reconciledSnap, detachedTailEntries: undefined, tailObservationSeq: 0 }
        : null;
      syncActiveSessionRefs(nextSnap);
      if (nextSnap?.sessionId) {
        updateSessionActivity((prev) => clearSessionUnread(prev, nextSnap.sessionId));
        removeStoredSessionUnread(nextSnap.sessionId);
        notifySessionRead(nextSnap.sessionId);
        setBackgroundNotice((curr) => (curr?.sessionId === nextSnap.sessionId ? null : curr));
        setForkNotice((curr) => (curr?.targetSessionId === nextSnap.sessionId ? null : curr));
      }
      setActiveSession(nextSnap);
    },
    [invalidateOlderMessagesLoad, notifySessionRead, syncActiveSessionRefs, updateClockOffset, updateSessionActivity]
  );

  const showForkNotice = useCallback(
    (
      message: string,
      opts?: { targetSessionId?: string; targetCwd?: string; durationMs?: number }
    ) => {
      if (forkNoticeTimerRef.current !== null) {
        window.clearTimeout(forkNoticeTimerRef.current);
        forkNoticeTimerRef.current = null;
      }
      const id = Date.now();
      setForkNotice({
        id,
        message,
        ...(opts?.targetSessionId ? { targetSessionId: opts.targetSessionId } : {}),
        ...(opts?.targetCwd ? { targetCwd: opts.targetCwd } : {}),
      });
      forkNoticeTimerRef.current = window.setTimeout(() => {
        setForkNotice((curr) => (curr?.id === id ? null : curr));
        forkNoticeTimerRef.current = null;
      }, opts?.durationMs ?? 5500);
    },
    []
  );

  const dismissForkNotice = useCallback(() => {
    if (forkNoticeTimerRef.current !== null) {
      window.clearTimeout(forkNoticeTimerRef.current);
      forkNoticeTimerRef.current = null;
    }
    setForkNotice(null);
  }, []);

  const setPendingForkFollowUp = useCallback((targetSessionId: string, promptText: string) => {
    const cleaned = promptText.trim();
    if (!targetSessionId || !cleaned) return;
    setPendingForkFollowUpBySession((prev) => {
      const next = { ...prev, [targetSessionId]: cleaned };
      const keys = Object.keys(next);
      if (keys.length > 20) {
        delete next[keys[0]];
      }
      return next;
    });
  }, []);

  const clearPendingForkFollowUp = useCallback((targetSessionId: string) => {
    if (!targetSessionId) return;
    setPendingForkFollowUpBySession((prev) => {
      if (!(targetSessionId in prev)) return prev;
      const next = { ...prev };
      delete next[targetSessionId];
      return next;
    });
  }, []);

  const setSideChatStoreSync = useCallback((next: SideChatStoreData) => {
    sideChatStoreRef.current = next;
    setSideChatStore(next);
  }, []);

  const syncSideChatRefs = useCallback((next: ClientSessionSnapshot | null) => {
    sideChatSessionRef.current = next;
    sideChatSessionIdRef.current = next?.sessionId || null;
  }, []);

  const updateSideChatSession = useCallback(
    (updater: (prev: ClientSessionSnapshot | null) => ClientSessionSnapshot | null): ClientSessionSnapshot | null => {
      const next = updater(sideChatSessionRef.current);
      if (next === sideChatSessionRef.current) return next;
      syncSideChatRefs(next);
      setSideChatSession(next);
      return next;
    },
    [syncSideChatRefs]
  );

  const setSideChatSessionSync = useCallback(
    (snap: SessionSnapshot | null) => {
      if (snap?.serverNow) {
        updateClockOffset(snap.serverNow);
      }
      const nextSnap: ClientSessionSnapshot | null = snap
        ? { ...snap, detachedTailEntries: undefined, tailObservationSeq: 0 }
        : null;
      syncSideChatRefs(nextSnap);
      sideChatPrevRunningRef.current = Boolean(nextSnap?.isRunning);
      setSideChatSession(nextSnap);
    },
    [syncSideChatRefs, updateClockOffset]
  );

  const detachSideChatView = useCallback(
    (keepSubscribedSessionId?: string | null) => {
      sideChatLoadReqIdRef.current += 1;
      sideChatLoadInFlightRef.current = null;
      setSideChatLoading(false);
      setSideChatErrorState(null);
      const prevSideId = sideChatSessionIdRef.current;
      if (prevSideId && prevSideId !== activeSessionIdRef.current && prevSideId !== keepSubscribedSessionId) {
        wsRef.current?.send({ type: 'unsubscribe', sessionId: prevSideId });
      }
      setSideChatSessionSync(null);
    },
    [setSideChatSessionSync]
  );

  const setSideChatVisible = useCallback(
    (visible: boolean) => {
      sideChatVisibleRef.current = visible;
      if (visible && sideChatSessionIdRef.current && (typeof document === 'undefined' || !document.hidden)) {
        markSessionViewed(sideChatSessionIdRef.current);
      }
    },
    [markSessionViewed]
  );

  /**
   * Restores read-only `plan` mode on an unpromoted side-chat session after reload/eviction
   * so `settings.json` approvalMode defaults never silently escalate side-chat permissions.
   */
  const ensureSideChatPlanMode = useCallback(
    async (
      sessionId: string,
      modes: AcpModesState | null | undefined,
      isRunning: boolean
    ): Promise<{ ok: boolean; modes: AcpModesState | null }> => {
      if (!modes) return { ok: true, modes: null };
      const hasPlan = modes.availableModes.some((m) => m.id === 'plan');
      if (!hasPlan || modes.currentModeId === 'plan' || isRunning) {
        return { ok: true, modes };
      }
      if (!sideChatStoreRef.current.sideSessionIds[sessionId]) {
        return { ok: true, modes };
      }
      let pending = sideChatModeRestoreRef.current.get(sessionId);
      if (!pending) {
        pending = api
          .setMode(sessionId, 'plan')
          .then((res) => res.modes ?? { ...modes, currentModeId: 'plan' })
          .finally(() => {
            if (sideChatModeRestoreRef.current.get(sessionId) === pending) {
              sideChatModeRestoreRef.current.delete(sessionId);
            }
          });
        sideChatModeRestoreRef.current.set(sessionId, pending);
      }
      try {
        const nextModes = await pending;
        if (nextModes && sideChatSessionIdRef.current === sessionId) {
          updateSideChatSession((prev) =>
            prev && prev.sessionId === sessionId ? { ...prev, modes: nextModes } : prev
          );
        }
        return { ok: true, modes: nextModes };
      } catch (err) {
        if (err instanceof ApiError && err.status === 401) {
          setAuthenticated(false);
        }
        return { ok: false, modes };
      }
    },
    [updateSideChatSession]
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

  const resetPerGenerationMetaCaches = useCallback(() => {
    deletedSessionIdsRef.current.clear();
    sessionMetaEpochRef.current.clear();
  }, []);

  const recordDeletedSessionTombstone = useCallback((deletedId: string) => {
    const set = deletedSessionIdsRef.current;
    set.delete(deletedId);
    set.add(deletedId);
    if (set.size > 500) {
      const oldest = set.values().next().value;
      if (oldest !== undefined) set.delete(oldest);
    }
    sessionMetaEpochRef.current.delete(deletedId);
  }, []);

  const recordFreshSessionMeta = useCallback(
    (
      meta: {
        sessionId: string;
        title: string;
        customTitle: string | null;
        originalTitle?: string;
        pinned: boolean;
        archived: boolean;
        metaVersion?: number;
        bootId?: string;
      },
      reqLocalSeqBefore?: number
    ): {
      accepted: boolean;
      resolvedMeta?: {
        sessionId: string;
        title: string;
        customTitle: string | null;
        originalTitle?: string;
        pinned: boolean;
        archived: boolean;
        metaVersion?: number;
        bootId?: string;
      };
    } => {
      if (meta.bootId && !versionTrackerRef.current.isActiveGeneration(meta.bootId)) {
        return { accepted: false };
      }
      if (deletedSessionIdsRef.current.has(meta.sessionId)) {
        return { accepted: false };
      }
      const prev = sessionMetaEpochRef.current.get(meta.sessionId);
      const hasBothVersions =
        typeof meta.metaVersion === 'number' && typeof prev?.metaVersion === 'number';
      if (prev && hasBothVersions && meta.metaVersion! < prev.metaVersion!) {
        return { accepted: false };
      }
      let effectiveTitle = meta.title;
      let effectiveOriginalTitle =
        meta.originalTitle !== undefined ? meta.originalTitle : prev?.originalTitle;
      const versionNotNewer = !hasBothVersions || meta.metaVersion! <= prev!.metaVersion!;
      if (prev && reqLocalSeqBefore !== undefined && prev.localSeq > reqLocalSeqBefore) {
        if (prev.titleFromLiveDelta && !meta.customTitle) {
          // A live unversioned ACP auto-title delta arrived while this HTTP PATCH was in flight:
          // preserve the newer live title while still accepting the PATCH's pinned/archived state.
          effectiveTitle = prev.title;
          effectiveOriginalTitle = prev.originalTitle ?? prev.title;
        } else if (versionNotNewer) {
          return { accepted: false };
        }
      }
      const nextSeq = ++metaMutationSeqRef.current;
      const resolvedMetaVersion =
        typeof meta.metaVersion === 'number' ? meta.metaVersion : prev?.metaVersion;
      sessionMetaEpochRef.current.set(meta.sessionId, {
        metaVersion: resolvedMetaVersion,
        localSeq: nextSeq,
        title: effectiveTitle,
        customTitle: meta.customTitle,
        originalTitle: effectiveOriginalTitle,
        pinned: meta.pinned,
        archived: meta.archived,
        titleFromLiveDelta: false,
      });
      if (sessionMetaEpochRef.current.size > 500) {
        const oldest = sessionMetaEpochRef.current.keys().next().value;
        if (oldest !== undefined) sessionMetaEpochRef.current.delete(oldest);
      }
      return {
        accepted: true,
        resolvedMeta: {
          ...meta,
          title: effectiveTitle,
          originalTitle: effectiveOriginalTitle,
          metaVersion: resolvedMetaVersion,
        },
      };
    },
    []
  );

  const reconcileSnapshotWithLatestMeta = useCallback(
    <T extends SessionSnapshot>(snap: T, reqLocalSeqBefore?: number): T => {
      const prev = sessionMetaEpochRef.current.get(snap.sessionId);
      const snapVer = typeof snap.metaVersion === 'number' ? snap.metaVersion : undefined;
      const staleByVersion = Boolean(
        prev && snapVer !== undefined && prev.metaVersion !== undefined && snapVer < prev.metaVersion
      );
      const staleByInFlightSeq = Boolean(
        prev &&
          reqLocalSeqBefore !== undefined &&
          prev.localSeq > reqLocalSeqBefore &&
          (snapVer === undefined || prev.metaVersion === undefined || snapVer <= prev.metaVersion)
      );
      if (prev && (staleByVersion || staleByInFlightSeq)) {
        return {
          ...snap,
          title: prev.title,
          customTitle: prev.customTitle || undefined,
          ...(prev.originalTitle !== undefined ? { originalTitle: prev.originalTitle || undefined } : {}),
          pinned: prev.pinned || undefined,
          archived: prev.archived || undefined,
          ...(prev.metaVersion !== undefined ? { metaVersion: prev.metaVersion } : {}),
        };
      }
      if (snapVer !== undefined && (!prev || prev.metaVersion === undefined || snapVer >= prev.metaVersion)) {
        const nextSeq = ++metaMutationSeqRef.current;
        sessionMetaEpochRef.current.set(snap.sessionId, {
          metaVersion: snapVer,
          localSeq: nextSeq,
          title: snap.title,
          customTitle: snap.customTitle ?? null,
          originalTitle: snap.originalTitle,
          pinned: Boolean(snap.pinned),
          archived: Boolean(snap.archived),
          titleFromLiveDelta: false,
        });
      }
      return snap;
    },
    []
  );

  const applySessionMetaUpdate = useCallback(
    (
      rawMeta: {
        sessionId: string;
        title: string;
        customTitle: string | null;
        originalTitle?: string;
        pinned: boolean;
        archived: boolean;
        metaVersion?: number;
        bootId?: string;
      },
      reqLocalSeqBefore?: number
    ): boolean => {
      const recorded = recordFreshSessionMeta(rawMeta, reqLocalSeqBefore);
      if (!recorded.accepted || !recorded.resolvedMeta) {
        return false;
      }
      const meta = recorded.resolvedMeta;
      setSessions((prev) => {
        const updated = prev.map((s) => {
          if (s.sessionId !== meta.sessionId) return s;
          const next: SessionSummary = {
            ...s,
            title: meta.title,
            pinned: meta.pinned || undefined,
            archived: meta.archived || undefined,
            ...(typeof meta.metaVersion === 'number' ? { metaVersion: meta.metaVersion } : {}),
          };
          if (meta.customTitle) {
            next.customTitle = meta.customTitle;
          } else {
            delete next.customTitle;
          }
          if (meta.originalTitle !== undefined) {
            next.originalTitle = meta.originalTitle || undefined;
          }
          return next;
        });
        sessionsRef.current = updated;
        return updated;
      });
      updateActiveSession((prev) => {
        if (!prev || prev.sessionId !== meta.sessionId) return prev;
        return {
          ...prev,
          title: meta.title,
          customTitle: meta.customTitle || undefined,
          ...(meta.originalTitle !== undefined ? { originalTitle: meta.originalTitle || undefined } : {}),
          pinned: meta.pinned || undefined,
          archived: meta.archived || undefined,
          ...(typeof meta.metaVersion === 'number' ? { metaVersion: meta.metaVersion } : {}),
        };
      });
      updateSideChatSession((prev) => {
        if (!prev || prev.sessionId !== meta.sessionId) return prev;
        return {
          ...prev,
          title: meta.title,
          customTitle: meta.customTitle || undefined,
          ...(meta.originalTitle !== undefined ? { originalTitle: meta.originalTitle || undefined } : {}),
          pinned: meta.pinned || undefined,
          archived: meta.archived || undefined,
          ...(typeof meta.metaVersion === 'number' ? { metaVersion: meta.metaVersion } : {}),
        };
      });
      return true;
    },
    [recordFreshSessionMeta, updateActiveSession, updateSideChatSession]
  );

  const applySessionDeletedState = useCallback(
    (deletedId: string) => {
      recordDeletedSessionTombstone(deletedId);
      setLastDeletedSession({ sessionId: deletedId, seq: ++deletedSessionSeqRef.current });
      setSessions((prev) => prev.filter((s) => s.sessionId !== deletedId));
      updateSessionActivity((prev) => {
        const nextRunning = { ...prev.runningIds };
        const nextUnread = { ...prev.unreadBySession };
        const nextUnreadAt = prev.unreadAtBySession ? { ...prev.unreadAtBySession } : undefined;
        delete nextRunning[deletedId];
        delete nextUnread[deletedId];
        if (nextUnreadAt) delete nextUnreadAt[deletedId];
        return {
          ...prev,
          runningIds: nextRunning,
          unreadBySession: nextUnread,
          ...(nextUnreadAt ? { unreadAtBySession: nextUnreadAt } : {}),
        };
      });
      removeStoredSessionUnread(deletedId);
      setBackgroundNotice((curr) => (curr?.sessionId === deletedId ? null : curr));
      setForkNotice((curr) => (curr?.targetSessionId === deletedId ? null : curr));
      setGlobalPermissions((prev) => prev.filter((p) => p.sessionId !== deletedId));
      setGlobalElicitations((prev) => prev.filter((e) => e.sessionId !== deletedId));
      setPendingForkFollowUpBySession((prev) => {
        if (!(deletedId in prev)) return prev;
        const next = { ...prev };
        delete next[deletedId];
        return next;
      });
      setSideChatStoreSync(removeDeletedSessionFromSideChatStore(deletedId));
      if (sideChatSessionIdRef.current === deletedId) {
        detachSideChatView();
      }
      if (activeSessionIdRef.current === deletedId || pendingSessionIdRef.current === deletedId) {
        openRequestIdRef.current += 1;
        startDraftSessionRef.current?.();
      } else if (readSessionIdFromHash() === deletedId) {
        writeSessionIdToHash(null);
      }
    },
    [detachSideChatView, recordDeletedSessionTombstone, setSideChatStoreSync, updateSessionActivity]
  );

  const refreshSessions = useCallback(
    async (workspace?: string, all = showAllWorkspacesRef.current, force = false) => {
      // Check active scope BEFORE bumping sequence or toggling loading state (R13-03)
      if (showAllWorkspacesRef.current !== all) return;
      if (!all && selectedWorkspaceRef.current && workspace !== selectedWorkspaceRef.current) {
        return;
      }
      const reqId = ++sessionsReqIdRef.current;
      const runEpochBefore = runStateEpochRef.current;
      const metaEpochBefore = metaMutationSeqRef.current;
      setSessionsLoading(true);
      try {
        const res = await api.listSessions(all ? undefined : workspace, force);
        if (sessionsReqIdRef.current !== reqId) return;
        if (showAllWorkspacesRef.current !== all) return;
        if (!all && selectedWorkspaceRef.current && workspace !== selectedWorkspaceRef.current) {
          return;
        }
        if (res.bootId && !versionTrackerRef.current.isActiveGeneration(res.bootId)) {
          return;
        }
        const liveRawSessions = res.sessions.filter((s) => !deletedSessionIdsRef.current.has(s.sessionId));
        const skipRunStateMerge = runStateSyncEpochRef.current > runEpochBefore;
        const protectedSessionIds = new Set<string>();
        if (!skipRunStateMerge) {
          for (const [sid, seq] of runStateSessionEpochRef.current.entries()) {
            if (seq > runEpochBefore) protectedSessionIds.add(sid);
          }
        }
        const currentId = activeSessionIdRef.current;
        const nextActivity = updateSessionActivity((prev) =>
          applySessionListRefresh(prev, liveRawSessions, {
            isAllWorkspaces: all,
            activeSessionId: currentId,
            protectedSessionIds,
            skipRunStateMerge,
          })
        );
        const nextSessions = liveRawSessions.map((s) => {
          const liveRunning = Boolean(nextActivity.runningIds[s.sessionId]);
          const latestMeta = sessionMetaEpochRef.current.get(s.sessionId);
          let merged: SessionSummary = s.isRunning === liveRunning ? { ...s } : { ...s, isRunning: liveRunning };
          if (latestMeta) {
            const incomingVer = typeof s.metaVersion === 'number' ? s.metaVersion : undefined;
            const latestVer = latestMeta.metaVersion;
            const keepLatest =
              incomingVer !== undefined && latestVer !== undefined
                ? incomingVer < latestVer || (incomingVer === latestVer && latestMeta.localSeq > metaEpochBefore)
                : latestMeta.localSeq > metaEpochBefore;
            if (keepLatest) {
              merged = {
                ...merged,
                title: latestMeta.title,
                pinned: latestMeta.pinned || undefined,
                archived: latestMeta.archived || undefined,
                ...(latestVer !== undefined ? { metaVersion: latestVer } : {}),
              };
              if (latestMeta.customTitle) merged.customTitle = latestMeta.customTitle;
              else delete merged.customTitle;
              if (latestMeta.originalTitle !== undefined) {
                merged.originalTitle = latestMeta.originalTitle || undefined;
              }
            } else if (incomingVer !== undefined && (latestVer === undefined || incomingVer > latestVer)) {
              sessionMetaEpochRef.current.set(s.sessionId, {
                metaVersion: incomingVer,
                localSeq: ++metaMutationSeqRef.current,
                title: merged.title,
                customTitle: merged.customTitle ?? null,
                originalTitle: merged.originalTitle,
                pinned: Boolean(merged.pinned),
                archived: Boolean(merged.archived),
              });
            }
          } else if (typeof s.metaVersion === 'number') {
            sessionMetaEpochRef.current.set(s.sessionId, {
              metaVersion: s.metaVersion,
              localSeq: metaEpochBefore,
              title: merged.title,
              customTitle: merged.customTitle ?? null,
              originalTitle: merged.originalTitle,
              pinned: Boolean(merged.pinned),
              archived: Boolean(merged.archived),
            });
          }
          return merged;
        });
        sessionsRef.current = nextSessions;
        setSessions(nextSessions);
        setSessionsScope({ all, workspace: all ? '' : workspace || '' });
        if (currentId) {
          const matched = nextSessions.find((s) => s.sessionId === currentId);
          if (matched) {
            updateActiveSession((prev) => {
              if (!prev || prev.sessionId !== currentId) return prev;
              const nextPinned = matched.pinned || undefined;
              const nextArchived = matched.archived || undefined;
              const nextCustom = matched.customTitle || undefined;
              if (
                prev.title === matched.title &&
                prev.customTitle === nextCustom &&
                prev.pinned === nextPinned &&
                prev.archived === nextArchived
              ) {
                return prev;
              }
              return {
                ...prev,
                title: matched.title,
                customTitle: nextCustom,
                ...(matched.originalTitle !== undefined ? { originalTitle: matched.originalTitle || undefined } : {}),
                pinned: nextPinned,
                archived: nextArchived,
                ...(typeof matched.metaVersion === 'number' ? { metaVersion: matched.metaVersion } : {}),
              };
            });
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

  useEffect(() => {
    refreshSessionsRef.current = refreshSessions;
  }, [refreshSessions]);

  const refreshStatus = useCallback(async () => {
    const wsEpochBefore = wsBootEpochRef.current;
    const wsAcpEpochBefore = wsAcpStatusEpochRef.current;
    try {
      const st = await api.getStatus();
      if (wsBootEpochRef.current === wsEpochBefore) {
        if (versionTrackerRef.current.syncBootId(st.bootId)) {
          resetPerGenerationMetaCaches();
        }
      }
      const wsLatest = wsAcpStatusEpochRef.current > wsAcpEpochBefore ? latestWsAcpStatusRef.current : null;
      const mergedStatus: SystemStatus =
        wsLatest && wsLatest.connected && !st.acpConnected
          ? {
              ...st,
              acpConnected: wsLatest.connected,
              agyVersion: wsLatest.version || st.agyVersion,
              ...(wsLatest.capabilities ? { capabilities: wsLatest.capabilities } : {}),
            }
          : st;
      prevAcpConnectedRef.current = mergedStatus.acpConnected;
      prevAcpVersionRef.current = mergedStatus.agyVersion || '';
      setStatus(mergedStatus);
    } catch {
      // Ignore transient status refresh errors
    }
  }, [resetPerGenerationMetaCaches]);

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
      setSessionLoadingSync(true, true, initialHashSid);
    }
    try {
      const wsEpochBefore = wsBootEpochRef.current;
      const wsAcpEpochBefore = wsAcpStatusEpochRef.current;
      const st = await api.getStatus();
      if (wsBootEpochRef.current === wsEpochBefore) {
        if (versionTrackerRef.current.syncBootId(st.bootId)) {
          resetPerGenerationMetaCaches();
        }
      }
      const wsLatest = wsAcpStatusEpochRef.current > wsAcpEpochBefore ? latestWsAcpStatusRef.current : null;
      const mergedStatus: SystemStatus =
        wsLatest && wsLatest.connected && !st.acpConnected
          ? {
              ...st,
              acpConnected: wsLatest.connected,
              agyVersion: wsLatest.version || st.agyVersion,
              ...(wsLatest.capabilities ? { capabilities: wsLatest.capabilities } : {}),
            }
          : st;
      prevAcpConnectedRef.current = mergedStatus.acpConnected;
      prevAcpVersionRef.current = mergedStatus.agyVersion || '';
      setStatus(mergedStatus);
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
        if (deletedSessionIdsRef.current.has(hashSid)) {
          writeSessionIdToHash(null);
          return;
        }
        if (bootstrapReqId !== null && openRequestIdRef.current !== bootstrapReqId) {
          return;
        }
        const reqId = bootstrapReqId ?? ++openRequestIdRef.current;
        if (bootstrapReqId === null) {
          setSessionLoadingSync(true, true, hashSid);
        }
        try {
          const reqMetaSeqBefore = metaMutationSeqRef.current;
          const rawSnap = await api.loadSession(
            hashSid,
            undefined,
            false,
            readSessionConfigPrefs(hashSid),
            getAdaptiveMessageLimit()
          );
          if (openRequestIdRef.current !== reqId) return;
          if (deletedSessionIdsRef.current.has(rawSnap.sessionId)) {
            writeSessionIdToHash(null);
            return;
          }
          if (!versionTrackerRef.current.shouldApplySnapshot(rawSnap.sessionId, rawSnap.stateVersion, rawSnap.bootId)) {
            return;
          }
          const snap = reconcileSnapshotWithLatestMeta(rawSnap, reqMetaSeqBefore);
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
    reconcileSnapshotWithLatestMeta,
    resetPerGenerationMetaCaches,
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
      clearPdfBytesCache();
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
        case 'acp_status': {
          const bootChanged = msg.bootId
            ? (() => {
                wsBootEpochRef.current += 1;
                const changed = versionTrackerRef.current.syncBootId(msg.bootId);
                if (changed) resetPerGenerationMetaCaches();
                return changed;
              })()
            : false;
          wsAcpStatusEpochRef.current += 1;
          latestWsAcpStatusRef.current = {
            connected: msg.connected,
            version: msg.version,
            ...(msg.capabilities ? { capabilities: msg.capabilities } : {}),
          };
          const needsStatusRefresh =
            msg.connected &&
            !msg.capabilities &&
            (!prevAcpConnectedRef.current ||
              bootChanged ||
              (Boolean(msg.version) && msg.version !== prevAcpVersionRef.current));
          prevAcpConnectedRef.current = msg.connected;
          if (msg.version) {
            prevAcpVersionRef.current = msg.version;
          }
          setStatus((prev) =>
            prev
              ? {
                  ...prev,
                  acpConnected: msg.connected,
                  agyVersion: msg.version || prev.agyVersion,
                  ...(msg.capabilities ? { capabilities: msg.capabilities } : {}),
                  ...(msg.bootId ? { bootId: msg.bootId } : {}),
                }
              : prev
          );
          if (needsStatusRefresh) {
            void refreshStatus();
          }
          if (msg.error) showError(msg.error);
          break;
        }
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
          updateSideChatSession((prev) => {
            if (!prev) return prev;
            return {
              ...prev,
              pendingPermissions: msg.permissions.filter((p) => p.sessionId === prev.sessionId),
              pendingElicitations: msg.elicitations.filter((e) => e.sessionId === prev.sessionId),
            };
          });
          break;
        }
        case 'session_snapshot': {
          if (deletedSessionIdsRef.current.has(msg.snapshot.sessionId)) {
            break;
          }
          if (
            !versionTrackerRef.current.shouldApplySnapshot(
              msg.snapshot.sessionId,
              msg.snapshot.stateVersion,
              msg.bootId ?? msg.snapshot.bootId
            )
          ) {
            break;
          }
          const incomingSnap = reconcileSnapshotWithLatestMeta(msg.snapshot);
          dirUpdateObservedSeqRef.current.set(
            incomingSnap.sessionId,
            (dirUpdateObservedSeqRef.current.get(incomingSnap.sessionId) ?? 0) + 1
          );
          if (incomingSnap.serverNow) {
            updateClockOffset(incomingSnap.serverNow);
          }
          if (incomingSnap.sessionId === activeSessionIdRef.current) {
            invalidateOlderMessagesLoad();
            updateActiveSession((prev) => {
              const merged = mergeIncomingSessionSnapshot(prev, incomingSnap);
              activeSessionIdRef.current = merged.sessionId;
              activeSessionMetaRef.current = { title: merged.title, cwd: merged.cwd };
              activeSessionConfigRef.current = merged.configOptions || [];
              return merged;
            });
            prevRunningRef.current = incomingSnap.isRunning;
            // Reconcile stored per-session prefs with authoritative server snapshot (clears any rejected optimistic write)
            const stored = readSessionConfigPrefs(incomingSnap.sessionId);
            if ((stored.model || stored.thoughtLevel) && incomingSnap.configOptions.length > 0) {
              const authModel = incomingSnap.configOptions.find(
                (o) => o.id === 'model' || o.category === 'model'
              )?.currentValue;
              const authThought = incomingSnap.configOptions.find(
                (o) => o.id === 'thought_level' || o.category === 'thought_level'
              )?.currentValue;
              if (
                (stored.model && authModel && stored.model !== authModel) ||
                (stored.thoughtLevel && authThought && stored.thoughtLevel !== authThought)
              ) {
                writeSessionConfigPrefs(incomingSnap.sessionId, {
                  model: stored.model ? authModel : undefined,
                  thoughtLevel: stored.thoughtLevel ? authThought : undefined,
                });
              }
            }
          } else if (incomingSnap.sessionId === sideChatSessionIdRef.current) {
            updateSideChatSession((prev) => mergeIncomingSessionSnapshot(prev, incomingSnap));
            sideChatPrevRunningRef.current = incomingSnap.isRunning;
            if (
              !incomingSnap.isRunning &&
              incomingSnap.modes &&
              incomingSnap.modes.currentModeId !== 'plan' &&
              incomingSnap.modes.availableModes.some((m) => m.id === 'plan') &&
              sideChatStoreRef.current.sideSessionIds[incomingSnap.sessionId]
            ) {
              const targetSid = incomingSnap.sessionId;
              void ensureSideChatPlanMode(targetSid, incomingSnap.modes, false).then((res) => {
                if (!res.ok && sideChatSessionIdRef.current === targetSid) {
                  setSideChatErrorForParent(
                    activeSessionIdRef.current,
                    '无法恢复侧聊只读 Plan 模式，当前处于非只读模式；发送前将再次尝试恢复或请刷新重试。'
                  );
                }
              });
            }
          }
          setSessions((prev) =>
            prev.map((s) => {
              if (s.sessionId !== incomingSnap.sessionId) return s;
              const next: SessionSummary = {
                ...s,
                title: incomingSnap.title || s.title,
                pinned: incomingSnap.pinned || undefined,
                archived: incomingSnap.archived || undefined,
                ...(typeof incomingSnap.metaVersion === 'number' ? { metaVersion: incomingSnap.metaVersion } : {}),
                isRunning: incomingSnap.isRunning,
                pendingPermissionCount: incomingSnap.pendingPermissions.length,
                pendingElicitationCount: (incomingSnap.pendingElicitations || []).length,
              };
              if (incomingSnap.customTitle) next.customTitle = incomingSnap.customTitle;
              else delete next.customTitle;
              if (incomingSnap.originalTitle !== undefined) {
                next.originalTitle = incomingSnap.originalTitle || undefined;
              }
              return next;
            })
          );
          syncPendingFromSnapshot(incomingSnap);
          if (inFlightPromptAcksRef.current.size > 0) {
            const snapBootId = msg.bootId ?? incomingSnap.bootId;
            for (const m of incomingSnap.messages) {
              if (m.clientMessageId) {
                confirmInFlightPrompt(incomingSnap.sessionId, m, {
                  bootId: snapBootId,
                  stateVersion: incomingSnap.stateVersion,
                  isRunning: incomingSnap.isRunning,
                });
              }
            }
          }
          break;
        }
        case 'session_delta': {
          const isCurrent = msg.sessionId === activeSessionIdRef.current;
          const isSideChat = !isCurrent && msg.sessionId === sideChatSessionIdRef.current;
          const deltaStateVersion =
            msg.patch.kind === 'running_state' && typeof msg.patch.stateVersion === 'number'
              ? msg.patch.stateVersion
              : undefined;
          if (!versionTrackerRef.current.shouldApplyDelta(msg.sessionId, deltaStateVersion, msg.bootId)) {
            break;
          }
          if (msg.patch.kind === 'metadata_update' && msg.patch.additionalDirectories !== undefined) {
            dirUpdateObservedSeqRef.current.set(
              msg.sessionId,
              (dirUpdateObservedSeqRef.current.get(msg.sessionId) ?? 0) + 1
            );
          }
          const isTitleMetaDelta = Boolean(msg.patch.kind === 'metadata_update' && msg.patch.title);
          const incomingDeltaMetaVer =
            msg.patch.kind === 'metadata_update' && typeof msg.patch.metaVersion === 'number'
              ? msg.patch.metaVersion
              : undefined;
          const prevTitleMeta = isTitleMetaDelta ? sessionMetaEpochRef.current.get(msg.sessionId) : undefined;
          const isStaleTitleDelta = Boolean(
            isTitleMetaDelta &&
              prevTitleMeta &&
              incomingDeltaMetaVer !== undefined &&
              prevTitleMeta.metaVersion !== undefined &&
              incomingDeltaMetaVer < prevTitleMeta.metaVersion
          );
          const effectivePatch =
            isStaleTitleDelta && msg.patch.kind === 'metadata_update'
              ? (() => {
                  const copy = { ...msg.patch };
                  delete copy.title;
                  delete copy.metaVersion;
                  return copy;
                })()
              : msg.patch;
          if (isTitleMetaDelta && !isStaleTitleDelta && msg.patch.kind === 'metadata_update' && msg.patch.title) {
            const newTitle = msg.patch.title;
            const existingSummary = sessionsRef.current.find((s) => s.sessionId === msg.sessionId);
            const resolvedCustomTitle = prevTitleMeta?.customTitle ?? existingSummary?.customTitle ?? null;
            const nextSeq = ++metaMutationSeqRef.current;
            const resolvedMetaVer = incomingDeltaMetaVer ?? prevTitleMeta?.metaVersion;
            sessionMetaEpochRef.current.set(msg.sessionId, {
              metaVersion: resolvedMetaVer,
              localSeq: nextSeq,
              title: newTitle,
              customTitle: resolvedCustomTitle,
              originalTitle: resolvedCustomTitle
                ? (prevTitleMeta?.originalTitle ?? existingSummary?.originalTitle)
                : newTitle,
              pinned: prevTitleMeta?.pinned ?? Boolean(existingSummary?.pinned),
              archived: prevTitleMeta?.archived ?? Boolean(existingSummary?.archived),
              titleFromLiveDelta: incomingDeltaMetaVer === undefined,
            });
            if (sessionMetaEpochRef.current.size > 500) {
              const oldest = sessionMetaEpochRef.current.keys().next().value;
              if (oldest !== undefined) sessionMetaEpochRef.current.delete(oldest);
            }
          }
          if (isCurrent) {
            if (effectivePatch.kind === 'metadata_update' && effectivePatch.title) {
              activeSessionMetaRef.current = { ...activeSessionMetaRef.current, title: effectivePatch.title };
            }
            const turnJustFinished =
              effectivePatch.kind === 'running_state' && prevRunningRef.current && !effectivePatch.isRunning;
            if (effectivePatch.kind === 'running_state') {
              prevRunningRef.current = effectivePatch.isRunning;
              if (effectivePatch.serverNow) {
                updateClockOffset(effectivePatch.serverNow);
              }
            }
            updateActiveSession((prev) => {
              if (!prev || prev.sessionId !== msg.sessionId) return prev;
              return applySessionDelta(prev, effectivePatch);
            });
            if (effectivePatch.kind === 'message_append') {
              confirmInFlightPrompt(msg.sessionId, effectivePatch.message, { bootId: msg.bootId }, true);
            }
            if (turnJustFinished) {
              const turnError =
                effectivePatch.kind === 'running_state' && effectivePatch.lastError ? effectivePatch.lastError : null;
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
              setTurnFinishSeq((n) => n + 1);
            }
          } else if (isSideChat) {
            const sideTurnJustFinished =
              effectivePatch.kind === 'running_state' && sideChatPrevRunningRef.current && !effectivePatch.isRunning;
            if (effectivePatch.kind === 'running_state') {
              sideChatPrevRunningRef.current = effectivePatch.isRunning;
              if (effectivePatch.serverNow) {
                updateClockOffset(effectivePatch.serverNow);
              }
            }
            updateSideChatSession((prev) => {
              if (!prev || prev.sessionId !== msg.sessionId) return prev;
              return applySessionDelta(prev, effectivePatch);
            });
            if (effectivePatch.kind === 'message_append') {
              confirmInFlightPrompt(msg.sessionId, effectivePatch.message, { bootId: msg.bootId }, true);
            }
            if (sideTurnJustFinished) {
              if (sideChatVisibleRef.current && !document.hidden) {
                markSessionViewed(msg.sessionId, true);
              }
              const currentSideSnap = sideChatSessionRef.current;
              if (
                currentSideSnap &&
                currentSideSnap.sessionId === msg.sessionId &&
                currentSideSnap.modes &&
                currentSideSnap.modes.currentModeId !== 'plan' &&
                currentSideSnap.modes.availableModes.some((m) => m.id === 'plan') &&
                sideChatStoreRef.current.sideSessionIds[msg.sessionId]
              ) {
                const targetSid = msg.sessionId;
                const ownerParentId = activeSessionIdRef.current;
                void ensureSideChatPlanMode(targetSid, currentSideSnap.modes, false).then((res) => {
                  if (!res.ok && sideChatSessionIdRef.current === targetSid) {
                    setSideChatErrorForParent(
                      ownerParentId,
                      '无法恢复侧聊只读 Plan 模式，当前处于非只读模式；发送前将再次尝试恢复或请刷新重试。'
                    );
                  }
                });
              }
              const sideCwd = sideChatSessionRef.current?.cwd || activeSessionMetaRef.current.cwd;
              if (sideCwd) {
                void refreshGitStatus(sideCwd);
              }
              setTurnFinishSeq((n) => n + 1);
            }
          }
          if (effectivePatch.kind === 'metadata_update' && effectivePatch.title) {
            const newTitle = effectivePatch.title;
            setSessions((prev) => {
              const updated = prev.map((s) => {
                if (s.sessionId !== msg.sessionId) return s;
                return {
                  ...s,
                  title: newTitle,
                  ...(!s.customTitle ? { originalTitle: newTitle } : {}),
                  ...(typeof effectivePatch.metaVersion === 'number'
                    ? { metaVersion: effectivePatch.metaVersion }
                    : {}),
                };
              });
              sessionsRef.current = updated;
              return updated;
            });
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
          const synced = updateSessionActivity((prev) => {
            const next = applySessionRunSync(
              prev,
              {
                runningSessionIds: msg.runningSessionIds,
                recentFinishes: msg.recentFinishes,
                recentReads: msg.recentReads,
                bootId: msg.bootId,
              },
              activeSessionIdRef.current
            );
            if (sideChatVisibleRef.current && !document.hidden && sideChatSessionIdRef.current) {
              return clearSessionUnread(next, sideChatSessionIdRef.current);
            }
            return next;
          });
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
        case 'session_meta_updated': {
          applySessionMetaUpdate({
            sessionId: msg.sessionId,
            title: msg.title,
            customTitle: msg.customTitle,
            originalTitle: msg.originalTitle,
            pinned: msg.pinned,
            archived: msg.archived,
            metaVersion: msg.metaVersion,
            bootId: msg.bootId,
          });
          break;
        }
        case 'session_deleted': {
          if (msg.bootId && !versionTrackerRef.current.isActiveGeneration(msg.bootId)) {
            break;
          }
          applySessionDeletedState(msg.sessionId);
          break;
        }
        case 'session_run_state': {
          recordSessionRunEpoch(msg.sessionId);
          const activeId = activeSessionIdRef.current;
          const sideId = sideChatSessionIdRef.current;
          const sideChatActivelyViewed = Boolean(
            sideId && msg.sessionId === sideId && sideChatVisibleRef.current && !document.hidden
          );
          const viewedSessionId = sideChatActivelyViewed ? sideId : activeId;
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
            viewedSessionId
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
          // Background session finished (skip active main session and visibly open foreground side chat)
          if (newlyUnreadStatus && msg.sessionId !== activeId && !sideChatActivelyViewed) {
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
          updateSideChatSession((prev) => {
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
          updateSideChatSession((prev) => {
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
          updateSideChatSession((prev) => {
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
          updateSideChatSession((prev) => {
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

    let hasConnectedOnce = false;
    const client = new ReconnectingWsClient(
      handleWsMessage,
      (connected) => {
        setWsConnected(connected);
        if (connected) {
          if (hasConnectedOnce && (showAllWorkspacesRef.current || selectedWorkspaceRef.current)) {
            // Re-sync sidebar metadata (renames/pins/archives/deletes) missed while offline (P2-02)
            void refreshSessionsRef.current?.(
              selectedWorkspaceRef.current,
              showAllWorkspacesRef.current,
              false
            );
          }
          hasConnectedOnce = true;
        }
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
        if (
          connected &&
          sideChatSessionIdRef.current &&
          sideChatSessionIdRef.current !== activeSessionIdRef.current
        ) {
          client.send({
            type: 'subscribe',
            sessionId: sideChatSessionIdRef.current,
            messageLimit: getAdaptiveMessageLimit(),
            preferredConfig: readSessionConfigPrefs(sideChatSessionIdRef.current),
          });
          if (sideChatVisibleRef.current && !document.hidden) {
            markSessionViewed(sideChatSessionIdRef.current);
          }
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
      if (showAllWorkspacesRef.current || selectedWorkspaceRef.current) {
        void refreshSessionsRef.current?.(
          selectedWorkspaceRef.current,
          showAllWorkspacesRef.current,
          false
        );
      }
      if (activeSessionIdRef.current) {
        markSessionViewed(activeSessionIdRef.current);
        client.send({
          type: 'subscribe',
          sessionId: activeSessionIdRef.current,
          messageLimit: getAdaptiveMessageLimit(),
          preferredConfig: readSessionConfigPrefs(activeSessionIdRef.current),
        });
      }
      if (sideChatSessionIdRef.current && sideChatSessionIdRef.current !== activeSessionIdRef.current) {
        if (sideChatVisibleRef.current) {
          markSessionViewed(sideChatSessionIdRef.current);
        }
        client.send({
          type: 'subscribe',
          sessionId: sideChatSessionIdRef.current,
          messageLimit: getAdaptiveMessageLimit(),
          preferredConfig: readSessionConfigPrefs(sideChatSessionIdRef.current),
        });
      }
    };
    const onWindowFocus = () => {
      if (document.hidden) return;
      if (activeSessionIdRef.current) {
        markSessionViewed(activeSessionIdRef.current);
      }
      if (
        sideChatVisibleRef.current &&
        sideChatSessionIdRef.current &&
        sideChatSessionIdRef.current !== activeSessionIdRef.current
      ) {
        markSessionViewed(sideChatSessionIdRef.current);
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
      if (e.key === SIDECHAT_BINDINGS_STORAGE_KEY || e.key === null) {
        const nextStore = parseSideChatStore(e.key === null ? null : e.newValue);
        setSideChatStoreSync(nextStore);
        const currActiveId = activeSessionIdRef.current;
        const expectedSideId = currActiveId ? (nextStore.byParent[currActiveId]?.sideSessionId ?? null) : null;
        if (sideChatSessionIdRef.current && sideChatSessionIdRef.current !== expectedSideId) {
          detachSideChatView();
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
      const visibleSideId =
        sideChatVisibleRef.current && !document.hidden ? sideChatSessionIdRef.current : null;
      const syncRes = syncUnreadFromStorage(sessionActivityRef.current, incoming, {
        activeSessionId: activeId,
        isDocumentVisible: !document.hidden,
      });
      const next =
        visibleSideId && visibleSideId in syncRes.next.unreadBySession
          ? clearSessionUnread(syncRes.next, visibleSideId)
          : syncRes.next;
      if (next !== sessionActivityRef.current) {
        sessionActivityRef.current = next;
        setSessionActivity(next);
      }
      if (syncRes.shouldClearActiveInStorage && activeId) {
        removeStoredSessionUnread(activeId);
      }
      if (visibleSideId && visibleSideId in incoming) {
        removeStoredSessionUnread(visibleSideId);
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
    applySessionDeletedState,
    applySessionMetaUpdate,
    authenticated,
    confirmInFlightPrompt,
    detachSideChatView,
    ensureSideChatPlanMode,
    invalidateOlderMessagesLoad,
    markSessionViewed,
    notifySessionRead,
    reconcileSnapshotWithLatestMeta,
    recordSessionRunEpoch,
    refreshBootstrap,
    refreshGitStatus,
    refreshStatus,
    refreshPromptSnippets,
    refreshAppearance,
    resetPerGenerationMetaCaches,
    setActiveSessionSync,
    setSessionLoadingSync,
    setSideChatErrorForParent,
    setSideChatStoreSync,
    showBackgroundNotice,
    showError,
    syncPendingFromSnapshot,
    updateActiveSession,
    updateClockOffset,
    updateSessionActivity,
    updateSideChatSession,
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
      detachSideChatView();
      dismissForkNotice();
      setStatus(null);
      setUsage(null);
      setUsageUpdatedAtMs(Date.now());
      writeStoredUsage(null);
      setDraftConfigOptions([]);
      setDraftModes(null);
      setDraftAdditionalDirsSync([]);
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
      prevAcpConnectedRef.current = false;
      prevAcpVersionRef.current = '';
      latestWsAcpStatusRef.current = null;
      dirUpdateObservedSeqRef.current.clear();
      versionTrackerRef.current.reset();
      pendingPromptAttemptRef.current = null;
      writeSessionIdToHash(null);
      if (postLogoutWarning) {
        showError(postLogoutWarning);
      }
      return { ok: true };
    },
    [
      detachSideChatView,
      dismissBackgroundNotice,
      dismissForkNotice,
      invalidateOlderMessagesLoad,
      recordSessionRunEpoch,
      setActiveSessionSync,
      setDraftAdditionalDirsSync,
      showError,
      updateSessionActivity,
    ]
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
    if (prevId && prevId !== sideChatSessionIdRef.current) {
      wsRef.current?.send({ type: 'unsubscribe', sessionId: prevId });
    }
    detachSideChatView();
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
    setDraftAdditionalDirsSync([]);
    writeSessionIdToHash(null);
  }, [detachSideChatView, invalidateOlderMessagesLoad, setActiveSessionSync, setDraftAdditionalDirsSync, setSessionLoadingSync]);

  useEffect(() => {
    startDraftSessionRef.current = startDraftSession;
  }, [startDraftSession]);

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
        onBeforeCommit?: (sessionId: string) => void;
      }
    ): Promise<boolean> => {
      if (!forceReload && activeSessionIdRef.current === sessionId) {
        openRequestIdRef.current += 1;
        setSessionLoadingSync(false);
        if (window.location.hash !== `#s=${sessionId}`) {
          writeSessionIdToHash(sessionId);
        }
        return true;
      }
      const reqId = ++openRequestIdRef.current;
      invalidateOlderMessagesLoad();
      const targetPendingId = activeSessionIdRef.current !== sessionId ? sessionId : null;
      setSessionLoadingSync(true, false, targetPendingId);
      let deferredCommit = false;
      try {
        let reqMetaSeqBefore = metaMutationSeqRef.current;
        let snap = await api.loadSession(
          sessionId,
          cwd,
          forceReload,
          readSessionConfigPrefs(sessionId),
          getAdaptiveMessageLimit()
        );
        if (openRequestIdRef.current !== reqId) return false;
        if (deletedSessionIdsRef.current.has(snap.sessionId)) {
          return false;
        }
        if (!versionTrackerRef.current.shouldApplySnapshot(snap.sessionId, snap.stateVersion, snap.bootId)) {
          // Validate snapshot BEFORE unsubscribing the current visible session or clearing pending state (R12-04).
          // Retry once on the active server generation; if still stale, keep the current session intact.
          reqMetaSeqBefore = metaMutationSeqRef.current;
          const retrySnap = await api.loadSession(
            sessionId,
            cwd,
            forceReload,
            readSessionConfigPrefs(sessionId),
            getAdaptiveMessageLimit()
          );
          if (openRequestIdRef.current !== reqId) return false;
          if (deletedSessionIdsRef.current.has(retrySnap.sessionId)) {
            return false;
          }
          if (
            !versionTrackerRef.current.shouldApplySnapshot(
              retrySnap.sessionId,
              retrySnap.stateVersion,
              retrySnap.bootId
            )
          ) {
            showError('会话快照已过期，切换未完成，请稍后重试');
            return false;
          }
          snap = retrySnap;
        }
        snap = reconcileSnapshotWithLatestMeta(snap, reqMetaSeqBefore);
        const prevId = activeSessionIdRef.current;
        const prevSelected = selectedWorkspaceRef.current;
        const workspaceChanged = Boolean(
          snap.cwd && (!prevSelected || !isSameWorkspacePath(snap.cwd, prevSelected))
        );
        const sessionChanged = prevId !== snap.sessionId;
        const commitLoadedSession = (): boolean => {
          if (openRequestIdRef.current !== reqId) return false;
          if (deletedSessionIdsRef.current.has(snap.sessionId)) return false;
          snap = reconcileSnapshotWithLatestMeta(snap, reqMetaSeqBefore);
          try {
            options?.onBeforeCommit?.(snap.sessionId);
            if (prevId && prevId !== snap.sessionId && prevId !== sideChatSessionIdRef.current) {
              wsRef.current?.send({ type: 'unsubscribe', sessionId: prevId });
              pendingPromptAttemptRef.current = null;
            }
            if (prevId !== snap.sessionId) {
              detachSideChatView(snap.sessionId);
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
          } finally {
            if (openRequestIdRef.current === reqId) {
              setSessionLoadingSync(false);
            }
          }
        };

        if (workspaceChanged && options?.wrapWorkspaceCommit && snap.cwd) {
          deferredCommit = true;
          try {
            options.wrapWorkspaceCommit(snap.cwd, commitLoadedSession);
          } catch (wrapErr) {
            deferredCommit = false;
            throw wrapErr;
          }
        } else if (sessionChanged && options?.wrapSessionCommit) {
          deferredCommit = true;
          try {
            options.wrapSessionCommit(commitLoadedSession);
          } catch (wrapErr) {
            deferredCommit = false;
            throw wrapErr;
          }
        } else {
          return commitLoadedSession();
        }
        return true;
      } catch (err) {
        if (openRequestIdRef.current === reqId) {
          showError(err instanceof Error ? err.message : String(err));
        }
        return false;
      } finally {
        if (!deferredCommit && openRequestIdRef.current === reqId) {
          setSessionLoadingSync(false);
        }
      }
    },
    [
      detachSideChatView,
      invalidateOlderMessagesLoad,
      reconcileSnapshotWithLatestMeta,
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
        const reqMetaSeqBefore = metaMutationSeqRef.current;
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
        if (deletedSessionIdsRef.current.has(fresh.sessionId)) {
          return false;
        }
        if (!versionTrackerRef.current.shouldApplySnapshot(fresh.sessionId, fresh.stateVersion, fresh.bootId)) {
          return false;
        }
        const reconciled = reconcileSnapshotWithLatestMeta(fresh, reqMetaSeqBefore);
        setActiveSessionSync(reconciled);
        syncPendingFromSnapshot(reconciled);
        prevRunningRef.current = reconciled.isRunning;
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
  }, [reconcileSnapshotWithLatestMeta, setActiveSessionSync, showError, syncPendingFromSnapshot, updateActiveSession]);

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
          const reqMetaSeqBefore = metaMutationSeqRef.current;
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
          if (deletedSessionIdsRef.current.has(fresh.sessionId)) {
            return false;
          }
          if (!versionTrackerRef.current.shouldApplySnapshot(fresh.sessionId, fresh.stateVersion, fresh.bootId)) {
            return false;
          }
          const reconciled = reconcileSnapshotWithLatestMeta(fresh, reqMetaSeqBefore);
          setActiveSessionSync(reconciled);
          syncPendingFromSnapshot(reconciled);
          prevRunningRef.current = reconciled.isRunning;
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
  }, [reconcileSnapshotWithLatestMeta, setActiveSessionSync, showError, syncPendingFromSnapshot, updateActiveSession]);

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
    const dirObservedBeforeReturn = dirUpdateObservedSeqRef.current.get(targetSessionId) ?? 0;
    const reqMetaSeqBefore = metaMutationSeqRef.current;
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
      if (deletedSessionIdsRef.current.has(fresh.sessionId)) {
        return false;
      }
      if (!versionTrackerRef.current.shouldApplySnapshot(fresh.sessionId, fresh.stateVersion, fresh.bootId)) {
        return false;
      }
      const reconciledFresh = reconcileSnapshotWithLatestMeta(fresh, reqMetaSeqBefore);
      if (reconciledFresh.serverNow) {
        updateClockOffset(reconciledFresh.serverNow);
      }
      const dirObservedAfterReturn = dirUpdateObservedSeqRef.current.get(targetSessionId) ?? 0;
      updateActiveSession((prev) => {
        const merged = mergeReturnToLatestSnapshot(
          prev,
          reconcileSnapshotWithLatestMeta(reconciledFresh, reqMetaSeqBefore),
          reqBaseTailSeq,
          dirObservedAfterReturn > dirObservedBeforeReturn
        );
        activeSessionIdRef.current = merged.sessionId;
        activeSessionMetaRef.current = { title: merged.title, cwd: merged.cwd };
        activeSessionConfigRef.current = merged.configOptions || [];
        return merged;
      });
      syncPendingFromSnapshot(reconciledFresh);
      prevRunningRef.current = reconciledFresh.isRunning;
      updateSessionActivity((prev) => clearSessionUnread(prev, reconciledFresh.sessionId));
      removeStoredSessionUnread(reconciledFresh.sessionId);
      notifySessionRead(reconciledFresh.sessionId);
      setBackgroundNotice((curr) => (curr?.sessionId === reconciledFresh.sessionId ? null : curr));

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
    reconcileSnapshotWithLatestMeta,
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
          const reqMetaSeqBefore = metaMutationSeqRef.current;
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
          if (deletedSessionIdsRef.current.has(fresh.sessionId)) {
            return { ok: false, aborted: true };
          }
          if (!versionTrackerRef.current.shouldApplySnapshot(fresh.sessionId, fresh.stateVersion, fresh.bootId)) {
            return { ok: false, error: '会话快照已过期，请刷新后重试' };
          }
          const reconciled = reconcileSnapshotWithLatestMeta(fresh, reqMetaSeqBefore);
          setActiveSessionSync(reconciled);
          syncPendingFromSnapshot(reconciled);
          prevRunningRef.current = reconciled.isRunning;
          if (reconciled.messages.some((m) => m.id === targetMessageId)) {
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
    [reconcileSnapshotWithLatestMeta, setActiveSessionSync, showError, syncPendingFromSnapshot, updateActiveSession]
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
      const initialDraftDirsRev = draftAdditionalDirsRevRef.current;
      const initialDraftAdditionalDirs = draftAdditionalDirsRef.current.filter(
        (d) => !isSameWorkspacePath(d, initialWorkspace)
      );
      const initialDraftDirsKey = initialSessionId
        ? undefined
        : buildNormalizedAdditionalDirsKey(initialDraftAdditionalDirs, initialWorkspace);

      // Reuse already-created session & uploaded attachmentIds ONLY when retrying the exact same
      // clientMessageId on the matching target session (or matching draft directories) so switching
      // sessions or changing draft directories never silently reuses a mismatched session (R14-02, P1-02).
      const cachedAttempt =
        clientMessageId &&
        pendingPromptAttemptRef.current?.clientMessageId === clientMessageId &&
        (!initialSessionId
          ? pendingPromptAttemptRef.current.additionalDirectoriesKey === initialDraftDirsKey
          : pendingPromptAttemptRef.current.sessionId === initialSessionId)
          ? pendingPromptAttemptRef.current
          : null;

      let sid = cachedAttempt?.sessionId || initialSessionId;
      let targetCwd = cachedAttempt ? cachedAttempt.cwd : initialCwd;
      if (!sid && !initialWorkspace) {
        showError('请先选择一个工作空间');
        return false;
      }

      let attachmentIds: string[] = cachedAttempt ? cachedAttempt.attachmentIds : [];
      if (!cachedAttempt && files.length > 0) {
        onStage?.({ phase: 'uploading', uploaded: 0, total: files.length });
        try {
          let uploadedCount = 0;
          const uploadWorkspace = targetCwd || initialWorkspace || undefined;
          const uploaded = await Promise.all(
            files.map(async (f) => {
              const res = await api.uploadAttachment(f, 60_000, uploadWorkspace);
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
              cwd: targetCwd || initialWorkspace,
              attachmentIds,
              additionalDirectoriesKey: initialDraftDirsKey,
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

      if (!sid) {
        onStage?.({ phase: 'creating' });
        try {
          const snap = await api.createSession(
            initialWorkspace,
            {
              model: initialDraftModel,
              thoughtLevel: initialDraftThought,
              mode: initialDraftMode,
              ...(initialDraftAdditionalDirs.length > 0
                ? { additionalDirectories: initialDraftAdditionalDirs }
                : {}),
            },
            clientMessageId
          );
          if (initialDraftOverrides.model || initialDraftOverrides.thoughtLevel) {
            writeSessionConfigPrefs(snap.sessionId, initialDraftOverrides);
          }
          sid = snap.sessionId;
          targetCwd = snap.cwd || initialWorkspace;
          const canApplyCreatedSnapshot = versionTrackerRef.current.shouldApplySnapshot(
            snap.sessionId,
            snap.stateVersion,
            snap.bootId
          );
          // Only reset draft selections or take over active view if the user stayed on the SAME
          // original draft screen (clicking "New session" or switching workspace increments openRequestIdRef
          // / draftWorkspaceEpochRef, and editing draft dirs increments draftAdditionalDirsRevRef).
          const stayedInOriginalDraft =
            openRequestIdRef.current === initialOpenReqId &&
            draftWorkspaceEpochRef.current === initialDraftWorkspaceEpoch &&
            !activeSessionIdRef.current &&
            (!selectedWorkspaceRef.current || selectedWorkspaceRef.current === initialWorkspace);
          if (stayedInOriginalDraft) {
            draftOverridesRef.current = {};
            if (draftAdditionalDirsRevRef.current === initialDraftDirsRev) {
              setDraftAdditionalDirsSync([]);
            }
            if (statusDefaultsRef.current.configOptions.length > 0) {
              setDraftConfigOptions(statusDefaultsRef.current.configOptions);
            }
            if (statusDefaultsRef.current.modes) {
              setDraftModes(statusDefaultsRef.current.modes);
            }
          }
          if (stayedInOriginalDraft && canApplyCreatedSnapshot) {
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
          additionalDirectoriesKey: initialDraftDirsKey,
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
            activeTurnStartMessageId: withMsg.isRunning
              ? (withMsg.activeTurnStartMessageId ?? acceptedMessage.id)
              : acceptedMessage.id,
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
      setDraftAdditionalDirsSync,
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
    (configId: string, value: string): boolean => {
      const sid = activeSessionIdRef.current;
      if (sid) {
        const sent = wsRef.current?.send({ type: 'set_config', sessionId: sid, configId, value });
        if (!sent) {
          showError('WebSocket 尚未连接，配置未生效，请稍后重试');
          return false;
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
        return true;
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
      return true;
    },
    [showError, updateActiveSession]
  );

  const setMode = useCallback(
    (modeId: string): boolean => {
      const sid = activeSessionIdRef.current;
      if (sid) {
        const sent = wsRef.current?.send({ type: 'set_mode', sessionId: sid, modeId });
        if (!sent) {
          showError('WebSocket 尚未连接，执行模式未生效，请稍后重试');
          return false;
        }
        updateActiveSession((prev) =>
          prev && prev.modes ? { ...prev, modes: { ...prev.modes, currentModeId: modeId } } : prev
        );
        return true;
      }
      setDraftModes((prev) => (prev ? { ...prev, currentModeId: modeId } : prev));
      return true;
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
        updateSideChatSession((prev) =>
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
    [showError, updateActiveSession, updateSideChatSession]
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
        updateSideChatSession((prev) =>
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
    [showError, updateActiveSession, updateSideChatSession]
  );

  const forkActiveSession = useCallback(
    async (opts?: {
      messageId?: string;
      initialPrompt?: string;
      wrapSessionCommit?: (commit: () => boolean) => void;
    }): Promise<{
      ok: boolean;
      sessionId?: string;
      cwd?: string;
      title?: string;
      switchedToFork?: boolean;
      followUpSent?: boolean;
      followUpStatus?: 'none' | 'sent' | 'failed' | 'not_sent';
      error?: string;
    }> => {
      const current = activeSessionRef.current;
      if (!current) {
        const msg = '请先打开一个会话再执行分叉';
        showError(msg);
        return { ok: false, error: msg };
      }
      if (sessionLoadingRef.current) {
        const msg = '会话正在加载中，请等待加载完成后再分叉';
        showError(msg);
        return { ok: false, error: msg };
      }
      if (current.isRunning && !opts?.messageId) {
        const msg = '当前会话正在生成回复，请等待本轮结束或先中止后再分叉';
        showError(msg);
        return { ok: false, error: msg };
      }
      if (forkingSessionRef.current) {
        return { ok: false, error: '正在创建分叉会话，请稍候' };
      }

      const sourceSessionId = current.sessionId;
      const sourceCwd = current.cwd;
      const sourceModel = current.configOptions.find((o) => o.id === 'model' || o.category === 'model')?.currentValue;
      const sourceThought = current.configOptions.find(
        (o) => o.id === 'thought_level' || o.category === 'thought_level'
      )?.currentValue;
      const sourceMode = current.modes?.currentModeId;
      const reqId = ++openRequestIdRef.current;
      let deferredCommit = false;

      forkingSessionRef.current = true;
      setForkingSession(true);
      try {
        const forked = await api.forkSession(
          sourceSessionId,
          {
            cwd: sourceCwd,
            messageId: opts?.messageId,
            clientRequestId: createLocalClientRequestId('fork'),
            model: sourceModel,
            thoughtLevel: sourceThought,
            mode: sourceMode,
          },
          getAdaptiveMessageLimit()
        );
        if (sourceModel || sourceThought) {
          writeSessionConfigPrefs(forked.sessionId, {
            model: sourceModel,
            thoughtLevel: sourceThought,
          });
        }
        if (showAllWorkspacesRef.current) {
          void refreshSessions(selectedWorkspaceRef.current, true);
        } else if (sourceCwd) {
          void refreshSessions(sourceCwd, false);
        }
        const followUp = opts?.initialPrompt?.trim() || '';
        const notifyUncommittedFork = () => {
          const shortId = forked.sessionId.slice(0, 8);
          const branchLabel = forked.title?.trim() ? `「${forked.title.trim()}」(${shortId})` : shortId;
          if (followUp) {
            setPendingForkFollowUp(forked.sessionId, followUp);
            showForkNotice(
              `已创建分叉会话 ${branchLabel}，因等待期间已切换会话，追问已绑定至该分叉暂未发送，切换后可发送`,
              { targetSessionId: forked.sessionId, targetCwd: forked.cwd, durationMs: 12_000 }
            );
            return {
              ok: true,
              sessionId: forked.sessionId,
              cwd: forked.cwd,
              title: forked.title,
              switchedToFork: false,
              followUpSent: false,
              followUpStatus: 'not_sent' as const,
            };
          }
          showForkNotice(`已创建分叉会话 ${branchLabel}（因等待期间已切换会话，未自动跳转）`, {
            targetSessionId: forked.sessionId,
            targetCwd: forked.cwd,
            durationMs: 8_000,
          });
          return {
            ok: true,
            sessionId: forked.sessionId,
            cwd: forked.cwd,
            title: forked.title,
            switchedToFork: false,
            followUpStatus: 'none' as const,
          };
        };
        if (
          deletedSessionIdsRef.current.has(forked.sessionId) ||
          (forked.bootId && !versionTrackerRef.current.isActiveGeneration(forked.bootId))
        ) {
          return { ok: false, error: '分叉会话已失效或服务端已重启，已保留当前视图' };
        }
        if (openRequestIdRef.current !== reqId) {
          return notifyUncommittedFork();
        }
        let resolveCommit!: (committed: boolean) => void;
        const commitPromise = new Promise<boolean>((resolve) => {
          resolveCommit = resolve;
        });
        const commitForked = (): boolean => {
          let committed = false;
          try {
            if (
              openRequestIdRef.current !== reqId ||
              deletedSessionIdsRef.current.has(forked.sessionId) ||
              !versionTrackerRef.current.shouldApplySnapshot(forked.sessionId, forked.stateVersion, forked.bootId)
            ) {
              return false;
            }
            const reconciledFork = reconcileSnapshotWithLatestMeta(forked);
            const prevId = activeSessionIdRef.current;
            if (prevId && prevId !== reconciledFork.sessionId && prevId !== sideChatSessionIdRef.current) {
              wsRef.current?.send({ type: 'unsubscribe', sessionId: prevId });
              pendingPromptAttemptRef.current = null;
            }
            detachSideChatView(reconciledFork.sessionId);
            setActiveSessionSync(reconciledFork);
            syncPendingFromSnapshot(reconciledFork);
            prevRunningRef.current = reconciledFork.isRunning;
            writeSessionIdToHash(reconciledFork.sessionId);
            setSessionLoadingSync(false);
            setPinBottomSeq((n) => n + 1);
            wsRef.current?.send({
              type: 'subscribe',
              sessionId: forked.sessionId,
              messageLimit: getAdaptiveMessageLimit(),
            });
            void refreshGitStatus(forked.cwd);
            showForkNotice(
              opts?.messageId
                ? '已从所选回合分叉为新会话（原会话不受影响，与原会话共享同一本地工作目录，不会回滚磁盘文件）'
                : '已分叉为新会话（原会话不受影响，与原会话共享同一本地工作目录，不会回滚磁盘文件）'
            );
            committed = true;
            return true;
          } finally {
            if (openRequestIdRef.current === reqId) {
              setSessionLoadingSync(false);
            }
            resolveCommit(committed);
          }
        };
        if (opts?.wrapSessionCommit) {
          deferredCommit = true;
          try {
            opts.wrapSessionCommit(commitForked);
          } catch (wrapErr) {
            deferredCommit = false;
            resolveCommit(false);
            throw wrapErr;
          }
        } else {
          commitForked();
        }
        const didCommit = await commitPromise;
        // Release the fork lock before sending the optional follow-up prompt so the new session is interactive immediately
        forkingSessionRef.current = false;
        setForkingSession(false);
        if (!didCommit || activeSessionIdRef.current !== forked.sessionId) {
          return notifyUncommittedFork();
        }
        if (followUp) {
          const followUpSent = await sendPrompt(followUp, []);
          const stillOnFork = activeSessionIdRef.current === forked.sessionId;
          if (!followUpSent && !stillOnFork) {
            const shortId = forked.sessionId.slice(0, 8);
            const branchLabel = forked.title?.trim() ? `「${forked.title.trim()}」(${shortId})` : shortId;
            setPendingForkFollowUp(forked.sessionId, followUp);
            showForkNotice(
              `分叉会话 ${branchLabel} 的追问发送失败（等待期间已切换会话），已绑定至该分叉，切回后可重试`,
              { targetSessionId: forked.sessionId, targetCwd: forked.cwd, durationMs: 12_000 }
            );
            return {
              ok: true,
              sessionId: forked.sessionId,
              cwd: forked.cwd,
              title: forked.title,
              switchedToFork: false,
              followUpSent: false,
              followUpStatus: 'failed',
            };
          }
          return {
            ok: true,
            sessionId: forked.sessionId,
            cwd: forked.cwd,
            title: forked.title,
            switchedToFork: true,
            followUpSent,
            followUpStatus: followUpSent ? 'sent' : 'failed',
          };
        }
        return {
          ok: true,
          sessionId: forked.sessionId,
          cwd: forked.cwd,
          title: forked.title,
          switchedToFork: true,
          followUpStatus: 'none',
        };
      } catch (err) {
        if (err instanceof ApiError && err.status === 401) {
          setAuthenticated(false);
          const msg = '登录会话已过期，请重新登录';
          showError(msg);
          return { ok: false, error: msg };
        }
        const msg = err instanceof Error ? err.message : '分叉会话失败';
        showError(msg);
        return { ok: false, error: msg };
      } finally {
        if (!deferredCommit && openRequestIdRef.current === reqId) {
          setSessionLoadingSync(false);
        }
        forkingSessionRef.current = false;
        setForkingSession(false);
      }
    },
    [
      detachSideChatView,
      reconcileSnapshotWithLatestMeta,
      refreshGitStatus,
      refreshSessions,
      sendPrompt,
      setActiveSessionSync,
      setPendingForkFollowUp,
      setSessionLoadingSync,
      showError,
      showForkNotice,
      syncPendingFromSnapshot,
    ]
  );

  const activeSideChatBinding = useMemo<SideChatBinding | null>(() => {
    const parentId = activeSession?.sessionId;
    if (!parentId) return null;
    return sideChatStore.byParent[parentId] ?? null;
  }, [activeSession?.sessionId, sideChatStore.byParent]);

  const sideChatSending = Boolean(activeSession?.sessionId && sideChatSendingParents.has(activeSession.sessionId));
  const sideChatError =
    sideChatErrorState &&
    (sideChatErrorState.parentId === null || sideChatErrorState.parentId === activeSession?.sessionId)
      ? sideChatErrorState.message
      : null;

  const sideChatBadgeIds = useMemo<ReadonlySet<string>>(
    () => new Set(Object.keys(sideChatStore.sideSessionIds)),
    [sideChatStore.sideSessionIds]
  );

  const ensureSideChatLoaded = useCallback(async (): Promise<boolean> => {
    const parentId = activeSessionIdRef.current;
    if (!parentId) {
      detachSideChatView();
      return false;
    }
    const binding = sideChatStoreRef.current.byParent[parentId];
    if (!binding) {
      detachSideChatView();
      return false;
    }
    if (sideChatSessionIdRef.current === binding.sideSessionId && sideChatSessionRef.current) {
      if (sideChatVisibleRef.current && (typeof document === 'undefined' || !document.hidden)) {
        markSessionViewed(binding.sideSessionId);
      }
      return true;
    }
    const existing = sideChatLoadInFlightRef.current;
    if (existing && existing.parentId === parentId && existing.sideSessionId === binding.sideSessionId) {
      return existing.promise;
    }
    const reqId = ++sideChatLoadReqIdRef.current;
    setSideChatLoading(true);
    setSideChatErrorForParent(parentId, null);
    const loadPromise = (async (): Promise<boolean> => {
      try {
        const reqMetaSeqBefore = metaMutationSeqRef.current;
        const snap = await api.loadSession(
          binding.sideSessionId,
          binding.cwd || activeSessionMetaRef.current.cwd || undefined,
          false,
          readSessionConfigPrefs(binding.sideSessionId),
          getAdaptiveMessageLimit()
        );
        if (sideChatLoadReqIdRef.current !== reqId || activeSessionIdRef.current !== parentId) {
          return false;
        }
        if (deletedSessionIdsRef.current.has(snap.sessionId)) {
          return false;
        }
        const modeRes = await ensureSideChatPlanMode(snap.sessionId, snap.modes, snap.isRunning);
        if (sideChatLoadReqIdRef.current !== reqId || activeSessionIdRef.current !== parentId) {
          return false;
        }
        if (deletedSessionIdsRef.current.has(snap.sessionId)) {
          return false;
        }
        const reconciledSnap = reconcileSnapshotWithLatestMeta(snap, reqMetaSeqBefore);
        const effectiveSnap = modeRes.modes ? { ...reconciledSnap, modes: modeRes.modes } : reconciledSnap;
        versionTrackerRef.current.shouldApplySnapshot(
          effectiveSnap.sessionId,
          effectiveSnap.stateVersion,
          effectiveSnap.bootId
        );
        const prevSideId = sideChatSessionIdRef.current;
        if (prevSideId && prevSideId !== effectiveSnap.sessionId && prevSideId !== activeSessionIdRef.current) {
          wsRef.current?.send({ type: 'unsubscribe', sessionId: prevSideId });
        }
        setSideChatSessionSync(effectiveSnap);
        syncPendingFromSnapshot(effectiveSnap);
        if (!modeRes.ok) {
          setSideChatErrorForParent(
            parentId,
            '无法恢复侧聊只读 Plan 模式，当前处于非只读模式；发送前将再次尝试恢复或请刷新重试。'
          );
        }
        if (sideChatVisibleRef.current && (typeof document === 'undefined' || !document.hidden)) {
          markSessionViewed(effectiveSnap.sessionId);
        }
        wsRef.current?.send({
          type: 'subscribe',
          sessionId: effectiveSnap.sessionId,
          messageLimit: getAdaptiveMessageLimit(),
        });
        return true;
      } catch (err) {
        if (sideChatLoadReqIdRef.current !== reqId || activeSessionIdRef.current !== parentId) return false;
        if (err instanceof ApiError && err.status === 401) {
          setAuthenticated(false);
          return false;
        }
        if (err instanceof ApiError && err.status === 404) {
          // Side chat conversation was deleted externally: clear stale binding cleanly so user can start a fresh one
          setSideChatStoreSync(unbindSideChatForParent(parentId));
          setSideChatSessionSync(null);
          setSideChatErrorForParent(parentId, null);
          return false;
        }
        setSideChatErrorForParent(parentId, err instanceof Error ? err.message : '加载侧聊会话失败');
        return false;
      } finally {
        if (sideChatLoadReqIdRef.current === reqId) {
          sideChatLoadInFlightRef.current = null;
          setSideChatLoading(false);
        }
      }
    })();
    sideChatLoadInFlightRef.current = {
      parentId,
      sideSessionId: binding.sideSessionId,
      promise: loadPromise,
    };
    return loadPromise;
  }, [
    detachSideChatView,
    ensureSideChatPlanMode,
    markSessionViewed,
    reconcileSnapshotWithLatestMeta,
    setSideChatErrorForParent,
    setSideChatSessionSync,
    setSideChatStoreSync,
    syncPendingFromSnapshot,
  ]);

  const sendSideChatPrompt = useCallback(
    async (rawText: string): Promise<boolean> => {
      const trimmed = rawText.trim();
      if (!trimmed) return false;
      const parent = activeSessionRef.current;
      if (!parent) {
        setSideChatErrorForParent(null, '请先打开一个主会话，再基于该会话上下文发起侧聊');
        return false;
      }
      const parentId = parent.sessionId;
      const parentCwd = parent.cwd;
      if (sideChatSendingParentsRef.current.has(parentId)) return false;

      sideChatSendingParentsRef.current.add(parentId);
      setSideChatSendingParents(new Set(sideChatSendingParentsRef.current));
      setSideChatErrorForParent(parentId, null);

      try {
        let binding = sideChatStoreRef.current.byParent[parentId] ?? null;
        let targetSideId = binding?.sideSessionId ?? null;

        let justLoadedSideChat = false;
        if (!targetSideId) {
          const parentModel = parent.configOptions.find(
            (o) => o.id === 'model' || o.category === 'model'
          )?.currentValue;
          const parentThought = parent.configOptions.find(
            (o) => o.id === 'thought_level' || o.category === 'thought_level'
          )?.currentValue;
          const availableModes = parent.modes?.availableModes ?? [];
          // Align with native /btw read-only semantics: default side chat to `plan` mode when available
          const sideMode = availableModes.find((m) => m.id === 'plan')?.id ?? parent.modes?.currentModeId;
          // Always pass `anchor: 'latest-completed'`: when parent is idle the server treats it as a
          // regular tail fork, and when parent just started running across tabs/WS lag it avoids spurious 409s.
          const forked = await api.forkSession(
            parentId,
            {
              cwd: parentCwd,
              anchor: 'latest-completed',
              clientRequestId: createLocalClientRequestId('btw'),
              model: parentModel,
              thoughtLevel: parentThought,
              mode: sideMode,
            },
            getAdaptiveMessageLimit()
          );
          if (parentModel || parentThought) {
            writeSessionConfigPrefs(forked.sessionId, {
              model: parentModel,
              thoughtLevel: parentThought,
            });
          }
          const baseTurnCount =
            typeof forked.baseTurnCount === 'number' && Number.isFinite(forked.baseTurnCount)
              ? forked.baseTurnCount
              : Math.max(
                  parent.messages.filter((m) => m.role === 'user').length,
                  forked.messages.filter((m) => m.role === 'user').length
                );
          const nextBinding: SideChatBinding = {
            parentSessionId: parentId,
            sideSessionId: forked.sessionId,
            cwd: forked.cwd || parentCwd,
            forkBoundaryMessageId: forked.forkBoundaryMessageId ?? null,
            baseMessageCount: forked.baseMessageCount ?? forked.totalMessages ?? forked.messages.length,
            baseTurnCount,
            createdAt: new Date().toISOString(),
          };
          const updatedStore = recordSideChatBinding(nextBinding);
          setSideChatStoreSync(updatedStore);
          binding = nextBinding;
          targetSideId = forked.sessionId;

          if (activeSessionIdRef.current === parentId) {
            versionTrackerRef.current.shouldApplySnapshot(forked.sessionId, forked.stateVersion, forked.bootId);
            setSideChatSessionSync(forked);
            wsRef.current?.send({
              type: 'subscribe',
              sessionId: forked.sessionId,
              messageLimit: getAdaptiveMessageLimit(),
            });
          }
          if (showAllWorkspacesRef.current) {
            void refreshSessions(selectedWorkspaceRef.current, true);
          } else if (parentCwd) {
            void refreshSessions(parentCwd, false);
          }
        } else if (sideChatSessionIdRef.current !== targetSideId) {
          const loaded = await ensureSideChatLoaded();
          justLoadedSideChat = true;
          if (!loaded || sideChatSessionIdRef.current !== targetSideId) {
            const refreshedBinding = sideChatStoreRef.current.byParent[parentId];
            if (!refreshedBinding) {
              setSideChatErrorForParent(parentId, '原侧聊会话已失效，请重新发送以创建新侧聊');
            }
            return false;
          }
        }

        const currentSide = sideChatSessionRef.current;
        const sideSupportsPlan = Boolean(
          currentSide?.sessionId === targetSideId
            ? currentSide.modes?.availableModes.some((m) => m.id === 'plan')
            : parent.modes?.availableModes.some((m) => m.id === 'plan')
        );
        if (
          currentSide &&
          currentSide.sessionId === targetSideId &&
          !currentSide.isRunning &&
          sideSupportsPlan &&
          currentSide.modes?.currentModeId !== 'plan'
        ) {
          if (justLoadedSideChat) {
            setSideChatErrorForParent(parentId, '无法恢复侧聊只读 Plan 模式，已阻止本次发送以避免越权执行，请重试');
            return false;
          }
          const restored = await ensureSideChatPlanMode(targetSideId, currentSide.modes, false);
          if (!restored.ok) {
            setSideChatErrorForParent(parentId, '无法恢复侧聊只读 Plan 模式，已阻止本次发送以避免越权执行，请重试');
            return false;
          }
        }

        const clientMessageId = createLocalClientRequestId('btwmsg');
        let wsConfirmed = false;
        let resolveWsConfirm!: (ack: {
          message: ChatMessage;
          bootId?: string;
          stateVersion?: number;
          isRunning?: boolean;
        }) => void;
        const wsConfirmPromise = new Promise<{
          message: ChatMessage;
          bootId?: string;
          stateVersion?: number;
          isRunning?: boolean;
        }>((resolve) => {
          resolveWsConfirm = resolve;
        });
        inFlightPromptAcksRef.current.set(clientMessageId, {
          sessionId: targetSideId,
          expectedText: trimmed,
          expectedAttachmentCount: 0,
          confirm: (message, meta) => {
            wsConfirmed = true;
            resolveWsConfirm({
              message,
              bootId: meta?.bootId,
              stateVersion: meta?.stateVersion,
              isRunning: meta?.isRunning,
            });
          },
        });

        let ack: {
          message: ChatMessage;
          reloaded?: boolean;
          stateVersion?: number;
          bootId?: string;
          isRunning?: boolean;
          fromWs?: boolean;
        };
        const httpAbort = new AbortController();
        try {
          const httpPromise = api.sendPrompt(
            targetSideId,
            {
              text: trimmed,
              cwd: parentCwd,
              clientMessageId,
              preferredMode: sideSupportsPlan ? 'plan' : undefined,
            },
            45_000,
            httpAbort.signal
          );
          httpPromise.catch(() => {});
          const winner = await Promise.race([
            httpPromise.then((res) => ({ source: 'http' as const, res })),
            wsConfirmPromise.then((res) => {
              httpAbort.abort();
              return { source: 'ws' as const, res: { ...res, fromWs: true } };
            }),
          ]);
          ack = winner.res;
        } catch (err) {
          if (wsConfirmed) {
            ack = { ...(await wsConfirmPromise), fromWs: true };
          } else {
            throw err;
          }
        } finally {
          inFlightPromptAcksRef.current.delete(clientMessageId);
        }

        const activeBootId = versionTrackerRef.current.getBootId();
        const ackBootMismatch = Boolean(ack.bootId && activeBootId && ack.bootId !== activeBootId);
        const shouldMarkRunning =
          ack.isRunning !== false &&
          shouldApplyRunningFromPromptAck(versionTrackerRef.current, targetSideId, {
            fromWs: ack.fromWs,
            stateVersion: ack.stateVersion,
            bootId: ack.bootId,
          });
        if (ackBootMismatch) {
          void refreshStatus();
        } else {
          if (shouldMarkRunning) {
            sideChatPrevRunningRef.current = true;
          }
          updateSideChatSession((prev) => {
            if (!prev || prev.sessionId !== targetSideId) return prev;
            const exists = prev.messages.some((m) => m.id === ack.message.id);
            const nextMessages = exists ? prev.messages : [...prev.messages, ack.message];
            return {
              ...prev,
              isRunning: shouldMarkRunning ? true : prev.isRunning,
              turnStartedAt: shouldMarkRunning ? (prev.turnStartedAt ?? new Date().toISOString()) : prev.turnStartedAt,
              messages: nextMessages,
              totalMessages: exists ? prev.totalMessages : (prev.totalMessages ?? prev.messages.length) + 1,
            };
          });
          if (shouldMarkRunning) {
            recordSessionRunEpoch(targetSideId);
            updateSessionActivity((prev) => markSessionLocallyRunning(prev, targetSideId));
            removeStoredSessionUnread(targetSideId);
            setSessions((prev) =>
              prev.map((s) => (s.sessionId === targetSideId ? { ...s, isRunning: true } : s))
            );
          }
          if (activeSessionIdRef.current === parentId && sideChatSessionIdRef.current === targetSideId) {
            wsRef.current?.send({
              type: 'subscribe',
              sessionId: targetSideId,
              skipSnapshot: !ack.reloaded,
              messageLimit: getAdaptiveMessageLimit(),
            });
          }
        }
        wsRef.current?.probeOrReconnect();
        return true;
      } catch (err) {
        if (err instanceof ApiError && err.status === 401) {
          setAuthenticated(false);
          setSideChatErrorForParent(parentId, '登录会话已过期，请重新登录');
        } else {
          setSideChatErrorForParent(parentId, err instanceof Error ? err.message : '侧聊发送失败，请重试');
        }
        return false;
      } finally {
        sideChatSendingParentsRef.current.delete(parentId);
        setSideChatSendingParents(new Set(sideChatSendingParentsRef.current));
      }
    },
    [
      ensureSideChatLoaded,
      ensureSideChatPlanMode,
      recordSessionRunEpoch,
      refreshSessions,
      refreshStatus,
      setSideChatErrorForParent,
      setSideChatSessionSync,
      setSideChatStoreSync,
      updateSessionActivity,
      updateSideChatSession,
    ]
  );

  const cancelSideChatTurn = useCallback(() => {
    const sid = sideChatSessionIdRef.current;
    const ownerParentId = activeSessionIdRef.current;
    if (!sid) return;
    void api
      .cancelTurn(sid)
      .then(() => {
        wsRef.current?.probeOrReconnect();
      })
      .catch((err) => {
        if (err instanceof ApiError && err.status === 401) {
          setAuthenticated(false);
          setSideChatErrorForParent(ownerParentId, '登录会话已过期，请重新登录');
        } else {
          setSideChatErrorForParent(ownerParentId, err instanceof Error ? err.message : '中断侧聊失败，请重试');
        }
      });
  }, [setSideChatErrorForParent]);

  const resetSideChat = useCallback(() => {
    const parentId = activeSessionIdRef.current;
    if (!parentId) return;
    detachSideChatView();
    setSideChatStoreSync(unbindSideChatForParent(parentId));
  }, [detachSideChatView, setSideChatStoreSync]);

  const promoteSideChatToMain = useCallback(
    async (options?: {
      wrapSessionCommit?: (commit: () => boolean) => void;
      onPromoted?: () => void;
    }): Promise<boolean> => {
      const parentId = activeSessionIdRef.current;
      const binding = parentId ? sideChatStoreRef.current.byParent[parentId] : null;
      const sideId = sideChatSessionIdRef.current || binding?.sideSessionId;
      const sideCwd = sideChatSessionRef.current?.cwd || binding?.cwd || activeSessionMetaRef.current.cwd;
      if (!sideId) return false;
      if (activeSessionIdRef.current === sideId) {
        setSideChatStoreSync(promoteSideChatSession(sideId));
        detachSideChatView(sideId);
        options?.onPromoted?.();
        return true;
      }
      // Defer unbinding/detaching until openSession actually commits so load failures keep side chat & WS intact
      return openSession(sideId, sideCwd || undefined, false, {
        wrapSessionCommit: options?.wrapSessionCommit,
        onBeforeCommit: () => {
          setSideChatStoreSync(promoteSideChatSession(sideId));
          detachSideChatView(sideId);
          options?.onPromoted?.();
        },
      });
    },
    [detachSideChatView, openSession, setSideChatStoreSync]
  );

  const visibleSessions = useMemo(
    () =>
      resolveVisibleSessions(sessions, sessionsScope, {
        selectedWorkspace,
        showAllWorkspaces: showAllWorkspacesSessions,
      }),
    [sessions, sessionsScope, selectedWorkspace, showAllWorkspacesSessions]
  );

  const updateSessionDirectories = useCallback(
    async (rawNextDirs: string[]): Promise<{ ok: boolean; error?: string }> => {
      const currentSid = activeSessionIdRef.current;
      const primaryCwd = currentSid ? activeSessionMetaRef.current.cwd : selectedWorkspaceRef.current;
      const cleaned: string[] = [];
      for (const raw of rawNextDirs) {
        const trimmed = raw.trim();
        if (!trimmed) continue;
        if (primaryCwd && isSameWorkspacePath(trimmed, primaryCwd)) continue;
        if (cleaned.some((existing) => isSameWorkspacePath(existing, trimmed))) continue;
        cleaned.push(trimmed);
        if (cleaned.length >= MAX_SESSION_ADDITIONAL_DIRECTORIES) break;
      }

      if (!currentSid) {
        setDraftAdditionalDirsSync(cleaned);
        return { ok: true };
      }

      setUpdatingDirectories(true);
      const observedSeqBeforePut = dirUpdateObservedSeqRef.current.get(currentSid) ?? 0;
      const bootIdBeforePut = versionTrackerRef.current.getBootId() || activeSessionRef.current?.bootId || null;
      try {
        const updatedSnap = await api.updateSessionDirectories(currentSid, cleaned);
        if (activeSessionIdRef.current === currentSid) {
          const tracker = versionTrackerRef.current;
          const activeBootIdNow = tracker.getBootId();
          const bootChangedDuringPut = Boolean(
            bootIdBeforePut && activeBootIdNow && activeBootIdNow !== bootIdBeforePut
          );
          // Reject any delayed HTTP PUT response belonging to a retired/older server generation
          // (or missing bootId when an authoritative server bootId is already active) so it can
          // NEVER overwrite a newer server's directory list or poison its version counter (R06 P2-05).
          const missingBootOnTrackedServer = Boolean(activeBootIdNow && !updatedSnap.bootId);
          if (
            !tracker.isActiveGeneration(updatedSnap.bootId) ||
            missingBootOnTrackedServer ||
            (bootChangedDuringPut && updatedSnap.bootId !== activeBootIdNow)
          ) {
            return { ok: true };
          }
          const observedSeqAfterPut = dirUpdateObservedSeqRef.current.get(currentSid) ?? 0;
          let needsGenerationResync = false;
          updateActiveSession((prev) => {
            if (!prev || prev.sessionId !== currentSid) {
              return mergeIncomingSessionSnapshot(prev, updatedSnap);
            }
            const snapBootDiffersFromPrev = Boolean(
              updatedSnap.bootId && prev.bootId && updatedSnap.bootId !== prev.bootId
            );
            if (snapBootDiffersFromPrev) {
              // Confirmed active server switched underneath an older local snapshot before WS caught up:
              // avoid mixing cross-generation version counters; trigger an authoritative reload instead.
              needsGenerationResync = true;
              return prev;
            }
            const hasBothVersions =
              typeof updatedSnap.additionalDirectoriesVersion === 'number' &&
              typeof prev.additionalDirectoriesVersion === 'number';
            if (hasBothVersions) {
              if (updatedSnap.additionalDirectoriesVersion! < prev.additionalDirectoriesVersion!) {
                return prev;
              }
            } else if (observedSeqAfterPut > observedSeqBeforePut) {
              // Newer WS directory update arrived while this HTTP PUT was in flight; discard stale response
              return prev;
            }
            return {
              ...prev,
              additionalDirectories: updatedSnap.additionalDirectories ?? [],
              ...(typeof updatedSnap.additionalDirectoriesVersion === 'number'
                ? { additionalDirectoriesVersion: updatedSnap.additionalDirectoriesVersion }
                : {}),
            };
          });
          if (needsGenerationResync) {
            wsRef.current?.send({
              type: 'subscribe',
              sessionId: currentSid,
              messageLimit: getAdaptiveMessageLimit(),
              preferredConfig: readSessionConfigPrefs(currentSid),
            });
          }
        }
        return { ok: true };
      } catch (err) {
        if (err instanceof ApiError && err.status === 401) {
          setAuthenticated(false);
        }
        const msg = err instanceof Error ? err.message : '更新附加目录失败';
        showError(msg);
        return { ok: false, error: msg };
      } finally {
        setUpdatingDirectories(false);
      }
    },
    [setDraftAdditionalDirsSync, showError, updateActiveSession]
  );

  const updateSessionMeta = useCallback(
    async (
      sessionId: string,
      patch: SessionMetaPatchRequest
    ): Promise<{ ok: boolean; data?: SessionMetaUpdateResponse; error?: string }> => {
      const reqMetaSeqBefore = metaMutationSeqRef.current;
      try {
        const res = await api.updateSessionMeta(sessionId, patch);
        applySessionMetaUpdate(res, reqMetaSeqBefore);
        return { ok: true, data: res };
      } catch (err) {
        if (err instanceof ApiError && err.status === 401) {
          setAuthenticated(false);
        }
        const msg = err instanceof Error ? err.message : '更新会话信息失败';
        showError(msg);
        return { ok: false, error: msg };
      }
    },
    [applySessionMetaUpdate, showError]
  );

  const deleteSession = useCallback(
    async (sessionId: string, confirmSessionId: string): Promise<{ ok: boolean; error?: string }> => {
      try {
        await api.deleteSession(sessionId, confirmSessionId);
        applySessionDeletedState(sessionId);
        return { ok: true };
      } catch (err) {
        if (err instanceof ApiError && err.status === 401) {
          setAuthenticated(false);
        }
        const msg = err instanceof Error ? err.message : '删除会话失败';
        return { ok: false, error: msg };
      }
    },
    [applySessionDeletedState]
  );

  const forkSessionById = useCallback(
    async (
      sessionId: string,
      cwd: string,
      opts?: {
        isRunning?: boolean;
        wrapSessionCommit?: (commit: () => boolean) => void;
      }
    ): Promise<{ ok: boolean; sessionId?: string; cwd?: string; title?: string; error?: string }> => {
      if (activeSessionIdRef.current === sessionId) {
        return forkActiveSession({ wrapSessionCommit: opts?.wrapSessionCommit });
      }
      if (forkingSessionRef.current) {
        return { ok: false, error: '正在创建分叉会话，请稍候' };
      }
      const reqId = ++openRequestIdRef.current;
      // Explicitly take over and release any superseded in-flight session switch loading state (P2-04)
      if (sessionLoadingRef.current) {
        setSessionLoadingSync(false);
      }
      let deferredCommit = false;
      forkingSessionRef.current = true;
      setForkingSession(true);
      try {
        const forked = await api.forkSession(
          sessionId,
          {
            cwd,
            ...(opts?.isRunning ? { anchor: 'latest-completed' as const } : {}),
            clientRequestId: createLocalClientRequestId('fork'),
          },
          getAdaptiveMessageLimit()
        );
        if (
          deletedSessionIdsRef.current.has(forked.sessionId) ||
          (forked.bootId && !versionTrackerRef.current.isActiveGeneration(forked.bootId))
        ) {
          return { ok: false, error: '分叉会话已失效或服务端已重启，已保留当前视图' };
        }
        if (showAllWorkspacesRef.current) {
          void refreshSessions(selectedWorkspaceRef.current, true);
        } else if (cwd) {
          void refreshSessions(cwd, false);
        }
        if (openRequestIdRef.current !== reqId) {
          const shortId = forked.sessionId.slice(0, 8);
          const branchLabel = forked.title?.trim() ? `「${forked.title.trim()}」(${shortId})` : shortId;
          showForkNotice(`已创建分叉会话 ${branchLabel}（因等待期间已切换会话，未自动跳转）`, {
            targetSessionId: forked.sessionId,
            targetCwd: forked.cwd,
            durationMs: 8_000,
          });
          return { ok: true, sessionId: forked.sessionId, cwd: forked.cwd, title: forked.title };
        }
        let resolveCommit!: (committed: boolean) => void;
        const commitPromise = new Promise<boolean>((resolve) => {
          resolveCommit = resolve;
        });
        const commitForked = (): boolean => {
          let committed = false;
          try {
            if (
              openRequestIdRef.current !== reqId ||
              deletedSessionIdsRef.current.has(forked.sessionId) ||
              !versionTrackerRef.current.shouldApplySnapshot(forked.sessionId, forked.stateVersion, forked.bootId)
            ) {
              return false;
            }
            const reconciledFork = reconcileSnapshotWithLatestMeta(forked);
            const prevId = activeSessionIdRef.current;
            if (prevId && prevId !== reconciledFork.sessionId && prevId !== sideChatSessionIdRef.current) {
              wsRef.current?.send({ type: 'unsubscribe', sessionId: prevId });
              pendingPromptAttemptRef.current = null;
            }
            if (reconciledFork.cwd && !isSameWorkspacePath(reconciledFork.cwd, selectedWorkspaceRef.current)) {
              setSelectedWorkspaceSync(reconciledFork.cwd);
            }
            detachSideChatView(reconciledFork.sessionId);
            setActiveSessionSync(reconciledFork);
            syncPendingFromSnapshot(reconciledFork);
            prevRunningRef.current = reconciledFork.isRunning;
            writeSessionIdToHash(reconciledFork.sessionId);
            setSessionLoadingSync(false);
            setPinBottomSeq((n) => n + 1);
            // Request initial post-subscribe snapshot so turns completed between HTTP fork & WS subscribe are never missed (P2-05)
            wsRef.current?.send({
              type: 'subscribe',
              sessionId: reconciledFork.sessionId,
              messageLimit: getAdaptiveMessageLimit(),
            });
            if (reconciledFork.cwd) {
              void refreshGitStatus(reconciledFork.cwd);
            }
            committed = true;
            return true;
          } finally {
            if (openRequestIdRef.current === reqId) {
              setSessionLoadingSync(false);
            }
            resolveCommit(committed);
          }
        };
        if (opts?.wrapSessionCommit) {
          deferredCommit = true;
          try {
            opts.wrapSessionCommit(commitForked);
          } catch (wrapErr) {
            deferredCommit = false;
            resolveCommit(false);
            throw wrapErr;
          }
        } else {
          commitForked();
        }
        const committed = deferredCommit ? await commitPromise : true;
        if (!committed) {
          if (
            deletedSessionIdsRef.current.has(forked.sessionId) ||
            (forked.bootId && !versionTrackerRef.current.isActiveGeneration(forked.bootId))
          ) {
            return { ok: false, error: '分叉会话已失效或服务端已重启，已保留当前视图' };
          }
          const shortId = forked.sessionId.slice(0, 8);
          const branchLabel = forked.title?.trim() ? `「${forked.title.trim()}」(${shortId})` : shortId;
          showForkNotice(`已创建分叉会话 ${branchLabel}（因等待期间已切换会话，未自动跳转）`, {
            targetSessionId: forked.sessionId,
            targetCwd: forked.cwd,
            durationMs: 8_000,
          });
          return { ok: true, sessionId: forked.sessionId, cwd: forked.cwd, title: forked.title };
        }
        const shortId = forked.sessionId.slice(0, 8);
        showForkNotice(`已创建分叉会话 ${shortId}（与原会话共享同一本地工作目录，不会回滚磁盘文件）`);
        return { ok: true, sessionId: forked.sessionId, cwd: forked.cwd, title: forked.title };
      } catch (err) {
        if (err instanceof ApiError && err.status === 401) {
          setAuthenticated(false);
        }
        const msg = err instanceof Error ? err.message : '分叉会话失败';
        showError(msg);
        return { ok: false, error: msg };
      } finally {
        if (openRequestIdRef.current === reqId && !deferredCommit) {
          setSessionLoadingSync(false);
        }
        forkingSessionRef.current = false;
        setForkingSession(false);
      }
    },
    [
      detachSideChatView,
      forkActiveSession,
      reconcileSnapshotWithLatestMeta,
      refreshGitStatus,
      refreshSessions,
      setActiveSessionSync,
      setSelectedWorkspaceSync,
      setSessionLoadingSync,
      showError,
      showForkNotice,
      syncPendingFromSnapshot,
    ]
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
    turnFinishSeq,
    loadOlderMessages,
    loadNewerMessages,
    returnToLatest,
    loadMessagesUntil,
    clockOffsetMs,
    draftConfigOptions,
    draftModes,
    draftAdditionalDirectories,
    setDraftAdditionalDirectories: setDraftAdditionalDirsSync,
    updatingDirectories,
    updateSessionDirectories,
    draftCommands: WEBUI_BRIDGED_COMMANDS,
    startDraftSession,
    openSession,
    syncActiveSession,
    forkActiveSession,
    forkSessionById,
    updateSessionMeta,
    deleteSession,
    lastDeletedSession,
    forkingSession,
    forkNotice,
    dismissForkNotice,
    pendingForkFollowUp: activeSession ? (pendingForkFollowUpBySession[activeSession.sessionId] ?? null) : null,
    setPendingForkFollowUp,
    clearPendingForkFollowUp,
    sideChatSession,
    sideChatBinding: activeSideChatBinding,
    sideChatBadgeIds,
    sideChatLoading,
    sideChatSending,
    sideChatError,
    ensureSideChatLoaded,
    setSideChatVisible,
    sendSideChatPrompt,
    cancelSideChatTurn,
    resetSideChat,
    promoteSideChatToMain,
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
