import type {
  ChatBlock,
  ChatMessage,
  SessionDeltaPatch,
  SessionMessagesPage,
  SessionSnapshot,
  SessionStateVersionTracker,
} from '@shared/protocol';

const MAX_DETACHED_TAIL_ENTRIES = 200;
const TERMINAL_TOOL_STATUSES = new Set(['completed', 'failed', 'error', 'cancelled', 'canceled']);

function hasUnclosedLiveBlocks(msg: ChatMessage): boolean {
  if (msg.role !== 'assistant') return false;
  for (const b of msg.blocks) {
    if (b.kind === 'thought' && b.startedAt && !b.completedAt && b.durationMs === undefined) {
      return true;
    }
    if (b.kind === 'tool') {
      const t = b.tool;
      const status = (t.status || '').toLowerCase();
      if (
        t.startedAt &&
        !t.completedAt &&
        t.durationMs === undefined &&
        !TERMINAL_TOOL_STATUSES.has(status)
      ) {
        return true;
      }
    }
  }
  return false;
}

export interface DetachedTailEntry {
  id: string;
  seq: number;
}

export interface ClientSessionSnapshot extends SessionSnapshot {
  /**
   * Client-only tail message IDs observed via WS while browsing a detached historical window
   * (`hasNewerMessages === true`), tagged with monotonic client arrival sequence numbers.
   * Prevents stale last-page HTTP responses from clearing `hasNewerMessages` while ensuring
   * messages already covered by or older than a fresh tail window are pruned (R38-01, R39-01).
   */
  detachedTailEntries?: DetachedTailEntry[];
  /** Monotonic client counter incremented whenever a new live/detached tail message is observed. */
  tailObservationSeq?: number;
}

function appendUniqueTailEntry(
  existing: readonly DetachedTailEntry[] | undefined,
  id: string | undefined,
  seq: number
): DetachedTailEntry[] | undefined {
  if (!id) return existing && existing.length > 0 ? [...existing] : undefined;
  if (existing?.some((entry) => entry.id === id)) {
    return [...existing];
  }
  const next = [...(existing || []), { id, seq }];
  return next.length > MAX_DETACHED_TAIL_ENTRIES ? next.slice(-MAX_DETACHED_TAIL_ENTRIES) : next;
}

function resolveRemainingDetachedEntries(
  candidates: readonly DetachedTailEntry[] | undefined,
  windowMessageIds: ReadonlySet<string>,
  serverReachedTail: boolean,
  reqBaseTailSeq: number | undefined
): DetachedTailEntry[] {
  if (!candidates || candidates.length === 0) return [];
  // Rule 1: `candidates` is append-only chronological; any entry at or before the latest
  // entry present in the merged window is already covered (inside or older than the window).
  let lastMatchedIdx = -1;
  for (let i = candidates.length - 1; i >= 0; i -= 1) {
    if (windowMessageIds.has(candidates[i].id)) {
      lastMatchedIdx = i;
      break;
    }
  }
  const afterMatched = lastMatchedIdx >= 0 ? candidates.slice(lastMatchedIdx + 1) : [...candidates];
  if (!serverReachedTail || reqBaseTailSeq === undefined) {
    return afterMatched;
  }
  // Rule 2 (causality): when the server response reached the live tail (`!hasNewerMessages`),
  // every WS tail event observed before the HTTP request was sent (`seq <= reqBaseTailSeq`)
  // already existed on the server when the response was built; only observations with
  // `seq > reqBaseTailSeq` can represent messages appended after the response snapshot (R39-01).
  return afterMatched.filter((entry) => entry.seq > reqBaseTailSeq);
}

