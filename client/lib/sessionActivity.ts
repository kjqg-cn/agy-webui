import type {
  SessionFinishNotice,
  SessionReadNotice,
  SessionSummary,
  TurnFinishStatus,
} from '@shared/protocol';

export type UnreadFinishStatus = 'completed' | 'failed';

export const UNREAD_SESSIONS_STORAGE_KEY = 'agy_webui_unread_sessions';
export const MAX_STORED_UNREAD_SESSIONS = 50;

export interface SessionActivityState {
  runningIds: Record<string, true>;
  unreadBySession: Record<string, UnreadFinishStatus>;
  unreadAtBySession?: Record<string, number>;
  bootId: string | null;
}

function parseIsoMs(iso: string | undefined | null): number {
  if (!iso || typeof iso !== 'string') return 0;
  const parsed = Date.parse(iso);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
}

function pruneUnreadPair(
  statusMap: Record<string, UnreadFinishStatus>,
  atMap?: Record<string, number>,
  maxEntries = MAX_STORED_UNREAD_SESSIONS
): { unreadBySession: Record<string, UnreadFinishStatus>; unreadAtBySession: Record<string, number> } {
  const entries = Object.entries(statusMap);
  const keptEntries = entries.length <= maxEntries ? entries : entries.slice(entries.length - maxEntries);
  const unreadBySession: Record<string, UnreadFinishStatus> = {};
  const unreadAtBySession: Record<string, number> = {};
  for (const [sid, status] of keptEntries) {
    unreadBySession[sid] = status;
    const at = atMap?.[sid];
    if (typeof at === 'number' && Number.isFinite(at) && at > 0) {
      unreadAtBySession[sid] = at;
    }
  }
  return { unreadBySession, unreadAtBySession };
}

function parseStoredUnreadEntries(raw: string | null | undefined): {
  unreadBySession: Record<string, UnreadFinishStatus>;
  unreadAtBySession: Record<string, number>;
} {
  if (!raw || typeof raw !== 'string') return { unreadBySession: {}, unreadAtBySession: {} };
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { unreadBySession: {}, unreadAtBySession: {} };
    }
    const statusMap: Record<string, UnreadFinishStatus> = {};
    const atMap: Record<string, number> = {};
    for (const [sid, val] of Object.entries(parsed as Record<string, unknown>)) {
      if (!sid) continue;
      if (val === 'completed' || val === 'failed') {
        statusMap[sid] = val;
      } else if (val && typeof val === 'object' && !Array.isArray(val)) {
        const obj = val as { status?: unknown; at?: unknown };
        if (obj.status === 'completed' || obj.status === 'failed') {
          statusMap[sid] = obj.status;
          if (typeof obj.at === 'number' && Number.isFinite(obj.at) && obj.at > 0) {
            atMap[sid] = obj.at;
          }
        }
      }
    }
    return pruneUnreadPair(statusMap, atMap);
  } catch {
    return { unreadBySession: {}, unreadAtBySession: {} };
  }
}

export function parseStoredUnreadSessions(raw: string | null | undefined): Record<string, UnreadFinishStatus> {
  return parseStoredUnreadEntries(raw).unreadBySession;
}

export function readStoredUnreadSessions(
  storage?: Pick<Storage, 'getItem'> | null
): Record<string, UnreadFinishStatus> {
  try {
    const store = storage === undefined ? (typeof localStorage !== 'undefined' ? localStorage : null) : storage;
    if (!store) return {};
    return parseStoredUnreadSessions(store.getItem(UNREAD_SESSIONS_STORAGE_KEY));
  } catch {
    return {};
  }
}