export function applySessionDelta(
  prev: ClientSessionSnapshot,
  patch: SessionDeltaPatch
): ClientSessionSnapshot {
  switch (patch.kind) {
    case 'message_append': {
      if (prev.messages.some((m) => m.id === patch.message.id)) {
        return prev;
      }
      const nextSeq = (prev.tailObservationSeq ?? 0) + 1;
      // While browsing a detached historical window, keep the slice intact, record the unseen tail ID,
      // and avoid double-counting duplicate prompt ACK + WS message_append notifications.
      if (prev.hasNewerMessages) {
        if (prev.detachedTailEntries?.some((entry) => entry.id === patch.message.id)) {
          return prev;
        }
        return {
          ...prev,
          detachedTailEntries: appendUniqueTailEntry(prev.detachedTailEntries, patch.message.id, nextSeq),
          tailObservationSeq: nextSeq,
          totalMessages:
            typeof prev.totalMessages === 'number'
              ? prev.totalMessages + 1
              : prev.messages.length + 1,
        };
      }
      let nextMessages: ChatMessage[];
      if (patch.afterMessageId) {
        const anchorIdx = prev.messages.findIndex((m) => m.id === patch.afterMessageId);
        if (anchorIdx >= 0 && anchorIdx < prev.messages.length - 1) {
          nextMessages = [
            ...prev.messages.slice(0, anchorIdx + 1),
            patch.message,
            ...prev.messages.slice(anchorIdx + 1),
          ];
        } else if (anchorIdx === -1 && prev.hasMoreMessages) {
          // Anchor lies before the currently loaded tail window: do not misplace a historical
          // system/compaction divider at the live tail; pagination will load it in place.
          return {
            ...prev,
            totalMessages:
              typeof prev.totalMessages === 'number'
                ? prev.totalMessages + 1
                : prev.messages.length + 1,
          };
        } else {
          nextMessages = [...prev.messages, patch.message];
        }
      } else {
        nextMessages = [...prev.messages, patch.message];
      }
      return {
        ...prev,
        messages: nextMessages,
        tailObservationSeq: nextSeq,
        totalMessages:
          typeof prev.totalMessages === 'number'
            ? prev.totalMessages + 1
            : prev.messages.length + 1,
      };
    }

    case 'block_text_delta': {
      const messages = prev.messages.map((m) => {
        if (m.id !== patch.messageId) return m;
        const idx = m.blocks.findIndex((b) => b.id === patch.blockId);
        if (idx >= 0) {
          const existing = m.blocks[idx];
          if (existing.kind === 'text') {
            const nextBlocks = [...m.blocks];
            // If a provisionally-finalized text block resumes streaming, clear its interim timing until it settles again
            nextBlocks[idx] = { id: existing.id, kind: 'text', text: existing.text + patch.delta };
            return { ...m, blocks: nextBlocks };
          }
          if (existing.kind === 'thought') {
            const nextBlocks = [...m.blocks];
            nextBlocks[idx] = { ...existing, text: existing.text + patch.delta };
            return { ...m, blocks: nextBlocks };
          }
        }
        const nextBlock: ChatBlock =
          patch.blockKind === 'thought'
            ? {
                id: patch.blockId,
                kind: 'thought',
                text: patch.delta,
                ...(patch.startedAt ? { startedAt: patch.startedAt } : {}),
              }
            : {
                id: patch.blockId,
                kind: 'text',
                text: patch.delta,
              };
        return { ...m, blocks: [...m.blocks, nextBlock] };
      });
      return { ...prev, messages };
    }

    case 'tool_upsert': {
      const messages = prev.messages.map((m) => {
        if (m.id !== patch.messageId) return m;
        const idx = m.blocks.findIndex(
          (b) => b.kind === 'tool' && b.tool.toolCallId === patch.tool.toolCallId
        );
        const nextBlocks = [...m.blocks];
        if (idx >= 0) {
          nextBlocks[idx] = { id: nextBlocks[idx].id, kind: 'tool', tool: patch.tool };
        } else {
          nextBlocks.push({ id: `blk_${patch.tool.toolCallId}`, kind: 'tool', tool: patch.tool });
        }
        return { ...m, blocks: nextBlocks };
      });
      return { ...prev, messages };
    }

    case 'plan_update': {
      const messages = prev.messages.map((m) => {
        if (m.id !== patch.messageId) return m;
        const idx = m.blocks.findIndex((b) => b.kind === 'plan');
        const nextBlocks = [...m.blocks];
        if (idx >= 0) {
          nextBlocks[idx] = { id: nextBlocks[idx].id, kind: 'plan', entries: patch.entries };
        } else {
          nextBlocks.push({ id: `blk_plan_${m.id}`, kind: 'plan', entries: patch.entries });
        }
        return { ...m, blocks: nextBlocks };
      });
      return { ...prev, messages };
    }

    case 'usage_update':
      return { ...prev, usage: patch.usage };

    case 'running_state':
      return {
        ...prev,
        isRunning: patch.isRunning,
        lastError: patch.lastError !== undefined ? patch.lastError : prev.lastError,
        turnStartedAt:
          patch.turnStartedAt !== undefined
            ? patch.turnStartedAt
            : patch.isRunning
              ? (prev.turnStartedAt ?? null)
              : null,
        activeTurnStartMessageId:
          patch.activeTurnStartMessageId !== undefined
            ? patch.activeTurnStartMessageId
            : patch.isRunning
              ? (prev.activeTurnStartMessageId ?? null)
              : null,
      };

    case 'message_meta_update': {
      const messages = prev.messages.map((m) => {
        if (m.id !== patch.messageId) return m;
        let nextBlocks = m.blocks;
        if (patch.blockMeta) {
          const bm = patch.blockMeta;
          nextBlocks = m.blocks.map((b) => {
            if (b.id !== bm.blockId) return b;
            if (b.kind === 'text') {
              return {
                ...b,
                ...(bm.timestamp !== undefined ? { timestamp: bm.timestamp } : {}),
                ...(bm.elapsedMs !== undefined ? { elapsedMs: bm.elapsedMs } : {}),
                ...(bm.waitMs !== undefined ? { waitMs: bm.waitMs } : {}),
                ...(bm.isTurnFinal !== undefined ? { isTurnFinal: bm.isTurnFinal } : {}),
                ...(bm.timingSource !== undefined ? { timingSource: bm.timingSource } : {}),
              };
            }
            if (b.kind === 'thought') {
              return {
                ...b,
                ...(bm.startedAt !== undefined ? { startedAt: bm.startedAt } : {}),
                ...(bm.completedAt !== undefined ? { completedAt: bm.completedAt } : {}),
                ...(bm.durationMs !== undefined ? { durationMs: bm.durationMs } : {}),
              };
            }
            return b;
          });
        }
        return {
          ...m,
          ...(patch.messageMeta?.acpMessageId !== undefined ? { acpMessageId: patch.messageMeta.acpMessageId } : {}),
          ...(patch.messageMeta?.timestamp !== undefined ? { timestamp: patch.messageMeta.timestamp } : {}),
          ...(patch.messageMeta?.completedAt !== undefined ? { completedAt: patch.messageMeta.completedAt } : {}),
          ...(patch.messageMeta?.durationMs !== undefined ? { durationMs: patch.messageMeta.durationMs } : {}),
          ...(patch.messageMeta?.waitMs !== undefined ? { waitMs: patch.messageMeta.waitMs } : {}),
          ...(patch.messageMeta?.timingSource !== undefined ? { timingSource: patch.messageMeta.timingSource } : {}),
          ...(patch.messageMeta?.turnStatus !== undefined ? { turnStatus: patch.messageMeta.turnStatus } : {}),
          blocks: nextBlocks,
        };
      });
      return { ...prev, messages };
    }

    case 'compaction_update': {
      let changed = false;
      const messages = prev.messages.map((m) => {
        if (m.id !== patch.messageId) return m;
        let blockChanged = false;
        const nextBlocks = m.blocks.map((b) => {
          if (b.kind !== 'compaction') return b;
          if (patch.blockId && b.id !== patch.blockId) return b;
          blockChanged = true;
          return { ...b, compaction: patch.compaction };
        });
        if (!blockChanged) return m;
        changed = true;
        return {
          ...m,
          ...(patch.timestamp ? { timestamp: patch.timestamp } : {}),
          blocks: nextBlocks,
        };
      });
      return changed ? { ...prev, messages } : prev;
    }

    case 'metadata_update': {
      let nextAdditionalDirectories = prev.additionalDirectories;
      let nextAdditionalDirectoriesVersion = prev.additionalDirectoriesVersion;
      if (patch.additionalDirectories !== undefined) {
        const incomingVer = patch.additionalDirectoriesVersion;
        const prevVer = prev.additionalDirectoriesVersion;
        const staleDirPatch =
          typeof incomingVer === 'number' && typeof prevVer === 'number' && incomingVer < prevVer;
        if (!staleDirPatch) {
          nextAdditionalDirectories = patch.additionalDirectories;
          if (typeof incomingVer === 'number') {
            nextAdditionalDirectoriesVersion = incomingVer;
          }
        }
      }
      return {
        ...prev,
        title: patch.title ?? prev.title,
        ...(typeof patch.metaVersion === 'number' ? { metaVersion: patch.metaVersion } : {}),
        configOptions: patch.configOptions ?? prev.configOptions,
        modes: patch.modes ?? prev.modes,
        availableCommands: patch.availableCommands ?? prev.availableCommands,
        additionalDirectories: nextAdditionalDirectories,
        ...(typeof nextAdditionalDirectoriesVersion === 'number'
          ? { additionalDirectoriesVersion: nextAdditionalDirectoriesVersion }
          : {}),
      };
    }
  }
}

export function reconcileIncomingDirectories(
  prev: ClientSessionSnapshot | null,
  incoming: SessionSnapshot,
  sameGenerationSession: boolean,
  preservePrevDirsIfUnversioned = false
): SessionSnapshot {
  if (!sameGenerationSession || !prev) {
    return incoming;
  }
  const hasBothVersions =
    typeof prev.additionalDirectoriesVersion === 'number' &&
    typeof incoming.additionalDirectoriesVersion === 'number';
  if (hasBothVersions) {
    if (incoming.additionalDirectoriesVersion! < prev.additionalDirectoriesVersion!) {
      return {
        ...incoming,
        additionalDirectories: prev.additionalDirectories,
        additionalDirectoriesVersion: prev.additionalDirectoriesVersion,
      };
    }
    return incoming;
  }
  if (preservePrevDirsIfUnversioned) {
    return {
      ...incoming,
      additionalDirectories: prev.additionalDirectories,
      ...(typeof prev.additionalDirectoriesVersion === 'number'
        ? { additionalDirectoriesVersion: prev.additionalDirectoriesVersion }
        : {}),
    };
  }
  return incoming;
}

export function mergeIncomingSessionSnapshot(
  prev: ClientSessionSnapshot | null,
  rawIncoming: SessionSnapshot
): ClientSessionSnapshot {
  const bootChanged = Boolean(prev && rawIncoming.bootId && prev.bootId && rawIncoming.bootId !== prev.bootId);
  const sameGenerationSession = Boolean(prev && prev.sessionId === rawIncoming.sessionId && !bootChanged);
  const incoming = reconcileIncomingDirectories(prev, rawIncoming, sameGenerationSession);
  const preservedSeq = sameGenerationSession ? (prev?.tailObservationSeq ?? 0) : 0;

  // Preserve an active detached historical window across WS reconnect / visibilitychange snapshots
  // (unless server bootId changed, which invalidates old message cursors).
  if (prev && sameGenerationSession && prev.hasNewerMessages) {
    const incomingTailId =
      incoming.messages.length > 0 ? incoming.messages[incoming.messages.length - 1].id : undefined;
    const isUnseenTail = Boolean(
      incomingTailId &&
        !prev.messages.some((m) => m.id === incomingTailId) &&
        !prev.detachedTailEntries?.some((entry) => entry.id === incomingTailId)
    );
    const nextSeq = isUnseenTail ? preservedSeq + 1 : preservedSeq;
    const nextEntries = isUnseenTail
      ? appendUniqueTailEntry(prev.detachedTailEntries, incomingTailId, nextSeq)
      : prev.detachedTailEntries;
    return {
      ...incoming,
      messages: prev.messages,
      hasMoreMessages: prev.hasMoreMessages,
      hasNewerMessages: true,
      detachedTailEntries: nextEntries,
      tailObservationSeq: nextSeq,
      totalMessages: Math.max(incoming.totalMessages ?? 0, prev.totalMessages ?? prev.messages.length),
    };
  }
  if (
    !prev ||
    !sameGenerationSession ||
    !incoming.hasMoreMessages ||
    prev.messages.length <= incoming.messages.length ||
    incoming.messages.length === 0
  ) {
    return { ...incoming, detachedTailEntries: undefined, tailObservationSeq: preservedSeq };
  }
  const firstIncomingId = incoming.messages[0].id;
  const overlapIdx = prev.messages.findIndex((m) => m.id === firstIncomingId);
  if (overlapIdx <= 0) {
    return { ...incoming, detachedTailEntries: undefined, tailObservationSeq: preservedSeq };
  }
  const incomingIds = new Set(incoming.messages.map((m) => m.id));
  const preservedOlder = prev.messages.slice(0, overlapIdx).filter((m) => !incomingIds.has(m.id));
  // Never keep pre-disconnect messages with unclosed live thought/tool timers outside the server's tail
  // window (mobile background wake can miss completion deltas; scrolling up will fetch authoritative copies).
  if (preservedOlder.some(hasUnclosedLiveBlocks)) {
    return { ...incoming, detachedTailEntries: undefined, tailObservationSeq: preservedSeq };
  }
  const mergedMessages = [...preservedOlder, ...incoming.messages];
  const totalMessages = Math.max(incoming.totalMessages ?? mergedMessages.length, mergedMessages.length);
  return {
    ...incoming,
    messages: mergedMessages,
    totalMessages,
    hasMoreMessages: mergedMessages.length < totalMessages,
    detachedTailEntries: undefined,
    tailObservationSeq: preservedSeq,
  };
}