export function writeStoredUnreadSessions(
  unreadBySession: Record<string, UnreadFinishStatus>,
  storage?: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'> | null,
  unreadAtBySession?: Record<string, number>
): void {
  try {
    const store = storage === undefined ? (typeof localStorage !== 'undefined' ? localStorage : null) : storage;
    if (!store) return;
    const pruned = pruneUnreadPair(unreadBySession, unreadAtBySession);
    const keys = Object.keys(pruned.unreadBySession);
    if (keys.length === 0) {
      if (store.getItem(UNREAD_SESSIONS_STORAGE_KEY) !== null) {
        store.removeItem(UNREAD_SESSIONS_STORAGE_KEY);
      }
    } else {
      const hasTimestamps = Object.keys(pruned.unreadAtBySession).length > 0;
      const payload = hasTimestamps
        ? Object.fromEntries(
            keys.map((sid) => [
              sid,
              pruned.unreadAtBySession[sid]
                ? { status: pruned.unreadBySession[sid], at: pruned.unreadAtBySession[sid] }
                : pruned.unreadBySession[sid],
            ])
          )
        : pruned.unreadBySession;
      const serialized = JSON.stringify(payload);
      if (store.getItem(UNREAD_SESSIONS_STORAGE_KEY) !== serialized) {
        store.setItem(UNREAD_SESSIONS_STORAGE_KEY, serialized);
      }
    }
  } catch {
    // Ignore private-browsing / quota storage errors
  }
}

/**
 * Removes a single sessionId from persisted unread storage even if the current tab's
 * in-memory unread map never marked it (e.g. another tab marked this tab's active session).
 * Returns true if storage was updated (triggering cross-tab `storage` events).
 */
export function removeStoredSessionUnread(
  sessionId: string | null | undefined,
  storage?: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'> | null
): boolean {
  if (!sessionId) return false;
  try {
    const store = storage === undefined ? (typeof localStorage !== 'undefined' ? localStorage : null) : storage;
    if (!store) return false;
    const stored = parseStoredUnreadEntries(store.getItem(UNREAD_SESSIONS_STORAGE_KEY));
    if (!(sessionId in stored.unreadBySession)) return false;
    delete stored.unreadBySession[sessionId];
    delete stored.unreadAtBySession[sessionId];
    writeStoredUnreadSessions(stored.unreadBySession, store, stored.unreadAtBySession);
    return true;
  } catch {
    return false;
  }
}

export function syncUnreadFromStorage(
  prev: SessionActivityState,
  incomingUnread: Record<string, UnreadFinishStatus>,
  options: { activeSessionId: string | null; isDocumentVisible: boolean; incomingAt?: Record<string, number> }
): { next: SessionActivityState; shouldClearActiveInStorage: boolean } {
  const nextUnread: Record<string, UnreadFinishStatus> = {};
  const nextAt: Record<string, number> = {};
  let shouldClearActiveInStorage = false;

  for (const [sid, status] of Object.entries(incomingUnread)) {
    if (prev.runningIds[sid]) continue;
    if (sid === options.activeSessionId) {
      if (options.isDocumentVisible) {
        shouldClearActiveInStorage = true;
      }
      continue;
    }
    nextUnread[sid] = status;
    const at = options.incomingAt?.[sid] ?? prev.unreadAtBySession?.[sid];
    if (typeof at === 'number' && at > 0) nextAt[sid] = at;
  }

  const pruned = pruneUnreadPair(nextUnread, nextAt);
  const prevKeys = Object.keys(prev.unreadBySession);
  const nextKeys = Object.keys(pruned.unreadBySession);
  const unchanged =
    prevKeys.length === nextKeys.length &&
    nextKeys.every(
      (k) =>
        prev.unreadBySession[k] === pruned.unreadBySession[k] &&
        (prev.unreadAtBySession?.[k] ?? 0) === (pruned.unreadAtBySession[k] ?? 0)
    );

  if (unchanged) {
    return { next: prev, shouldClearActiveInStorage };
  }

  return {
    next: {
      ...prev,
      unreadBySession: pruned.unreadBySession,
      unreadAtBySession: pruned.unreadAtBySession,
    },
    shouldClearActiveInStorage,
  };
}