export function mergeOlderMessagesPage(
  prev: ClientSessionSnapshot,
  page: SessionMessagesPage
): ClientSessionSnapshot {
  const existingIds = new Set(prev.messages.map((m) => m.id));
  const uniqueOlder = page.messages.filter((m) => !existingIds.has(m.id));
  const nextMessages = [...uniqueOlder, ...prev.messages];
  return {
    ...prev,
    messages: nextMessages,
    totalMessages: Math.max(prev.totalMessages ?? 0, page.totalMessages, nextMessages.length),
    hasMoreMessages: page.hasMoreMessages && uniqueOlder.length > 0,
  };
}

export function mergeNewerMessagesPage(
  prev: ClientSessionSnapshot,
  page: SessionMessagesPage,
  reqBaseTailSeq?: number
): ClientSessionSnapshot {
  const existingIds = new Set(prev.messages.map((m) => m.id));
  const uniqueNewer = page.messages.filter((m) => !existingIds.has(m.id));
  const nextMessages = [...prev.messages, ...uniqueNewer];
  const nextIds = new Set(nextMessages.map((m) => m.id));
  const serverHasMoreNewer = Boolean(page.hasNewerMessages) && uniqueNewer.length > 0;
  const remainingEntries = resolveRemainingDetachedEntries(
    prev.detachedTailEntries,
    nextIds,
    !page.hasNewerMessages,
    reqBaseTailSeq
  );
  const tailObservedDuringRequest =
    reqBaseTailSeq === undefined || (prev.tailObservationSeq ?? 0) > reqBaseTailSeq;
  const nextTotal =
    !page.hasNewerMessages && !tailObservedDuringRequest
      ? Math.max(page.totalMessages, nextMessages.length)
      : Math.max(prev.totalMessages ?? 0, page.totalMessages, nextMessages.length);
  const hasInFlightTailGap =
    remainingEntries.length > 0 || (tailObservedDuringRequest && nextTotal > page.totalMessages);
  const nextHasNewer = serverHasMoreNewer || hasInFlightTailGap;
  return {
    ...prev,
    messages: nextMessages,
    totalMessages: nextTotal,
    hasNewerMessages: nextHasNewer,
    detachedTailEntries: nextHasNewer && remainingEntries.length > 0 ? remainingEntries : undefined,
  };
}

export function mergeAroundMessagesPage(
  prev: ClientSessionSnapshot,
  page: SessionMessagesPage,
  reqBaseTailSeq?: number
): ClientSessionSnapshot {
  let candidateEntries = prev.detachedTailEntries;
  if (!prev.hasNewerMessages && prev.messages.length > 0) {
    candidateEntries = appendUniqueTailEntry(
      candidateEntries,
      prev.messages[prev.messages.length - 1].id,
      prev.tailObservationSeq ?? 0
    );
  }
  const nextIds = new Set(page.messages.map((m) => m.id));
  const remainingEntries = resolveRemainingDetachedEntries(
    candidateEntries,
    nextIds,
    !page.hasNewerMessages,
    reqBaseTailSeq
  );
  const tailObservedDuringRequest =
    reqBaseTailSeq === undefined || (prev.tailObservationSeq ?? 0) > reqBaseTailSeq;
  const nextTotal =
    !page.hasNewerMessages && !tailObservedDuringRequest
      ? Math.max(page.totalMessages, page.messages.length)
      : Math.max(prev.totalMessages ?? 0, page.totalMessages, page.messages.length);
  const hasInFlightTailGap =
    remainingEntries.length > 0 || (tailObservedDuringRequest && nextTotal > page.totalMessages);
  const nextHasNewer = Boolean(page.hasNewerMessages) || hasInFlightTailGap;
  return {
    ...prev,
    messages: page.messages,
    totalMessages: nextTotal,
    hasMoreMessages: page.hasMoreMessages,
    hasNewerMessages: nextHasNewer,
    detachedTailEntries: nextHasNewer && remainingEntries.length > 0 ? remainingEntries : undefined,
  };
}