export function createInitialSessionActivity(
  storage?: Pick<Storage, 'getItem'> | null
): SessionActivityState {
  try {
    const store = storage === undefined ? (typeof localStorage !== 'undefined' ? localStorage : null) : storage;
    const restored = store ? parseStoredUnreadEntries(store.getItem(UNREAD_SESSIONS_STORAGE_KEY)) : { unreadBySession: {}, unreadAtBySession: {} };
    return {
      runningIds: {},
      unreadBySession: restored.unreadBySession,
      unreadAtBySession: restored.unreadAtBySession,
      bootId: null,
    };
  } catch {
    return {
      runningIds: {},
      unreadBySession: {},
      unreadAtBySession: {},
      bootId: null,
    };
  }
}

export function clearSessionUnread(
  prev: SessionActivityState,
  sessionId: string | null | undefined
): SessionActivityState {
  if (!sessionId || !(sessionId in prev.unreadBySession)) return prev;
  const nextUnread = { ...prev.unreadBySession };
  const nextAt = { ...(prev.unreadAtBySession || {}) };
  delete nextUnread[sessionId];
  delete nextAt[sessionId];
  return {
    ...prev,
    unreadBySession: nextUnread,
    unreadAtBySession: nextAt,
  };
}

export function applySessionRead(
  prev: SessionActivityState,
  event: { sessionId: string; readAt?: string }
): SessionActivityState {
  const sid = event.sessionId;
  if (!sid || !(sid in prev.unreadBySession)) return prev;
  const readAtMs = parseIsoMs(event.readAt);
  const unreadAtMs = prev.unreadAtBySession?.[sid] ?? 0;
  if (readAtMs > 0 && unreadAtMs > 0 && readAtMs < unreadAtMs) {
    return prev;
  }
  return clearSessionUnread(prev, sid);
}

export function markSessionLocallyRunning(
  prev: SessionActivityState,
  sessionId: string
): SessionActivityState {
  if (!sessionId) return prev;
  const alreadyRunning = Boolean(prev.runningIds[sessionId]);
  const hasUnread = sessionId in prev.unreadBySession;
  if (alreadyRunning && !hasUnread) return prev;
  const nextRunning = alreadyRunning ? prev.runningIds : { ...prev.runningIds, [sessionId]: true as const };
  let nextUnread = prev.unreadBySession;
  let nextAt = prev.unreadAtBySession || {};
  if (hasUnread) {
    nextUnread = { ...prev.unreadBySession };
    nextAt = { ...nextAt };
    delete nextUnread[sessionId];
    delete nextAt[sessionId];
  }
  return {
    ...prev,
    runningIds: nextRunning,
    unreadBySession: nextUnread,
    unreadAtBySession: nextAt,
  };
}

export function applySessionRunState(
  prev: SessionActivityState,
  event: {
    sessionId: string;
    isRunning: boolean;
    turnStatus?: TurnFinishStatus;
    updatedAt?: string;
    bootId?: string;
  },
  activeSessionId: string | null
): { next: SessionActivityState; newlyUnreadStatus: UnreadFinishStatus | null } {
  const sid = event.sessionId;
  if (!sid) return { next: prev, newlyUnreadStatus: null };

  const nextBootId = event.bootId ?? prev.bootId;

  if (event.isRunning) {
    const nextRunning = prev.runningIds[sid] ? prev.runningIds : { ...prev.runningIds, [sid]: true as const };
    let nextUnread = prev.unreadBySession;
    let nextAt = prev.unreadAtBySession || {};
    if (sid in prev.unreadBySession) {
      nextUnread = { ...prev.unreadBySession };
      nextAt = { ...nextAt };
      delete nextUnread[sid];
      delete nextAt[sid];
    }
    return {
      next: {
        runningIds: nextRunning,
        unreadBySession: nextUnread,
        unreadAtBySession: nextAt,
        bootId: nextBootId,
      },
      newlyUnreadStatus: null,
    };
  }

  let nextRunning = prev.runningIds;
  if (sid in prev.runningIds) {
    nextRunning = { ...prev.runningIds };
    delete nextRunning[sid];
  }

  let nextUnread = prev.unreadBySession;
  let nextAt = prev.unreadAtBySession || {};
  let newlyUnreadStatus: UnreadFinishStatus | null = null;

  if (sid === activeSessionId) {
    if (sid in prev.unreadBySession) {
      nextUnread = { ...prev.unreadBySession };
      nextAt = { ...nextAt };
      delete nextUnread[sid];
      delete nextAt[sid];
    }
  } else if (event.turnStatus === 'completed' || event.turnStatus === 'failed') {
    const updated: Record<string, UnreadFinishStatus> = { ...prev.unreadBySession };
    const updatedAtMap: Record<string, number> = { ...nextAt };
    delete updated[sid];
    updated[sid] = event.turnStatus;
    const finishedMs = parseIsoMs(event.updatedAt);
    if (finishedMs > 0) {
      updatedAtMap[sid] = finishedMs;
    } else {
      delete updatedAtMap[sid];
    }
    const pruned = pruneUnreadPair(updated, updatedAtMap);
    nextUnread = pruned.unreadBySession;
    nextAt = pruned.unreadAtBySession;
    newlyUnreadStatus = event.turnStatus;
  }

  return {
    next: {
      runningIds: nextRunning,
      unreadBySession: nextUnread,
      unreadAtBySession: nextAt,
      bootId: nextBootId,
    },
    newlyUnreadStatus,
  };
}