export function mergeReturnToLatestSnapshot(
  prev: ClientSessionSnapshot | null,
  rawFresh: SessionSnapshot,
  reqBaseTailSeq?: number,
  preservePrevDirsIfUnversioned = false
): ClientSessionSnapshot {
  const bootChanged = Boolean(prev && rawFresh.bootId && prev.bootId && rawFresh.bootId !== prev.bootId);
  const sameGenerationSession = Boolean(prev && prev.sessionId === rawFresh.sessionId && !bootChanged);
  const fresh = reconcileIncomingDirectories(
    prev,
    rawFresh,
    sameGenerationSession,
    preservePrevDirsIfUnversioned
  );
  if (!prev || !sameGenerationSession) {
    return { ...fresh, hasNewerMessages: false, detachedTailEntries: undefined, tailObservationSeq: 0 };
  }
  const freshIds = new Set(fresh.messages.map((m) => m.id));
  const remainingEntries = resolveRemainingDetachedEntries(
    prev.detachedTailEntries,
    freshIds,
    true,
    reqBaseTailSeq
  );
  const freshTotal = fresh.totalMessages ?? fresh.messages.length;
  const tailObservedDuringRequest =
    reqBaseTailSeq === undefined || (prev.tailObservationSeq ?? 0) > reqBaseTailSeq;
  const nextTotal = tailObservedDuringRequest
    ? Math.max(prev.totalMessages ?? 0, freshTotal, fresh.messages.length)
    : Math.max(freshTotal, fresh.messages.length);
  const hasInFlightTailGap =
    remainingEntries.length > 0 || (tailObservedDuringRequest && nextTotal > freshTotal);
  return {
    ...fresh,
    totalMessages: nextTotal,
    hasNewerMessages: hasInFlightTailGap,
    detachedTailEntries: hasInFlightTailGap && remainingEntries.length > 0 ? remainingEntries : undefined,
    tailObservationSeq: prev.tailObservationSeq ?? 0,
  };
}