export function applySessionRunSync(
  prev: SessionActivityState,
  sync: {
    runningSessionIds: string[];
    recentFinishes?: SessionFinishNotice[];
    recentReads?: SessionReadNotice[];
    bootId?: string;
  },
  activeSessionId: string | null
): SessionActivityState {
  const sameBoot = !sync.bootId || !prev.bootId || sync.bootId === prev.bootId;
  const nextRunning: Record<string, true> = {};
  for (const sid of sync.runningSessionIds) {
    if (sid) nextRunning[sid] = true;
  }

  const nextUnread: Record<string, UnreadFinishStatus> = { ...prev.unreadBySession };
  const nextAt: Record<string, number> = { ...(prev.unreadAtBySession || {}) };
  for (const sid of Object.keys(nextRunning)) {
    delete nextUnread[sid];
    delete nextAt[sid];
  }
  if (activeSessionId) {
    delete nextUnread[activeSessionId];
    delete nextAt[activeSessionId];
  }

  if (sameBoot && Array.isArray(sync.recentFinishes) && sync.recentFinishes.length > 0) {
    const finishMap = new Map<string, SessionFinishNotice>();
    for (const item of sync.recentFinishes) {
      if (item.sessionId) {
        finishMap.set(item.sessionId, item);
      }
    }
    for (const prevRunningId of Object.keys(prev.runningIds)) {
      if (nextRunning[prevRunningId] || prevRunningId === activeSessionId) continue;
      const finish = finishMap.get(prevRunningId);
      if (finish && (finish.turnStatus === 'completed' || finish.turnStatus === 'failed')) {
        delete nextUnread[prevRunningId];
        nextUnread[prevRunningId] = finish.turnStatus;
        const finishedMs = parseIsoMs(finish.finishedAt);
        if (finishedMs > 0) nextAt[prevRunningId] = finishedMs;
      }
    }
  }

  if (Array.isArray(sync.recentReads) && sync.recentReads.length > 0) {
    for (const read of sync.recentReads) {
      if (!read.sessionId || !(read.sessionId in nextUnread)) continue;
      const readAtMs = parseIsoMs(read.readAt);
      const unreadAtMs = nextAt[read.sessionId] ?? 0;
      if (readAtMs === 0 || unreadAtMs === 0 || readAtMs >= unreadAtMs) {
        delete nextUnread[read.sessionId];
        delete nextAt[read.sessionId];
      }
    }
  }

  const pruned = pruneUnreadPair(nextUnread, nextAt);
  return {
    runningIds: nextRunning,
    unreadBySession: pruned.unreadBySession,
    unreadAtBySession: pruned.unreadAtBySession,
    bootId: sync.bootId ?? prev.bootId,
  };
}