/**
 * Decides whether a resolved prompt ACK should mark the session as running.
 * Prompts confirmed via live WS snapshot/delta already receive authoritative `isRunning`
 * from WS and must never re-mark an already-completed turn as running (R41-03).
 */
export function shouldApplyRunningFromPromptAck(
  tracker: Pick<SessionStateVersionTracker, 'shouldApplyPromptAck'>,
  sessionId: string,
  ack: { fromWs?: boolean; stateVersion?: number; bootId?: string }
): boolean {
  if (ack.fromWs) return false;
  return tracker.shouldApplyPromptAck(sessionId, ack.stateVersion, ack.bootId);
}

/**
 * Returns the start index in `session.messages` of the currently active running turn
 * (including any steering prompts and intermediate assistant messages), or `-1` when
 * the session is idle or the active turn lies outside the currently loaded window.
 */
export function resolveActiveTurnStartIndex(session: SessionSnapshot | null | undefined): number {
  if (!session?.isRunning || session.messages.length === 0) return -1;
  const startId = session.activeTurnStartMessageId;
  if (startId) {
    const idx = session.messages.findIndex((m) => m.id === startId);
    if (idx >= 0) return idx;
    if (session.hasNewerMessages) return -1;
    if (session.hasMoreMessages) return 0;
  }
  if (session.hasNewerMessages) return -1;
  // Fallback when `activeTurnStartMessageId` is absent (e.g. legacy snapshot): walk backward
  // from the live tail over messages belonging to the in-flight turn (including steering).
  const turnStartMs = session.turnStartedAt ? Date.parse(session.turnStartedAt) : Number.NaN;
  const lastIdx = session.messages.length - 1;
  let fallbackIdx = lastIdx;
  for (let i = lastIdx; i >= 0; i -= 1) {
    const m = session.messages[i];
    const msgMs = m.timestamp ? Date.parse(m.timestamp) : Number.NaN;
    const afterTurnStart =
      Number.isFinite(turnStartMs) && Number.isFinite(msgMs) && msgMs >= turnStartMs - 1000;
    const isLiveUnfinishedAssistant =
      m.role === 'assistant' &&
      !m.completedAt &&
      typeof m.durationMs !== 'number' &&
      !m.turnStatus &&
      (i === lastIdx || afterTurnStart || m.timingSource === 'live');
    if (i === lastIdx || afterTurnStart || isLiveUnfinishedAssistant) {
      fallbackIdx = i;
      continue;
    }
    if (m.role === 'user' && i === fallbackIdx - 1) {
      fallbackIdx = i;
    }
    break;
  }
  return fallbackIdx;
}

/**
 * Returns true when a session can anchor a mid-turn `/btw` fork onto a previously completed
 * assistant turn (always true when idle or when older paginated turns exist before the slice).
 */
export function hasCompletedTurnBeforeActiveTurn(session: SessionSnapshot | null | undefined): boolean {
  if (!session) return false;
  if (!session.isRunning) return true;
  if (session.hasMoreMessages) return true;
  const activeStartIdx = resolveActiveTurnStartIndex(session);
  const limit = activeStartIdx >= 0 ? activeStartIdx : session.messages.length;
  for (let i = 0; i < limit; i += 1) {
    const m = session.messages[i];
    if (m.role === 'assistant' && m.acpMessageId) {
      return true;
    }
  }
  return false;
}