export function applySessionListRefresh(
  prev: SessionActivityState,
  sessions: SessionSummary[],
  options: {
    isAllWorkspaces: boolean;
    activeSessionId: string | null;
    protectedSessionIds?: ReadonlySet<string>;
    skipRunStateMerge?: boolean;
  }
): SessionActivityState {
  const nextRunning: Record<string, true> = { ...prev.runningIds };
  const nextUnread: Record<string, UnreadFinishStatus> = { ...prev.unreadBySession };
  const nextAt: Record<string, number> = { ...(prev.unreadAtBySession || {}) };

  if (!options.skipRunStateMerge) {
    const listedIds = new Set<string>();
    const protectedIds = options.protectedSessionIds;

    for (const s of sessions) {
      listedIds.add(s.sessionId);
      if (protectedIds?.has(s.sessionId)) continue;
      if (s.isRunning) {
        nextRunning[s.sessionId] = true;
        delete nextUnread[s.sessionId];
        delete nextAt[s.sessionId];
      } else {
        delete nextRunning[s.sessionId];
      }
    }

    if (options.isAllWorkspaces) {
      for (const sid of Object.keys(nextRunning)) {
        if (!listedIds.has(sid) && !protectedIds?.has(sid)) delete nextRunning[sid];
      }
      for (const sid of Object.keys(nextUnread)) {
        if (!listedIds.has(sid) && !protectedIds?.has(sid)) {
          delete nextUnread[sid];
          delete nextAt[sid];
        }
      }
    }
  }

  if (options.activeSessionId) {
    delete nextUnread[options.activeSessionId];
    delete nextAt[options.activeSessionId];
  }

  const pruned = pruneUnreadPair(nextUnread, nextAt);
  return {
    ...prev,
    runningIds: nextRunning,
    unreadBySession: pruned.unreadBySession,
    unreadAtBySession: pruned.unreadAtBySession,
  };
}

export interface SessionsListScope {
  all: boolean;
  workspace: string;
}

function normalizeWorkspacePathForCompare(raw: string | undefined | null): string {
  if (!raw || typeof raw !== 'string') return '';
  let p = raw.trim().replace(/\\/g, '/');
  if (!p) return '';
  if (/^\/[a-zA-Z]:\//.test(p)) {
    p = p.slice(1);
  }
  while (p.length > 1 && p.endsWith('/') && !/^[a-zA-Z]:\/$/.test(p)) {
    p = p.slice(0, -1);
  }
  if (/^[a-zA-Z]:(?:\/|$)/.test(p) || p.startsWith('//')) {
    return p.toLowerCase();
  }
  return p;
}

export function isSameWorkspacePath(a: string | undefined | null, b: string | undefined | null): boolean {
  const na = normalizeWorkspacePathForCompare(a);
  const nb = normalizeWorkspacePathForCompare(b);
  return Boolean(na && nb && na === nb);
}

export function filterSessionsForWorkspaceScope(
  sessions: readonly SessionSummary[],
  options: {
    selectedWorkspace: string;
    showAllWorkspaces: boolean;
  }
): SessionSummary[] {
  if (options.showAllWorkspaces) {
    return sessions as SessionSummary[];
  }
  if (!options.selectedWorkspace) {
    return [];
  }
  return sessions.filter(
    (s) =>
      isSameWorkspacePath(s.cwd, options.selectedWorkspace) ||
      (s.normalizedCwd ? isSameWorkspacePath(s.normalizedCwd, options.selectedWorkspace) : false)
  );
}

/**
 * Ensures「当前项目」never renders sessions belonging to another workspace while a workspace switch
 * list request is pending or has failed (P2-01), while keeping「全部项目」cross-workspace behavior intact.
 */
export function resolveVisibleSessions(
  sessions: readonly SessionSummary[],
  scope: SessionsListScope | null,
  options: {
    selectedWorkspace: string;
    showAllWorkspaces: boolean;
  }
): SessionSummary[] {
  if (options.showAllWorkspaces) {
    return sessions as SessionSummary[];
  }
  if (!options.selectedWorkspace || !scope) {
    return [];
  }
  if (!scope.all) {
    return isSameWorkspacePath(scope.workspace, options.selectedWorkspace)
      ? (sessions as SessionSummary[])
      : [];
  }
  return filterSessionsForWorkspaceScope(sessions, options);
}
