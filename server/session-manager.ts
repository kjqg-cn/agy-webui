import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import type { WebSocket } from 'ws';
import {
  classifyMediaKind,
  WEBUI_BRIDGED_COMMANDS,
  type AcpConfigOption,
  type AcpModesState,
  type AcpSessionCapabilities,
  type AcpSlashCommand,
  type ChatBlock,
  type ChatMessage,
  type CompactionInfo,
  type ContextUsage,
  type DeleteSessionResponse,
  type ForkSessionResponse,
  type ImageAttachment,
  type PendingElicitation,
  type PendingPermission,
  type PermissionOption,
  type PlanEntry,
  type ServerWsMessage,
  type SessionDeltaPatch,
  type SessionFinishNotice,
  type SessionMetaUpdateResponse,
  type SessionMessagesPage,
  type SessionOutlineItem,
  type SessionOutlineResponse,
  type SessionReadNotice,
  type SessionSearchBlockKind,
  type SessionSearchMatch,
  type SessionSearchResponse,
  type SessionSearchScope,
  type SessionSnapshot,
  type SessionSummary,
  type SessionUserPromptEntry,
  type ToolCallItem,
  type TurnFinishStatus,
} from '../shared/protocol.js';
import { extractToolChangedFileHints, isMutatingToolCall } from '../shared/turn-changes.js';
import { AcpRpcError, type AcpClient, type AcpServerRequestEvent } from './acp-client.js';
import {
  AttachmentError,
  INLINE_TEXT_MAX_BYTES,
  normalizeMimeType,
  type AttachmentStore,
  type StoredAttachment,
} from './attachment-store.js';
import { extractSettingsModelPrefs, isValidConversationId } from './cli-bridge.js';
import { normalizeWorkspacePath, readAgySettingsFile, toNativePath } from './config.js';
import {
  evaluateCliPermission,
  extractCliPermissionRules,
  mapApprovalModeToAcpModeId,
} from './permission-policy.js';
import type { SessionDirsStore } from './session-dirs-store.js';
import type { SessionMetaPatch, SessionMetaStore } from './session-meta-store.js';
import {
  hashPromptText,
  TurnMetricsStore,
  type StoredSteeringPromptMetric,
  type StoredTextBlockMetric,
  type StoredThoughtBlockMetric,
  type StoredToolMetric,
  type StoredTurnMetric,
} from './turn-metrics-store.js';
import { WorkspaceError, type WorkspaceService } from './workspace-service.js';

export { WEBUI_BRIDGED_COMMANDS };

export class SessionOperationError extends Error {
  readonly statusCode: number;
  constructor(message: string, statusCode = 400) {
    super(message);
    this.statusCode = statusCode;
  }
}

const MAX_TOOL_OUTPUT_CHARS = 128 * 1024;
export const CONTIGUOUS_JUMP_MAX_GAP = 20;
export const AROUND_WINDOW_BEFORE = 4;
export const AROUND_WINDOW_AFTER = 7;
export const AROUND_WINDOW_SIZE = AROUND_WINDOW_BEFORE + 1 + AROUND_WINDOW_AFTER;
export const MAX_SESSION_SEARCH_QUERY_CHARS = 120;
export const DEFAULT_SESSION_SEARCH_LIMIT = 50;
export const MAX_SESSION_SEARCH_LIMIT = 100;
/** Max byte size for sending audio/video/PDF attachments inline via ACP multimodal blocks (larger files fall back to disk-path notes). */
export const INLINE_MEDIA_MAX_BYTES = 10 * 1024 * 1024;
const UNTIL_CONTEXT_BEFORE = 2;
const MAX_OUTLINE_SUMMARY_CHARS = 140;
const MAX_SEARCH_SNIPPET_CHARS = 140;

function clampString(val: string, limit = MAX_TOOL_OUTPUT_CHARS): string {
  if (val.length <= limit) return val;
  return `${val.slice(0, limit)}\n... [truncated ${val.length - limit} chars]`;
}

export function clampToolOutput(raw: unknown, depth = 0): unknown {
  if (typeof raw === 'string') {
    return clampString(raw);
  }
  if (depth >= 4 || raw === null || typeof raw !== 'object') {
    return raw;
  }
  if (Array.isArray(raw)) {
    const clampedArr = raw.map((item) => clampToolOutput(item, depth + 1));
    if (depth === 0) {
      try {
        const serialized = JSON.stringify(clampedArr);
        if (serialized.length > MAX_TOOL_OUTPUT_CHARS * 2) {
          return clampString(serialized);
        }
      } catch {
        // ignore serialization error
      }
    }
    return clampedArr;
  }
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    out[k] = clampToolOutput(v, depth + 1);
  }
  if (depth === 0) {
    try {
      const serialized = JSON.stringify(out);
      if (serialized.length > MAX_TOOL_OUTPUT_CHARS * 2) {
        return clampString(serialized);
      }
    } catch {
      // ignore serialization error
    }
  }
  return out;
}

function clampToolContent(raw: unknown): ToolCallItem['content'] | undefined {
  if (!Array.isArray(raw)) return undefined;
  return (raw as NonNullable<ToolCallItem['content']>).map((item) => {
    if (!item || typeof item !== 'object') return item;
    const copy = { ...item };
    if (typeof copy.text === 'string') {
      copy.text = clampString(copy.text);
    }
    if (typeof copy.oldText === 'string') {
      copy.oldText = clampString(copy.oldText);
    }
    if (typeof copy.newText === 'string') {
      copy.newText = clampString(copy.newText);
    }
    if (copy.content && typeof copy.content.text === 'string') {
      copy.content = {
        ...copy.content,
        text: clampString(copy.content.text),
      };
    }
    return copy;
  });
}

interface PendingPermissionEntry {
  permission: PendingPermission;
  respond: (result: unknown) => void;
}

interface PendingElicitationEntry {
  elicitation: PendingElicitation;
  respond: (result: unknown) => void;
}

export interface ActiveTurnTiming {
  startedAtMs: number;
  startedAtIso: string;
  userMessageIds: string[];
  userTurnIndices: number[];
  userTextHashes: string[];
  userSentAts: string[];
  assistantMessageIds: string[];
  waitMsAccumulated: number;
  waitingSinceMs: number | null;
  wasCancelled: boolean;
  hadError: boolean;
  lastStopReason: string | null;
  reasoningStartedAtMs: number;
  runningToolIds: Set<string>;
  lastOpenTextBlock: {
    messageId: string;
    blockId: string;
    lastChunkAtMs: number;
    lastChunkWaitMs: number;
    provisionalFinalized: boolean;
  } | null;
  lastOpenThoughtBlock: { messageId: string; blockId: string } | null;
  hadUsageUpdate?: boolean;
  hadUsageUpdateSinceCompact?: boolean;
  compactUserMessageId?: string | null;
  compactStartedAtMs?: number;
  compactIsOpeningPrompt?: boolean;
  isPureManualCompact?: boolean;
  compactDurationMs?: number;
  midTurnCompactScanTriggered?: boolean;
}

interface FrozenCompactionTurnSnapshot {
  compactUserMessageId: string | null;
  isPureManualCompact: boolean;
  compactDurationMs?: number;
  userMessageIds: string[];
  userTurnIndices: number[];
  hasAssistantReply: boolean;
  hadUsageUpdate: boolean;
  hadUsageUpdateSinceCompact: boolean;
}

export interface TranscriptBlockCounts {
  tools: number;
  thoughts: number;
  texts: number;
}

export interface TranscriptTailCursor {
  path: string;
  byteOffset: number;
  ino?: number;
  lastCheckpointStepIndex: number | null;
  lastUserWasCompact: boolean;
  hadPlannerSinceLastUser: boolean;
  hadCheckpointSinceLastUser?: boolean;
  seenUserTurns: number;
  lastUserTurnIndex: number;
  turnBlocksSinceLastUser?: TranscriptBlockCounts;
}

export interface ManagedSessionState {
  sessionId: string;
  cwd: string;
  additionalDirectories?: string[];
  /** Directories confirmed mounted by the currently loaded ACP process (null when unloaded/restarted). */
  acpConfirmedAdditionalDirectories?: string[] | null;
  /** Mode ID explicitly confirmed by the currently loaded ACP process (null when unloaded/unconfirmed). */
  acpConfirmedModeId?: string | null;
  /** Monotonic per-session version incremented on every directory list change. */
  additionalDirectoriesVersion?: number;
  title: string;
  isRunning: boolean;
  turnStartedAt?: string | null;
  activeTurn?: ActiveTurnTiming | null;
  stateVersion: number;
  activePromptCount: number;
  activePromptTokens?: Set<symbol>;
  turnEpoch?: number;
  isReplaying: boolean;
  silentRehydrate: boolean;
  pendingLocalPromptTexts: string[];
  lastActiveAt: number;
  usage: ContextUsage | null;
  compactPendingUsageClear?: boolean;
  seenCheckpointStepIndices?: Set<number>;
  pendingFallbackCompacts?: Array<{
    messageId: string;
    userMessageId: string;
    userTurnIndex: number;
    createdAtMs: number;
    /** Number of USER_INPUT entries already seen in transcript.jsonl when this placeholder was created. */
    transcriptSeenUserTurnsAtCreate: number;
    /** Exact transcript user turn index if this /compact USER_INPUT was already flushed at creation; else null. */
    transcriptTurnIndex: number | null;
  }>;
  transcriptCursor?: TranscriptTailCursor | null;
  /** Monotonic `seenUserTurns` recorded after the previous non-midTurn compaction scan or historical load. */
  lastCompletedScanSeenUserTurns?: number;
  compactScanChain?: Promise<void> | null;
  configOptions: AcpConfigOption[];
  modes: AcpModesState | null;
  acpCommands: AcpSlashCommand[];
  messages: ChatMessage[];
  pendingPermissions: Map<string, PendingPermissionEntry>;
  pendingElicitations: Map<string, PendingElicitationEntry>;
  subscribers: Set<WebSocket>;
  lastError: string | null;
}

export interface SessionManagerOptions {
  initialMetaWaitMs?: number;
  textIdleFinalizeMs?: number;
  compactRetryDelaysMs?: number[];
  maxIdleSessions?: number;
  agySettingsPath?: string;
  applyCliPermissions?: boolean;
  attachments?: AttachmentStore;
  turnMetrics?: TurnMetricsStore;
  sessionDirs?: SessionDirsStore;
  sessionMeta?: SessionMetaStore;
  deleteConversationFn?: (sessionId: string) => Promise<void>;
  brainRoots?: string[];
  bootId?: string;
  onTurnFinished?: (sessionId: string) => void;
  onRunningStateChanged?: () => void;
  isSocketAuthorized?: (ws: WebSocket) => boolean;
}

export const DEFAULT_SESSION_PAGE_LIMIT = 10;
export type AdaptiveViewportProfile = 'mobile' | 'desktop';
export type SessionMessageLimit = number | 'auto' | 'auto-desktop' | undefined;
const SESSION_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_RECENT_TURN_FINISHES = 100;
const MAX_RECENT_SESSION_READS = 200;

const ADAPTIVE_PROFILES: Record<
  AdaptiveViewportProfile,
  {
    minCount: number;
    maxCount: number;
    targetScreens: number;
    charsPerLine: number;
    lineUnit: number;
    cardUnit: number;
    baseUnit: number;
  }
> = {
  mobile: {
    minCount: 2,
    maxCount: 10,
    targetScreens: 1.5,
    charsPerLine: 36,
    lineUnit: 0.04,
    cardUnit: 0.075,
    baseUnit: 0.1,
  },
  desktop: {
    minCount: 4,
    maxCount: 16,
    targetScreens: 1.8,
    charsPerLine: 84,
    lineUnit: 0.028,
    cardUnit: 0.052,
    baseUnit: 0.07,
  },
};

/**
 * Estimates how many viewport screens a single message occupies when rendered
 * with tool/thought/attachment cards collapsed by default.
 */
export function estimateMessageVisualUnits(
  msg: ChatMessage,
  profile: AdaptiveViewportProfile = 'mobile'
): number {
  const p = ADAPTIVE_PROFILES[profile];
  let units = p.baseUnit;
  for (const block of msg.blocks) {
    if (block.kind === 'text') {
      const lines = block.text
        .split(/\r?\n/)
        .reduce((sum, line) => sum + Math.max(1, Math.ceil(line.length / p.charsPerLine)), 0);
      units += Math.min(3, lines * p.lineUnit);
    } else if (block.kind === 'thought') {
      units += p.cardUnit * 1.05;
    } else if (block.kind === 'tool') {
      units += p.cardUnit;
    } else if (block.kind === 'image' || block.kind === 'file') {
      units += p.cardUnit * 1.3;
    } else if (block.kind === 'plan') {
      units += p.cardUnit * 1.3 + block.entries.length * p.lineUnit;
    } else if (block.kind === 'compaction') {
      units += 0.15;
    }
  }
  return units;
}

/**
 * Selects the minimal trailing message window that comfortably fills at least one screen:
 * - Uses tighter mobile geometry for `mobile` (`2–10` msgs) and wider/taller geometry for `desktop` (`4–16` msgs)
 * - Expands backward for short messages until reaching `targetScreens` or `maxCount`
 * - Avoids starting on an orphaned assistant message (or compaction divider) by including its immediate preceding user prompt when under cap
 */
export function selectAdaptiveTailMessages(
  messages: ChatMessage[],
  profile: AdaptiveViewportProfile = 'mobile'
): ChatMessage[] {
  const p = ADAPTIVE_PROFILES[profile];
  if (messages.length <= p.minCount) return messages;
  let start = messages.length;
  let units = 0;

  while (start > 0 && messages.length - start < p.maxCount) {
    const count = messages.length - start;
    if (count >= p.minCount && units >= p.targetScreens) {
      break;
    }
    start -= 1;
    units += estimateMessageVisualUnits(messages[start], profile);
  }

  // Keep Q&A pairs intact when the oldest included message is an assistant reply or inline system divider
  // (also spans split assistant segments created by mid-turn compaction dividers, bounded by maxCount)
  if (start > 0 && (messages[start].role === 'assistant' || messages[start].role === 'system')) {
    let probe = start - 1;
    while (probe > 0 && (messages[probe].role === 'system' || messages[probe].role === 'assistant')) {
      probe -= 1;
    }
    if (messages[probe].role === 'user' && messages.length - probe <= p.maxCount) {
      start = probe;
    }
  }

  return messages.slice(start);
}

export interface PreferredSessionConfig {
  model?: string;
  thoughtLevel?: string;
}

export function mergeSlashCommands(acpCommands: AcpSlashCommand[]): AcpSlashCommand[] {
  const bridgedByKey = new Map<string, AcpSlashCommand>();
  for (const cmd of WEBUI_BRIDGED_COMMANDS) {
    bridgedByKey.set(cmd.name.toLowerCase(), cmd);
    if (Array.isArray(cmd.aliases)) {
      for (const alias of cmd.aliases) {
        const aliasKey = alias.trim().toLowerCase();
        if (aliasKey) bridgedByKey.set(aliasKey, cmd);
      }
    }
  }
  const seen = new Set<string>();
  const out: AcpSlashCommand[] = [];
  for (const cmd of acpCommands) {
    const key = cmd.name.toLowerCase();
    // Prefer localized WebUI metadata when WebUI intercepts this command or alias directly (e.g. /usage, /clear)
    const resolved = bridgedByKey.get(key) ?? cmd;
    const canonicalKey = resolved.name.toLowerCase();
    if (seen.has(canonicalKey)) continue;
    seen.add(canonicalKey);
    out.push(resolved);
  }
  for (const cmd of WEBUI_BRIDGED_COMMANDS) {
    const key = cmd.name.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(cmd);
  }
  return out;
}

const UPLOADED_ATTACHMENT_REF_NOTE_RE =
  /^\s*\[用户上传了附件「[^」]+」（[^）]+），已保存至临时路径：[\s\S]+?。如需查看或分析该文件内容，请使用 read_file 或合适工具读取。\]\s*$/;

function isUploadedAttachmentRefNote(text: string): boolean {
  return UPLOADED_ATTACHMENT_REF_NOTE_RE.test(text);
}

function buildReplayAttachmentOwner(
  state: ManagedSessionState,
  mimeType: string,
  name: string | undefined,
  rawPayload: string
): { workspacePath: string; sessionId: string; dedupeKey: string } {
  const contentHash = crypto.createHash('sha256').update(rawPayload).digest('hex').slice(0, 24);
  return {
    workspacePath: state.cwd,
    sessionId: state.sessionId,
    dedupeKey: `replay:${state.cwd}:${mimeType}:${name || ''}:${contentHash}`,
  };
}

function isTerminalToolStatus(status: string | undefined): boolean {
  const s = (status || '').toLowerCase();
  return s === 'completed' || s === 'done' || s === 'failed' || s === 'error' || s === 'cancelled' || s === 'canceled';
}

function syncWaitTimer(state: ManagedSessionState, nowMs = Date.now()): void {
  const turn = state.activeTurn;
  if (!turn) return;
  const totalPending = state.pendingPermissions.size + state.pendingElicitations.size;
  if (totalPending > 0 && turn.waitingSinceMs === null) {
    turn.waitingSinceMs = nowMs;
  } else if (totalPending === 0 && turn.waitingSinceMs !== null) {
    turn.waitMsAccumulated += Math.max(0, nowMs - turn.waitingSinceMs);
    turn.waitingSinceMs = null;
    if (turn.runningToolIds.size === 0 && !turn.lastOpenThoughtBlock) {
      turn.reasoningStartedAtMs = Math.max(turn.reasoningStartedAtMs, nowMs);
    }
  }
}

function getCurrentWaitMs(turn: ActiveTurnTiming, nowMs: number): number {
  const elapsed = Math.max(0, nowMs - turn.startedAtMs);
  const activeWait = turn.waitingSinceMs !== null ? Math.max(0, nowMs - turn.waitingSinceMs) : 0;
  return Math.min(elapsed, turn.waitMsAccumulated + activeWait);
}

function finalizeOpenThoughtBlock(
  state: ManagedSessionState,
  patches: SessionDeltaPatch[],
  nowMs = Date.now()
): void {
  const turn = state.activeTurn;
  if (!turn || !turn.lastOpenThoughtBlock) return;
  const { messageId, blockId } = turn.lastOpenThoughtBlock;
  turn.lastOpenThoughtBlock = null;
  const msg = state.messages.find((m) => m.id === messageId);
  if (!msg) return;
  const blk = msg.blocks.find(
    (b): b is Extract<ChatBlock, { kind: 'thought' }> => b.kind === 'thought' && b.id === blockId
  );
  if (!blk || blk.completedAt) return;
  const completedAt = new Date(nowMs).toISOString();
  const startMs = blk.startedAt ? Date.parse(blk.startedAt) : NaN;
  const durationMs = Number.isFinite(startMs) ? Math.max(0, nowMs - startMs) : 0;
  blk.completedAt = completedAt;
  blk.durationMs = durationMs;
  turn.reasoningStartedAtMs = Math.max(turn.reasoningStartedAtMs, nowMs);
  patches.push({
    kind: 'message_meta_update',
    messageId: msg.id,
    blockMeta: {
      blockId: blk.id,
      ...(blk.startedAt ? { startedAt: blk.startedAt } : {}),
      completedAt,
      durationMs,
    },
  });
}

function finalizeOpenTextBlock(
  state: ManagedSessionState,
  patches: SessionDeltaPatch[],
  keepOpenForResume = false
): void {
  const turn = state.activeTurn;
  if (!turn || !turn.lastOpenTextBlock) return;
  const open = turn.lastOpenTextBlock;
  if (open.provisionalFinalized) {
    if (!keepOpenForResume) {
      turn.lastOpenTextBlock = null;
    }
    return;
  }
  const { messageId, blockId, lastChunkAtMs, lastChunkWaitMs } = open;
  if (keepOpenForResume) {
    open.provisionalFinalized = true;
  } else {
    turn.lastOpenTextBlock = null;
  }
  const msg = state.messages.find((m) => m.id === messageId);
  if (!msg) return;
  const blk = msg.blocks.find((b): b is Extract<ChatBlock, { kind: 'text' }> => b.kind === 'text' && b.id === blockId);
  if (!blk) return;
  const timestamp = new Date(lastChunkAtMs).toISOString();
  const elapsedMs = Math.max(0, lastChunkAtMs - turn.startedAtMs);
  const waitMs = Math.min(elapsedMs, lastChunkWaitMs);
  blk.timestamp = timestamp;
  blk.elapsedMs = elapsedMs;
  blk.waitMs = waitMs;
  blk.isTurnFinal = false;
  blk.timingSource = 'live';
  if (turn.runningToolIds.size === 0) {
    turn.reasoningStartedAtMs = Math.max(turn.reasoningStartedAtMs, lastChunkAtMs);
  }
  patches.push({
    kind: 'message_meta_update',
    messageId: msg.id,
    blockMeta: {
      blockId: blk.id,
      timestamp,
      elapsedMs,
      waitMs,
      isTurnFinal: false,
      timingSource: 'live',
    },
  });
}

/**
 * Pure reducer applying a single ACP `session/update` payload onto a session state.
 * Returns any delta patches to broadcast to live subscribers.
 */
export function applyAcpSessionUpdate(
  state: ManagedSessionState,
  update: Record<string, unknown>,
  attachments?: AttachmentStore
): SessionDeltaPatch[] {
  const patches: SessionDeltaPatch[] = [];
  const updateType = String(update.sessionUpdate || '');

  const ensureMessage = (role: 'user' | 'assistant', acpMessageId?: string, forceNew = false): ChatMessage => {
    const last = state.messages[state.messages.length - 1];
    if (!forceNew && last && last.role === role) {
      if (role === 'assistant' && !state.isReplaying && state.activeTurn) {
        if (!state.activeTurn.assistantMessageIds.includes(last.id)) {
          state.activeTurn.assistantMessageIds.push(last.id);
        }
      }
      if (acpMessageId && last.acpMessageId !== acpMessageId) {
        last.acpMessageId = acpMessageId;
        if (!state.isReplaying) {
          patches.push({
            kind: 'message_meta_update',
            messageId: last.id,
            messageMeta: { acpMessageId },
          });
        }
      }
      return last;
    }
    const msg: ChatMessage = {
      id: state.isReplaying
        ? `msg_r_${state.sessionId.slice(0, 8)}_${state.messages.length}`
        : `msg_${crypto.randomBytes(6).toString('hex')}`,
      role,
      ...(acpMessageId ? { acpMessageId } : {}),
      ...(state.isReplaying ? {} : { timestamp: new Date().toISOString(), timingSource: 'live' as const }),
      blocks: [],
    };
    state.messages.push(msg);
    if (role === 'assistant' && !state.isReplaying && state.activeTurn) {
      state.activeTurn.assistantMessageIds.push(msg.id);
    }
    patches.push({ kind: 'message_append', message: cloneMessage(msg) });
    return msg;
  };

  const appendTextBlock = (
    role: 'user' | 'assistant',
    blockKind: 'text' | 'thought',
    text: string,
    acpMessageId?: string,
    forceNew = false,
    forceNewBlock = false
  ) => {
    if (!text) return;
    const nowMs = Date.now();
    if (!state.isReplaying) {
      if (role === 'user' || blockKind === 'thought') {
        finalizeOpenTextBlock(state, patches);
      }
      if (role === 'user' || blockKind === 'text') {
        finalizeOpenThoughtBlock(state, patches, nowMs);
      }
    }
    const msg = ensureMessage(role, acpMessageId, forceNew);
    const lastBlock = msg.blocks[msg.blocks.length - 1];
    // Never append new thought chunks onto an already-finalized thought block (e.g. after an in-place `plan` update, R24-01)
    const canAppendToLast =
      !forceNewBlock &&
      Boolean(lastBlock) &&
      lastBlock.kind === blockKind &&
      !(lastBlock.kind === 'thought' && Boolean(lastBlock.completedAt));
    if (canAppendToLast && lastBlock) {
      lastBlock.text += text;
      if (!state.isReplaying && role === 'assistant' && state.activeTurn) {
        if (lastBlock.kind === 'text') {
          if (lastBlock.timestamp !== undefined || lastBlock.elapsedMs !== undefined) {
            delete lastBlock.timestamp;
            delete lastBlock.elapsedMs;
            delete lastBlock.waitMs;
            delete lastBlock.isTurnFinal;
            delete lastBlock.timingSource;
          }
          state.activeTurn.lastOpenTextBlock = {
            messageId: msg.id,
            blockId: lastBlock.id,
            lastChunkAtMs: nowMs,
            lastChunkWaitMs: getCurrentWaitMs(state.activeTurn, nowMs),
            provisionalFinalized: false,
          };
        } else if (lastBlock.kind === 'thought') {
          state.activeTurn.lastOpenThoughtBlock = { messageId: msg.id, blockId: lastBlock.id };
        }
      }
      patches.push({
        kind: 'block_text_delta',
        messageId: msg.id,
        blockId: lastBlock.id,
        blockKind,
        delta: text,
      });
    } else {
      const blockId = `blk_${crypto.randomBytes(5).toString('hex')}`;
      let thoughtStartedAt: string | undefined;
      if (!state.isReplaying && role === 'assistant' && blockKind === 'thought' && state.activeTurn) {
        // Close any previously tracked open thought block before opening a new one so none can be orphaned
        finalizeOpenThoughtBlock(state, patches, nowMs);
        const startMs =
          state.activeTurn.runningToolIds.size === 0
            ? Math.max(state.activeTurn.startedAtMs, Math.min(nowMs, state.activeTurn.reasoningStartedAtMs))
            : nowMs;
        thoughtStartedAt = new Date(startMs).toISOString();
      }
      const block: ChatBlock =
        blockKind === 'thought'
          ? { id: blockId, kind: 'thought', text, ...(thoughtStartedAt ? { startedAt: thoughtStartedAt } : {}) }
          : { id: blockId, kind: 'text', text };
      msg.blocks.push(block);
      if (!state.isReplaying && role === 'assistant' && state.activeTurn) {
        if (blockKind === 'text') {
          state.activeTurn.lastOpenTextBlock = {
            messageId: msg.id,
            blockId,
            lastChunkAtMs: nowMs,
            lastChunkWaitMs: getCurrentWaitMs(state.activeTurn, nowMs),
            provisionalFinalized: false,
          };
        } else if (blockKind === 'thought') {
          state.activeTurn.lastOpenThoughtBlock = { messageId: msg.id, blockId };
        }
      }
      patches.push({
        kind: 'block_text_delta',
        messageId: msg.id,
        blockId,
        blockKind,
        delta: text,
        ...(thoughtStartedAt ? { startedAt: thoughtStartedAt } : {}),
      });
    }
  };

  if (updateType === 'user_message_chunk') {
    const content = update.content as
      | {
          type?: string;
          text?: string;
          data?: string;
          mimeType?: string;
          resource?: { uri?: string; mimeType?: string; text?: string; blob?: string };
        }
      | undefined;
    if (content?.type === 'text' && typeof content.text === 'string') {
      // Avoid duplicating prompts we already appended locally during a live prompt turn (supports steering queue)
      if (!state.isReplaying && state.pendingLocalPromptTexts.length > 0) {
        const incomingTrimmed = content.text.trim();
        const matchIdx = state.pendingLocalPromptTexts.findIndex((t) => t === incomingTrimmed);
        if (matchIdx !== -1) {
          state.pendingLocalPromptTexts.splice(matchIdx, 1);
          return patches;
        }
      }
      // During session/load replay, consecutive user_message_chunk events without an intervening assistant message
      // represent distinct turns (e.g., pure `/compact` or a cancelled turn followed by the next prompt),
      // EXCEPT when ACP splits a slash command with arguments into `"/cmd"` + `" <arg>"`, or replays
      // WebUI's uploaded-attachment reference notes belonging to the same user turn.
      const incomingUserMsgId =
        typeof update.messageId === 'string' && update.messageId.trim() ? update.messageId.trim() : undefined;
      let forceNewReplayUserMsg = false;
      let forceNewReplayUserBlock = false;
      if (state.isReplaying) {
        const last = state.messages[state.messages.length - 1];
        if (last && last.role === 'user') {
          const existingText = getUserMessageText(last);
          if (existingText.length > 0) {
            const sameAcpMsgId = Boolean(incomingUserMsgId && last.acpMessageId && incomingUserMsgId === last.acpMessageId);
            const diffAcpMsgId = Boolean(incomingUserMsgId && last.acpMessageId && incomingUserMsgId !== last.acpMessageId);
            const isSlashArgContinuation = /^\/[^\s]+$/.test(existingText) && /^\s/.test(content.text);
            const isAttachmentRefContinuation =
              !isPureCompactCommandText(existingText) && isUploadedAttachmentRefNote(content.text);
            if (diffAcpMsgId) {
              forceNewReplayUserMsg = true;
            } else if (sameAcpMsgId) {
              forceNewReplayUserMsg = false;
              forceNewReplayUserBlock = isAttachmentRefContinuation;
            } else {
              forceNewReplayUserMsg = !isSlashArgContinuation && !isAttachmentRefContinuation;
              forceNewReplayUserBlock = isAttachmentRefContinuation;
            }
          }
        }
      }
      appendTextBlock('user', 'text', content.text, incomingUserMsgId, forceNewReplayUserMsg, forceNewReplayUserBlock);
    } else if (content?.type === 'image' && typeof content.data === 'string' && !state.isReplaying) {
      // Live images were already appended locally
      return patches;
    } else if (content?.type === 'image' && typeof content.data === 'string') {
      const msg = ensureMessage('user', undefined, shouldStartNewReplayUserForMedia(state));
      const mimeType = content.mimeType || 'image/png';
      const stored = attachments?.saveBase64Sync(
        content.data,
        undefined,
        mimeType,
        buildReplayAttachmentOwner(state, mimeType, undefined, content.data)
      );
      if (stored) {
        msg.blocks.push({
          id: `blk_${crypto.randomBytes(5).toString('hex')}`,
          kind: 'image',
          mimeType: stored.mimeType,
          attachmentId: stored.attachmentId,
          name: stored.name,
          size: stored.size,
        });
      } else {
        msg.blocks.push({
          id: `blk_${crypto.randomBytes(5).toString('hex')}`,
          kind: 'image',
          mimeType,
          data: content.data,
        });
      }
    } else if (content?.type === 'audio' && typeof content.data === 'string' && !state.isReplaying) {
      // Live audio attachments were already appended locally
      return patches;
    } else if (content?.type === 'audio' && typeof content.data === 'string') {
      const msg = ensureMessage('user', undefined, shouldStartNewReplayUserForMedia(state));
      const mimeType = content.mimeType || 'audio/mpeg';
      const stored = attachments?.saveBase64Sync(
        content.data,
        undefined,
        mimeType,
        buildReplayAttachmentOwner(state, mimeType, undefined, content.data)
      );
      if (stored) {
        msg.blocks.push({
          id: `blk_${crypto.randomBytes(5).toString('hex')}`,
          kind: 'file',
          attachmentId: stored.attachmentId,
          name: stored.name,
          mimeType: stored.mimeType,
          size: stored.size,
          isText: false,
        });
      } else {
        const approxSize = Math.floor((content.data.replace(/=+$/, '').length * 3) / 4);
        msg.blocks.push({
          id: `blk_${crypto.randomBytes(5).toString('hex')}`,
          kind: 'file',
          name: 'audio',
          mimeType,
          size: approxSize,
          isText: false,
        });
      }
    } else if (content?.type === 'resource' && content.resource && typeof content.resource === 'object') {
      if (!state.isReplaying) return patches;
      const resObj = content.resource;
      const isBlobResource = typeof resObj.blob === 'string' && typeof resObj.text !== 'string';
      const defaultName = isBlobResource ? 'attachment' : 'attachment.txt';
      const uriName =
        typeof resObj.uri === 'string'
          ? decodeURIComponentSafe(resObj.uri.replace(/\\/g, '/').split('/').pop() || defaultName)
          : defaultName;
      const resMime =
        typeof resObj.mimeType === 'string' && resObj.mimeType.trim()
          ? resObj.mimeType
          : isBlobResource
            ? 'application/octet-stream'
            : 'text/plain';
      const stored =
        typeof resObj.text === 'string'
          ? attachments?.saveTextSync(
              resObj.text,
              uriName,
              resMime,
              buildReplayAttachmentOwner(state, resMime, uriName, resObj.text)
            )
          : typeof resObj.blob === 'string'
            ? attachments?.saveBase64Sync(
                resObj.blob,
                uriName,
                resMime,
                buildReplayAttachmentOwner(state, resMime, uriName, resObj.blob)
              )
            : null;
      const msg = ensureMessage('user', undefined, shouldStartNewReplayUserForMedia(state));
      if (stored) {
        msg.blocks.push({
          id: `blk_${crypto.randomBytes(5).toString('hex')}`,
          kind: 'file',
          attachmentId: stored.attachmentId,
          name: stored.name,
          mimeType: stored.mimeType,
          size: stored.size,
          isText: stored.isText,
        });
      } else {
        const fallbackSize =
          typeof resObj.text === 'string'
            ? Buffer.byteLength(resObj.text, 'utf8')
            : typeof resObj.blob === 'string'
              ? Math.floor((resObj.blob.replace(/=+$/, '').length * 3) / 4)
              : 0;
        msg.blocks.push({
          id: `blk_${crypto.randomBytes(5).toString('hex')}`,
          kind: 'file',
          name: uriName,
          mimeType: resMime,
          size: fallbackSize,
          isText: typeof resObj.text === 'string',
        });
      }
    }
    return patches;
  }

  const rawAcpMsgId = typeof update.messageId === 'string' ? update.messageId.trim() : '';
  const acpMessageId =
    rawAcpMsgId && rawAcpMsgId.length <= 128 && !/[\s\0]/.test(rawAcpMsgId) ? rawAcpMsgId : undefined;

  if (updateType === 'agent_thought_chunk') {
    const content = update.content as { type?: string; text?: string } | undefined;
    if (typeof content?.text === 'string') {
      appendTextBlock('assistant', 'thought', content.text, acpMessageId);
    }
    return patches;
  }

  if (updateType === 'agent_message_chunk') {
    const content = update.content as { type?: string; text?: string } | undefined;
    if (typeof content?.text === 'string') {
      appendTextBlock('assistant', 'text', content.text, acpMessageId);
    }
    return patches;
  }

  if (updateType === 'tool_call' || updateType === 'tool_call_update') {
    const toolCallId = String(update.toolCallId || `tool_${crypto.randomBytes(4).toString('hex')}`);

    // Search backwards across all assistant messages so tool_call_update after a mid-turn user steering message
    // updates the original tool block in place instead of spawning a duplicate stub block.
    let targetMsg: ChatMessage | undefined;
    let existingBlock: Extract<ChatBlock, { kind: 'tool' }> | undefined;
    for (let i = state.messages.length - 1; i >= 0; i--) {
      const candidate = state.messages[i];
      if (candidate.role !== 'assistant') continue;
      const found = candidate.blocks.find(
        (b): b is Extract<ChatBlock, { kind: 'tool' }> => b.kind === 'tool' && b.tool.toolCallId === toolCallId
      );
      if (found) {
        targetMsg = candidate;
        existingBlock = found;
        break;
      }
    }

    const incoming: Partial<ToolCallItem> = {
      toolCallId,
      name: typeof update.name === 'string' ? update.name : undefined,
      title: typeof update.title === 'string' ? update.title : undefined,
      kind: typeof update.kind === 'string' ? update.kind : undefined,
      status: typeof update.status === 'string' ? update.status : undefined,
      rawInput: update.rawInput !== undefined ? update.rawInput : update.args,
      rawOutput: clampToolOutput(update.rawOutput),
      content: clampToolContent(update.content),
      locations: Array.isArray(update.locations) ? (update.locations as ToolCallItem['locations']) : undefined,
    };

    if (existingBlock && targetMsg) {
      const prev = existingBlock.tool;
      const nextStatus = incoming.status || prev.status;
      let completedAt = prev.completedAt;
      let durationMs = prev.durationMs;
      if (!state.isReplaying && !completedAt && isTerminalToolStatus(nextStatus)) {
        const endMs = Date.now();
        completedAt = new Date(endMs).toISOString();
        if (prev.startedAt) {
          const startMs = Date.parse(prev.startedAt);
          if (Number.isFinite(startMs)) {
            durationMs = Math.max(0, endMs - startMs);
          }
        }
      }
      if (!state.isReplaying && state.activeTurn) {
        if (isTerminalToolStatus(nextStatus)) {
          state.activeTurn.runningToolIds.delete(toolCallId);
          if (state.activeTurn.runningToolIds.size === 0) {
            state.activeTurn.reasoningStartedAtMs = Date.now();
          }
        } else {
          state.activeTurn.runningToolIds.add(toolCallId);
        }
      }
      const merged: ToolCallItem = {
        toolCallId,
        name: incoming.name || prev.name,
        title: incoming.title || prev.title,
        kind: incoming.kind || prev.kind,
        status: nextStatus,
        ...(prev.startedAt ? { startedAt: prev.startedAt } : {}),
        ...(completedAt ? { completedAt } : {}),
        ...(durationMs !== undefined ? { durationMs } : {}),
        rawInput: incoming.rawInput !== undefined ? incoming.rawInput : prev.rawInput,
        rawOutput: incoming.rawOutput !== undefined ? incoming.rawOutput : prev.rawOutput,
        content: incoming.content !== undefined ? incoming.content : prev.content,
        locations: incoming.locations !== undefined ? incoming.locations : prev.locations,
      };
      existingBlock.tool = merged;
      patches.push({ kind: 'tool_upsert', messageId: targetMsg.id, tool: merged });
    } else {
      if (!state.isReplaying) {
        finalizeOpenTextBlock(state, patches);
        finalizeOpenThoughtBlock(state, patches);
      }
      const msg = ensureMessage('assistant');
      const initialStatus = incoming.status || 'in_progress';
      const nowMs = Date.now();
      const nowIso = !state.isReplaying ? new Date(nowMs).toISOString() : undefined;
      const alreadyDone = Boolean(nowIso && isTerminalToolStatus(initialStatus));
      if (!state.isReplaying && state.activeTurn) {
        if (!alreadyDone) {
          state.activeTurn.runningToolIds.add(toolCallId);
        } else if (state.activeTurn.runningToolIds.size === 0) {
          state.activeTurn.reasoningStartedAtMs = nowMs;
        }
      }
      const tool: ToolCallItem = {
        toolCallId,
        name: incoming.name || incoming.kind || 'tool',
        title: incoming.title || incoming.name || 'Tool call',
        kind: incoming.kind,
        status: initialStatus,
        ...(nowIso ? { startedAt: nowIso } : {}),
        ...(alreadyDone && nowIso ? { completedAt: nowIso, durationMs: 0 } : {}),
        rawInput: incoming.rawInput,
        rawOutput: incoming.rawOutput,
        content: incoming.content,
        locations: incoming.locations,
      };
      msg.blocks.push({ id: `blk_${toolCallId}`, kind: 'tool', tool });
      patches.push({ kind: 'tool_upsert', messageId: msg.id, tool });
    }
    return patches;
  }

  if (updateType === 'plan') {
    if (!state.isReplaying) {
      finalizeOpenTextBlock(state, patches);
      finalizeOpenThoughtBlock(state, patches);
    }
    const entries = Array.isArray(update.entries)
      ? (update.entries as Array<{ content?: string; status?: string; priority?: string }>).map(
          (e): PlanEntry => ({
            content: String(e.content || ''),
            status: String(e.status || 'pending'),
            priority: e.priority ? String(e.priority) : undefined,
          })
        )
      : [];
    const msg = ensureMessage('assistant');
    const existing = msg.blocks.find((b): b is Extract<ChatBlock, { kind: 'plan' }> => b.kind === 'plan');
    if (existing) {
      existing.entries = entries;
    } else {
      msg.blocks.push({ id: `blk_plan_${crypto.randomBytes(4).toString('hex')}`, kind: 'plan', entries });
    }
    patches.push({ kind: 'plan_update', messageId: msg.id, entries });
    return patches;
  }

  if (updateType === 'usage_update') {
    const used = Number(update.used) || 0;
    const size = Number(update.size) || 0;
    const percentage = size > 0 ? Math.min(100, Math.round((used / size) * 1000) / 10) : 0;
    if (state.isRunning && !state.isReplaying) {
      state.compactPendingUsageClear = false;
      if (state.activeTurn) {
        state.activeTurn.hadUsageUpdate = true;
        if (state.activeTurn.compactUserMessageId) {
          state.activeTurn.hadUsageUpdateSinceCompact = true;
        }
      }
    }
    state.usage = {
      used,
      size,
      percentage,
      ...(state.compactPendingUsageClear ? { staleAfterCompact: true } : {}),
    };
    patches.push({ kind: 'usage_update', usage: state.usage });
    return patches;
  }

  if (updateType === 'available_commands_update') {
    const rawCmds = Array.isArray(update.availableCommands) ? update.availableCommands : [];
    state.acpCommands = rawCmds
      .filter((c): c is { name: string; description?: string } => Boolean(c && typeof (c as { name?: unknown }).name === 'string'))
      .map((c) => ({
        name: c.name,
        description: String(c.description || ''),
        source: 'acp' as const,
      }));
    patches.push({ kind: 'metadata_update', availableCommands: mergeSlashCommands(state.acpCommands) });
    return patches;
  }

  if (updateType === 'session_info_update') {
    if (typeof update.title === 'string' && update.title.trim()) {
      state.title = update.title.trim();
      patches.push({ kind: 'metadata_update', title: state.title });
    }
    return patches;
  }

  if (updateType === 'current_mode_update') {
    if (typeof update.currentModeId === 'string') {
      state.acpConfirmedModeId = update.currentModeId;
      state.modes = state.modes
        ? { ...state.modes, currentModeId: update.currentModeId }
        : { currentModeId: update.currentModeId, availableModes: [] };
      patches.push({ kind: 'metadata_update', modes: state.modes });
    }
    return patches;
  }

  if (updateType === 'config_option_update') {
    if (Array.isArray(update.configOptions)) {
      state.configOptions = normalizeConfigOptions(update.configOptions);
      patches.push({ kind: 'metadata_update', configOptions: state.configOptions });
    }
    return patches;
  }

  return patches;
}

export class SessionManager {
  private readonly acp: AcpClient;
  private readonly workspaces: WorkspaceService;
  private readonly initialMetaWaitMs: number;
  private readonly textIdleFinalizeMs: number;
  private readonly maxIdleSessions: number;
  private readonly compactRetryDelaysMs: number[];
  private readonly agySettingsPath?: string;
  private readonly applyCliPermissions: boolean;
  private readonly attachments?: AttachmentStore;
  private readonly turnMetrics?: TurnMetricsStore;
  private readonly sessionDirs?: SessionDirsStore;
  private readonly sessionMeta?: SessionMetaStore;
  private readonly deleteConversationFn?: (sessionId: string) => Promise<void>;
  private readonly brainRoots: string[];
  private readonly bootId?: string;
  private readonly onTurnFinished?: (sessionId: string) => void;
  private readonly onRunningStateChanged?: () => void;
  private readonly isSocketAuthorized?: (ws: WebSocket) => boolean;
  private readonly sessions = new Map<string, ManagedSessionState>();
  private readonly loadedInCurrentAcp = new Set<string>();
  private readonly loadingPromises = new Map<string, Promise<ManagedSessionState>>();
  private readonly rehydratePromises = new Map<string, Promise<void>>();
  private readonly closingPromises = new Map<string, Promise<void>>();
  private readonly deletingSessionIds = new Set<string>();
  private readonly deletedSessionIds = new Set<string>();
  private readonly sessionControlChains = new Map<string, Promise<void>>();
  private readonly lastSessionDirsVersion = new Map<string, number>();
  private activeDirUpdateCount = 0;
  private activePromptStartCount = 0;
  private readonly alignPromises = new Map<string, Promise<void>>();
  private readonly textFinalizeTimers = new Map<string, { timer: NodeJS.Timeout; key: string }>();
  private activeCreateSessionCount = 0;
  private activeSessionMutationCount = 0;
  private metaVersionSeq = 0;
  private readonly sessionMetaVersions = new Map<string, number>();
  private readonly forkFallbackTitles = new Map<string, string>();
  private readonly acpCloseFailedSessions = new Set<string>();
  private liveTitleEpoch = 0;
  private readonly knownTitleLiveEpochs = new Map<string, number>();
  private readonly knownTitles = new Map<string, string>();
  private readonly knownSessionCwds = new Map<string, string>();
  private readonly lastSessionStateVersion = new Map<string, number>();
  private readonly recentTurnFinishes = new Map<
    string,
    { turnStatus: TurnFinishStatus; finishedAt: string; cwd: string }
  >();
  private readonly recentSessionReads = new Map<string, { readAt: string; cwd: string }>();
  private readonly sessionPreferredConfig = new Map<string, PreferredSessionConfig>();
  private readonly promptIdempotency = new Map<
    string,
    | {
        status: 'pending';
        promise: Promise<{ message: ChatMessage; reloaded: boolean; stateVersion: number; completion: Promise<void> }>;
      }
    | {
        status: 'running';
        message: ChatMessage;
        reloaded: boolean;
        stateVersion: number;
        completion: Promise<void>;
        acceptedAt: number;
      }
    | {
        status: 'completed';
        message: ChatMessage;
        reloaded: boolean;
        stateVersion: number;
        completion: Promise<void>;
        acceptedAt: number;
        completedAt: number;
      }
  >();
  private readonly createSessionIdempotency = new Map<
    string,
    | {
        status: 'pending';
        promise: Promise<SessionSnapshot>;
      }
    | {
        status: 'created';
        sessionId: string;
        cwd: string;
        snapshot: SessionSnapshot;
        createdAt: number;
      }
  >();
  private readonly forkSessionIdempotency = new Map<
    string,
    | {
        status: 'pending';
        promise: Promise<ForkSessionResponse>;
      }
    | {
        status: 'fork_created';
        sessionId: string;
        cwd: string;
        additionalDirectories: string[];
        forkedFromSessionId: string;
        forkedAtMessageId?: string;
        sourceTitle: string;
        inheritedPrefs?: PreferredSessionConfig;
        inheritedMode?: string;
        strictPreservedMode: boolean;
        fallbackMeta?: { configOptions?: AcpConfigOption[]; modes?: AcpModesState };
        createdAt: number;
      }
    | {
        status: 'forked';
        sessionId: string;
        cwd: string;
        forkedFromSessionId: string;
        forkedAtMessageId?: string;
        baseMessageCount: number;
        baseTurnCount: number;
        forkBoundaryMessageId: string | null;
        snapshot: ForkSessionResponse;
        createdAt: number;
      }
  >();
  private readonly sessionCloseSeq = new Map<string, number>();
  private lastKnownConfigOptions: AcpConfigOption[] | null = null;
  private lastKnownModes: AcpModesState | null = null;
  private inFlightRawList: {
    promise: Promise<Array<{ sessionId?: string; cwd?: string; title?: string; updatedAt?: string }>>;
    startTitleEpoch: number;
  } | null = null;
  private readonly allSockets = new Set<WebSocket>();
  private readonly subscriberLimits = new WeakMap<WebSocket, Map<string, SessionMessageLimit>>();
  private readonly socketDesiredSubs = new WeakMap<WebSocket, Set<string>>();
  private readonly socketSubSeq = new WeakMap<WebSocket, Map<string, number>>();
  private readonly lastReloadSnapshotSent = new WeakMap<
    WebSocket,
    Map<string, { state: ManagedSessionState; stateVersion: number; messageCount: number; limit: SessionMessageLimit }>
  >();
  private readonly skipReloadSnapshotSubs = new WeakMap<WebSocket, Map<string, number>>();

  constructor(acp: AcpClient, workspaces: WorkspaceService, options: SessionManagerOptions = {}) {
    this.acp = acp;
    this.workspaces = workspaces;
    this.initialMetaWaitMs = options.initialMetaWaitMs ?? 600;
    this.textIdleFinalizeMs = Math.max(0, options.textIdleFinalizeMs ?? 1500);
    this.compactRetryDelaysMs = options.compactRetryDelaysMs ?? [150, 250];
    this.maxIdleSessions = options.maxIdleSessions ?? 15;
    this.agySettingsPath = options.agySettingsPath;
    this.applyCliPermissions = options.applyCliPermissions ?? Boolean(options.agySettingsPath);
    this.attachments = options.attachments;
    this.turnMetrics = options.turnMetrics;
    this.sessionDirs = options.sessionDirs;
    this.sessionMeta = options.sessionMeta;
    this.deleteConversationFn = options.deleteConversationFn;
    this.brainRoots = options.brainRoots ?? [
      path.join(os.homedir(), '.gemini', 'antigravity-cli', 'brain'),
      path.join(os.homedir(), '.gemini', 'antigravity', 'brain'),
    ];
    this.bootId = options.bootId;
    this.onTurnFinished = options.onTurnFinished;
    this.onRunningStateChanged = options.onRunningStateChanged;
    this.isSocketAuthorized = options.isSocketAuthorized;

    this.acp.on('notification', (evt: { method: string; params: Record<string, unknown> }) => {
      if (evt.method === 'session/update') {
        this.handleSessionUpdate(evt.params);
      }
    });

    this.acp.on('serverRequest', (evt: AcpServerRequestEvent) => {
      this.handleServerRequest(evt);
    });

    this.acp.on(
      'status',
      (status: {
        connected: boolean;
        version: string;
        capabilities?: AcpSessionCapabilities;
        error?: string;
      }) => {
        const capabilities =
          status.capabilities ??
          (status.connected && typeof this.acp.getSessionCapabilities === 'function'
            ? this.acp.getSessionCapabilities()
            : undefined);
        this.broadcastGlobal({
          type: 'acp_status',
          connected: status.connected,
          version: status.version,
          ...(capabilities ? { capabilities } : {}),
          error: status.error,
        });
        if (!status.connected) {
          this.clearAllLoadedInAcp();
          for (const s of this.sessions.values()) {
          for (const [reqId] of s.pendingPermissions) {
            s.pendingPermissions.delete(reqId);
            this.broadcastGlobal({ type: 'permission_resolved', sessionId: s.sessionId, requestId: reqId });
          }
          for (const [reqId] of s.pendingElicitations) {
            s.pendingElicitations.delete(reqId);
            this.broadcastGlobal({ type: 'elicitation_resolved', sessionId: s.sessionId, requestId: reqId });
          }
          syncWaitTimer(s);
          s.turnEpoch = (s.turnEpoch ?? 0) + 1;
          s.activePromptTokens?.clear();
          s.activePromptCount = 0;
          if (s.isRunning) {
            const disconnectedAt = new Date().toISOString();
            s.lastError = status.error || 'ACP process disconnected';
            this.finalizeActiveTurn(s, 'failed');
            s.isRunning = false;
            s.turnStartedAt = null;
            s.stateVersion += 1;
            this.recordSessionStateVersion(s.sessionId, s.stateVersion);
            this.broadcastSession(s, {
              type: 'session_delta',
              sessionId: s.sessionId,
              patch: {
                kind: 'running_state',
                isRunning: false,
                lastError: s.lastError,
                stateVersion: s.stateVersion,
                turnStartedAt: null,
                activeTurnStartMessageId: null,
                serverNow: disconnectedAt,
              },
            });
            this.broadcastSessionRunState(s, false, 'failed', disconnectedAt);
          }
        }
      }
    });
  }

  registerSocket(ws: WebSocket): void {
    this.allSockets.add(ws);
    ws.on('close', () => {
      this.allSockets.delete(ws);
      this.socketDesiredSubs.delete(ws);
      this.socketSubSeq.delete(ws);
      for (const s of this.sessions.values()) {
        s.subscribers.delete(ws);
      }
    });
  }

  private bumpSocketSubSeq(ws: WebSocket, sessionId: string): number {
    let seqMap = this.socketSubSeq.get(ws);
    if (!seqMap) {
      seqMap = new Map<string, number>();
      this.socketSubSeq.set(ws, seqMap);
    }
    const next = (seqMap.get(sessionId) ?? 0) + 1;
    seqMap.set(sessionId, next);
    return next;
  }

  private isSocketSubDesired(ws: WebSocket, sessionId: string, expectedSeq?: number): boolean {
    if (ws.readyState !== ws.OPEN) return false;
    const desired = this.socketDesiredSubs.get(ws);
    if (!desired || !desired.has(sessionId)) return false;
    if (expectedSeq !== undefined) {
      const currentSeq = this.socketSubSeq.get(ws)?.get(sessionId);
      if (currentSeq !== expectedSeq) return false;
    }
    return true;
  }

  private detachRevokedSessionSubscribers(state: ManagedSessionState): void {
    if (state.subscribers.size === 0) return;
    for (const ws of state.subscribers) {
      this.socketDesiredSubs.get(ws)?.delete(state.sessionId);
      this.bumpSocketSubSeq(ws, state.sessionId);
      this.sendWs(ws, {
        type: 'error',
        sessionId: state.sessionId,
        message: `Workspace is no longer in trustedWorkspaces allowlist: ${toNativePath(state.cwd)}`,
      });
    }
    state.subscribers.clear();
  }

  private cancelSessionPendingInteractions(state: ManagedSessionState): void {
    for (const [reqId, entry] of state.pendingPermissions.entries()) {
      state.pendingPermissions.delete(reqId);
      try {
        entry.respond({ outcome: { outcome: 'cancelled' } });
      } finally {
        this.broadcastGlobal({ type: 'permission_resolved', sessionId: state.sessionId, requestId: reqId });
      }
    }
    for (const [reqId, entry] of state.pendingElicitations.entries()) {
      state.pendingElicitations.delete(reqId);
      try {
        entry.respond({ action: 'cancel' });
      } finally {
        this.broadcastGlobal({ type: 'elicitation_resolved', sessionId: state.sessionId, requestId: reqId });
      }
    }
    syncWaitTimer(state);
  }

  private clearTextIdleTimer(sessionId: string): void {
    const existing = this.textFinalizeTimers.get(sessionId);
    if (existing) {
      clearTimeout(existing.timer);
      this.textFinalizeTimers.delete(sessionId);
    }
  }

  private scheduleTextIdleFinalize(state: ManagedSessionState): void {
    if (this.textIdleFinalizeMs <= 0) {
      this.clearTextIdleTimer(state.sessionId);
      return;
    }
    const open = state.activeTurn?.lastOpenTextBlock;
    if (!open || open.provisionalFinalized) {
      this.clearTextIdleTimer(state.sessionId);
      return;
    }
    const targetMsgId = open.messageId;
    const targetBlockId = open.blockId;
    const targetLastChunkAtMs = open.lastChunkAtMs;
    const timerKey = `${targetMsgId}:${targetBlockId}:${targetLastChunkAtMs}`;
    // Preserve existing deadline when non-text session updates (e.g. usage_update, parallel tool_call_update) arrive (R24-02)
    if (this.textFinalizeTimers.get(state.sessionId)?.key === timerKey) {
      return;
    }
    this.clearTextIdleTimer(state.sessionId);
    const delayMs = Math.max(0, targetLastChunkAtMs + this.textIdleFinalizeMs - Date.now());
    const timer = setTimeout(() => {
      if (this.textFinalizeTimers.get(state.sessionId)?.timer === timer) {
        this.textFinalizeTimers.delete(state.sessionId);
      }
      if (this.sessions.get(state.sessionId) !== state || !state.isRunning) return;
      const currentOpen = state.activeTurn?.lastOpenTextBlock;
      if (
        !currentOpen ||
        currentOpen.provisionalFinalized ||
        currentOpen.messageId !== targetMsgId ||
        currentOpen.blockId !== targetBlockId ||
        currentOpen.lastChunkAtMs !== targetLastChunkAtMs
      ) {
        return;
      }
      if (!this.isCwdCurrentlyTrusted(state.cwd)) {
        this.revokeUntrustedSession(state);
        return;
      }
      const patches: SessionDeltaPatch[] = [];
      finalizeOpenTextBlock(state, patches, true);
      for (const patch of patches) {
        this.broadcastSession(state, {
          type: 'session_delta',
          sessionId: state.sessionId,
          patch,
        });
      }
    }, delayMs);
    timer.unref?.();
    this.textFinalizeTimers.set(state.sessionId, { timer, key: timerKey });
  }

  private revokeUntrustedSession(state: ManagedSessionState): void {
    const wasRunning = state.isRunning;
    this.clearTextIdleTimer(state.sessionId);
    this.recentTurnFinishes.delete(state.sessionId);
    this.recentSessionReads.delete(state.sessionId);
    this.detachRevokedSessionSubscribers(state);
    this.cancelSessionPendingInteractions(state);
    this.attachments?.revokeBySession(state.sessionId);
    if (wasRunning) {
      this.onRunningStateChanged?.();
    }
  }

  private assertSessionTrusted(state: ManagedSessionState) {
    try {
      return this.workspaces.assertTrusted(state.cwd);
    } catch (err) {
      this.revokeUntrustedSession(state);
      throw err;
    }
  }

  private isCwdCurrentlyTrusted(cwd: string): boolean {
    try {
      this.workspaces.assertTrusted(cwd);
      return true;
    } catch {
      return false;
    }
  }

  private supportsAcpAdditionalDirectories(): boolean {
    if (typeof this.acp.getSessionCapabilities !== 'function') return true;
    return this.acp.getSessionCapabilities().additionalDirectories;
  }

  private supportsAcpResume(): boolean {
    if (typeof this.acp.getSessionCapabilities !== 'function') return true;
    return this.acp.getSessionCapabilities().resume;
  }

  private getEffectiveAdditionalDirs(
    state: Pick<ManagedSessionState, 'cwd' | 'additionalDirectories'>
  ): string[] {
    if (typeof this.workspaces.filterTrustedAdditionalDirs !== 'function') {
      return [...(state.additionalDirectories || [])];
    }
    return this.workspaces.filterTrustedAdditionalDirs(state.cwd, state.additionalDirectories);
  }

  private getStoredTrustedAdditionalDirs(sessionId: string, cwd: string): string[] {
    const stored = this.sessionDirs?.get(sessionId) ?? [];
    if (stored.length === 0) return [];
    if (typeof this.workspaces.filterTrustedAdditionalDirs !== 'function') {
      return stored;
    }
    return this.workspaces.filterTrustedAdditionalDirs(cwd, stored);
  }

  private areSameDirLists(a: readonly string[], b: readonly string[]): boolean {
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i += 1) {
      if (normalizeWorkspacePath(a[i]) !== normalizeWorkspacePath(b[i])) return false;
    }
    return true;
  }

  private markSessionUnloadedInAcp(sessionId: string): boolean {
    const state = this.sessions.get(sessionId);
    if (state) {
      state.acpConfirmedAdditionalDirectories = null;
      state.acpConfirmedModeId = null;
    }
    return this.loadedInCurrentAcp.delete(sessionId);
  }

  private clearAllLoadedInAcp(): void {
    this.loadedInCurrentAcp.clear();
    this.acpCloseFailedSessions.clear();
    for (const s of this.sessions.values()) {
      s.acpConfirmedAdditionalDirectories = null;
      s.acpConfirmedModeId = null;
    }
  }

  private bumpAdditionalDirsVersion(state: ManagedSessionState): number {
    const prev = Math.max(
      state.additionalDirectoriesVersion ?? 0,
      this.lastSessionDirsVersion.get(state.sessionId) ?? 0
    );
    const next = prev + 1;
    state.additionalDirectoriesVersion = next;
    this.lastSessionDirsVersion.set(state.sessionId, next);
    return next;
  }

  private runSessionControlSerialized<T>(sessionId: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.sessionControlChains.get(sessionId);
    const task = (async (): Promise<T> => {
      if (prev) {
        await prev.catch(() => {});
      }
      return await fn();
    })();
    const settled = task.then(
      () => undefined,
      () => undefined
    );
    this.sessionControlChains.set(sessionId, settled);
    void settled.finally(() => {
      if (this.sessionControlChains.get(sessionId) === settled) {
        this.sessionControlChains.delete(sessionId);
      }
    });
    return task;
  }

  private async reconcileAcpMetaAfterResume(
    state: ManagedSessionState,
    resp: { modes?: AcpModesState; configOptions?: unknown[] } | undefined,
    prevModel: string | undefined,
    prevThought: string | undefined,
    prevModeId: string | undefined,
    assertStillAlive: () => void
  ): Promise<{ modesChanged: boolean; configChanged: boolean }> {
    const beforeModeId = state.modes?.currentModeId;
    const beforeConfigSig = state.configOptions.map((o) => `${o.id}=${o.currentValue}`).join('|');

    if (resp?.modes) {
      state.modes = { ...resp.modes, availableModes: [...resp.modes.availableModes] };
      state.acpConfirmedModeId = resp.modes.currentModeId;
    }
    if (Array.isArray(resp?.configOptions) && resp.configOptions.length > 0) {
      state.configOptions = normalizeConfigOptions(resp.configOptions);
    }

    if (prevModel || prevThought) {
      const currModel = state.configOptions.find((o) => o.id === 'model' || o.category === 'model')?.currentValue;
      const currThought = state.configOptions.find(
        (o) => o.id === 'thought_level' || o.category === 'thought_level'
      )?.currentValue;
      if ((prevModel && currModel !== prevModel) || (prevThought && currThought !== prevThought)) {
        await this.applyPreferredConfigOptions(
          state,
          { model: prevModel, thoughtLevel: prevThought },
          true
        );
        assertStillAlive();
      }
    }

    if (
      prevModeId &&
      state.modes &&
      (state.modes.currentModeId !== prevModeId ||
        (state.acpConfirmedModeId !== prevModeId && state.modes.availableModes.length > 1)) &&
      state.modes.availableModes.some((m) => m.id === prevModeId)
    ) {
      try {
        await this.acp.request('session/set_mode', { sessionId: state.sessionId, modeId: prevModeId });
        assertStillAlive();
        state.modes = { ...state.modes, currentModeId: prevModeId };
        state.acpConfirmedModeId = prevModeId;
      } catch (err) {
        if (err instanceof SessionOperationError) throw err;
        assertStillAlive();
        // Keep ACP's authoritative returned mode (or unconfirmed null) so strict callers fail closed
      }
    }

    const afterModeId = state.modes?.currentModeId;
    const afterConfigSig = state.configOptions.map((o) => `${o.id}=${o.currentValue}`).join('|');
    return {
      modesChanged: Boolean(resp?.modes && afterModeId !== beforeModeId),
      configChanged: afterConfigSig !== beforeConfigSig,
    };
  }

  private async syncLiveAdditionalDirsBeforePrompt(
    state: ManagedSessionState,
    assertStillAlive?: () => void
  ): Promise<void> {
    const supportsDirs = this.supportsAcpAdditionalDirectories();
    const prev = state.additionalDirectories || [];
    const desiredLive = supportsDirs ? this.getEffectiveAdditionalDirs(state) : [];

    if (!this.areSameDirLists(prev, desiredLive)) {
      state.additionalDirectories = desiredLive;
      const dirsVer = this.bumpAdditionalDirsVersion(state);
      // Preserve stored user preferences when connected to a legacy ACP lacking additionalDirectories support
      if (supportsDirs) {
        this.sessionDirs?.set(state.sessionId, desiredLive);
      }
      this.broadcastSession(state, {
        type: 'session_delta',
        sessionId: state.sessionId,
        patch: {
          kind: 'metadata_update',
          additionalDirectories: desiredLive,
          additionalDirectoriesVersion: dirsVer,
        },
      });
    }

    if (!this.loadedInCurrentAcp.has(state.sessionId)) {
      return;
    }

    const confirmed = state.acpConfirmedAdditionalDirectories;
    if (
      confirmed !== undefined &&
      confirmed !== null &&
      this.areSameDirLists(confirmed, desiredLive)
    ) {
      return;
    }

    // ACP still holds a stale/revoked directory set. Never allow a steering prompt to enter a turn
    // with revoked directories; keep `acpConfirmedAdditionalDirectories` untouched until idle sync succeeds.
    if (state.isRunning || (state.activePromptTokens?.size ?? state.activePromptCount) > 0) {
      throw new SessionOperationError(
        '当前会话已挂载的附加目录已从受信任工作空间移除，无法在运行中向旧目录集合继续发送消息；请等待本轮结束或先中止后再试',
        409
      );
    }

    if (supportsDirs && this.supportsAcpResume()) {
      const prevModel = state.configOptions.find((o) => o.id === 'model' || o.category === 'model')?.currentValue;
      const prevThought = state.configOptions.find(
        (o) => o.id === 'thought_level' || o.category === 'thought_level'
      )?.currentValue;
      const prevModeId = state.modes?.currentModeId;
      try {
        const resumeResp = await this.acp.request<{
          modes?: AcpModesState;
          configOptions?: unknown[];
        }>(
          'session/resume',
          {
            sessionId: state.sessionId,
            cwd: state.cwd,
            additionalDirectories: desiredLive,
            mcpServers: [],
          },
          60_000
        );
        assertStillAlive?.();
        state.acpConfirmedAdditionalDirectories = [...desiredLive];
        const metaDelta = await this.reconcileAcpMetaAfterResume(
          state,
          resumeResp,
          prevModel,
          prevThought,
          prevModeId,
          () => assertStillAlive?.()
        );
        if (metaDelta.modesChanged || metaDelta.configChanged) {
          this.broadcastSession(state, {
            type: 'session_delta',
            sessionId: state.sessionId,
            patch: {
              kind: 'metadata_update',
              ...(metaDelta.modesChanged && state.modes ? { modes: state.modes } : {}),
              ...(metaDelta.configChanged ? { configOptions: state.configOptions } : {}),
            },
          });
        }
        return;
      } catch (err) {
        if (err instanceof SessionOperationError) throw err;
        const msg = err instanceof Error ? err.message : String(err);
        // Only fall back to close + full reload when ACP explicitly lacks `session/resume`;
        // transient/sync failures stay fail-closed so the next retry re-attempts tightening.
        if (!/\(-32601\)|method not found/i.test(msg)) {
          throw err;
        }
      }
    }

    await this.closeAcpSessionTracked(state.sessionId, 5_000);
    this.markSessionUnloadedInAcp(state.sessionId);
  }

  async listSessions(workspaceFilter?: string, includeUntrusted = false): Promise<SessionSummary[]> {
    const trustedList = this.workspaces.listTrusted();
    const trustedMap = new Map(trustedList.map((w) => [w.normalizedPath, w]));
    const filterNorm = workspaceFilter ? normalizeWorkspacePath(workspaceFilter) : null;

    if (!this.inFlightRawList) {
      const startTitleEpoch = this.liveTitleEpoch;
      const promise = this.acp
        .request<{
          sessions?: Array<{ sessionId?: string; cwd?: string; title?: string; updatedAt?: string }>;
        }>('session/list', {})
        .then((r) => r?.sessions || [])
        .finally(() => {
          if (this.inFlightRawList?.promise === promise) {
            this.inFlightRawList = null;
          }
        });
      this.inFlightRawList = { promise, startTitleEpoch };
    }
    const listStartTitleEpoch = this.inFlightRawList.startTitleEpoch;
    const rawSessions = await this.inFlightRawList.promise;

    const results: SessionSummary[] = [];
    for (const item of rawSessions) {
      const sessionId = item.sessionId;
      if (!sessionId) continue;
      if (this.deletedSessionIds.has(sessionId) || this.deletingSessionIds.has(sessionId)) continue;
      const rawCwd = item.cwd || '';
      const nativeCwd = rawCwd ? toNativePath(rawCwd) : '';
      const normCwd = nativeCwd ? normalizeWorkspacePath(nativeCwd) : '';
      if (nativeCwd) {
        this.knownSessionCwds.set(sessionId, nativeCwd);
      }
      const ws = normCwd ? trustedMap.get(normCwd) : undefined;
      const isTrustedWorkspace = Boolean(ws);

      const active = this.sessions.get(sessionId);
      if (active && !isTrustedWorkspace) {
        this.revokeUntrustedSession(active);
      }

      if (!includeUntrusted && !isTrustedWorkspace) continue;
      if (filterNorm && normCwd !== filterNorm) continue;

      const acpTitle = typeof item.title === 'string' ? item.title.trim() : '';
      const latestLiveTitleEpoch = this.knownTitleLiveEpochs.get(sessionId) ?? 0;
      const listTitleStale = latestLiveTitleEpoch > listStartTitleEpoch;
      if (acpTitle && !listTitleStale) {
        this.knownTitles.set(sessionId, acpTitle);
      }
      const meta = this.sessionMeta?.get(sessionId) ?? null;
      const customTitle = meta?.title || undefined;
      const originalTitle =
        (listTitleStale ? this.knownTitles.get(sessionId)?.trim() : acpTitle || this.knownTitles.get(sessionId)?.trim()) ||
        undefined;
      const fallbackTitle = this.forkFallbackTitles.get(sessionId)?.trim() || undefined;
      const resolvedTitle = customTitle || originalTitle || fallbackTitle || active?.title || 'Untitled session';
      let metaVersion = this.sessionMetaVersions.get(sessionId) ?? 0;
      if (active && active.title !== resolvedTitle) {
        active.title = resolvedTitle;
        if (!customTitle) {
          metaVersion = ++this.metaVersionSeq;
          this.sessionMetaVersions.set(sessionId, metaVersion);
        }
        this.broadcastSession(active, {
          type: 'session_delta',
          sessionId,
          patch: { kind: 'metadata_update', title: resolvedTitle, metaVersion },
        });
      }
      results.push({
        sessionId,
        cwd: ws?.path || nativeCwd,
        normalizedCwd: normCwd,
        workspaceName: ws?.name || (nativeCwd ? path.basename(nativeCwd) : 'Unknown'),
        title: resolvedTitle,
        ...(customTitle ? { customTitle } : {}),
        ...(originalTitle ? { originalTitle } : {}),
        ...(meta?.pinned ? { pinned: true } : {}),
        ...(meta?.archived ? { archived: true } : {}),
        metaVersion,
        updatedAt: item.updatedAt || '',
        isTrustedWorkspace,
        isRunning: active?.isRunning || false,
        pendingPermissionCount: active?.pendingPermissions.size || 0,
        pendingElicitationCount: active?.pendingElicitations.size || 0,
      });
    }

    return results;
  }

  private assertNotDeletingOrDeleted(sessionId: string): void {
    if (this.deletingSessionIds.has(sessionId)) {
      throw new SessionOperationError('该会话正在删除中，请稍候', 409);
    }
    if (this.deletedSessionIds.has(sessionId)) {
      throw new SessionOperationError(`Session not found: ${sessionId}`, 404);
    }
  }

  private recordDeletedTombstone(sessionId: string): void {
    this.deletedSessionIds.delete(sessionId);
    this.deletedSessionIds.add(sessionId);
    if (this.deletedSessionIds.size > 500) {
      const oldest = this.deletedSessionIds.values().next().value;
      if (oldest !== undefined) {
        this.deletedSessionIds.delete(oldest);
      }
    }
  }

  private async resolveSessionCwdAuthoritative(sessionId: string): Promise<string | null> {
    if (this.deletedSessionIds.has(sessionId)) return null;
    const cachedState = this.sessions.get(sessionId);
    if (cachedState?.cwd) return cachedState.cwd;
    const knownCwd = this.knownSessionCwds.get(sessionId);
    if (knownCwd) return knownCwd;
    await this.listSessions(undefined, true);
    return this.sessions.get(sessionId)?.cwd ?? this.knownSessionCwds.get(sessionId) ?? null;
  }

  async updateSessionMeta(
    sessionId: string,
    patch: SessionMetaPatch,
    opts?: { assertNotMaintenance?: () => void }
  ): Promise<SessionMetaUpdateResponse> {
    const cleanId = typeof sessionId === 'string' ? sessionId.trim() : '';
    if (!cleanId || cleanId.length > 128 || /[\s\0/\\]/.test(cleanId)) {
      throw new SessionOperationError('无效的会话 ID', 400);
    }
    if (!this.sessionMeta) {
      throw new SessionOperationError('当前服务端未启用会话元数据存储', 501);
    }
    this.assertNotDeletingOrDeleted(cleanId);

    this.activeSessionMutationCount += 1;
    try {
      opts?.assertNotMaintenance?.();
      return await this.runSessionControlSerialized(cleanId, async () => {
        opts?.assertNotMaintenance?.();
        this.assertNotDeletingOrDeleted(cleanId);
        const cwd = await this.resolveSessionCwdAuthoritative(cleanId);
        if (!cwd) {
          throw new SessionOperationError(`Session not found: ${cleanId}`, 404);
        }
        this.workspaces.assertTrusted(cwd);
        opts?.assertNotMaintenance?.();

        const saved = this.sessionMeta!.patch(cleanId, patch);
        const metaVersion = ++this.metaVersionSeq;
        this.sessionMetaVersions.set(cleanId, metaVersion);
        const originalTitle = this.knownTitles.get(cleanId)?.trim() || undefined;
        const fallbackTitle = this.forkFallbackTitles.get(cleanId)?.trim() || undefined;
        const effectiveTitle = saved.title || originalTitle || fallbackTitle || 'Untitled session';
        const active = this.sessions.get(cleanId);
        if (active && active.title !== effectiveTitle) {
          active.title = effectiveTitle;
          this.broadcastSession(active, {
            type: 'session_delta',
            sessionId: cleanId,
            patch: { kind: 'metadata_update', title: effectiveTitle, metaVersion },
          });
        }

        const payload: SessionMetaUpdateResponse = {
          ok: true,
          sessionId: cleanId,
          title: effectiveTitle,
          customTitle: saved.title ?? null,
          ...(originalTitle ? { originalTitle } : {}),
          pinned: saved.pinned,
          archived: saved.archived,
          metaVersion,
          ...(this.bootId ? { bootId: this.bootId } : {}),
        };
        this.broadcastGlobal({
          type: 'session_meta_updated',
          sessionId: cleanId,
          title: effectiveTitle,
          customTitle: saved.title ?? null,
          ...(originalTitle ? { originalTitle } : {}),
          pinned: saved.pinned,
          archived: saved.archived,
          metaVersion,
        });
        return payload;
      });
    } finally {
      this.activeSessionMutationCount = Math.max(0, this.activeSessionMutationCount - 1);
    }
  }

  private hasConflictingSessionIdInText(text: string, expectedSessionId?: string): boolean {
    if (!expectedSessionId || typeof text !== 'string' || !text.trim()) return false;

    // 1) Short-circuit exact ID-less phrases so English auxiliaries/verbs (e.g. "Session is not loaded",
    //    "Session is not active", "Session is already closed") are never misparsed as conflicting IDs.
    const normalizedWhole = text
      .trim()
      .replace(/^error\s*:\s*/i, '')
      .replace(/[.!]+$/, '')
      .trim();
    if (
      /^(?:(?:the\s+)?resource(?:\s+(?:is|was))?\s+not\s+found|(?:the\s+)?session(?:\s+(?:id|identifier))?(?:\s+(?:is|was|has\s+been))?(?:\s+(?:currently|already|no\s+longer))?\s+(?:not\s+found|not\s+loaded|not\s+active|inactive|already\s+closed|closed|does\s+not\s+exist|doesn't\s+exist|unavailable|expired|removed|deleted|terminated|stopped|ended|gone|evicted|unloaded)|(?:unknown|missing|invalid)\s+session(?:\s+(?:id|identifier))?|no\s+such\s+session(?:\s+(?:id|identifier))?)$/i.test(
        normalizedWhole
      )
    ) {
      return false;
    }

    // Words that can appear unquoted in English prose immediately after "session" and are NOT session IDs.
    // Paired-quote tokens (e.g. `"is"`) bypass this set and are always compared strictly.
    const nonIdProseWords = new Set([
      'is',
      'was',
      'are',
      'were',
      'be',
      'been',
      'being',
      'has',
      'have',
      'had',
      'do',
      'does',
      'did',
      'can',
      'could',
      'cannot',
      "can't",
      "isn't",
      "wasn't",
      "hasn't",
      "doesn't",
      'may',
      'might',
      'must',
      'shall',
      'should',
      'will',
      'would',
      'not',
      'no',
      'never',
      'none',
      'already',
      'currently',
      'still',
      'now',
      'yet',
      'the',
      'a',
      'an',
      'this',
      'that',
      'such',
      'in',
      'on',
      'at',
      'for',
      'to',
      'of',
      'by',
      'from',
      'with',
      'into',
      'unknown',
      'missing',
      'invalid',
      'session',
      'resource',
      'id',
      'identifier',
      'provided',
      'specified',
      'requested',
      'given',
      'supplied',
      'received',
      'found',
      'loaded',
      'unloaded',
      'active',
      'inactive',
      'closed',
      'unavailable',
      'expired',
      'removed',
      'deleted',
      'terminated',
      'stopped',
      'ended',
      'gone',
      'evicted',
      'exist',
      'exists',
    ]);

    const isConflictingCandidate = (raw: string, quoted: boolean): boolean => {
      if (quoted) {
        return raw !== expectedSessionId;
      }
      if (!raw) return false;
      if (raw === expectedSessionId) return false;
      // Unquoted prose token may carry a trailing sentence period/colon (e.g. "Unknown session <id>.")
      const withoutTrailingPunct = raw.replace(/[.:]+$/, '');
      if (!withoutTrailingPunct) return false;
      if (withoutTrailingPunct === expectedSessionId) return false;
      if (nonIdProseWords.has(withoutTrailingPunct.toLowerCase())) return false;
      return true;
    };

    const extractQuotedOrBare = (match: RegExpExecArray): { value: string; quoted: boolean } | null => {
      if (match[1] !== undefined) return { value: match[1], quoted: true };
      if (match[2] !== undefined) return { value: match[2], quoted: true };
      if (match[3] !== undefined) return { value: match[3], quoted: true };
      if (match[4] !== undefined) return { value: match[4], quoted: false };
      return null;
    };

    // Match either a paired-quote literal (`"..."`, `'...'`, `` `...` ``) or a bare token that does
    // not start with a delimiter punctuation character (or `{`, since JSON objects are parsed by key),
    // bounded by end-of-string or an explicit delimiter (never `\b` after a closing quote).
    // Unpaired/mismatched quotes fall into the bare branch and fail closed against expectedSessionId.
    const tokenPattern =
      '(?:"([^"\\r\\n]*)"|\'([^\'\\r\\n]*)\'|`([^`\\r\\n]*)`|([^\\s,;:=(\\]\\}\\)\\{][^\\s,;\\)\\]}=]*))';
    const delimiterLookahead = '(?=$|[\\s,.;:=)\\]}])';
    const optionalLabelPrefix = '(?:(?:session(?:Id|_id|\\s+id)|session|id)(?:\\s*[:=]\\s*|\\s+))?';
    const diagnosticKeyTokenRe =
      /^(?:x-)?(?:request|trace|correlation|span|event|job|call|rpc|op|operation|debug)(?:[-_]?id)?[:=]?$/i;

    // Decouple explicit session-ID extraction from trailing status wording ("not loaded",
    // "not active", "already closed", etc.) so any phrasing naming another session is caught,
    // without mistaking independent diagnostic fields (e.g. "Request ID: R", "Trace ID: R",
    // `{"requestId":"R"}`) for a conflicting session ID.
    const patterns: Array<{ re: RegExp; allowDiagnosticKeySkip?: boolean }> = [
      // 1) Token directly after `session` / `session id` regardless of following status phrase:
      //    e.g. `Session "B" is not active`, `Session "B" is already closed`, `Unknown session "B".`,
      //         `No such session 'B'`, `Failed to close session B`, `Session: "B"`, `Session id: B`
      {
        re: new RegExp(
          `\\bsession(?:\\s+(?:id|identifier))?(?:\\s*[:=]\\s*|\\s+)${tokenPattern}${delimiterLookahead}`,
          'gi'
        ),
      },
      // 2) Parenthesized session ID right after `session`: e.g. `Session ("B") is already closed`, `Unknown session (B)`
      {
        re: new RegExp(
          `\\bsession(?:\\s+(?:id|identifier))?\\s*\\(\\s*${optionalLabelPrefix}${tokenPattern}${delimiterLookahead}`,
          'gi'
        ),
        allowDiagnosticKeySkip: true,
      },
      // 3) Delimited suffix after a session/resource status phrase:
      //    e.g. `Session not found: "B".`, `Session is not active: "B"`, `Session is already closed (B)`,
      //         `Resource not found: session "B"`, `Session not found (sessionId: "B")`
      {
        re: new RegExp(
          `(?:(?:unknown|missing|invalid|no\\s+such)\\s+session(?:\\s+(?:id|identifier))?|session(?:\\s+(?:id|identifier))?(?:\\s+(?:(?:is|was|has\\s+been)\\s+)?(?:(?:currently|already|no\\s+longer)\\s+)?(?:not\\s+found|not\\s+loaded|not\\s+active|inactive|already\\s+closed|closed|does\\s+not\\s+exist|doesn't\\s+exist|unavailable|expired|removed|deleted|terminated|stopped|ended|gone|evicted|unloaded))?|resource\\s+not\\s+found)\\s*(?:[:=]|\\()\\s*${optionalLabelPrefix}${tokenPattern}${delimiterLookahead}`,
          'gi'
        ),
        allowDiagnosticKeySkip: true,
      },
      // 4) Explicit key-value field anywhere in text: `sessionId=<id>`, `"sessionId": "<id>"`, `session_id='<id>'`
      {
        re: new RegExp(
          `(?:["'\`])?\\b(?:sessionId|session_id|session\\s+id)\\b(?:["'\`])?\\s*[:=]\\s*${tokenPattern}${delimiterLookahead}`,
          'gi'
        ),
      },
      // 5) Session-scoped prepositional ID clauses (without scanning unrelated diagnostic fields):
      //    e.g. `Session with ID B not found`, `No session found with ID B`,
      //         `Session with ID "B" not found. Request ID: R`, `Session not found for ID "B"`
      {
        re: new RegExp(
          `\\bsession\\b[^.;\\r\\n]{0,60}?\\b(?:with|for|of|by|having|matching)\\s+(?:the\\s+)?(?:session(?:Id|_id|\\s+id)|id|identifier)(?:\\s*[:=]\\s*|\\s+)${tokenPattern}${delimiterLookahead}`,
          'gi'
        ),
      },
    ];

    for (const { re, allowDiagnosticKeySkip } of patterns) {
      let m: RegExpExecArray | null;
      while ((m = re.exec(text)) !== null) {
        const extracted = extractQuotedOrBare(m);
        if (!extracted) continue;
        if (allowDiagnosticKeySkip && !extracted.quoted) {
          const after = text.slice(m.index + m[0].length);
          if (
            diagnosticKeyTokenRe.test(extracted.value) &&
            (/[:=]$/.test(extracted.value) || /^\s*(?:(?:id|identifier)\s*)?[:=]/i.test(after))
          ) {
            continue;
          }
        }
        if (isConflictingCandidate(extracted.value, extracted.quoted)) {
          return true;
        }
      }
    }

    return false;
  }

  private hasConflictingRpcErrorData(data: unknown, expectedSessionId?: string): boolean {
    if (data === undefined || data === null) return false;
    const nonSessionTextRe = /\b(?:workspace|file|directory|path|uri|method|tool|model|config|checkpoint|attachment)\b|file:\/\//i;
    if (typeof data === 'string') {
      const trimmed = data.trim();
      if (!trimmed) return false;
      if (nonSessionTextRe.test(trimmed)) return true;
      if (this.hasConflictingSessionIdInText(trimmed, expectedSessionId)) return true;
      if (expectedSessionId && /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(trimmed) && trimmed !== expectedSessionId) {
        return true;
      }
      return false;
    }
    if (typeof data !== 'object') return false;
    const obj = data as Record<string, unknown>;
    const nonSessionKeys = new Set([
      'uri',
      'url',
      'path',
      'file',
      'filepath',
      'filename',
      'dir',
      'directory',
      'workspace',
      'workspacepath',
      'cwd',
      'method',
      'tool',
      'toolcallid',
      'model',
      'configid',
      'checkpoint',
      'attachment',
      'attachmentid',
      'mcp',
      'plugin',
    ]);
    for (const [k, v] of Object.entries(obj)) {
      const lowerKey = k.toLowerCase();
      if (lowerKey === 'sessionid' || lowerKey === 'session_id') {
        if (typeof v !== 'string' || !v.trim()) return true;
        if (expectedSessionId && v !== expectedSessionId) return true;
        continue;
      }
      if (nonSessionKeys.has(lowerKey) && v !== undefined && v !== null) {
        return true;
      }
      if ((lowerKey === 'resource' || lowerKey === 'resourcetype' || lowerKey === 'kind' || lowerKey === 'type') && typeof v === 'string') {
        const trimmedVal = v.trim();
        if (trimmedVal && !/session/i.test(trimmedVal)) {
          return true;
        }
      }
      if ((lowerKey === 'message' || lowerKey === 'detail' || lowerKey === 'reason') && typeof v === 'string') {
        if (nonSessionTextRe.test(v) || this.hasConflictingSessionIdInText(v, expectedSessionId)) {
          return true;
        }
      }
    }
    return false;
  }

  /**
   * Returns true ONLY when an ACP `session/close` error explicitly proves the target session
   * is not loaded / does not exist on the ACP server.
   * - For structured `AcpRpcError` or `ACP session/close error (<code>): <detail>` responses:
   *   only JSON-RPC `-32002` (Resource / Session not found) is accepted, and any explicit
   *   conflict in `data` (e.g. different `sessionId`, `uri`, non-session resource) or message
   *   text (e.g. `Session not found: other-id`, `workspace`) is strictly fail-closed.
   * - For plain text-only errors without an RPC code: requires an exact whole-message
   *   session-absence phrase (never allows omitting `session` or matching prefixes like
   *   `Unknown session state`).
   */
  private isAcpSessionAlreadyGoneError(err: unknown, sessionId?: string): boolean {
    if (!err) return false;
    const errRec = typeof err === 'object' ? (err as Record<string, unknown>) : null;
    if (err instanceof AcpRpcError && err.malformed) {
      return false;
    }
    if (errRec) {
      if (errRec.malformed === true) return false;
      if (
        'code' in errRec &&
        errRec.code !== undefined &&
        (typeof errRec.code !== 'number' || !Number.isInteger(errRec.code))
      ) {
        return false;
      }
      if ('rpcMessage' in errRec && errRec.rpcMessage !== undefined && typeof errRec.rpcMessage !== 'string') {
        return false;
      }
    }

    const rawMsg = err instanceof Error ? err.message : typeof err === 'string' ? err : String(err);
    const msg = typeof rawMsg === 'string' ? rawMsg.trim() : '';
    if (!msg) return false;
    const nonSessionTextRe = /\b(?:workspace|file|directory|path|uri|method|tool|model|config|checkpoint|attachment)\b|file:\/\//i;

    const structured =
      err instanceof AcpRpcError
        ? { code: err.code, detail: err.rpcMessage, data: err.data }
        : errRec && ('code' in errRec || 'data' in errRec)
          ? {
              code: typeof errRec.code === 'number' ? errRec.code : undefined,
              detail: typeof errRec.rpcMessage === 'string' ? errRec.rpcMessage : undefined,
              data: errRec.data,
            }
          : null;

    const acpPrefixMatch = /^ACP\s+session\/close\s+error\s+\(([^)]+)\):\s*(.*)$/i.exec(msg);
    if (err instanceof AcpRpcError || acpPrefixMatch || structured?.code !== undefined) {
      const resolvedCode =
        structured?.code !== undefined
          ? String(structured.code)
          : acpPrefixMatch
            ? acpPrefixMatch[1].trim()
            : '';
      if (resolvedCode !== '-32002') {
        return false;
      }
      if (this.hasConflictingRpcErrorData(structured?.data, sessionId)) {
        return false;
      }
      const rawDetail = structured?.detail ?? acpPrefixMatch?.[2] ?? msg;
      const detail = typeof rawDetail === 'string' ? rawDetail.trim() : '';
      if (nonSessionTextRe.test(detail)) {
        return false;
      }
      if (this.hasConflictingSessionIdInText(detail, sessionId)) {
        return false;
      }
      return true;
    }

    const genericRpcCode = /\((-32\d{3})\)/.exec(msg);
    if (genericRpcCode) {
      if (genericRpcCode[1] !== '-32002') {
        return false;
      }
      if (this.hasConflictingRpcErrorData(structured?.data, sessionId)) {
        return false;
      }
      return !nonSessionTextRe.test(msg) && !this.hasConflictingSessionIdInText(msg, sessionId);
    }

    const normalized = msg.replace(/^error:\s*/i, '').replace(/\.$/, '').trim();
    if (
      /^(?:session\s+(?:(?:is|was)\s+)?(?:not\s+found|not\s+loaded|not\s+active|already\s+closed|does\s+not\s+exist)|unknown\s+session|no\s+such\s+session)$/i.test(
        normalized
      )
    ) {
      return true;
    }
    if (sessionId) {
      const escapedId = sessionId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const quotedOrBareId = `(?:"${escapedId}"|'${escapedId}'|\`${escapedId}\`|${escapedId})`;
      const withIdPrefix = new RegExp(
        `^(?:session\\s+(?:(?:is|was)\\s+)?(?:not\\s+found|not\\s+loaded|not\\s+active|already\\s+closed|does\\s+not\\s+exist)|(?:unknown|missing|no\\s+such)\\s+session)(?:\\s*[:=]\\s*|\\s+)${quotedOrBareId}$`,
        'i'
      );
      const withInlineId = new RegExp(
        `^session\\s+${quotedOrBareId}\\s+(?:(?:is|was)\\s+)?(?:not\\s+found|not\\s+loaded|not\\s+active|already\\s+closed|does\\s+not\\s+exist)$`,
        'i'
      );
      if (withIdPrefix.test(normalized) || withInlineId.test(normalized)) {
        return true;
      }
    }
    return false;
  }

  private recordAcpCloseError(sessionId: string, err: unknown): boolean {
    try {
      if (this.isAcpSessionAlreadyGoneError(err, sessionId)) {
        this.acpCloseFailedSessions.delete(sessionId);
        return true;
      }
    } catch {
      // Fail closed on unexpected/malformed error objects so close handlers never throw
    }
    this.acpCloseFailedSessions.add(sessionId);
    return false;
  }

  /**
   * Closes only the ACP-side session handle prior to permanent CLI deletion without destroying
   * WebUI in-memory state, subscribers, attachments, or prompt idempotency records.
   * Distinguishes confirmed-unloaded (`'not_loaded'` / `'closed'`) from uncertain (`'unknown'`)
   * so irreversible deletion never runs while ACP may still hold the session.
   */
  private isAcpConnected(): boolean {
    return typeof this.acp.getStatus === 'function' ? this.acp.getStatus().connected : true;
  }

  private async closeAcpForDeletion(sessionId: string): Promise<'not_loaded' | 'closed' | 'unknown'> {
    const pendingClose = this.closingPromises.get(sessionId);
    if (pendingClose) {
      await pendingClose;
    }
    const needsClose =
      this.loadedInCurrentAcp.has(sessionId) || this.acpCloseFailedSessions.has(sessionId);
    if (!needsClose) {
      return 'not_loaded';
    }
    if (!this.isAcpConnected()) {
      return 'unknown';
    }

    let closeOutcome: 'not_loaded' | 'closed' | 'unknown' = 'unknown';
    const rawClose = this.acp.request('session/close', { sessionId }, 10_000);
    const tracked = rawClose
      .then(() => {
        this.acpCloseFailedSessions.delete(sessionId);
        this.markSessionUnloadedInAcp(sessionId);
        closeOutcome = 'closed';
      })
      .catch((err) => {
        if (this.recordAcpCloseError(sessionId, err)) {
          this.markSessionUnloadedInAcp(sessionId);
          closeOutcome = 'not_loaded';
        } else {
          closeOutcome = 'unknown';
        }
      })
      .finally(() => {
        if (this.closingPromises.get(sessionId) === tracked) {
          this.closingPromises.delete(sessionId);
        }
      });
    this.closingPromises.set(sessionId, tracked);
    await tracked;
    return closeOutcome;
  }

  /**
   * Destroys all WebUI in-memory state, subscribers, attachments, idempotency entries, and
   * local stores ONLY after CLI permanent deletion has been confirmed.
   */
  private destroyDeletedSessionState(sessionId: string): void {
    this.sessionCloseSeq.set(sessionId, (this.sessionCloseSeq.get(sessionId) ?? 0) + 1);
    this.clearTextIdleTimer(sessionId);
    this.acpCloseFailedSessions.delete(sessionId);
    this.markSessionUnloadedInAcp(sessionId);

    const state = this.sessions.get(sessionId);
    if (state) {
      state.turnEpoch = (state.turnEpoch ?? 0) + 1;
      state.activePromptTokens?.clear();
      state.activePromptCount = 0;

      for (const [reqId, entry] of state.pendingPermissions.entries()) {
        state.pendingPermissions.delete(reqId);
        try {
          entry.respond({ outcome: { outcome: 'cancelled' } });
        } finally {
          this.broadcastGlobal({ type: 'permission_resolved', sessionId, requestId: reqId });
        }
      }
      for (const [reqId, entry] of state.pendingElicitations.entries()) {
        state.pendingElicitations.delete(reqId);
        try {
          entry.respond({ action: 'cancel' });
        } finally {
          this.broadcastGlobal({ type: 'elicitation_resolved', sessionId, requestId: reqId });
        }
      }

      for (const ws of Array.from(state.subscribers)) {
        this.socketDesiredSubs.get(ws)?.delete(sessionId);
        this.subscriberLimits.get(ws)?.delete(sessionId);
        this.lastReloadSnapshotSent.get(ws)?.delete(sessionId);
        this.skipReloadSnapshotSubs.get(ws)?.delete(sessionId);
        this.bumpSocketSubSeq(ws, sessionId);
      }
      state.subscribers.clear();
      this.sessions.delete(sessionId);
    }

    this.recentTurnFinishes.delete(sessionId);
    this.recentSessionReads.delete(sessionId);
    this.sessionPreferredConfig.delete(sessionId);
    this.attachments?.revokeBySession(sessionId);
    const promptPrefix = `${sessionId}:`;
    for (const key of Array.from(this.promptIdempotency.keys())) {
      if (key.startsWith(promptPrefix)) {
        this.promptIdempotency.delete(key);
      }
    }
    for (const [key, entry] of Array.from(this.createSessionIdempotency.entries())) {
      if (entry.status === 'created' && entry.sessionId === sessionId) {
        this.createSessionIdempotency.delete(key);
      }
    }
    for (const [key, entry] of Array.from(this.forkSessionIdempotency.entries())) {
      if (
        key.startsWith(promptPrefix) ||
        ((entry.status === 'forked' || entry.status === 'fork_created') && entry.sessionId === sessionId)
      ) {
        this.forkSessionIdempotency.delete(key);
      }
    }

    this.recordDeletedTombstone(sessionId);
    this.sessionMeta?.delete(sessionId);
    this.sessionDirs?.delete(sessionId);
    this.turnMetrics?.deleteSession(sessionId);
    this.knownTitles.delete(sessionId);
    this.knownTitleLiveEpochs.delete(sessionId);
    this.forkFallbackTitles.delete(sessionId);
    this.knownSessionCwds.delete(sessionId);
    this.lastSessionStateVersion.delete(sessionId);
    this.lastSessionDirsVersion.delete(sessionId);
    this.sessionMetaVersions.delete(sessionId);
  }

  private isAmbiguousDeleteError(err: unknown): boolean {
    if (err && typeof err === 'object') {
      const e = err as { statusCode?: unknown; code?: unknown; killed?: unknown; cause?: unknown };
      if (e.statusCode === 504) return true;
      if (e.killed === true) return true;
      if (e.code === 'ETIMEDOUT' || e.code === 'ABORT_ERR') return true;
      if (e.cause && e.cause !== err && this.isAmbiguousDeleteError(e.cause)) return true;
    }
    const msg = err instanceof Error ? err.message : String(err ?? '');
    return /timeout|timed out|etimedout|aborted|sigterm|sigkill|killed|超时/i.test(msg);
  }

  /**
   * Queries ACP `session/list` across ALL pages (`nextCursor`) to prove `sessionId` is absent
   * after an ambiguous/timed-out CLI deletion. Strictly fail-closed on malformed pages,
   * repeated cursors, page-cap exhaustion, or transport/query errors.
   */
  private async verifySessionAbsentInAcpList(sessionId: string): Promise<boolean> {
    if (!this.isAcpConnected()) return false;
    const MAX_PAGES = 50;
    const seenCursors = new Set<string>();
    let cursor: string | undefined;

    for (let page = 0; page < MAX_PAGES; page += 1) {
      if (!this.isAcpConnected()) return false;
      const params = cursor !== undefined ? { cursor } : {};
      const resp = await this.acp
        .request<{ sessions?: unknown; nextCursor?: unknown }>('session/list', params, 15_000)
        .catch(() => null);
      if (!resp || !Array.isArray(resp.sessions)) {
        return false;
      }
      for (const item of resp.sessions) {
        if (!item || typeof item !== 'object') {
          return false;
        }
        const sid = (item as { sessionId?: unknown }).sessionId;
        if (
          typeof sid !== 'string' ||
          sid.length === 0 ||
          sid.length > 128 ||
          sid.trim() !== sid ||
          /[\s\0/\\]/.test(sid)
        ) {
          return false;
        }
        if (sid === sessionId) {
          return false;
        }
      }
      const rawNext = resp.nextCursor;
      // Per ACP v1 ListSessionsResponse, only absence (undefined) or null signals end of list.
      // Any explicit string (including "") is forwarded verbatim as an opaque cursor; whitespace-only
      // non-empty strings (e.g. "   ") and repeated cursors fail closed.
      if (rawNext === undefined || rawNext === null) {
        return true;
      }
      if (typeof rawNext !== 'string' || (rawNext.length > 0 && rawNext.trim().length === 0)) {
        return false;
      }
      if (seenCursors.has(rawNext)) {
        return false;
      }
      seenCursors.add(rawNext);
      cursor = rawNext;
    }

    return false;
  }

  async deleteSessionPermanently(
    sessionId: string,
    confirmSessionId: unknown,
    opts?: { assertNotMaintenance?: () => void }
  ): Promise<DeleteSessionResponse> {
    if (!isValidConversationId(sessionId)) {
      throw new SessionOperationError('无效的会话 ID 格式', 400);
    }
    if (typeof confirmSessionId !== 'string' || confirmSessionId !== sessionId) {
      throw new SessionOperationError('确认输入的会话 ID 与目标会话不一致，已阻止删除', 400);
    }
    if (!this.deleteConversationFn) {
      throw new SessionOperationError('当前服务端未启用会话删除能力', 501);
    }
    this.assertNotDeletingOrDeleted(sessionId);

    this.activeSessionMutationCount += 1;
    try {
      opts?.assertNotMaintenance?.();
      return await this.runSessionControlSerialized(sessionId, async () => {
        opts?.assertNotMaintenance?.();
        this.assertNotDeletingOrDeleted(sessionId);

        const assertIdleForDeletion = () => {
          if (this.loadingPromises.has(sessionId) || this.rehydratePromises.has(sessionId)) {
            throw new SessionOperationError('会话正在加载或恢复中，请稍候完成后再删除', 409);
          }
          const st = this.sessions.get(sessionId);
          if (
            st &&
            (st.isRunning ||
              (st.activePromptTokens?.size ?? st.activePromptCount) > 0 ||
              st.pendingPermissions.size > 0 ||
              st.pendingElicitations.size > 0)
          ) {
            throw new SessionOperationError('会话正在运行或存在待审批请求，请先停止后再删除', 409);
          }
        };

        assertIdleForDeletion();

        const cwd = await this.resolveSessionCwdAuthoritative(sessionId);
        if (!cwd) {
          throw new SessionOperationError(`Session not found: ${sessionId}`, 404);
        }
        this.workspaces.assertTrusted(cwd);
        opts?.assertNotMaintenance?.();
        assertIdleForDeletion();

        this.deletingSessionIds.add(sessionId);
        try {
          const closeOutcome = await this.closeAcpForDeletion(sessionId);
          if (closeOutcome === 'unknown') {
            throw new SessionOperationError(
              '无法确认 ACP 已关闭该会话（关闭超时或连接异常），已中止永久删除以保护数据',
              503
            );
          }

          // Re-verify live workspace trust, maintenance state, and idle invariants AFTER awaiting ACP close
          // and immediately before invoking the irreversible CLI clean command (P1-01).
          opts?.assertNotMaintenance?.();
          this.workspaces.assertTrusted(cwd);
          assertIdleForDeletion();

          let confirmedDeleted = false;
          try {
            await this.deleteConversationFn!(sessionId);
            confirmedDeleted = true;
          } catch (deleteErr) {
            if (this.isAmbiguousDeleteError(deleteErr)) {
              const verifiedAbsent = await this.verifySessionAbsentInAcpList(sessionId);
              if (verifiedAbsent) {
                confirmedDeleted = true;
              }
            }
            if (!confirmedDeleted) {
              throw deleteErr;
            }
          }

          this.destroyDeletedSessionState(sessionId);

          this.broadcastGlobal({
            type: 'session_deleted',
            sessionId,
          });
          return {
            ok: true,
            deleted: true,
            sessionId,
            ...(this.bootId ? { bootId: this.bootId } : {}),
          };
        } finally {
          this.deletingSessionIds.delete(sessionId);
        }
      });
    } finally {
      this.activeSessionMutationCount = Math.max(0, this.activeSessionMutationCount - 1);
    }
  }

  /**
   * Re-reads live in-memory running, approval, deletion, trust, and metadata state after slow
   * sibling operations (such as CLI disk-size enrichment) finish so `/api/sessions` never
   * returns stale flags, outdated titles/pins/archives, or resurrected deleted sessions.
   */
  refreshLiveSessionListFlags(list: SessionSummary[]): SessionSummary[] {
    const trustedNorms = new Set(this.workspaces.listTrusted().map((w) => w.normalizedPath));
    const results: SessionSummary[] = [];
    for (const s of list) {
      if (this.deletedSessionIds.has(s.sessionId) || this.deletingSessionIds.has(s.sessionId)) {
        continue;
      }
      if (s.normalizedCwd && !trustedNorms.has(s.normalizedCwd)) {
        continue;
      }
      const active = this.sessions.get(s.sessionId);
      const isRunning = active?.isRunning || false;
      const pendingPermissionCount = active?.pendingPermissions.size || 0;
      const pendingElicitationCount = active?.pendingElicitations.size || 0;
      const meta = this.sessionMeta?.get(s.sessionId) ?? null;
      const customTitle = meta?.title || undefined;
      const originalTitle = this.knownTitles.get(s.sessionId)?.trim() || s.originalTitle || undefined;
      const fallbackTitle = this.forkFallbackTitles.get(s.sessionId)?.trim() || undefined;
      const resolvedTitle = customTitle || originalTitle || fallbackTitle || active?.title || s.title || 'Untitled session';
      const pinned = meta?.pinned ? true : undefined;
      const archived = meta?.archived ? true : undefined;
      const metaVersion = this.sessionMetaVersions.get(s.sessionId) ?? s.metaVersion ?? 0;

      const next: SessionSummary = {
        ...s,
        title: resolvedTitle,
        metaVersion,
        isRunning,
        pendingPermissionCount,
        pendingElicitationCount,
      };
      if (customTitle) next.customTitle = customTitle;
      else delete next.customTitle;
      if (originalTitle) next.originalTitle = originalTitle;
      else delete next.originalTitle;
      if (pinned) next.pinned = true;
      else delete next.pinned;
      if (archived) next.archived = true;
      else delete next.archived;
      results.push(next);
    }
    return results;
  }

  /**
   * Returns the learned ACP option catalog with default selections aligned to CLI `settings.json`
   * (never polluted by another individual session's overrides), used to initialize new draft sessions.
   */
  getLearnedDefaults(): {
    configOptions: AcpConfigOption[] | null;
    modes: AcpModesState | null;
  } {
    const settings = this.agySettingsPath ? readAgySettingsFile(this.agySettingsPath) : {};

    let configOptions: AcpConfigOption[] | null = null;
    if (this.lastKnownConfigOptions && this.lastKnownConfigOptions.length > 0) {
      const modelOpt = this.lastKnownConfigOptions.find((o) => o.id === 'model' || o.category === 'model');
      const settingsPrefs = extractSettingsModelPrefs(settings, modelOpt?.options);
      configOptions = this.lastKnownConfigOptions.map((opt) => {
        if ((opt.id === 'model' || opt.category === 'model') && settingsPrefs.model) {
          if (opt.options.some((c) => c.value === settingsPrefs.model)) {
            return { ...opt, currentValue: settingsPrefs.model };
          }
        }
        if ((opt.id === 'thought_level' || opt.category === 'thought_level') && settingsPrefs.thoughtLevel) {
          if (opt.options.some((c) => c.value === settingsPrefs.thoughtLevel)) {
            return { ...opt, currentValue: settingsPrefs.thoughtLevel };
          }
        }
        return { ...opt };
      });
    }

    let modes: AcpModesState | null = null;
    if (this.lastKnownModes) {
      const targetMode = mapApprovalModeToAcpModeId(settings.approvalMode) || 'default';
      const hasTarget = this.lastKnownModes.availableModes.some((m) => m.id === targetMode);
      modes = {
        ...this.lastKnownModes,
        currentModeId: hasTarget ? targetMode : this.lastKnownModes.currentModeId,
      };
    }

    return { configOptions, modes };
  }

  private recordSessionStateVersion(sessionId: string, version: number): void {
    const prev = this.lastSessionStateVersion.get(sessionId) ?? -1;
    const next = Math.max(prev, version);
    this.lastSessionStateVersion.delete(sessionId);
    this.lastSessionStateVersion.set(sessionId, next);
    if (this.lastSessionStateVersion.size > 500) {
      const oldest = this.lastSessionStateVersion.keys().next().value;
      if (oldest !== undefined) this.lastSessionStateVersion.delete(oldest);
    }
  }

  private recordSessionPref(sessionId: string, patch: PreferredSessionConfig): void {
    const existing = this.sessionPreferredConfig.get(sessionId) || {};
    const merged: PreferredSessionConfig = {
      model: patch.model !== undefined ? patch.model : existing.model,
      thoughtLevel: patch.thoughtLevel !== undefined ? patch.thoughtLevel : existing.thoughtLevel,
    };
    if (!merged.model && !merged.thoughtLevel) return;
    // Refresh insertion order for bounded LRU eviction
    this.sessionPreferredConfig.delete(sessionId);
    this.sessionPreferredConfig.set(sessionId, merged);
    if (this.sessionPreferredConfig.size > 500) {
      const oldestKey = this.sessionPreferredConfig.keys().next().value;
      if (oldestKey) this.sessionPreferredConfig.delete(oldestKey);
    }
  }

  private pruneCreateSessionIdempotency(nowMs: number): void {
    const ttlMs = 15 * 60 * 1000;
    for (const [key, entry] of this.createSessionIdempotency.entries()) {
      if (entry.status === 'created' && nowMs - entry.createdAt > ttlMs) {
        this.createSessionIdempotency.delete(key);
      }
    }
    if (this.createSessionIdempotency.size > 200) {
      for (const [key, entry] of this.createSessionIdempotency.entries()) {
        if (this.createSessionIdempotency.size <= 150) break;
        if (entry.status === 'created') {
          this.createSessionIdempotency.delete(key);
        }
      }
    }
  }

  async createSession(
    rawCwd: string,
    initialPrefs?: { model?: string; thoughtLevel?: string; mode?: string; additionalDirectories?: unknown },
    clientRequestId?: string
  ): Promise<SessionSnapshot> {
    const ws = this.workspaces.assertTrusted(rawCwd);
    const extraWorkspaces =
      initialPrefs?.additionalDirectories !== undefined &&
      typeof this.workspaces.assertTrustedAdditionalDirs === 'function'
        ? this.workspaces.assertTrustedAdditionalDirs(ws.path, initialPrefs.additionalDirectories)
        : [];
    const extraPaths = extraWorkspaces.map((w) => w.path);
    if (extraPaths.length > 0 && !this.supportsAcpAdditionalDirectories()) {
      throw new SessionOperationError(
        '当前本机 agy CLI 版本暂不支持多目录工作区（additionalDirectories），请先升级 agy CLI 后重试',
        501
      );
    }
    const normalizedPrefs = initialPrefs
      ? {
          model: initialPrefs.model,
          thoughtLevel: initialPrefs.thoughtLevel,
          mode: initialPrefs.mode,
          additionalDirectories: extraPaths,
        }
      : undefined;
    const cleanReqId = clientRequestId?.trim() || undefined;
    if (cleanReqId) {
      this.pruneCreateSessionIdempotency(Date.now());
      const extraDirsSig = extraPaths
        .map((p) => normalizeWorkspacePath(p))
        .sort()
        .join('\0');
      const idemKey = `${ws.normalizedPath}:${extraDirsSig}:${cleanReqId}`;
      const existing = this.createSessionIdempotency.get(idemKey);
      if (existing) {
        if (existing.status === 'pending') {
          return existing.promise;
        }
        const liveState = this.sessions.get(existing.sessionId);
        if (liveState && !liveState.isReplaying && !this.loadingPromises.has(existing.sessionId)) {
          this.assertSessionTrusted(liveState);
          return this.buildSnapshot(liveState);
        }
        return { ...existing.snapshot, messages: existing.snapshot.messages.map((m) => cloneMessage(m, true)) };
      }

      const task = this.executeCreateSession(ws.path, normalizedPrefs).then(
        (snapshot) => {
          this.createSessionIdempotency.set(idemKey, {
            status: 'created',
            sessionId: snapshot.sessionId,
            cwd: snapshot.cwd,
            snapshot,
            createdAt: Date.now(),
          });
          return snapshot;
        },
        (err) => {
          if (this.createSessionIdempotency.get(idemKey)?.status === 'pending') {
            this.createSessionIdempotency.delete(idemKey);
          }
          throw err;
        }
      );
      this.createSessionIdempotency.set(idemKey, { status: 'pending', promise: task });
      return task;
    }

    return this.executeCreateSession(ws.path, normalizedPrefs);
  }

  private async executeCreateSession(
    wsPath: string,
    initialPrefs?: { model?: string; thoughtLevel?: string; mode?: string; additionalDirectories?: string[] }
  ): Promise<SessionSnapshot> {
    this.activeCreateSessionCount += 1;
    try {
      const extraDirs = initialPrefs?.additionalDirectories ?? [];
      const newParams: Record<string, unknown> = {
        cwd: wsPath,
        mcpServers: [],
      };
      if (extraDirs.length > 0) {
        newParams.additionalDirectories = extraDirs;
      }
      const resp = await this.acp.request<{
        sessionId: string;
        modes?: AcpModesState;
        configOptions?: unknown[];
      }>('session/new', newParams);

      const sessionId = resp.sessionId;
      const existing = this.sessions.get(sessionId);
      const prevHighest = this.lastSessionStateVersion.get(sessionId);
      const state = existing || this.createEmptyState(sessionId, wsPath, prevHighest !== undefined ? prevHighest + 1 : 0);
      state.cwd = wsPath;
      state.additionalDirectories = [...extraDirs];
      state.acpConfirmedAdditionalDirectories = [...extraDirs];
      this.bumpAdditionalDirsVersion(state);
      this.sessionDirs?.set(sessionId, extraDirs);
      this.knownSessionCwds.set(sessionId, wsPath);
      this.recordSessionStateVersion(sessionId, state.stateVersion);
      state.modes = resp.modes || state.modes;
      state.acpConfirmedModeId = resp.modes?.currentModeId ?? null;
      state.configOptions = normalizeConfigOptions(resp.configOptions);
      if (state.configOptions.length > 0 && !this.lastKnownConfigOptions) {
        this.lastKnownConfigOptions = state.configOptions.map((o) => ({ ...o, options: [...o.options] }));
      }
      if (state.modes && !this.lastKnownModes) {
        this.lastKnownModes = { ...state.modes, availableModes: [...state.modes.availableModes] };
      }
      this.loadedInCurrentAcp.add(sessionId);
      state.lastActiveAt = Date.now();
      this.sessions.set(sessionId, state);
      this.evictIdleSessionsIfNeeded(sessionId);

      await this.waitForInitialMeta(state, this.initialMetaWaitMs);

      // Apply user-selected draft preferences (or settings.json defaults) for this new session only
      await this.applyPreferredConfigOptions(
        state,
        { model: initialPrefs?.model, thoughtLevel: initialPrefs?.thoughtLevel },
        true
      );
      if (initialPrefs?.model || initialPrefs?.thoughtLevel) {
        const m = state.configOptions.find((o) => o.id === 'model' || o.category === 'model');
        const t = state.configOptions.find((o) => o.id === 'thought_level' || o.category === 'thought_level');
        this.recordSessionPref(sessionId, {
          model: initialPrefs?.model && m?.currentValue === initialPrefs.model ? m.currentValue : undefined,
          thoughtLevel:
            initialPrefs?.thoughtLevel && t?.currentValue === initialPrefs.thoughtLevel ? t.currentValue : undefined,
        });
      }
      if (initialPrefs?.mode) {
        if (state.modes && state.modes.currentModeId !== initialPrefs.mode) {
          await this.applyModeOnAcp(state, initialPrefs.mode, false).catch(() => {});
        }
      } else {
        await this.syncSessionModeFromSettings(state);
      }

      return this.buildSnapshot(state);
    } finally {
      this.activeCreateSessionCount = Math.max(0, this.activeCreateSessionCount - 1);
    }
  }

  private pruneForkSessionIdempotency(nowMs: number): void {
    const ttlMs = 15 * 60 * 1000;
    for (const [key, entry] of this.forkSessionIdempotency.entries()) {
      if ((entry.status === 'forked' || entry.status === 'fork_created') && nowMs - entry.createdAt > ttlMs) {
        this.forkSessionIdempotency.delete(key);
      }
    }
    if (this.forkSessionIdempotency.size > 200) {
      for (const [key, entry] of this.forkSessionIdempotency.entries()) {
        if (this.forkSessionIdempotency.size <= 150) break;
        if (entry.status === 'forked' || entry.status === 'fork_created') {
          this.forkSessionIdempotency.delete(key);
        }
      }
    }
  }

  async setSessionAdditionalDirectories(sessionId: string, rawDirs: unknown): Promise<SessionSnapshot> {
    const cleanId = sessionId.trim();
    if (!cleanId) {
      throw new SessionOperationError('缺少会话 ID', 400);
    }
    this.assertNotDeletingOrDeleted(cleanId);
    if (!this.supportsAcpAdditionalDirectories() || !this.supportsAcpResume()) {
      throw new SessionOperationError(
        '当前本机 agy CLI 版本暂不支持运行时调整附加目录，请先升级 agy CLI 后重试',
        501
      );
    }

    // Capture close generation BEFORE queuing so a closeSession during queue wait never re-opens the session (R07 P2-01)
    const enqueueCloseSeq = this.sessionCloseSeq.get(cleanId) ?? 0;

    this.activeDirUpdateCount += 1;
    try {
      return await this.runSessionControlSerialized(cleanId, async () => {
        this.assertNotDeletingOrDeleted(cleanId);
        if ((this.sessionCloseSeq.get(cleanId) ?? 0) !== enqueueCloseSeq) {
          throw new SessionOperationError('Session was closed before directory update started', 409);
        }
        if (this.loadingPromises.has(cleanId) || !this.sessions.has(cleanId)) {
          await this.loadOrGetSession(cleanId, undefined, false);
        }
        if ((this.sessionCloseSeq.get(cleanId) ?? 0) !== enqueueCloseSeq) {
          throw new SessionOperationError('Session was closed while updating directories', 409);
        }
        const pendingRehydrate = this.rehydratePromises.get(cleanId);
        if (pendingRehydrate) {
          await pendingRehydrate;
        }
        const pendingClose = this.closingPromises.get(cleanId);
        if (pendingClose) {
          await pendingClose;
        }

        const state = this.sessions.get(cleanId);
        if (!state || (this.sessionCloseSeq.get(cleanId) ?? 0) !== enqueueCloseSeq) {
          throw new SessionOperationError(
            (this.sessionCloseSeq.get(cleanId) ?? 0) !== enqueueCloseSeq
              ? 'Session was closed while updating directories'
              : `Session not found: ${cleanId}`,
            (this.sessionCloseSeq.get(cleanId) ?? 0) !== enqueueCloseSeq ? 409 : 404
          );
        }
        const assertIdleAndAlive = (startCloseSeq: number) => {
          if (
            (this.sessionCloseSeq.get(cleanId) ?? 0) !== startCloseSeq ||
            this.sessions.get(cleanId) !== state
          ) {
            throw new SessionOperationError('Session was closed while updating directories', 409);
          }
        };
        const assertNotBusy = () => {
          const isBusy =
            state.isRunning ||
            (state.activePromptTokens?.size ?? state.activePromptCount) > 0 ||
            state.pendingPermissions.size > 0 ||
            state.pendingElicitations.size > 0 ||
            state.isReplaying ||
            state.silentRehydrate;
          if (isBusy) {
            throw new SessionOperationError('当前会话正在执行或存在待审批操作，请等待本轮结束后再调整附加目录', 409);
          }
        };

        let ws = this.assertSessionTrusted(state);
        assertNotBusy();

        let validated = this.workspaces.assertTrustedAdditionalDirs(ws.path, rawDirs);
        let nextDirs = validated.map((w) => w.path);
        const startCloseSeq = enqueueCloseSeq;

        // If the session is not yet loaded in the active ACP process (e.g. after ACP restart),
        // run the full rehydrate flow first so saved model / thought_level / mode (such as `plan`)
        // are properly restored before hot-updating directories via `session/resume`.
        if (!this.loadedInCurrentAcp.has(cleanId)) {
          await this.ensureSessionLoadedInAcp(state);
          assertIdleAndAlive(startCloseSeq);
          this.assertSessionTrusted(state);
          assertNotBusy();
          // Re-validate requested directories after cold rehydrate so dirs revoked during session/load are rejected (R06 P1-01)
          validated = this.workspaces.assertTrustedAdditionalDirs(ws.path, rawDirs);
          nextDirs = validated.map((w) => w.path);
        }

        const prevModel = state.configOptions.find((o) => o.id === 'model' || o.category === 'model')?.currentValue;
        const prevThought = state.configOptions.find(
          (o) => o.id === 'thought_level' || o.category === 'thought_level'
        )?.currentValue;
        const prevModeId = state.modes?.currentModeId;
        const initialModeId = prevModeId;
        const initialConfigSig = state.configOptions.map((o) => `${o.id}=${o.currentValue}`).join('|');

        let resumeResp: { modes?: AcpModesState; configOptions?: unknown[] } | undefined;
        try {
          resumeResp = await this.acp.request<{
            modes?: AcpModesState;
            configOptions?: unknown[];
          }>(
            'session/resume',
            {
              sessionId: cleanId,
              cwd: ws.path,
              additionalDirectories: nextDirs,
              mcpServers: [],
            },
            60_000
          );
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          if (/\(-32601\)|method not found/i.test(msg)) {
            throw new SessionOperationError(
              '当前本机 agy CLI 版本暂不支持运行时调整附加目录，请先升级 agy CLI 后重试',
              501
            );
          }
          if (/\(-32602\)/.test(msg)) {
            throw new SessionOperationError(`附加目录参数无效：${msg}`, 400);
          }
          if (/\(-32002\)/.test(msg)) {
            throw new SessionOperationError(`Session not found: ${cleanId}`, 404);
          }
          throw err;
        }

        assertIdleAndAlive(startCloseSeq);

        this.loadedInCurrentAcp.add(cleanId);
        state.acpConfirmedAdditionalDirectories = [...nextDirs];
        const metaDelta = await this.reconcileAcpMetaAfterResume(
          state,
          resumeResp,
          prevModel,
          prevThought,
          prevModeId,
          () => assertIdleAndAlive(startCloseSeq)
        );

        // Re-verify primary and requested additional directories AFTER `session/resume` returned
        // so any directory revoked during the async resume wait is never saved or broadcast (R06 P1-01).
        ws = this.assertSessionTrusted(state);
        const liveAfterResume =
          typeof this.workspaces.filterTrustedAdditionalDirs === 'function'
            ? this.workspaces.filterTrustedAdditionalDirs(ws.path, nextDirs)
            : nextDirs;
        if (!this.areSameDirLists(nextDirs, liveAfterResume)) {
          // Restore the pre-update trusted directories on ACP instead of wiping untouched original mounts (R08 P2-01),
          // and reconcile any mode/config returned by the rollback resume (R08 P2-02).
          const rollbackTargetDirs = this.getEffectiveAdditionalDirs(state);
          let rollbackResp: { modes?: AcpModesState; configOptions?: unknown[] } | undefined;
          let rollbackSucceeded = false;
          try {
            rollbackResp = await this.acp.request<{
              modes?: AcpModesState;
              configOptions?: unknown[];
            }>(
              'session/resume',
              {
                sessionId: cleanId,
                cwd: ws.path,
                additionalDirectories: rollbackTargetDirs,
                mcpServers: [],
              },
              60_000
            );
            rollbackSucceeded = true;
          } catch (err) {
            if (err instanceof SessionOperationError) throw err;
            // Rollback RPC failed: leave `acpConfirmedAdditionalDirectories` at `nextDirs` (pending shrink)
            // and clear mode confirmation so strict callers fail closed until ACP state is re-confirmed.
            state.acpConfirmedModeId = null;
          }

          // Check session liveness OUTSIDE the RPC catch so a concurrent `closeSession` immediately aborts 409
          // without touching persisted `sessionDirs` or emitting broadcasts on a closed session (R08 P2-01).
          assertIdleAndAlive(startCloseSeq);

          if (rollbackSucceeded) {
            state.acpConfirmedAdditionalDirectories = [...rollbackTargetDirs];
            // If rollback resume omitted optional `modes`, clear prior mode confirmation so
            // `reconcileAcpMetaAfterResume` re-confirms multi-mode sessions and strict callers never assume stale mode.
            if (!rollbackResp?.modes) {
              state.acpConfirmedModeId = null;
            }
            await this.reconcileAcpMetaAfterResume(
              state,
              rollbackResp,
              prevModel,
              prevThought,
              prevModeId,
              () => assertIdleAndAlive(startCloseSeq)
            );
          }

          assertIdleAndAlive(startCloseSeq);
          this.assertSessionTrusted(state);

          // Re-verify live trusted pre-update directories AFTER rollback resume completed so any directory
          // revoked during the second resume is never persisted or broadcast (R08 P2-01).
          const finalLivePreUpdateDirs = this.getEffectiveAdditionalDirs(state);
          const dirsChangedVsBefore = !this.areSameDirLists(
            state.additionalDirectories || [],
            finalLivePreUpdateDirs
          );
          const modesChangedVsBefore = state.modes?.currentModeId !== initialModeId;
          const configChangedVsBefore =
            state.configOptions.map((o) => `${o.id}=${o.currentValue}`).join('|') !== initialConfigSig;

          let dirsVer: number | undefined;
          if (dirsChangedVsBefore) {
            state.additionalDirectories = finalLivePreUpdateDirs;
            dirsVer = this.bumpAdditionalDirsVersion(state);
            this.sessionDirs?.set(cleanId, finalLivePreUpdateDirs);
          }
          if (dirsChangedVsBefore || modesChangedVsBefore || configChangedVsBefore) {
            this.broadcastSession(state, {
              type: 'session_delta',
              sessionId: cleanId,
              patch: {
                kind: 'metadata_update',
                ...(dirsChangedVsBefore
                  ? {
                      additionalDirectories: finalLivePreUpdateDirs,
                      additionalDirectoriesVersion: dirsVer,
                    }
                  : {}),
                ...(modesChangedVsBefore && state.modes ? { modes: state.modes } : {}),
                ...(configChangedVsBefore ? { configOptions: state.configOptions } : {}),
              },
            });
          }
          throw new WorkspaceError('请求的附加工作区目录已从受信任工作空间移除，目录更新已取消', 403);
        }

        state.additionalDirectories = nextDirs;
        const dirsVer = this.bumpAdditionalDirsVersion(state);
        state.lastActiveAt = Date.now();
        this.sessionDirs?.set(cleanId, nextDirs);
        this.broadcastSession(state, {
          type: 'session_delta',
          sessionId: cleanId,
          patch: {
            kind: 'metadata_update',
            additionalDirectories: nextDirs,
            additionalDirectoriesVersion: dirsVer,
            ...(metaDelta.modesChanged && state.modes ? { modes: state.modes } : {}),
            ...(metaDelta.configChanged ? { configOptions: state.configOptions } : {}),
          },
        });
        return this.buildSnapshot(state);
      });
    } finally {
      this.activeDirUpdateCount = Math.max(0, this.activeDirUpdateCount - 1);
    }
  }

  async forkSession(
    sourceSessionId: string,
    opts?: {
      cwd?: string;
      additionalDirectories?: unknown;
      messageId?: string;
      anchor?: 'latest-completed';
      clientRequestId?: string;
      model?: string;
      thoughtLevel?: string;
      mode?: string;
      messageLimit?: SessionMessageLimit;
    }
  ): Promise<ForkSessionResponse> {
    const cleanSourceId = sourceSessionId.trim();
    if (!cleanSourceId) {
      throw new SessionOperationError('缺少源会话 ID', 400);
    }
    this.assertNotDeletingOrDeleted(cleanSourceId);
    const rawMsgId = opts?.messageId !== undefined ? opts.messageId.trim() : '';
    if (rawMsgId && (rawMsgId.length > 128 || /[\s\0]/.test(rawMsgId))) {
      throw new SessionOperationError('分叉目标回合 ID 格式无效', 400);
    }
    const anchor = !rawMsgId && opts?.anchor === 'latest-completed' ? 'latest-completed' : undefined;
    const cleanReqId = opts?.clientRequestId?.trim() || undefined;

    if (cleanReqId) {
      this.pruneForkSessionIdempotency(Date.now());
      const anchorKey = rawMsgId || (anchor ? `@${anchor}` : '');
      const idemKey = `${cleanSourceId}:${anchorKey}:${cleanReqId}`;
      const existing = this.forkSessionIdempotency.get(idemKey);
      if (existing) {
        if (existing.status === 'pending') {
          return existing.promise;
        }
        if (opts?.cwd && normalizeWorkspacePath(opts.cwd) !== normalizeWorkspacePath(existing.cwd)) {
          throw new WorkspaceError(
            `Session workspace mismatch: requested ${toNativePath(opts.cwd)} does not match session workspace`,
            403
          );
        }
        this.workspaces.assertTrusted(existing.cwd);
        if (existing.status === 'fork_created') {
          this.sessionDirs?.set(existing.sessionId, existing.additionalDirectories);
          const retryTask = this.hydrateForkedSession({
            newSessionId: existing.sessionId,
            sourceSessionId: existing.forkedFromSessionId,
            sourceCwd: existing.cwd,
            sourceTitle: existing.sourceTitle,
            resolvedAcpMessageId: existing.forkedAtMessageId,
            inheritedPrefs: existing.inheritedPrefs,
            inheritedMode: existing.inheritedMode,
            strictPreservedMode: existing.strictPreservedMode,
            fallbackMeta: existing.fallbackMeta,
            messageLimit: opts?.messageLimit,
          }).then(
            (result) => {
              this.forkSessionIdempotency.set(idemKey, {
                status: 'forked',
                sessionId: result.sessionId,
                cwd: result.cwd,
                forkedFromSessionId: result.forkedFromSessionId,
                forkedAtMessageId: result.forkedAtMessageId,
                baseMessageCount: result.baseMessageCount,
                baseTurnCount: result.baseTurnCount,
                forkBoundaryMessageId: result.forkBoundaryMessageId,
                snapshot: result,
                createdAt: Date.now(),
              });
              return result;
            },
            (err) => {
              if (this.forkSessionIdempotency.get(idemKey)?.status === 'pending') {
                if (this.isNonRetryableForkHydrateError(err)) {
                  this.forkSessionIdempotency.delete(idemKey);
                } else {
                  this.forkSessionIdempotency.set(idemKey, existing);
                }
              }
              throw err;
            }
          );
          this.forkSessionIdempotency.set(idemKey, { status: 'pending', promise: retryTask });
          return retryTask;
        }
        const liveState = this.sessions.get(existing.sessionId);
        if (liveState && !liveState.isReplaying && !this.loadingPromises.has(existing.sessionId)) {
          this.assertSessionTrusted(liveState);
          return {
            ...this.buildSnapshot(liveState, opts?.messageLimit),
            forkedFromSessionId: existing.forkedFromSessionId,
            ...(existing.forkedAtMessageId ? { forkedAtMessageId: existing.forkedAtMessageId } : {}),
            baseMessageCount: existing.baseMessageCount,
            baseTurnCount: existing.baseTurnCount,
            forkBoundaryMessageId: existing.forkBoundaryMessageId,
          };
        }
        return {
          ...existing.snapshot,
          messages: existing.snapshot.messages.map((m) => cloneMessage(m, true)),
        };
      }

      let createdFallbackEntry:
        | {
            status: 'fork_created';
            sessionId: string;
            cwd: string;
            additionalDirectories: string[];
            forkedFromSessionId: string;
            forkedAtMessageId?: string;
            sourceTitle: string;
            inheritedPrefs?: PreferredSessionConfig;
            inheritedMode?: string;
            strictPreservedMode: boolean;
            fallbackMeta?: { configOptions?: AcpConfigOption[]; modes?: AcpModesState };
            createdAt: number;
          }
        | undefined;

      const task = this.executeForkSession(cleanSourceId, rawMsgId || undefined, opts, (info) => {
        createdFallbackEntry = {
          status: 'fork_created',
          ...info,
          createdAt: Date.now(),
        };
      }).then(
        (result) => {
          this.forkSessionIdempotency.set(idemKey, {
            status: 'forked',
            sessionId: result.sessionId,
            cwd: result.cwd,
            forkedFromSessionId: result.forkedFromSessionId,
            forkedAtMessageId: result.forkedAtMessageId,
            baseMessageCount: result.baseMessageCount,
            baseTurnCount: result.baseTurnCount,
            forkBoundaryMessageId: result.forkBoundaryMessageId,
            snapshot: result,
            createdAt: Date.now(),
          });
          return result;
        },
        (err) => {
          if (this.forkSessionIdempotency.get(idemKey)?.status === 'pending') {
            if (createdFallbackEntry && !this.isNonRetryableForkHydrateError(err)) {
              this.forkSessionIdempotency.set(idemKey, createdFallbackEntry);
            } else {
              this.forkSessionIdempotency.delete(idemKey);
            }
          }
          throw err;
        }
      );
      this.forkSessionIdempotency.set(idemKey, { status: 'pending', promise: task });
      return task;
    }

    return this.executeForkSession(cleanSourceId, rawMsgId || undefined, opts);
  }

  private closeAcpSessionTracked(sessionId: string, timeoutMs = 5_000): Promise<void> {
    if (!this.isAcpConnected()) return Promise.resolve();
    const existing = this.closingPromises.get(sessionId);
    if (existing) return existing;
    const closeTask = this.acp
      .request('session/close', { sessionId }, timeoutMs)
      .then(() => {
        this.acpCloseFailedSessions.delete(sessionId);
      })
      .catch((err) => {
        this.recordAcpCloseError(sessionId, err);
      })
      .finally(() => {
        if (this.closingPromises.get(sessionId) === closeTask) {
          this.closingPromises.delete(sessionId);
        }
      });
    this.closingPromises.set(sessionId, closeTask);
    return closeTask;
  }

  private isNonRetryableForkHydrateError(err: unknown): boolean {
    if (err instanceof WorkspaceError) return true;
    if (err instanceof SessionOperationError && err.statusCode >= 400 && err.statusCode < 500) return true;
    const msg = err instanceof Error ? err.message : String(err ?? '');
    return /\(-32002\)|session not found|unknown session|does not exist/i.test(msg);
  }

  private async hydrateForkedSession(params: {
    newSessionId: string;
    sourceSessionId: string;
    sourceCwd: string;
    sourceTitle: string;
    resolvedAcpMessageId?: string;
    inheritedPrefs?: PreferredSessionConfig;
    inheritedMode?: string;
    strictPreservedMode: boolean;
    fallbackMeta?: { configOptions?: AcpConfigOption[]; modes?: AcpModesState };
    messageLimit?: SessionMessageLimit;
  }): Promise<ForkSessionResponse> {
    const {
      newSessionId,
      sourceSessionId,
      sourceCwd,
      sourceTitle,
      resolvedAcpMessageId,
      inheritedPrefs,
      inheritedMode,
      strictPreservedMode,
      fallbackMeta,
      messageLimit,
    } = params;
    const loadTask = this.loadSessionFromAcp(
      newSessionId,
      sourceCwd,
      undefined,
      inheritedPrefs,
      Boolean(inheritedPrefs),
      inheritedMode,
      0,
      fallbackMeta,
      strictPreservedMode
    ).finally(() => {
      if (this.loadingPromises.get(newSessionId) === loadTask) {
        this.loadingPromises.delete(newSessionId);
      }
    });
    this.loadingPromises.set(newSessionId, loadTask);

    let newState: ManagedSessionState;
    try {
      newState = await loadTask;
    } catch (err) {
      this.markSessionUnloadedInAcp(newSessionId);
      void this.closeAcpSessionTracked(newSessionId, 5_000);
      throw err;
    }

    if (inheritedPrefs?.model || inheritedPrefs?.thoughtLevel) {
      const m = newState.configOptions.find((o) => o.id === 'model' || o.category === 'model');
      const t = newState.configOptions.find((o) => o.id === 'thought_level' || o.category === 'thought_level');
      this.recordSessionPref(newSessionId, {
        model: inheritedPrefs.model && m?.currentValue === inheritedPrefs.model ? m.currentValue : undefined,
        thoughtLevel:
          inheritedPrefs.thoughtLevel && t?.currentValue === inheritedPrefs.thoughtLevel ? t.currentValue : undefined,
      });
    }

    if (
      (!newState.title || newState.title === 'Untitled session') &&
      sourceTitle &&
      sourceTitle !== 'Untitled session'
    ) {
      const forkFallbackTitle = sourceTitle.endsWith(' (分支)') ? sourceTitle : `${sourceTitle} (分支)`;
      newState.title = forkFallbackTitle;
      this.forkFallbackTitles.set(newSessionId, forkFallbackTitle);
    }

    const baseMessageCount = newState.messages.length;
    const baseTurnCount = newState.messages.filter((m) => m.role === 'user').length;
    const forkBoundaryMessageId = baseMessageCount > 0 ? newState.messages[baseMessageCount - 1].id : null;
    return {
      ...this.buildSnapshot(newState, messageLimit),
      forkedFromSessionId: sourceSessionId,
      ...(resolvedAcpMessageId ? { forkedAtMessageId: resolvedAcpMessageId } : {}),
      baseMessageCount,
      baseTurnCount,
      forkBoundaryMessageId,
    };
  }

  private isMessageInActiveTurn(state: ManagedSessionState, msg: ChatMessage): boolean {
    if (!state.isRunning && (state.activePromptTokens?.size ?? state.activePromptCount) <= 0) return false;
    const active = state.activeTurn;
    if (active) {
      if (active.assistantMessageIds.includes(msg.id) || active.userMessageIds.includes(msg.id)) {
        return true;
      }
      const firstActiveUserId = active.userMessageIds[0];
      if (firstActiveUserId) {
        const startIdx = state.messages.findIndex((m) => m.id === firstActiveUserId);
        const targetIdx = state.messages.findIndex((m) => m.id === msg.id);
        if (startIdx >= 0 && targetIdx >= startIdx) return true;
      }
    }
    const lastMsg = state.messages[state.messages.length - 1];
    return Boolean(lastMsg && lastMsg.id === msg.id && lastMsg.role === 'assistant');
  }

  private findLatestCompletedAssistantMessage(state: ManagedSessionState): ChatMessage | null {
    for (let i = state.messages.length - 1; i >= 0; i -= 1) {
      const m = state.messages[i];
      if (m.role !== 'assistant' || !m.acpMessageId) continue;
      if (this.isMessageInActiveTurn(state, m)) continue;
      return m;
    }
    return null;
  }

  private async executeForkSession(
    sourceSessionId: string,
    targetMessageId: string | undefined,
    opts?: {
      cwd?: string;
      additionalDirectories?: unknown;
      anchor?: 'latest-completed';
      model?: string;
      thoughtLevel?: string;
      mode?: string;
      messageLimit?: SessionMessageLimit;
    },
    onForkCreated?: (info: {
      sessionId: string;
      cwd: string;
      additionalDirectories: string[];
      forkedFromSessionId: string;
      forkedAtMessageId?: string;
      sourceTitle: string;
      inheritedPrefs?: PreferredSessionConfig;
      inheritedMode?: string;
      strictPreservedMode: boolean;
      fallbackMeta?: { configOptions?: AcpConfigOption[]; modes?: AcpModesState };
    }) => void
  ): Promise<ForkSessionResponse> {
    this.assertNotDeletingOrDeleted(sourceSessionId);
    if (this.loadingPromises.has(sourceSessionId) || !this.sessions.has(sourceSessionId)) {
      await this.loadOrGetSession(sourceSessionId, opts?.cwd, false);
    }
    const initialSourceState = this.sessions.get(sourceSessionId);
    if (!initialSourceState) {
      throw new SessionOperationError(`Session not found: ${sourceSessionId}`, 404);
    }
    if (opts?.cwd && normalizeWorkspacePath(opts.cwd) !== normalizeWorkspacePath(initialSourceState.cwd)) {
      throw new WorkspaceError(
        `Session workspace mismatch: requested ${toNativePath(opts.cwd)} does not match session workspace`,
        403
      );
    }
    this.assertSessionTrusted(initialSourceState);
    const sourceRunning =
      initialSourceState.isRunning ||
      (initialSourceState.activePromptTokens?.size ?? initialSourceState.activePromptCount) > 0;
    const useLatestCompletedAnchor = !targetMessageId && opts?.anchor === 'latest-completed';
    if (sourceRunning && !targetMessageId && !useLatestCompletedAnchor) {
      throw new SessionOperationError('当前会话正在生成回复，请等待本轮结束或先中止后再分叉', 409);
    }

    // Resolve and validate optional per-turn fork target strictly against source session messages
    let resolvedTargetMsg: ChatMessage | undefined;
    let resolvedAcpMessageId: string | undefined;
    if (targetMessageId) {
      const byAcpId = initialSourceState.messages.find((m) => m.acpMessageId === targetMessageId);
      if (byAcpId?.acpMessageId) {
        resolvedTargetMsg = byAcpId;
        resolvedAcpMessageId = byAcpId.acpMessageId;
      } else {
        const byInternalId = initialSourceState.messages.find((m) => m.id === targetMessageId);
        if (byInternalId) {
          if (!byInternalId.acpMessageId) {
            throw new SessionOperationError('目标回合缺少可分叉步骤标识，请先同步会话或从其他助手回合分叉', 400);
          }
          resolvedTargetMsg = byInternalId;
          resolvedAcpMessageId = byInternalId.acpMessageId;
        } else {
          throw new SessionOperationError('未找到可分叉的目标回合，请刷新会话后重试', 400);
        }
      }
      if (sourceRunning && resolvedTargetMsg && this.isMessageInActiveTurn(initialSourceState, resolvedTargetMsg)) {
        throw new SessionOperationError('该回合仍在生成中，请选择已完成的过往回合或等待本轮结束后再分叉', 409);
      }
    } else if (useLatestCompletedAnchor && sourceRunning) {
      const latestCompleted = this.findLatestCompletedAssistantMessage(initialSourceState);
      if (!latestCompleted?.acpMessageId) {
        throw new SessionOperationError(
          '主会话首轮回复尚未完成，暂无可继承上下文，请等待首轮完成后再发起侧聊',
          409
        );
      }
      resolvedAcpMessageId = latestCompleted.acpMessageId;
    }

    this.activeCreateSessionCount += 1;
    try {
      this.assertNotDeletingOrDeleted(sourceSessionId);
      await this.ensureSessionLoadedInAcp(initialSourceState);
      const sourceState = this.sessions.get(sourceSessionId);
      if (!sourceState) {
        throw new SessionOperationError(`Session not found: ${sourceSessionId}`, 404);
      }
      if (opts?.cwd && normalizeWorkspacePath(opts.cwd) !== normalizeWorkspacePath(sourceState.cwd)) {
        throw new WorkspaceError(
          `Session workspace mismatch: requested ${toNativePath(opts.cwd)} does not match session workspace`,
          403
        );
      }
      this.assertSessionTrusted(sourceState);
      const liveTargetMsg = resolvedAcpMessageId
        ? sourceState.messages.find((m) => m.acpMessageId === resolvedAcpMessageId)
        : undefined;
      const stillRunning =
        sourceState.isRunning || (sourceState.activePromptTokens?.size ?? sourceState.activePromptCount) > 0;
      if (stillRunning) {
        if (!resolvedAcpMessageId) {
          if (useLatestCompletedAnchor) {
            const latestCompleted = this.findLatestCompletedAssistantMessage(sourceState);
            if (!latestCompleted?.acpMessageId) {
              throw new SessionOperationError(
                '主会话首轮回复尚未完成，暂无可继承上下文，请等待首轮完成后再发起侧聊',
                409
              );
            }
            resolvedAcpMessageId = latestCompleted.acpMessageId;
          } else {
            throw new SessionOperationError('当前会话正在生成回复，请等待本轮结束或先中止后再分叉', 409);
          }
        } else if (liveTargetMsg && this.isMessageInActiveTurn(sourceState, liveTargetMsg)) {
          throw new SessionOperationError('该回合仍在生成中，请选择已完成的过往回合或等待本轮结束后再分叉', 409);
        }
      }

      const sourceModel = sourceState.configOptions.find((o) => o.id === 'model' || o.category === 'model')?.currentValue;
      const sourceThought = sourceState.configOptions.find(
        (o) => o.id === 'thought_level' || o.category === 'thought_level'
      )?.currentValue;
      const sourceMode = sourceState.modes?.currentModeId;
      const inheritedModel = opts?.model?.trim() || sourceModel;
      const inheritedThought = opts?.thoughtLevel?.trim() || sourceThought;
      const inheritedMode = opts?.mode?.trim() || sourceMode;
      const strictPreservedMode = Boolean(opts?.mode?.trim());
      const inheritedPrefs: PreferredSessionConfig | undefined =
        inheritedModel || inheritedThought ? { model: inheritedModel, thoughtLevel: inheritedThought } : undefined;
      const supportsAdditionalDirs = this.supportsAcpAdditionalDirectories();
      const forkAdditionalDirs =
        opts?.additionalDirectories !== undefined &&
        typeof this.workspaces.assertTrustedAdditionalDirs === 'function'
          ? this.workspaces.assertTrustedAdditionalDirs(sourceState.cwd, opts.additionalDirectories).map((w) => w.path)
          : supportsAdditionalDirs
            ? this.getEffectiveAdditionalDirs(sourceState)
            : [];
      if (
        opts?.additionalDirectories !== undefined &&
        forkAdditionalDirs.length > 0 &&
        !supportsAdditionalDirs
      ) {
        throw new SessionOperationError(
          '当前本机 agy CLI 版本暂不支持多目录工作区（additionalDirectories），请先升级 agy CLI 后重试',
          501
        );
      }

      const forkParams: Record<string, unknown> = {
        sessionId: sourceState.sessionId,
        cwd: sourceState.cwd,
        mcpServers: [],
      };
      if (forkAdditionalDirs.length > 0 && supportsAdditionalDirs) {
        forkParams.additionalDirectories = forkAdditionalDirs;
      }
      if (resolvedAcpMessageId) {
        forkParams._meta = {
          jetbrains: {
            air: {
              fork: {
                messageId: resolvedAcpMessageId,
              },
            },
          },
        };
      }

      let resp: { sessionId?: string; modes?: AcpModesState; configOptions?: unknown[] };
      try {
        resp = await this.acp.request<{
          sessionId?: string;
          modes?: AcpModesState;
          configOptions?: unknown[];
        }>('session/fork', forkParams, 60_000);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (/\(-32601\)|method not found/i.test(msg)) {
          throw new SessionOperationError(
            '当前本机 agy CLI 版本暂不支持会话分叉（需 v1.5.28 及以上），请先升级 agy CLI 后重试',
            501
          );
        }
        if (/\(-32602\)/.test(msg)) {
          throw new SessionOperationError(`分叉参数无效：${msg}`, 400);
        }
        if (/\(-32002\)/.test(msg)) {
          throw new SessionOperationError(`Session not found: ${sourceState.sessionId}`, 404);
        }
        throw err;
      }

      const newSessionId = typeof resp?.sessionId === 'string' ? resp.sessionId.trim() : '';
      if (!newSessionId) {
        throw new SessionOperationError('ACP session/fork 未返回新会话 ID', 502);
      }

      const fallbackMeta =
        Array.isArray(resp.configOptions) || resp.modes
          ? {
              ...(Array.isArray(resp.configOptions) ? { configOptions: normalizeConfigOptions(resp.configOptions) } : {}),
              ...(resp.modes
                ? { modes: { ...resp.modes, availableModes: [...resp.modes.availableModes] } }
                : {}),
            }
          : undefined;

      this.sessionDirs?.set(newSessionId, forkAdditionalDirs);

      onForkCreated?.({
        sessionId: newSessionId,
        cwd: sourceState.cwd,
        additionalDirectories: forkAdditionalDirs,
        forkedFromSessionId: sourceState.sessionId,
        forkedAtMessageId: resolvedAcpMessageId,
        sourceTitle: sourceState.title,
        inheritedPrefs,
        inheritedMode,
        strictPreservedMode,
        fallbackMeta,
      });

      // Hydrate forked session via session/load under loadingPromises barrier so replayed prefix,
      // step-keyed acpMessageIds, usage, and commands match ACP's authoritative trajectory state.
      return await this.hydrateForkedSession({
        newSessionId,
        sourceSessionId: sourceState.sessionId,
        sourceCwd: sourceState.cwd,
        sourceTitle: sourceState.title,
        resolvedAcpMessageId,
        inheritedPrefs,
        inheritedMode,
        strictPreservedMode,
        fallbackMeta,
        messageLimit: opts?.messageLimit,
      });
    } finally {
      this.activeCreateSessionCount = Math.max(0, this.activeCreateSessionCount - 1);
    }
  }

  hasAnyActiveWork(excludeSessionId?: string): boolean {
    if (
      this.activeCreateSessionCount > 0 ||
      this.activeSessionMutationCount > 0 ||
      this.rehydratePromises.size > 0 ||
      this.activeDirUpdateCount > 0 ||
      this.activePromptStartCount > 0 ||
      this.deletingSessionIds.size > 0
    ) {
      return true;
    }
    for (const id of this.loadingPromises.keys()) {
      if (id !== excludeSessionId) return true;
    }
    for (const s of this.sessions.values()) {
      if (
        s.isRunning ||
        s.pendingPermissions.size > 0 ||
        s.pendingElicitations.size > 0 ||
        (s.sessionId !== excludeSessionId && (s.isReplaying || s.silentRehydrate))
      ) {
        return true;
      }
    }
    return false;
  }

  async loadOrGetSession(
    sessionId: string,
    rawCwd?: string,
    forceReload = false,
    preferredConfig?: PreferredSessionConfig,
    messageLimit?: SessionMessageLimit
  ): Promise<SessionSnapshot> {
    this.assertNotDeletingOrDeleted(sessionId);
    // Check single-flight in-flight load FIRST so concurrent callers share the exact same reload/load lifecycle
    const inFlight = this.loadingPromises.get(sessionId);
    if (inFlight) {
      const state = await inFlight;
      this.assertSessionTrusted(state);
      return this.buildSnapshot(state, messageLimit);
    }

    const existing = this.sessions.get(sessionId);
    if (existing && !existing.isReplaying) {
      this.assertSessionTrusted(existing);
      const canReload =
        forceReload &&
        !existing.isRunning &&
        existing.pendingPermissions.size === 0 &&
        existing.pendingElicitations.size === 0;
      if (!canReload) {
        existing.lastActiveAt = Date.now();
        if (!existing.isRunning && existing.configOptions.length > 0) {
          await this.alignCachedSessionConfigSerialized(existing, preferredConfig);
        }
        return this.buildSnapshot(existing, messageLimit);
      }
    }

    const task = this.performLoadOrReload(sessionId, rawCwd, forceReload, preferredConfig).finally(() => {
      if (this.loadingPromises.get(sessionId) === task) {
        this.loadingPromises.delete(sessionId);
      }
    });
    this.loadingPromises.set(sessionId, task);
    const loadedState = await task;
    this.assertSessionTrusted(loadedState);
    return this.buildSnapshot(loadedState, messageLimit);
  }

  private async waitForInFlightLoad(sessionId: string): Promise<boolean> {
    const inFlight = this.loadingPromises.get(sessionId);
    if (!inFlight) return false;
    await inFlight;
    return true;
  }

  async getMessagesBefore(
    sessionId: string,
    beforeMessageId: string,
    limit = DEFAULT_SESSION_PAGE_LIMIT,
    rawCwd?: string
  ): Promise<SessionMessagesPage> {
    if (this.loadingPromises.has(sessionId) || !this.sessions.has(sessionId)) {
      await this.loadOrGetSession(sessionId, rawCwd, false);
    }
    const state = this.sessions.get(sessionId);
    if (!state) {
      throw new Error(`Session not found: ${sessionId}`);
    }
    this.assertSessionTrusted(state);
    state.lastActiveAt = Date.now();
    const safeLimit = Math.max(1, Math.min(200, Math.floor(limit || DEFAULT_SESSION_PAGE_LIMIT)));
    const idx = beforeMessageId ? state.messages.findIndex((m) => m.id === beforeMessageId) : -1;
    const versionMeta = {
      stateVersion: state.stateVersion,
      ...(this.bootId ? { bootId: this.bootId } : {}),
    };
    if (idx === -1) {
      return {
        messages: [],
        totalMessages: state.messages.length,
        hasMoreMessages: state.messages.length > 0,
        cursorExpired: true,
        ...versionMeta,
      };
    }
    if (idx === 0) {
      return {
        messages: [],
        totalMessages: state.messages.length,
        hasMoreMessages: false,
        ...versionMeta,
      };
    }
    const start = Math.max(0, idx - safeLimit);
    return {
      messages: state.messages.slice(start, idx).map((m) => cloneMessage(m, true)),
      totalMessages: state.messages.length,
      hasMoreMessages: start > 0,
      ...versionMeta,
    };
  }

  async getMessagesAfter(
    sessionId: string,
    afterMessageId: string,
    limit = DEFAULT_SESSION_PAGE_LIMIT,
    rawCwd?: string
  ): Promise<SessionMessagesPage> {
    if (this.loadingPromises.has(sessionId) || !this.sessions.has(sessionId)) {
      await this.loadOrGetSession(sessionId, rawCwd, false);
    }
    const state = this.sessions.get(sessionId);
    if (!state) {
      throw new Error(`Session not found: ${sessionId}`);
    }
    this.assertSessionTrusted(state);
    state.lastActiveAt = Date.now();
    const safeLimit = Math.max(1, Math.min(200, Math.floor(limit || DEFAULT_SESSION_PAGE_LIMIT)));
    const idx = afterMessageId ? state.messages.findIndex((m) => m.id === afterMessageId) : -1;
    const versionMeta = {
      stateVersion: state.stateVersion,
      ...(this.bootId ? { bootId: this.bootId } : {}),
    };
    if (idx === -1) {
      return {
        messages: [],
        totalMessages: state.messages.length,
        hasMoreMessages: state.messages.length > 0,
        hasNewerMessages: false,
        direction: 'after',
        cursorExpired: true,
        ...versionMeta,
      };
    }
    if (idx >= state.messages.length - 1) {
      return {
        messages: [],
        totalMessages: state.messages.length,
        hasMoreMessages: idx > 0,
        hasNewerMessages: false,
        direction: 'after',
        ...versionMeta,
      };
    }
    const end = Math.min(state.messages.length, idx + 1 + safeLimit);
    return {
      messages: state.messages.slice(idx + 1, end).map((m) => cloneMessage(m, true)),
      totalMessages: state.messages.length,
      hasMoreMessages: idx > 0,
      hasNewerMessages: end < state.messages.length,
      direction: 'after',
      ...versionMeta,
    };
  }

  async getMessagesUntil(
    sessionId: string,
    beforeMessageId: string,
    untilMessageId: string,
    opts?: { afterMessageId?: string; contiguousMaxGap?: number; rawCwd?: string }
  ): Promise<SessionMessagesPage> {
    if (this.loadingPromises.has(sessionId) || !this.sessions.has(sessionId)) {
      await this.loadOrGetSession(sessionId, opts?.rawCwd, false);
    }
    const state = this.sessions.get(sessionId);
    if (!state) {
      throw new Error(`Session not found: ${sessionId}`);
    }
    this.assertSessionTrusted(state);
    state.lastActiveAt = Date.now();
    const total = state.messages.length;
    const versionMeta = {
      stateVersion: state.stateVersion,
      ...(this.bootId ? { bootId: this.bootId } : {}),
    };
    const targetIdx = untilMessageId ? state.messages.findIndex((m) => m.id === untilMessageId) : -1;
    const beforeIdx = beforeMessageId ? state.messages.findIndex((m) => m.id === beforeMessageId) : -1;
    const afterMessageId = opts?.afterMessageId?.trim() || '';
    const afterIdx = afterMessageId ? state.messages.findIndex((m) => m.id === afterMessageId) : total - 1;

    if (
      targetIdx === -1 ||
      (beforeMessageId && beforeIdx === -1) ||
      (afterMessageId && afterIdx === -1) ||
      (beforeMessageId && afterMessageId && beforeIdx > afterIdx)
    ) {
      return {
        messages: [],
        totalMessages: total,
        hasMoreMessages: total > 0,
        hasNewerMessages: false,
        reachedTarget: false,
        cursorExpired: true,
        ...versionMeta,
      };
    }

    const safeContiguousGap = Math.max(
      0,
      Math.min(50, Math.floor(opts?.contiguousMaxGap ?? CONTIGUOUS_JUMP_MAX_GAP))
    );

    if (beforeMessageId) {
      // Target is already inside the caller's loaded window
      if (targetIdx >= beforeIdx && targetIdx <= afterIdx) {
        return {
          messages: [],
          totalMessages: total,
          hasMoreMessages: beforeIdx > 0,
          hasNewerMessages: afterIdx < total - 1,
          windowMode: 'contiguous',
          direction: 'before',
          reachedTarget: true,
          ...versionMeta,
        };
      }
      // Close jump upward (<= 20 messages gap): contiguous prepend with 2 leading context messages
      if (targetIdx < beforeIdx && beforeIdx - targetIdx <= safeContiguousGap) {
        const start = Math.max(0, targetIdx - UNTIL_CONTEXT_BEFORE);
        return {
          messages: state.messages.slice(start, beforeIdx).map((m) => cloneMessage(m, true)),
          totalMessages: total,
          hasMoreMessages: start > 0,
          hasNewerMessages: afterIdx < total - 1,
          windowMode: 'contiguous',
          direction: 'before',
          reachedTarget: true,
          ...versionMeta,
        };
      }
      // Close jump downward from a detached historical window (<= 20 messages gap): contiguous append
      if (targetIdx > afterIdx && targetIdx - afterIdx <= safeContiguousGap) {
        const end = Math.min(total, targetIdx + 1 + UNTIL_CONTEXT_BEFORE);
        return {
          messages: state.messages.slice(afterIdx + 1, end).map((m) => cloneMessage(m, true)),
          totalMessages: total,
          hasMoreMessages: beforeIdx > 0,
          hasNewerMessages: end < total,
          windowMode: 'contiguous',
          direction: 'after',
          reachedTarget: true,
          ...versionMeta,
        };
      }
    }

    // Far jump (> 20 messages gap) or direct around-target load: return a bounded O(1) window centered on target
    let start = Math.max(0, targetIdx - AROUND_WINDOW_BEFORE);
    const end = Math.min(total, Math.max(targetIdx + 1 + AROUND_WINDOW_AFTER, start + AROUND_WINDOW_SIZE));
    if (end === total) {
      start = Math.max(0, end - AROUND_WINDOW_SIZE);
    }
    return {
      messages: state.messages.slice(start, end).map((m) => cloneMessage(m, true)),
      totalMessages: total,
      hasMoreMessages: start > 0,
      hasNewerMessages: end < total,
      windowMode: 'around',
      reachedTarget: true,
      ...versionMeta,
    };
  }

  async getSessionOutline(sessionId: string, rawCwd?: string): Promise<SessionOutlineResponse> {
    if (this.loadingPromises.has(sessionId) || !this.sessions.has(sessionId)) {
      await this.loadOrGetSession(sessionId, rawCwd, false);
    }
    const state = this.sessions.get(sessionId);
    if (!state) {
      throw new Error(`Session not found: ${sessionId}`);
    }
    this.assertSessionTrusted(state);
    state.lastActiveAt = Date.now();
    const items = buildSessionOutline(state.messages);
    return {
      sessionId: state.sessionId,
      totalMessages: state.messages.length,
      totalTurns: items.length,
      items,
      stateVersion: state.stateVersion,
      ...(this.bootId ? { bootId: this.bootId } : {}),
    };
  }

  async searchSessionMessages(
    sessionId: string,
    rawQuery: string,
    opts?: { scope?: SessionSearchScope; limit?: number; cwd?: string }
  ): Promise<SessionSearchResponse> {
    const query = rawQuery.trim();
    if (!query || query.length > MAX_SESSION_SEARCH_QUERY_CHARS) {
      throw new Error(`Search query must be 1-${MAX_SESSION_SEARCH_QUERY_CHARS} characters`);
    }
    if (this.loadingPromises.has(sessionId) || !this.sessions.has(sessionId)) {
      await this.loadOrGetSession(sessionId, opts?.cwd, false);
    }
    const state = this.sessions.get(sessionId);
    if (!state) {
      throw new Error(`Session not found: ${sessionId}`);
    }
    this.assertSessionTrusted(state);
    state.lastActiveAt = Date.now();
    const scope: SessionSearchScope = opts?.scope === 'user' || opts?.scope === 'assistant' ? opts.scope : 'all';
    const safeLimit = Math.max(
      1,
      Math.min(MAX_SESSION_SEARCH_LIMIT, Math.floor(opts?.limit || DEFAULT_SESSION_SEARCH_LIMIT))
    );
    const { matches, totalMatches, truncated } = searchMessagesInMemory(state.messages, query, scope, safeLimit);
    return {
      sessionId: state.sessionId,
      query,
      scope,
      totalMessages: state.messages.length,
      totalMatches,
      truncated,
      matches,
      stateVersion: state.stateVersion,
      ...(this.bootId ? { bootId: this.bootId } : {}),
    };
  }

  async getToolCallDetail(
    sessionId: string,
    toolCallId: string,
    rawCwd?: string
  ): Promise<ToolCallItem | null> {
    if (!toolCallId) return null;
    if (this.loadingPromises.has(sessionId) || !this.sessions.has(sessionId)) {
      await this.loadOrGetSession(sessionId, rawCwd, false);
    }
    const state = this.sessions.get(sessionId);
    if (!state) {
      throw new Error(`Session not found: ${sessionId}`);
    }
    this.assertSessionTrusted(state);
    state.lastActiveAt = Date.now();
    const found = this.findToolCallInState(state, toolCallId);
    return found ? { ...found } : null;
  }

  private async alignCachedSessionConfigSerialized(
    state: ManagedSessionState,
    preferredConfig?: PreferredSessionConfig
  ): Promise<void> {
    const existingTask = this.alignPromises.get(state.sessionId);
    if (existingTask) return existingTask;

    const beforeSig = state.configOptions.map((o) => `${o.id}=${o.currentValue}`).join('|');
    const task = (async () => {
      if (this.loadedInCurrentAcp.has(state.sessionId)) {
        await this.applyPreferredConfigOptions(state, preferredConfig, false);
      } else {
        this.alignConfigOptionsInMemory(state, preferredConfig);
      }
      const afterSig = state.configOptions.map((o) => `${o.id}=${o.currentValue}`).join('|');
      if (afterSig !== beforeSig) {
        this.broadcastSession(state, {
          type: 'session_delta',
          sessionId: state.sessionId,
          patch: { kind: 'metadata_update', configOptions: state.configOptions },
        });
      }
    })().finally(() => {
      if (this.alignPromises.get(state.sessionId) === task) {
        this.alignPromises.delete(state.sessionId);
      }
    });

    this.alignPromises.set(state.sessionId, task);
    return task;
  }

  private async performLoadOrReload(
    sessionId: string,
    rawCwd?: string,
    forceReload = false,
    preferredConfig?: PreferredSessionConfig
  ): Promise<ManagedSessionState> {
    const startCloseSeq = this.sessionCloseSeq.get(sessionId) ?? 0;
    const previousState = this.sessions.get(sessionId);
    let preservedSubscribers: Set<WebSocket> | undefined;
    let preservedPrefs: PreferredSessionConfig | undefined;
    let preservedModeId: string | undefined;
    if (previousState) {
      preservedSubscribers = new Set(previousState.subscribers);
      const prevModel = previousState.configOptions.find((o) => o.id === 'model' || o.category === 'model')?.currentValue;
      const prevThought = previousState.configOptions.find(
        (o) => o.id === 'thought_level' || o.category === 'thought_level'
      )?.currentValue;
      if (prevModel || prevThought) {
        preservedPrefs = { model: prevModel, thoughtLevel: prevThought };
      }
      preservedModeId = previousState.modes?.currentModeId;
    }

    try {
      if (previousState) {
        this.sessions.delete(sessionId);
      }

      // Explicit manual sync (`forceReload=true`): if this session was cached inside the long-lived
      // `agy acp` process and all other sessions are idle, recycle `agy acp` to pick up external CLI turns
      // without losing other idle sessions' WebSocket subscribers (they auto-rehydrate on next action).
      if (forceReload && this.loadedInCurrentAcp.has(sessionId) && !this.hasAnyActiveWork(sessionId)) {
        this.clearAllLoadedInAcp();
        await this.acp.recycle();
      } else if (previousState && preservedSubscribers) {
        try {
          if (this.loadedInCurrentAcp.has(sessionId) || this.acpCloseFailedSessions.has(sessionId)) {
            await this.closeAcpSessionTracked(sessionId, 5_000);
          }
        } finally {
          // Always clear registration after attempting close so a failed reload still rehydrates on next op (R01-07),
          // while `closeAcpSessionTracked` retains `acpCloseFailedSessions` whenever close outcome is unknown.
          this.markSessionUnloadedInAcp(sessionId);
        }
      }

      if ((this.sessionCloseSeq.get(sessionId) ?? 0) !== startCloseSeq) {
        throw new SessionOperationError('Session was closed while loading', 409);
      }

      const mergedPreferred: PreferredSessionConfig | undefined =
        preservedPrefs || preferredConfig
          ? {
              model: preservedPrefs?.model || preferredConfig?.model,
              thoughtLevel: preservedPrefs?.thoughtLevel || preferredConfig?.thoughtLevel,
            }
          : undefined;
      const loaded = await this.loadSessionFromAcp(
        sessionId,
        rawCwd ?? previousState?.cwd,
        preservedSubscribers,
        mergedPreferred,
        Boolean(preservedPrefs),
        preservedModeId,
        previousState ? previousState.stateVersion + 1 : 0
      );
      if (previousState && previousState !== loaded) {
        previousState.subscribers.clear();
      }
      return loaded;
    } catch (err) {
      // Restore previous healthy in-memory state & subscribers on reload/recycle failure ONLY if
      // the session was not explicitly closed while reloading.
      if (previousState && !this.sessions.has(sessionId) && (this.sessionCloseSeq.get(sessionId) ?? 0) === startCloseSeq) {
        this.sessions.set(sessionId, previousState);
      }
      throw err;
    }
  }

  private async ensureSessionLoadedInAcp(state: ManagedSessionState): Promise<void> {
    this.assertNotDeletingOrDeleted(state.sessionId);
    this.assertSessionTrusted(state);
    await this.waitForInFlightLoad(state.sessionId);
    const pendingClose = this.closingPromises.get(state.sessionId);
    if (pendingClose) {
      await pendingClose;
    }
    this.assertNotDeletingOrDeleted(state.sessionId);
    if (this.sessions.get(state.sessionId) !== state) {
      throw new SessionOperationError(`Session was closed or replaced: ${state.sessionId}`, 409);
    }
    if (this.loadedInCurrentAcp.has(state.sessionId)) return;
    const existingRehydrate = this.rehydratePromises.get(state.sessionId);
    if (existingRehydrate) return existingRehydrate;

    const startCloseSeq = this.sessionCloseSeq.get(state.sessionId) ?? 0;
    const task = (async () => {
      this.assertNotDeletingOrDeleted(state.sessionId);
      const ws = this.assertSessionTrusted(state);
      const prevModel = state.configOptions.find((o) => o.id === 'model' || o.category === 'model')?.currentValue;
      const prevThought = state.configOptions.find(
        (o) => o.id === 'thought_level' || o.category === 'thought_level'
      )?.currentValue;
      const prevModeId = state.modes?.currentModeId;
      const assertRehydrateStillAlive = () => {
        if (
          this.deletingSessionIds.has(state.sessionId) ||
          this.deletedSessionIds.has(state.sessionId) ||
          this.sessions.get(state.sessionId) !== state ||
          (this.sessionCloseSeq.get(state.sessionId) ?? 0) !== startCloseSeq
        ) {
          this.markSessionUnloadedInAcp(state.sessionId);
          void this.closeAcpSessionTracked(state.sessionId, 5_000);
          throw new SessionOperationError(`Session was closed while rehydrating: ${state.sessionId}`, 409);
        }
      };

      const prevDirs = state.additionalDirectories || [];
      const prevConfigSig = state.configOptions.map((o) => `${o.id}=${o.currentValue}`).join('|');

      state.silentRehydrate = true;
      try {
        const supportsAdditionalDirs = this.supportsAcpAdditionalDirectories();
        const storedDirs = this.sessionDirs ? this.getStoredTrustedAdditionalDirs(state.sessionId, ws.path) : [];
        const memDirs = this.getEffectiveAdditionalDirs(state);
        const mountedDirs = supportsAdditionalDirs
          ? (storedDirs.length > 0 ? storedDirs : memDirs)
          : [];
        const loadParams: Record<string, unknown> = {
          sessionId: state.sessionId,
          cwd: ws.path,
          mcpServers: [],
        };
        if (mountedDirs.length > 0 && supportsAdditionalDirs) {
          loadParams.additionalDirectories = mountedDirs;
        }
        const resp = await this.acp.request<{
          sessionId?: string;
          modes?: AcpModesState;
          configOptions?: unknown[];
        }>('session/load', loadParams, 60_000);
        assertRehydrateStillAlive();
        if (resp?.modes) {
          state.modes = { ...resp.modes, availableModes: [...resp.modes.availableModes] };
          state.acpConfirmedModeId = resp.modes.currentModeId;
        }
        if (Array.isArray(resp?.configOptions) && resp.configOptions.length > 0) {
          state.configOptions = normalizeConfigOptions(resp.configOptions);
        }
        this.loadedInCurrentAcp.add(state.sessionId);
        state.acpConfirmedAdditionalDirectories = [...mountedDirs];

        let dirsChanged = false;
        let nextDirsVer: number | undefined;
        if (!this.areSameDirLists(prevDirs, mountedDirs)) {
          state.additionalDirectories = mountedDirs;
          nextDirsVer = this.bumpAdditionalDirsVersion(state);
          dirsChanged = true;
        } else {
          state.additionalDirectories = mountedDirs;
        }

        // Re-apply the session's previous model / thought_level / mode after ACP process rehydrate.
        // Note: when `session/load` omits optional `modes`, `acpConfirmedModeId` stays `null` so we
        // still explicitly confirm `prevModeId` on the new ACP process via `session/set_mode` (R06 P2-02).
        if (prevModel || prevThought) {
          await this.applyPreferredConfigOptions(
            state,
            { model: prevModel, thoughtLevel: prevThought },
            true
          );
          assertRehydrateStillAlive();
        }
        if (
          prevModeId &&
          state.modes &&
          (state.modes.currentModeId !== prevModeId ||
            (state.acpConfirmedModeId !== prevModeId && state.modes.availableModes.length > 1)) &&
          state.modes.availableModes.some((m) => m.id === prevModeId)
        ) {
          try {
            await this.acp.request('session/set_mode', { sessionId: state.sessionId, modeId: prevModeId });
            assertRehydrateStillAlive();
            state.modes = { ...state.modes, currentModeId: prevModeId };
            state.acpConfirmedModeId = prevModeId;
          } catch (err) {
            if (err instanceof SessionOperationError) throw err;
            assertRehydrateStillAlive();
            // Keep ACP's authoritative returned mode (or unconfirmed null) so strict callers fail closed
          }
        }
        assertRehydrateStillAlive();

        const modesChanged = Boolean(resp?.modes && state.modes?.currentModeId !== prevModeId);
        const configChanged =
          state.configOptions.map((o) => `${o.id}=${o.currentValue}`).join('|') !== prevConfigSig;
        if (dirsChanged || modesChanged || configChanged) {
          this.broadcastSession(state, {
            type: 'session_delta',
            sessionId: state.sessionId,
            patch: {
              kind: 'metadata_update',
              ...(dirsChanged
                ? {
                    additionalDirectories: mountedDirs,
                    additionalDirectoriesVersion: nextDirsVer,
                  }
                : {}),
              ...(modesChanged && state.modes ? { modes: state.modes } : {}),
              ...(configChanged ? { configOptions: state.configOptions } : {}),
            },
          });
        }
      } finally {
        state.silentRehydrate = false;
      }
    })().finally(() => {
      if (this.rehydratePromises.get(state.sessionId) === task) {
        this.rehydratePromises.delete(state.sessionId);
      }
    });

    this.rehydratePromises.set(state.sessionId, task);
    return task;
  }

  private async loadSessionFromAcp(
    sessionId: string,
    rawCwd?: string,
    preservedSubscribers?: Set<WebSocket>,
    preferredConfig?: PreferredSessionConfig,
    callerTakesPrecedence = false,
    preservedModeId?: string,
    initialStateVersion = 0,
    fallbackMeta?: { configOptions?: AcpConfigOption[]; modes?: AcpModesState },
    strictPreservedMode = false
  ): Promise<ManagedSessionState> {
    const startCloseSeq = this.sessionCloseSeq.get(sessionId) ?? 0;
    const pendingClose = this.closingPromises.get(sessionId);
    if (pendingClose) {
      await pendingClose;
    }
    this.assertNotDeletingOrDeleted(sessionId);
    if ((this.sessionCloseSeq.get(sessionId) ?? 0) !== startCloseSeq) {
      throw new SessionOperationError('Session was closed while loading', 409);
    }

    let authoritativeCwd = this.knownSessionCwds.get(sessionId);
    let knownTitle = this.knownTitles.get(sessionId) || '';
    if (!authoritativeCwd || !knownTitle) {
      const all = await this.listSessions(undefined, true);
      this.assertNotDeletingOrDeleted(sessionId);
      if ((this.sessionCloseSeq.get(sessionId) ?? 0) !== startCloseSeq) {
        throw new SessionOperationError('Session was closed while loading', 409);
      }
      const found = all.find((s) => s.sessionId === sessionId);
      if (!found && !authoritativeCwd && !rawCwd) {
        throw new Error(`Session not found: ${sessionId}`);
      }
      if (found?.cwd) {
        authoritativeCwd = found.cwd;
        this.knownSessionCwds.set(sessionId, found.cwd);
      }
      if (found?.title && found.title !== 'Untitled session') {
        knownTitle = found.title;
      }
    }

    if (authoritativeCwd && rawCwd && normalizeWorkspacePath(rawCwd) !== normalizeWorkspacePath(authoritativeCwd)) {
      throw new WorkspaceError(
        `Session workspace mismatch: requested ${toNativePath(rawCwd)} does not match session workspace`,
        403
      );
    }

    const resolvedCwd = authoritativeCwd || rawCwd || '';
    const ws = this.workspaces.assertTrusted(resolvedCwd);
    this.knownSessionCwds.set(sessionId, ws.path);
    const prevHighest = this.lastSessionStateVersion.get(sessionId);
    const monotonicInitVer = Math.max(initialStateVersion, prevHighest !== undefined ? prevHighest + 1 : 0);
    const state = this.createEmptyState(sessionId, ws.path, monotonicInitVer);
    const supportsAdditionalDirs = this.supportsAcpAdditionalDirectories();
    const storedAdditionalDirs = this.getStoredTrustedAdditionalDirs(sessionId, ws.path);
    const mountedAdditionalDirs = supportsAdditionalDirs ? storedAdditionalDirs : [];
    state.additionalDirectories = mountedAdditionalDirs;
    this.bumpAdditionalDirsVersion(state);
    this.recordSessionStateVersion(sessionId, state.stateVersion);
    state.title = knownTitle;
    if (preservedSubscribers) {
      for (const sub of preservedSubscribers) {
        if (sub.readyState === sub.OPEN) {
          const desired = this.socketDesiredSubs.get(sub);
          if (!desired || desired.has(sessionId)) {
            state.subscribers.add(sub);
          }
        }
      }
    }
    state.isReplaying = true;
    state.lastActiveAt = Date.now();
    this.sessions.set(sessionId, state);

    const assertStillAlive = (acpLoaded: boolean) => {
      if (
        this.deletingSessionIds.has(sessionId) ||
        this.deletedSessionIds.has(sessionId) ||
        (this.sessionCloseSeq.get(sessionId) ?? 0) !== startCloseSeq ||
        this.sessions.get(sessionId) !== state
      ) {
        this.markSessionUnloadedInAcp(sessionId);
        if (acpLoaded) {
          void this.closeAcpSessionTracked(sessionId, 5_000);
        }
        throw new SessionOperationError('Session was closed while loading', 409);
      }
    };

    try {
      const loadParams: Record<string, unknown> = {
        sessionId,
        cwd: ws.path,
        mcpServers: [],
      };
      if (mountedAdditionalDirs.length > 0 && supportsAdditionalDirs) {
        loadParams.additionalDirectories = mountedAdditionalDirs;
      }
      const resp = await this.acp.request<{
        sessionId?: string;
        modes?: AcpModesState;
        configOptions?: unknown[];
      }>('session/load', loadParams, 60_000);
      assertStillAlive(true);

      if (resp?.modes) {
        state.modes = resp.modes;
        state.acpConfirmedModeId = resp.modes.currentModeId;
      }
      if (Array.isArray(resp?.configOptions)) {
        state.configOptions = normalizeConfigOptions(resp.configOptions);
      }
      if (state.configOptions.length === 0 && fallbackMeta?.configOptions && fallbackMeta.configOptions.length > 0) {
        state.configOptions = fallbackMeta.configOptions.map((o) => ({ ...o, options: [...o.options] }));
      }
      if (!state.modes && fallbackMeta?.modes) {
        state.modes = { ...fallbackMeta.modes, availableModes: [...fallbackMeta.modes.availableModes] };
      }
      if (state.configOptions.length > 0 && !this.lastKnownConfigOptions) {
        this.lastKnownConfigOptions = state.configOptions.map((o) => ({ ...o, options: [...o.options] }));
      }
      if (state.modes && !this.lastKnownModes) {
        this.lastKnownModes = { ...state.modes, availableModes: [...state.modes.availableModes] };
      }
      this.loadedInCurrentAcp.add(sessionId);
      state.acpConfirmedAdditionalDirectories = [...mountedAdditionalDirs];
      state.isReplaying = false;
      state.lastActiveAt = Date.now();
      const [, , timingResult] = await Promise.all([
        this.waitForInitialMeta(state, this.initialMetaWaitMs),
        this.hydrateHistoricalUploadedImages(state),
        this.hydrateSessionTiming(state),
      ]);
      assertStillAlive(true);
      if (timingResult.trailingCompactPending) {
        state.compactPendingUsageClear = true;
        if (state.usage) {
          state.usage = { ...state.usage, staleAfterCompact: true };
        }
      }
      await this.applyPreferredConfigOptions(state, preferredConfig, callerTakesPrecedence);
      assertStillAlive(true);
      if (preservedModeId) {
        if (state.modes && state.modes.availableModes.some((m) => m.id === preservedModeId)) {
          if (state.modes.currentModeId !== preservedModeId || state.acpConfirmedModeId !== preservedModeId) {
            if (strictPreservedMode) {
              await this.applyModeOnAcp(state, preservedModeId, false);
            } else {
              await this.applyModeOnAcp(state, preservedModeId, false).catch(() => {});
            }
          }
        } else if (strictPreservedMode) {
          throw new SessionOperationError(`当前会话不支持请求的安全模式：${preservedModeId}`, 409);
        }
      } else {
        await this.syncSessionModeFromSettings(state);
      }
      assertStillAlive(true);
      this.evictIdleSessionsIfNeeded(sessionId);
      if (state.subscribers.size > 0) {
        if (!this.isCwdCurrentlyTrusted(state.cwd)) {
          this.revokeUntrustedSession(state);
        }
      }
      if (state.subscribers.size > 0 && this.sessions.get(sessionId) === state) {
        const snapshotCache = new Map<string, string>();
        for (const ws of Array.from(state.subscribers)) {
          if (!this.canSendToSocket(ws)) {
            state.subscribers.delete(ws);
            continue;
          }
          const desired = this.socketDesiredSubs.get(ws);
          if (desired && !desired.has(sessionId)) {
            state.subscribers.delete(ws);
            continue;
          }
          if (this.skipReloadSnapshotSubs.get(ws)?.has(sessionId)) {
            continue;
          }
          const limit = this.subscriberLimits.get(ws)?.get(sessionId) ?? 'auto';
          const cacheKey = limit === undefined ? 'all' : String(limit);
          let serialized = snapshotCache.get(cacheKey);
          if (!serialized) {
            serialized = JSON.stringify({
              type: 'session_snapshot',
              snapshot: this.buildSnapshot(state, limit),
              ...(this.bootId ? { bootId: this.bootId } : {}),
            } satisfies ServerWsMessage);
            snapshotCache.set(cacheKey, serialized);
          }
          ws.send(serialized);
          let sentMap = this.lastReloadSnapshotSent.get(ws);
          if (!sentMap) {
            sentMap = new Map();
            this.lastReloadSnapshotSent.set(ws, sentMap);
          }
          sentMap.set(sessionId, {
            state,
            stateVersion: state.stateVersion,
            messageCount: state.messages.length,
            limit,
          });
        }
      }
      return state;
    } catch (err) {
      if (this.sessions.get(sessionId) === state) {
        this.sessions.delete(sessionId);
      }
      throw err;
    }
  }

  private evictIdleSessionsIfNeeded(keepSessionId?: string): void {
    if (this.sessions.size <= this.maxIdleSessions) return;
    const candidates = Array.from(this.sessions.values())
      .filter(
        (s) =>
          s.sessionId !== keepSessionId &&
          !s.isRunning &&
          !s.isReplaying &&
          !s.silentRehydrate &&
          !this.loadingPromises.has(s.sessionId) &&
          !this.rehydratePromises.has(s.sessionId) &&
          !this.closingPromises.has(s.sessionId) &&
          s.pendingPermissions.size === 0 &&
          s.pendingElicitations.size === 0 &&
          s.subscribers.size === 0
      )
      .sort((a, b) => a.lastActiveAt - b.lastActiveAt);

    for (const st of candidates) {
      if (this.sessions.size <= this.maxIdleSessions) break;
      this.clearTextIdleTimer(st.sessionId);
      this.recordSessionStateVersion(st.sessionId, st.stateVersion);
      this.sessions.delete(st.sessionId);
      const wasLoadedInAcp = this.markSessionUnloadedInAcp(st.sessionId);
      if (wasLoadedInAcp || this.acpCloseFailedSessions.has(st.sessionId)) {
        void this.closeAcpSessionTracked(st.sessionId, 5_000);
      }
    }
  }

  private cleanupSessionSubscriptionForSocket(ws: WebSocket, sessionId: string, expectedSeq?: number): void {
    if (expectedSeq !== undefined && this.socketSubSeq.get(ws)?.get(sessionId) !== expectedSeq) {
      return;
    }
    this.socketDesiredSubs.get(ws)?.delete(sessionId);
    this.subscriberLimits.get(ws)?.delete(sessionId);
    this.lastReloadSnapshotSent.get(ws)?.delete(sessionId);
    this.skipReloadSnapshotSubs.get(ws)?.delete(sessionId);
  }

  async closeSession(sessionId: string): Promise<void> {
    this.sessionCloseSeq.set(sessionId, (this.sessionCloseSeq.get(sessionId) ?? 0) + 1);
    this.clearTextIdleTimer(sessionId);
    const state = this.sessions.get(sessionId);
    if (state) {
      const wasRunning = state.isRunning || (state.activePromptTokens?.size ?? state.activePromptCount) > 0;
      state.turnEpoch = (state.turnEpoch ?? 0) + 1;
      state.activePromptTokens?.clear();
      state.activePromptCount = 0;

      for (const [reqId, entry] of state.pendingPermissions.entries()) {
        state.pendingPermissions.delete(reqId);
        try {
          entry.respond({ outcome: { outcome: 'cancelled' } });
        } finally {
          this.broadcastGlobal({ type: 'permission_resolved', sessionId, requestId: reqId });
        }
      }
      for (const [reqId, entry] of state.pendingElicitations.entries()) {
        state.pendingElicitations.delete(reqId);
        try {
          entry.respond({ action: 'cancel' });
        } finally {
          this.broadcastGlobal({ type: 'elicitation_resolved', sessionId, requestId: reqId });
        }
      }

      for (const ws of Array.from(state.subscribers)) {
        this.socketDesiredSubs.get(ws)?.delete(sessionId);
        this.subscriberLimits.get(ws)?.delete(sessionId);
        this.lastReloadSnapshotSent.get(ws)?.delete(sessionId);
        this.skipReloadSnapshotSubs.get(ws)?.delete(sessionId);
        this.bumpSocketSubSeq(ws, sessionId);
      }
      state.subscribers.clear();

      if (wasRunning) {
        if (typeof this.acp.notifyIfConnected === 'function') {
          try {
            this.acp.notifyIfConnected('session/cancel', { sessionId });
          } catch {
            // best-effort cancel on close
          }
        } else if (this.acp.getStatus().connected) {
          void this.acp.notify('session/cancel', { sessionId }).catch(() => {});
        }
        const closedAt = new Date().toISOString();
        state.isRunning = false;
        this.finalizeActiveTurn(state, 'cancelled');
        this.broadcastSessionRunState(state, false, 'cancelled', closedAt);
      }
      this.sessions.delete(sessionId);
    }

    // Always clean up per-session side tables and attachments regardless of whether state was still cached
    this.recentTurnFinishes.delete(sessionId);
    this.recentSessionReads.delete(sessionId);
    this.sessionPreferredConfig.delete(sessionId);
    this.attachments?.revokeBySession(sessionId);
    const promptPrefix = `${sessionId}:`;
    for (const key of Array.from(this.promptIdempotency.keys())) {
      if (key.startsWith(promptPrefix)) {
        this.promptIdempotency.delete(key);
      }
    }
    for (const [key, entry] of Array.from(this.createSessionIdempotency.entries())) {
      if (entry.status === 'created' && entry.sessionId === sessionId) {
        this.createSessionIdempotency.delete(key);
      }
    }
    for (const [key, entry] of Array.from(this.forkSessionIdempotency.entries())) {
      if (
        key.startsWith(promptPrefix) ||
        ((entry.status === 'forked' || entry.status === 'fork_created') && entry.sessionId === sessionId)
      ) {
        this.forkSessionIdempotency.delete(key);
      }
    }

    const pendingClose = this.closingPromises.get(sessionId);
    if (pendingClose) {
      await pendingClose;
      return;
    }

    const wasLoaded = this.markSessionUnloadedInAcp(sessionId);
    if (!state && !wasLoaded && !this.acpCloseFailedSessions.has(sessionId)) return;

    const closeTask = this.acp
      .request('session/close', { sessionId }, 10_000)
      .then(() => {
        this.acpCloseFailedSessions.delete(sessionId);
      })
      .catch((err) => {
        this.recordAcpCloseError(sessionId, err);
      })
      .finally(() => {
        if (this.closingPromises.get(sessionId) === closeTask) {
          this.closingPromises.delete(sessionId);
        }
      });
    this.closingPromises.set(sessionId, closeTask);
    await closeTask;
  }

  async subscribe(
    ws: WebSocket,
    sessionId: string,
    skipSnapshot = false,
    preferredConfig?: PreferredSessionConfig,
    messageLimit: SessionMessageLimit = 'auto'
  ): Promise<void> {
    if (ws.readyState !== ws.OPEN) return;
    if (this.deletedSessionIds.has(sessionId)) {
      this.sendWs(ws, {
        type: 'session_deleted',
        sessionId,
      });
      return;
    }
    if (this.deletingSessionIds.has(sessionId)) {
      this.sendWs(ws, {
        type: 'error',
        sessionId,
        message: '该会话正在删除中，请稍候',
      });
      return;
    }
    const effectiveLimit: SessionMessageLimit = messageLimit === 0 ? undefined : messageLimit;
    let limitMap = this.subscriberLimits.get(ws);
    if (!limitMap) {
      limitMap = new Map<string, SessionMessageLimit>();
      this.subscriberLimits.set(ws, limitMap);
    }
    limitMap.set(sessionId, effectiveLimit);
    let desired = this.socketDesiredSubs.get(ws);
    if (!desired) {
      desired = new Set<string>();
      this.socketDesiredSubs.set(ws, desired);
    }
    desired.add(sessionId);
    const seq = this.bumpSocketSubSeq(ws, sessionId);
    let markedSkipReload = false;

    try {
      const state = this.sessions.get(sessionId);
      if (state && !state.isReplaying && !this.loadingPromises.has(sessionId)) {
        this.assertSessionTrusted(state);
        if (!this.isSocketSubDesired(ws, sessionId, seq)) return;
        state.subscribers.add(ws);
        state.lastActiveAt = Date.now();
        if (!skipSnapshot) {
          this.sendWs(ws, { type: 'session_snapshot', snapshot: this.buildSnapshot(state, effectiveLimit) });
        }
        return;
      }

      if (skipSnapshot && this.loadingPromises.has(sessionId)) {
        let skipMap = this.skipReloadSnapshotSubs.get(ws);
        if (!skipMap) {
          skipMap = new Map<string, number>();
          this.skipReloadSnapshotSubs.set(ws, skipMap);
        }
        skipMap.set(sessionId, seq);
        markedSkipReload = true;
      }

      await this.loadOrGetSession(sessionId, undefined, false, preferredConfig, effectiveLimit);

      // Guard against a concurrent forceReload starting right after loadOrGetSession resolved
      while (this.loadingPromises.has(sessionId)) {
        if (!this.isSocketSubDesired(ws, sessionId, seq)) return;
        try {
          await this.loadingPromises.get(sessionId);
        } catch {
          break;
        }
      }

      if (!this.isSocketSubDesired(ws, sessionId, seq)) return;
      const loaded = this.sessions.get(sessionId);
      if (!loaded || loaded.isReplaying) {
        this.cleanupSessionSubscriptionForSocket(ws, sessionId, seq);
        return;
      }

      this.assertSessionTrusted(loaded);
      loaded.subscribers.add(ws);
      loaded.lastActiveAt = Date.now();

      if (!skipSnapshot) {
        const sentMeta = this.lastReloadSnapshotSent.get(ws)?.get(sessionId);
        if (
          sentMeta &&
          sentMeta.state === loaded &&
          sentMeta.stateVersion === loaded.stateVersion &&
          sentMeta.messageCount === loaded.messages.length &&
          sentMeta.limit === effectiveLimit
        ) {
          this.lastReloadSnapshotSent.get(ws)?.delete(sessionId);
          return;
        }
        // Rebuild snapshot AFTER adding ws to subscribers so deltas arriving while loadOrGetSession resolved are included (R49-02)
        this.sendWs(ws, {
          type: 'session_snapshot',
          snapshot: this.buildSnapshot(loaded, effectiveLimit),
        });
      }
    } catch (err) {
      this.cleanupSessionSubscriptionForSocket(ws, sessionId, seq);
      throw err;
    } finally {
      if (markedSkipReload) {
        const skipMap = this.skipReloadSnapshotSubs.get(ws);
        if (skipMap?.get(sessionId) === seq) {
          skipMap.delete(sessionId);
        }
      }
    }
  }

  getCachedSnapshot(sessionId: string, messageLimit: SessionMessageLimit = 'auto'): SessionSnapshot | null {
    const state = this.sessions.get(sessionId);
    if (!state || state.isReplaying || this.loadingPromises.has(sessionId)) return null;
    if (!this.isCwdCurrentlyTrusted(state.cwd)) {
      this.revokeUntrustedSession(state);
      return null;
    }
    const effectiveLimit: SessionMessageLimit = messageLimit === 0 ? undefined : messageLimit;
    return this.buildSnapshot(state, effectiveLimit);
  }

  /**
   * Returns all currently pending permission approvals and elicitation forms across all loaded sessions
   * so freshly refreshed or reconnected clients immediately restore every waiting popup & badge.
   */
  getAllPendingInteractions(): {
    permissions: PendingPermission[];
    elicitations: PendingElicitation[];
  } {
    const permissions: PendingPermission[] = [];
    const elicitations: PendingElicitation[] = [];
    for (const s of this.sessions.values()) {
      if (!this.isCwdCurrentlyTrusted(s.cwd)) {
        this.revokeUntrustedSession(s);
        continue;
      }
      for (const entry of s.pendingPermissions.values()) {
        permissions.push(entry.permission);
      }
      for (const entry of s.pendingElicitations.values()) {
        elicitations.push(entry.elicitation);
      }
    }
    return { permissions, elicitations };
  }

  /**
   * Read-only list of currently running trusted session IDs (used by background quota refreshers).
   */
  getRunningSessionIds(): string[] {
    const ids: string[] = [];
    for (const s of this.sessions.values()) {
      if (s.isRunning && this.isCwdCurrentlyTrusted(s.cwd)) {
        ids.push(s.sessionId);
      }
    }
    return ids;
  }

  /**
   * Returns currently running trusted sessions and bounded recent turn finishes
   * for initial WebSocket hydration and reconnect reconciliation.
   */
  getRunningSessionsSync(): {
    runningSessionIds: string[];
    recentFinishes: SessionFinishNotice[];
    recentReads: SessionReadNotice[];
  } {
    const runningSessionIds: string[] = [];
    const runningSet = new Set<string>();
    for (const s of this.sessions.values()) {
      if (!this.isCwdCurrentlyTrusted(s.cwd)) {
        this.revokeUntrustedSession(s);
        continue;
      }
      if (s.isRunning) {
        runningSessionIds.push(s.sessionId);
        runningSet.add(s.sessionId);
        this.recentTurnFinishes.delete(s.sessionId);
      }
    }

    const recentFinishes: SessionFinishNotice[] = [];
    for (const [sid, entry] of Array.from(this.recentTurnFinishes.entries())) {
      if (runningSet.has(sid)) {
        this.recentTurnFinishes.delete(sid);
        continue;
      }
      if (!this.isCwdCurrentlyTrusted(entry.cwd)) {
        this.recentTurnFinishes.delete(sid);
        continue;
      }
      recentFinishes.push({
        sessionId: sid,
        turnStatus: entry.turnStatus,
        finishedAt: entry.finishedAt,
      });
    }

    const recentReads: SessionReadNotice[] = [];
    for (const [sid, entry] of Array.from(this.recentSessionReads.entries())) {
      if (!this.isCwdCurrentlyTrusted(entry.cwd)) {
        this.recentSessionReads.delete(sid);
        continue;
      }
      recentReads.push({
        sessionId: sid,
        readAt: entry.readAt,
      });
    }

    return { runningSessionIds, recentFinishes, recentReads };
  }

  /**
   * Marks a trusted session as read by an active foreground client and broadcasts `session_read`
   * across all authorized devices (desktop + mobile) so unread badges clear consistently.
   */
  markSessionRead(sessionId: string): boolean {
    if (!sessionId) return false;
    const state = this.sessions.get(sessionId);
    const cwd = state?.cwd || this.knownSessionCwds.get(sessionId) || '';
    if (!cwd || !this.isCwdCurrentlyTrusted(cwd)) {
      if (state) this.revokeUntrustedSession(state);
      this.recentTurnFinishes.delete(sessionId);
      this.recentSessionReads.delete(sessionId);
      return false;
    }
    const readAt = new Date().toISOString();
    this.recentTurnFinishes.delete(sessionId);
    this.recentSessionReads.delete(sessionId);
    this.recentSessionReads.set(sessionId, { readAt, cwd });
    while (this.recentSessionReads.size > MAX_RECENT_SESSION_READS) {
      const oldestKey = this.recentSessionReads.keys().next().value;
      if (oldestKey === undefined) break;
      this.recentSessionReads.delete(oldestKey);
    }
    this.broadcastGlobal({
      type: 'session_read',
      sessionId,
      readAt,
    });
    return true;
  }

  private recordTurnFinish(
    sessionId: string,
    cwd: string,
    turnStatus: TurnFinishStatus,
    finishedAt: string
  ): void {
    this.recentTurnFinishes.delete(sessionId);
    this.recentTurnFinishes.set(sessionId, { turnStatus, finishedAt, cwd });
    while (this.recentTurnFinishes.size > MAX_RECENT_TURN_FINISHES) {
      const oldestKey = this.recentTurnFinishes.keys().next().value;
      if (oldestKey === undefined) break;
      this.recentTurnFinishes.delete(oldestKey);
    }
  }

  private broadcastSessionRunState(
    state: ManagedSessionState,
    isRunning: boolean,
    turnStatus?: TurnFinishStatus,
    updatedAt = new Date().toISOString(),
    opts?: { skipRunningChangeHook?: boolean }
  ): void {
    if (!this.isCwdCurrentlyTrusted(state.cwd)) {
      this.revokeUntrustedSession(state);
      return;
    }
    if (isRunning) {
      this.recentTurnFinishes.delete(state.sessionId);
    } else if (turnStatus) {
      this.recordTurnFinish(state.sessionId, state.cwd, turnStatus, updatedAt);
    }
    const resolvedTitle = (
      this.sessionMeta?.get(state.sessionId)?.title ||
      state.title ||
      this.knownTitles.get(state.sessionId) ||
      ''
    ).trim();
    const workspaceName = state.cwd ? path.basename(state.cwd) || state.cwd : '';
    this.broadcastGlobal({
      type: 'session_run_state',
      sessionId: state.sessionId,
      isRunning,
      ...(turnStatus ? { turnStatus } : {}),
      ...(resolvedTitle ? { title: resolvedTitle } : {}),
      ...(workspaceName ? { workspaceName } : {}),
      updatedAt,
    });
    if (!opts?.skipRunningChangeHook) {
      this.onRunningStateChanged?.();
    }
  }

  unsubscribe(ws: WebSocket, sessionId: string): void {
    this.socketDesiredSubs.get(ws)?.delete(sessionId);
    this.subscriberLimits.get(ws)?.delete(sessionId);
    this.skipReloadSnapshotSubs.get(ws)?.delete(sessionId);
    this.lastReloadSnapshotSent.get(ws)?.delete(sessionId);
    this.bumpSocketSubSeq(ws, sessionId);
    this.sessions.get(sessionId)?.subscribers.delete(ws);
  }

  async sendPrompt(
    sessionId: string,
    text: string,
    images: ImageAttachment[] = [],
    attachmentIds: string[] = [],
    rawCwd?: string,
    preferredConfig?: PreferredSessionConfig,
    clientMessageId?: string,
    preferredMode?: string
  ): Promise<void> {
    const { completion } = await this.acceptAndStartPrompt(
      sessionId,
      text,
      images,
      attachmentIds,
      rawCwd,
      preferredConfig,
      clientMessageId,
      preferredMode
    );
    await completion;
  }

  private prunePromptIdempotency(nowMs: number): void {
    const ttlMs = 15 * 60 * 1000;
    for (const [key, entry] of this.promptIdempotency.entries()) {
      if (entry.status === 'completed' && nowMs - entry.completedAt > ttlMs) {
        this.promptIdempotency.delete(key);
      }
    }
    if (this.promptIdempotency.size > 500) {
      for (const [key, entry] of this.promptIdempotency.entries()) {
        if (this.promptIdempotency.size <= 400) break;
        if (entry.status === 'completed') {
          this.promptIdempotency.delete(key);
        }
      }
    }
  }

  /**
   * Validates inputs & every attachment upfront, auto-loads the session if evicted/unloaded,
   * deduplicates retries via `clientMessageId`, appends the user message, broadcasts
   * `message_append` + versioned `running_state`, and immediately returns an ACK while the
   * long-running ACP `session/prompt` turn runs asynchronously.
   */
  async acceptAndStartPrompt(
    sessionId: string,
    text: string,
    images: ImageAttachment[] = [],
    attachmentIds: string[] = [],
    rawCwd?: string,
    preferredConfig?: PreferredSessionConfig,
    clientMessageId?: string,
    preferredMode?: string
  ): Promise<{ message: ChatMessage; reloaded: boolean; stateVersion: number; completion: Promise<void> }> {
    this.assertNotDeletingOrDeleted(sessionId);
    const cleanIdemId = clientMessageId?.trim() || undefined;
    if (cleanIdemId) {
      this.prunePromptIdempotency(Date.now());
      const idemKey = `${sessionId}:${cleanIdemId}`;
      const existing = this.promptIdempotency.get(idemKey);
      if (existing) {
        const cachedState = this.sessions.get(sessionId);
        if (cachedState) {
          this.assertSessionTrusted(cachedState);
        } else {
          const knownCwd = this.knownSessionCwds.get(sessionId) || rawCwd;
          if (knownCwd) {
            this.workspaces.assertTrusted(knownCwd);
          }
        }
        if (existing.status === 'pending') {
          return existing.promise;
        }
        return {
          message: cloneMessage(existing.message),
          reloaded: existing.reloaded,
          stateVersion: existing.stateVersion,
          completion: existing.completion,
        };
      }

      const task = this.executeAcceptAndStartPrompt(
        sessionId,
        text,
        images,
        attachmentIds,
        rawCwd,
        preferredConfig,
        cleanIdemId,
        preferredMode
      ).then(
        (res) => {
          const runningEntry = {
            status: 'running' as const,
            message: cloneMessage(res.message),
            reloaded: res.reloaded,
            stateVersion: res.stateVersion,
            completion: res.completion,
            acceptedAt: Date.now(),
          };
          this.promptIdempotency.set(idemKey, runningEntry);
          void res.completion
            .catch(() => {})
            .finally(() => {
              const cur = this.promptIdempotency.get(idemKey);
              if (cur === runningEntry) {
                const finishedAt = Date.now();
                this.promptIdempotency.set(idemKey, {
                  status: 'completed',
                  message: cur.message,
                  reloaded: cur.reloaded,
                  stateVersion: cur.stateVersion,
                  completion: cur.completion,
                  acceptedAt: cur.acceptedAt,
                  completedAt: finishedAt,
                });
                this.prunePromptIdempotency(finishedAt);
              }
            });
          return res;
        },
        (err) => {
          if (this.promptIdempotency.get(idemKey)?.status === 'pending') {
            this.promptIdempotency.delete(idemKey);
          }
          throw err;
        }
      );

      this.promptIdempotency.set(idemKey, { status: 'pending', promise: task });
      return task;
    }

    return this.executeAcceptAndStartPrompt(
      sessionId,
      text,
      images,
      attachmentIds,
      rawCwd,
      preferredConfig,
      undefined,
      preferredMode
    );
  }

  private async executeAcceptAndStartPrompt(
    sessionId: string,
    text: string,
    images: ImageAttachment[] = [],
    attachmentIds: string[] = [],
    rawCwd?: string,
    preferredConfig?: PreferredSessionConfig,
    clientMessageId?: string,
    preferredMode?: string
  ): Promise<{ message: ChatMessage; reloaded: boolean; stateVersion: number; completion: Promise<void> }> {
    const trimmed = text.trim();
    this.assertNotDeletingOrDeleted(sessionId);
    const loadedAttachments: Array<{ meta: StoredAttachment; buf: Buffer }> = [];
    const pinnedAttachmentIds: string[] = [];
    let unpinned = false;
    const unpinAttachments = () => {
      if (unpinned || pinnedAttachmentIds.length === 0 || !this.attachments) return;
      unpinned = true;
      for (const attId of pinnedAttachmentIds) {
        this.attachments.unpin(attId);
      }
    };

    // Capture close generation AND register prompt-startup busy state BEFORE any async I/O
    // (including disk attachment reads) so `closeSession` during attachment reading invalidates
    // this request and maintenance/UpdateService busy checks never misclassify it as idle (R07 P2-01/02, R08 P2-03).
    const enqueueCloseSeq = this.sessionCloseSeq.get(sessionId) ?? 0;
    this.activePromptStartCount += 1;

    try {
      if (attachmentIds.length > 0) {
        if (!this.attachments) {
          throw new AttachmentError('附件存储不可用，无法发送包含附件的消息', 503);
        }
        const seen = new Set<string>();
        const missingItems: string[] = [];
        for (const id of attachmentIds) {
          if (seen.has(id)) continue;
          seen.add(id);
          const found = this.attachments.get(id);
          if (!found) {
            missingItems.push(id);
            continue;
          }
          const needsDiskPin =
            found.kind !== 'image' && !(found.isText && found.size <= INLINE_TEXT_MAX_BYTES);
          if (needsDiskPin && this.attachments.pin(found.attachmentId)) {
            pinnedAttachmentIds.push(found.attachmentId);
          }
          const buf = await this.attachments.readBuffer(found.attachmentId);
          if ((this.sessionCloseSeq.get(sessionId) ?? 0) !== enqueueCloseSeq) {
            throw new SessionOperationError(`Session was closed before prompt started: ${sessionId}`, 409);
          }
          if (!buf) {
            missingItems.push(`${found.name} (${found.attachmentId})`);
            continue;
          }
          loadedAttachments.push({ meta: found, buf });
        }
        if (missingItems.length > 0) {
          throw new AttachmentError(
            `以下附件已失效或无法读取，请重新上传后再发送：${missingItems.join('、')}`,
            400
          );
        }
      }

      if (!trimmed && images.length === 0 && loadedAttachments.length === 0) {
        throw new Error('Prompt cannot be empty');
      }

      if ((this.sessionCloseSeq.get(sessionId) ?? 0) !== enqueueCloseSeq) {
        throw new SessionOperationError(`Session was closed before prompt started: ${sessionId}`, 409);
      }

      // Coordinate session load, directory updates/shrinks, mode enforcement, and running-state
      // registration per session so concurrent PUT /directories and prompt starts never overlap,
      // while releasing the critical section immediately after dispatching `session/prompt` so
      // mid-turn steering remains unblocked when directories have not changed.
      const started = await this.runSessionControlSerialized(sessionId, async () => {
          this.assertNotDeletingOrDeleted(sessionId);
          if ((this.sessionCloseSeq.get(sessionId) ?? 0) !== enqueueCloseSeq) {
            throw new SessionOperationError(`Session was closed before prompt started: ${sessionId}`, 409);
          }

          // Share the same cold-load barrier with concurrent GET / subscribe so we never issue a duplicate session/load
          const waitedInFlightLoad = await this.waitForInFlightLoad(sessionId);
          if ((this.sessionCloseSeq.get(sessionId) ?? 0) !== enqueueCloseSeq) {
            throw new SessionOperationError(`Session was closed before prompt started: ${sessionId}`, 409);
          }

          // Auto-load session when not yet in memory (e.g. after server restart or idle eviction)
          let reloaded = waitedInFlightLoad;
          let state = this.sessions.get(sessionId);
          if (!state) {
            reloaded = true;
            await this.loadOrGetSession(sessionId, rawCwd, false, preferredConfig);
            state = this.sessions.get(sessionId);
            if (!state || (this.sessionCloseSeq.get(sessionId) ?? 0) !== enqueueCloseSeq) {
              throw new SessionOperationError(
                (this.sessionCloseSeq.get(sessionId) ?? 0) !== enqueueCloseSeq
                  ? `Session was closed before prompt started: ${sessionId}`
                  : `Session not loaded: ${sessionId}`,
                (this.sessionCloseSeq.get(sessionId) ?? 0) !== enqueueCloseSeq ? 409 : 404
              );
            }
          } else {
            this.assertSessionTrusted(state);
          }

          const promptStartCloseSeq = enqueueCloseSeq;
          const assertPromptSessionAlive = () => {
            if (
              this.sessions.get(sessionId) !== state ||
              (this.sessionCloseSeq.get(sessionId) ?? 0) !== promptStartCloseSeq
            ) {
              throw new SessionOperationError(`Session was closed before prompt started: ${sessionId}`, 409);
            }
          };

          // Converge directory tightening, cold ACP rehydration, and strict preferredMode confirmation
          // BEFORE writing any local user message or dispatching `session/prompt` so revocations occurring
          // mid-load / mid-resume / mid-set_mode can never leak a prompt onto a stale directory set (R06 P1-01, P2-02).
          const MAX_PRE_PROMPT_SYNC_ROUNDS = 3;
          for (let syncRound = 0; ; syncRound += 1) {
            await this.syncLiveAdditionalDirsBeforePrompt(state, assertPromptSessionAlive);
            assertPromptSessionAlive();

            await this.ensureSessionLoadedInAcp(state);
            assertPromptSessionAlive();

            if (preferredMode) {
              if (!state.modes) {
                throw new SessionOperationError(`当前会话模式元数据不可用，无法切换到安全模式：${preferredMode}`, 409);
              }
              const modeConfirmedInCurrentAcp =
                state.modes.currentModeId === preferredMode &&
                state.acpConfirmedModeId === preferredMode;
              if (!modeConfirmedInCurrentAcp) {
                if (state.isRunning) {
                  throw new SessionOperationError(
                    `当前会话正在以 ${state.modes.currentModeId} 模式运行，无法切换回安全模式：${preferredMode}`,
                    409
                  );
                }
                if (!state.modes.availableModes.some((m) => m.id === preferredMode)) {
                  throw new SessionOperationError(`当前会话不支持请求的安全模式：${preferredMode}`, 400);
                }
                await this.applyModeOnAcp(state, preferredMode, true, assertPromptSessionAlive);
                assertPromptSessionAlive();
              }
            }

            this.assertSessionTrusted(state);
            const supportsDirsNow = this.supportsAcpAdditionalDirectories();
            const liveDesiredNow = supportsDirsNow ? this.getEffectiveAdditionalDirs(state) : [];
            const confirmedNow = state.acpConfirmedAdditionalDirectories;
            const dirsConverged =
              this.loadedInCurrentAcp.has(sessionId) &&
              confirmedNow !== undefined &&
              confirmedNow !== null &&
              this.areSameDirLists(confirmedNow, liveDesiredNow) &&
              this.areSameDirLists(state.additionalDirectories || [], liveDesiredNow);
            const modeConverged =
              !preferredMode ||
              (state.modes?.currentModeId === preferredMode &&
                state.acpConfirmedModeId === preferredMode);

            if (dirsConverged && modeConverged) {
              break;
            }
            if (syncRound >= MAX_PRE_PROMPT_SYNC_ROUNDS) {
              if (!this.areSameDirLists(state.additionalDirectories || [], liveDesiredNow)) {
                state.additionalDirectories = liveDesiredNow;
                const dirsVer = this.bumpAdditionalDirsVersion(state);
                if (supportsDirsNow) {
                  this.sessionDirs?.set(state.sessionId, liveDesiredNow);
                }
                this.broadcastSession(state, {
                  type: 'session_delta',
                  sessionId: state.sessionId,
                  patch: {
                    kind: 'metadata_update',
                    additionalDirectories: liveDesiredNow,
                    additionalDirectoriesVersion: dirsVer,
                  },
                });
              }
              throw new SessionOperationError(
                '会话附加目录或安全模式在发送前持续变更，未能完成同步，请稍后重试',
                409
              );
            }
          }

        // Bind every consumed attachment to this session & trusted workspace before building ACP blocks
        // so trust revocation or session closure revokes access and prevents cross-workspace reuse.
        if (this.attachments && loadedAttachments.length > 0) {
          for (const { meta: att } of loadedAttachments) {
            this.attachments.bindOwner(att.attachmentId, {
              workspacePath: state.cwd,
              sessionId: state.sessionId,
            });
          }
        }

        // Once an unconfigured session actually sends a prompt, lock in its active model & thought_level
        // so future changes to global settings.json won't silently alter this session's configuration.
        if (!this.sessionPreferredConfig.has(sessionId) && state.configOptions.length > 0) {
          const m = state.configOptions.find((o) => o.id === 'model' || o.category === 'model')?.currentValue;
          const t = state.configOptions.find(
            (o) => o.id === 'thought_level' || o.category === 'thought_level'
          )?.currentValue;
          if (m || t) {
            this.recordSessionPref(sessionId, { model: m, thoughtLevel: t });
          }
        }

        // Build ACP prompt content blocks + lightweight lazy-loaded UI blocks using pre-validated buffers
        const promptBlocks: Array<Record<string, unknown>> = [];
        const uiBlocks: ChatBlock[] = [];
        const localTextsToSuppress: string[] = [];

        if (trimmed) {
          promptBlocks.push({ type: 'text', text: trimmed });
          uiBlocks.push({ id: `blk_${crypto.randomBytes(5).toString('hex')}`, kind: 'text', text: trimmed });
          localTextsToSuppress.push(trimmed);
        }

        for (const img of images) {
          if (!img.data || !img.mimeType) continue;
          promptBlocks.push({
            type: 'image',
            data: img.data,
            mimeType: img.mimeType,
          });
          const stored = this.attachments?.saveBase64Sync(img.data, img.name, img.mimeType, {
            workspacePath: state.cwd,
            sessionId: state.sessionId,
          });
          if (stored) {
            uiBlocks.push({
              id: `blk_${crypto.randomBytes(5).toString('hex')}`,
              kind: 'image',
              mimeType: stored.mimeType,
              attachmentId: stored.attachmentId,
              name: stored.name,
              size: stored.size,
            });
          } else {
            uiBlocks.push({
              id: `blk_${crypto.randomBytes(5).toString('hex')}`,
              kind: 'image',
              mimeType: img.mimeType,
              data: img.data,
              name: img.name,
            });
          }
        }

        const promptCaps =
          typeof this.acp.getPromptCapabilities === 'function'
            ? this.acp.getPromptCapabilities()
            : { image: true, audio: false, embeddedContext: true };
        let hasInlineMediaBlock = false;

        for (const { meta: att, buf } of loadedAttachments) {
          if (att.kind === 'image') {
            promptBlocks.push({
              type: 'image',
              data: buf.toString('base64'),
              mimeType: att.mimeType,
            });
            uiBlocks.push({
              id: `blk_${crypto.randomBytes(5).toString('hex')}`,
              kind: 'image',
              mimeType: att.mimeType,
              attachmentId: att.attachmentId,
              name: att.name,
              size: att.size,
            });
          } else {
            const mediaKind = classifyMediaKind(att.mimeType, att.name);
            const fileUri = `file:///${att.diskPath.replace(/\\/g, '/').replace(/^\/+/, '')}`;
            if (mediaKind === 'audio' && promptCaps.audio && att.size <= INLINE_MEDIA_MAX_BYTES) {
              promptBlocks.push({
                type: 'audio',
                data: buf.toString('base64'),
                mimeType: att.mimeType,
              });
              hasInlineMediaBlock = true;
            } else if (
              (mediaKind === 'video' || mediaKind === 'pdf') &&
              promptCaps.audio &&
              promptCaps.embeddedContext &&
              att.size <= INLINE_MEDIA_MAX_BYTES
            ) {
              promptBlocks.push({
                type: 'resource',
                resource: {
                  uri: fileUri,
                  mimeType: att.mimeType,
                  blob: buf.toString('base64'),
                },
              });
              hasInlineMediaBlock = true;
            } else if (att.isText && att.size <= INLINE_TEXT_MAX_BYTES) {
              const fileText = buf.toString('utf8');
              promptBlocks.push({
                type: 'resource',
                resource: {
                  uri: fileUri,
                  mimeType: att.mimeType,
                  text: fileText,
                },
              });
            } else {
              const refNote = `[用户上传了附件「${att.name}」（${att.mimeType}，${formatAttachmentBytes(att.size)}），已保存至临时路径：${att.diskPath}。如需查看或分析该文件内容，请使用 read_file 或合适工具读取。]`;
              promptBlocks.push({ type: 'text', text: refNote });
              localTextsToSuppress.push(refNote);
            }
            uiBlocks.push({
              id: `blk_${crypto.randomBytes(5).toString('hex')}`,
              kind: 'file',
              attachmentId: att.attachmentId,
              name: att.name,
              mimeType: att.mimeType,
              size: att.size,
              isText: att.isText,
            });
          }
        }

        if (promptBlocks.length === 0) {
          throw new Error('Prompt cannot be empty');
        }

        // Record user message immediately so HTTP 202 ACK and WS subscribers share the exact message id
        const promptStartMs = Date.now();
        const promptStartIso = new Date(promptStartMs).toISOString();
        if (state.activeTurn) {
          this.clearTextIdleTimer(sessionId);
          const preSteerPatches: SessionDeltaPatch[] = [];
          finalizeOpenTextBlock(state, preSteerPatches);
          finalizeOpenThoughtBlock(state, preSteerPatches, promptStartMs);
          for (const patch of preSteerPatches) {
            this.broadcastSession(state, {
              type: 'session_delta',
              sessionId,
              patch,
            });
          }
        }
        const userTurnIndex = state.messages.filter((m) => m.role === 'user').length;
        const userMsg: ChatMessage = {
          id: `msg_${crypto.randomBytes(6).toString('hex')}`,
          role: 'user',
          ...(clientMessageId ? { clientMessageId } : {}),
          timestamp: promptStartIso,
          timingSource: 'live',
          blocks: uiBlocks,
        };
        const userTextHash = hashPromptText(getUserMessageText(userMsg));
        const hasAttachments = images.length > 0 || loadedAttachments.length > 0;
        const isCompactPrompt = isCompactCommandText(trimmed);
        const isPureCompactPrompt = !hasAttachments && isPureCompactCommandText(trimmed);
        state.messages.push(userMsg);
        if (!state.activeTurn) {
          state.activeTurn = {
            startedAtMs: promptStartMs,
            startedAtIso: promptStartIso,
            userMessageIds: [userMsg.id],
            userTurnIndices: [userTurnIndex],
            userTextHashes: [userTextHash],
            userSentAts: [promptStartIso],
            assistantMessageIds: [],
            waitMsAccumulated: 0,
            waitingSinceMs: null,
            wasCancelled: false,
            hadError: false,
            lastStopReason: null,
            reasoningStartedAtMs: promptStartMs,
            runningToolIds: new Set(),
            lastOpenTextBlock: null,
            lastOpenThoughtBlock: null,
            hadUsageUpdate: false,
            hadUsageUpdateSinceCompact: false,
            compactUserMessageId: isCompactPrompt ? userMsg.id : null,
            compactStartedAtMs: isCompactPrompt ? promptStartMs : undefined,
            compactIsOpeningPrompt: isCompactPrompt,
            isPureManualCompact: isPureCompactPrompt,
          };
          // Advance turnEpoch on every fresh logical turn so any previous turn still awaiting
          // post-turn compaction scan short-circuits its `finally` & stale-usage broadcast.
          state.turnEpoch = (state.turnEpoch ?? 0) + 1;
          state.turnStartedAt = promptStartIso;
        } else {
          state.activeTurn.userMessageIds.push(userMsg.id);
          state.activeTurn.userTurnIndices.push(userTurnIndex);
          state.activeTurn.userTextHashes.push(userTextHash);
          state.activeTurn.userSentAts.push(promptStartIso);
          state.activeTurn.isPureManualCompact = false;
          if (!state.activeTurn.compactUserMessageId && isCompactPrompt) {
            state.activeTurn.compactUserMessageId = userMsg.id;
            state.activeTurn.compactStartedAtMs = promptStartMs;
            state.activeTurn.hadUsageUpdateSinceCompact = false;
          }
          if (state.activeTurn.runningToolIds.size === 0 && !state.activeTurn.lastOpenThoughtBlock) {
            state.activeTurn.reasoningStartedAtMs = promptStartMs;
          }
        }
        for (const localText of localTextsToSuppress) {
          state.pendingLocalPromptTexts.push(localText);
        }
        if (!state.activePromptTokens) {
          state.activePromptTokens = new Set<symbol>();
        }
        const promptToken = Symbol('prompt');
        const startEpoch = state.turnEpoch ?? 0;
        const wasRunningBeforeStart = state.isRunning;
        state.lastActiveAt = promptStartMs;
        state.lastError = null;
        state.activePromptTokens.add(promptToken);
        state.activePromptCount = state.activePromptTokens.size;
        state.isRunning = true;
        state.stateVersion += 1;
        this.recordSessionStateVersion(sessionId, state.stateVersion);
        const acceptedStateVersion = state.stateVersion;

        const acceptedMessage = cloneMessage(userMsg);
        this.broadcastSession(state, {
          type: 'session_delta',
          sessionId,
          patch: { kind: 'message_append', message: acceptedMessage },
        });
        this.broadcastSession(state, {
          type: 'session_delta',
          sessionId,
          patch: {
            kind: 'running_state',
            isRunning: true,
            lastError: null,
            stateVersion: acceptedStateVersion,
            turnStartedAt: state.turnStartedAt ?? promptStartIso,
            activeTurnStartMessageId: state.activeTurn?.userMessageIds[0] ?? userMsg.id,
            serverNow: promptStartIso,
          },
        });
        if (!wasRunningBeforeStart) {
          this.broadcastSessionRunState(state, true, undefined, promptStartIso);
        }

        // Dispatch `session/prompt` synchronously before releasing the startup lock so queued
        // prompts preserve strict FIFO wire ordering and queued PUTs immediately see `isRunning === true`.
        // No timeout: long-running agent tasks can run for tens of minutes.
        const promptRpcPromise = this.acp.request<{ stopReason?: unknown } | undefined>(
          'session/prompt',
          { sessionId, prompt: promptBlocks },
          0
        );

        const completion = (async () => {
          let claimedToken = false;
          let finishedStatus: TurnFinishStatus | null = null;
          try {
            const promptRes = await promptRpcPromise;
            if (
              this.sessions.get(sessionId) !== state ||
              (state.turnEpoch ?? 0) !== startEpoch ||
              !state.activePromptTokens?.has(promptToken)
            ) {
              return;
            }
            claimedToken = true;
            state.activePromptTokens.delete(promptToken);
            state.activePromptCount = state.activePromptTokens.size;

            if (state.activeTurn) {
              const rawStopReason =
                promptRes && typeof promptRes === 'object' && typeof promptRes.stopReason === 'string'
                  ? promptRes.stopReason.trim().toLowerCase()
                  : '';
              state.activeTurn.lastStopReason = rawStopReason || null;
            }
            if (state.activePromptTokens.size === 0) {
              const endedTurn = state.activeTurn;
              const frozenDurationMs = endedTurn
                ? Math.max(0, Date.now() - endedTurn.startedAtMs)
                : undefined;
              const cancelled = Boolean(
                endedTurn?.wasCancelled || endedTurn?.lastStopReason === 'cancelled'
              );
              const hadError = Boolean(endedTurn?.hadError);
              const turnSnapshot = this.buildCompactionTurnSnapshot(state, endedTurn);
              state.pendingLocalPromptTexts.length = 0;
              finishedStatus = this.finalizeActiveTurn(state);
              state.turnStartedAt = null;
              await this.detectAndEmitPostTurnCompaction(state, {
                fallbackUserMsgId: userMsg.id,
                turnDurationMs: frozenDurationMs,
                cancelledOrErrored: cancelled || hadError,
                turnSnapshot,
                turnRef: endedTurn,
                expectedEpoch: startEpoch,
              });
            }
          } catch (err) {
            if (
              this.sessions.get(sessionId) !== state ||
              (state.turnEpoch ?? 0) !== startEpoch ||
              !state.activePromptTokens?.has(promptToken)
            ) {
              return;
            }
            claimedToken = true;
            state.activePromptTokens.delete(promptToken);
            state.activePromptCount = state.activePromptTokens.size;

            const rawMsg = err instanceof Error ? err.message : String(err);
            const msg =
              hasInlineMediaBlock && rawMsg.includes('(-32602)')
                ? `媒体附件被 CLI 拒绝（格式不受支持或体积超限）：${rawMsg}`
                : rawMsg;
            state.lastError = msg;
            if (state.activeTurn) {
              state.activeTurn.hadError = true;
            }
            this.broadcastSession(state, { type: 'error', sessionId, message: msg });
            if (state.activePromptTokens.size === 0) {
              const endedTurn = state.activeTurn;
              const turnSnapshot = this.buildCompactionTurnSnapshot(state, endedTurn);
              state.pendingLocalPromptTexts.length = 0;
              finishedStatus = this.finalizeActiveTurn(state);
              state.turnStartedAt = null;
              await this.detectAndEmitPostTurnCompaction(state, {
                fallbackUserMsgId: userMsg.id,
                turnDurationMs: undefined,
                cancelledOrErrored: true,
                turnSnapshot,
                turnRef: endedTurn,
                expectedEpoch: startEpoch,
              }).catch(() => {});
            }
          } finally {
            unpinAttachments();
            if (
              claimedToken &&
              this.sessions.get(sessionId) === state &&
              (state.turnEpoch ?? 0) === startEpoch
            ) {
              const wasRunningBeforeFinish = state.isRunning;
              const remainingPrompts = state.activePromptTokens?.size ?? 0;
              state.activePromptCount = remainingPrompts;
              state.isRunning = remainingPrompts > 0;
              state.lastActiveAt = Date.now();
              const finishedAtIso = new Date().toISOString();
              state.stateVersion += 1;
              this.recordSessionStateVersion(sessionId, state.stateVersion);
              this.broadcastSession(state, {
                type: 'session_delta',
                sessionId,
                patch: {
                  kind: 'running_state',
                  isRunning: state.isRunning,
                  lastError: state.lastError,
                  stateVersion: state.stateVersion,
                  turnStartedAt: state.isRunning ? (state.turnStartedAt ?? null) : null,
                  activeTurnStartMessageId: state.isRunning ? (state.activeTurn?.userMessageIds[0] ?? null) : null,
                  serverNow: finishedAtIso,
                },
              });
              const shouldNotifyTurnFinished =
                !state.isRunning && !state.lastError && this.sessions.get(sessionId) === state;
              if (wasRunningBeforeFinish && !state.isRunning && this.sessions.get(sessionId) === state) {
                const effectiveStatus: TurnFinishStatus =
                  finishedStatus ?? (state.lastError ? 'failed' : 'completed');
                this.broadcastSessionRunState(state, false, effectiveStatus, finishedAtIso, {
                  skipRunningChangeHook: shouldNotifyTurnFinished,
                });
              }
              if (shouldNotifyTurnFinished) {
                this.onTurnFinished?.(sessionId);
              }
            }
          }
        })();

        return { message: acceptedMessage, reloaded, stateVersion: acceptedStateVersion, completion };
      });

      return started;
    } catch (err) {
      unpinAttachments();
      throw err;
    } finally {
      this.activePromptStartCount = Math.max(0, this.activePromptStartCount - 1);
    }
  }

  async cancelTurn(sessionId: string): Promise<void> {
    const state = this.sessions.get(sessionId);
    if (!state) return;
    if (!this.isCwdCurrentlyTrusted(state.cwd)) {
      this.detachRevokedSessionSubscribers(state);
    }
    const turn = state.activeTurn;
    const prevCancelled = turn?.wasCancelled ?? false;
    if (turn) {
      turn.wasCancelled = true;
    }
    this.cancelSessionPendingInteractions(state);
    try {
      if (typeof this.acp.notifyIfConnected === 'function') {
        this.acp.notifyIfConnected('session/cancel', { sessionId });
      } else {
        await this.acp.notify('session/cancel', { sessionId });
      }
    } catch (err) {
      if (turn && state.activeTurn === turn) {
        turn.wasCancelled = prevCancelled;
      }
      throw err;
    }
  }

  async setConfigOption(sessionId: string, configId: string, value: string): Promise<void> {
    this.assertNotDeletingOrDeleted(sessionId);
    const enqueueCloseSeq = this.sessionCloseSeq.get(sessionId) ?? 0;
    await this.runSessionControlSerialized(sessionId, async () => {
      const assertNotClosed = (expectedState?: ManagedSessionState) => {
        this.assertNotDeletingOrDeleted(sessionId);
        if (
          (this.sessionCloseSeq.get(sessionId) ?? 0) !== enqueueCloseSeq ||
          (expectedState && this.sessions.get(sessionId) !== expectedState)
        ) {
          throw new SessionOperationError(`Session was closed before config update completed: ${sessionId}`, 409);
        }
      };
      assertNotClosed();
      await this.waitForInFlightLoad(sessionId);
      assertNotClosed();
      const state = this.sessions.get(sessionId);
      if (!state) throw new SessionOperationError(`Session not loaded: ${sessionId}`, 404);
      this.assertSessionTrusted(state);
      await this.ensureSessionLoadedInAcp(state);
      assertNotClosed(state);
      const prevThought =
        this.sessionPreferredConfig.get(sessionId)?.thoughtLevel ||
        state.configOptions.find((o) => o.id === 'thought_level' || o.category === 'thought_level')?.currentValue;

      await this.applySingleConfigOptionOnAcp(state, configId, value);
      assertNotClosed(state);
      const updatedOpt = state.configOptions.find((o) => o.id === configId);
      const resolvedVal = updatedOpt?.currentValue || value;
      const isModelChange = updatedOpt?.category === 'model' || configId === 'model';
      if (isModelChange) {
        this.recordSessionPref(sessionId, { model: resolvedVal });
        // If switching models reset thought_level on ACP, replay THIS session's thought_level when supported
        const thoughtOpt = state.configOptions.find(
          (o) => o.id === 'thought_level' || o.category === 'thought_level'
        );
        if (
          prevThought &&
          thoughtOpt &&
          thoughtOpt.currentValue !== prevThought &&
          thoughtOpt.options.some((c) => c.value === prevThought)
        ) {
          assertNotClosed(state);
          await this.applySingleConfigOptionOnAcp(state, thoughtOpt.id, prevThought).catch(() => {});
          assertNotClosed(state);
        }
      } else if (updatedOpt?.category === 'thought_level' || configId === 'thought_level') {
        this.recordSessionPref(sessionId, { thoughtLevel: resolvedVal });
      }
      state.lastActiveAt = Date.now();
      this.broadcastSession(state, {
        type: 'session_delta',
        sessionId,
        patch: { kind: 'metadata_update', configOptions: state.configOptions },
      });
    });
  }

  private async applySingleConfigOptionOnAcp(
    state: ManagedSessionState,
    configId: string,
    value: string
  ): Promise<void> {
    const resp = (await this.acp.request<{ configOptions?: unknown[] }>('session/set_config_option', {
      sessionId: state.sessionId,
      configId,
      value,
    })) || {};
    if (Array.isArray(resp.configOptions)) {
      state.configOptions = normalizeConfigOptions(resp.configOptions);
    } else {
      state.configOptions = state.configOptions.map((opt) =>
        opt.id === configId ? { ...opt, currentValue: value } : opt
      );
    }
  }

  /**
   * Aligns `model` (first) and `thought_level` (second) on a loaded/created session strictly using
   * THIS session's saved preferences (falling back to CLI `settings.json` defaults for unconfigured sessions)
   * so sessions remain completely independent and ACP's hardcoded defaults do not overwrite them.
   */
  private async applyPreferredConfigOptions(
    state: ManagedSessionState,
    preferred?: PreferredSessionConfig,
    callerTakesPrecedence = false
  ): Promise<void> {
    if (state.configOptions.length === 0) return;

    const initialModelOpt = state.configOptions.find((o) => o.id === 'model' || o.category === 'model');
    const settingsPrefs = this.agySettingsPath
      ? extractSettingsModelPrefs(readAgySettingsFile(this.agySettingsPath), initialModelOpt?.options)
      : {};

    const sessionPref = this.sessionPreferredConfig.get(state.sessionId);
    const desiredModel = callerTakesPrecedence
      ? preferred?.model || sessionPref?.model || settingsPrefs.model
      : sessionPref?.model || preferred?.model || settingsPrefs.model;
    const desiredThought = callerTakesPrecedence
      ? preferred?.thoughtLevel || sessionPref?.thoughtLevel || settingsPrefs.thoughtLevel
      : sessionPref?.thoughtLevel || preferred?.thoughtLevel || settingsPrefs.thoughtLevel;

    // 1. Apply model first because switching models may change available thought_level options
    if (
      initialModelOpt &&
      desiredModel &&
      initialModelOpt.currentValue !== desiredModel &&
      initialModelOpt.options.some((c) => c.value === desiredModel)
    ) {
      await this.applySingleConfigOptionOnAcp(state, initialModelOpt.id, desiredModel).catch(() => {});
    }

    // 2. Re-read thought_level options after any model switch and apply only if supported
    const thoughtOpt = state.configOptions.find(
      (o) => o.id === 'thought_level' || o.category === 'thought_level'
    );
    if (
      thoughtOpt &&
      desiredThought &&
      thoughtOpt.currentValue !== desiredThought &&
      thoughtOpt.options.some((c) => c.value === desiredThought)
    ) {
      await this.applySingleConfigOptionOnAcp(state, thoughtOpt.id, desiredThought).catch(() => {});
    }

    // If caller supplied explicit per-session preferences (e.g. browser localStorage after server restart),
    // cache them under THIS sessionId so subsequent switches/reloads on this server retain them.
    if (!callerTakesPrecedence && (preferred?.model || preferred?.thoughtLevel)) {
      const m = state.configOptions.find((o) => o.id === 'model' || o.category === 'model');
      const t = state.configOptions.find((o) => o.id === 'thought_level' || o.category === 'thought_level');
      this.recordSessionPref(state.sessionId, {
        model: !sessionPref?.model && preferred?.model && m?.currentValue === preferred.model ? m.currentValue : undefined,
        thoughtLevel:
          !sessionPref?.thoughtLevel && preferred?.thoughtLevel && t?.currentValue === preferred.thoughtLevel
            ? t.currentValue
            : undefined,
      });
    }
  }

  /**
   * Aligns cached `state.configOptions` in memory when a session is not currently attached to
   * the active ACP process (e.g. after an ACP recycle); `ensureSessionLoadedInAcp` will push
   * these values to ACP before the next prompt runs.
   */
  private alignConfigOptionsInMemory(
    state: ManagedSessionState,
    preferred?: PreferredSessionConfig
  ): void {
    const modelOpt = state.configOptions.find((o) => o.id === 'model' || o.category === 'model');
    const settingsPrefs = this.agySettingsPath
      ? extractSettingsModelPrefs(readAgySettingsFile(this.agySettingsPath), modelOpt?.options)
      : {};
    const sessionPref = this.sessionPreferredConfig.get(state.sessionId);
    const desiredModel = sessionPref?.model || preferred?.model || settingsPrefs.model;
    const desiredThought = sessionPref?.thoughtLevel || preferred?.thoughtLevel || settingsPrefs.thoughtLevel;

    const modelWillChange = Boolean(
      modelOpt &&
        desiredModel &&
        modelOpt.currentValue !== desiredModel &&
        modelOpt.options.some((c) => c.value === desiredModel)
    );

    state.configOptions = state.configOptions.map((opt) => {
      if ((opt.id === 'model' || opt.category === 'model') && modelWillChange && desiredModel) {
        return { ...opt, currentValue: desiredModel };
      }
      // Only rewrite thought_level in memory when the model itself didn't change, because a different
      // model may expose a different set of supported thought_level choices once attached to ACP.
      if ((opt.id === 'thought_level' || opt.category === 'thought_level') && !modelWillChange && desiredThought) {
        if (opt.options.some((c) => c.value === desiredThought)) {
          return { ...opt, currentValue: desiredThought };
        }
      }
      return opt;
    });
  }

  private async applyModeOnAcp(
    state: ManagedSessionState,
    modeId: string,
    broadcast = true,
    assertStillValid?: () => void
  ): Promise<void> {
    await this.acp.request('session/set_mode', { sessionId: state.sessionId, modeId });
    assertStillValid?.();
    if (this.sessions.get(state.sessionId) !== state) {
      throw new SessionOperationError(
        `Session was closed or replaced before mode update completed: ${state.sessionId}`,
        409
      );
    }
    state.lastActiveAt = Date.now();
    state.acpConfirmedModeId = modeId;
    if (state.modes) {
      state.modes = { ...state.modes, currentModeId: modeId };
      if (broadcast) {
        this.broadcastSession(state, {
          type: 'session_delta',
          sessionId: state.sessionId,
          patch: { kind: 'metadata_update', modes: state.modes },
        });
      }
    }
  }

  async setMode(sessionId: string, modeId: string): Promise<AcpModesState | null> {
    this.assertNotDeletingOrDeleted(sessionId);
    const enqueueCloseSeq = this.sessionCloseSeq.get(sessionId) ?? 0;
    return await this.runSessionControlSerialized(sessionId, async () => {
      const assertNotClosed = (expectedState?: ManagedSessionState) => {
        this.assertNotDeletingOrDeleted(sessionId);
        if (
          (this.sessionCloseSeq.get(sessionId) ?? 0) !== enqueueCloseSeq ||
          (expectedState && this.sessions.get(sessionId) !== expectedState)
        ) {
          throw new SessionOperationError(`Session was closed before mode update completed: ${sessionId}`, 409);
        }
      };
      assertNotClosed();
      await this.waitForInFlightLoad(sessionId);
      assertNotClosed();
      const state = this.sessions.get(sessionId);
      if (!state) throw new SessionOperationError(`Session not loaded: ${sessionId}`, 404);
      this.assertSessionTrusted(state);
      if (state.modes && !state.modes.availableModes.some((m) => m.id === modeId)) {
        throw new SessionOperationError(`Unsupported mode: ${modeId}`, 400);
      }
      await this.ensureSessionLoadedInAcp(state);
      assertNotClosed(state);
      if (state.modes && !state.modes.availableModes.some((m) => m.id === modeId)) {
        throw new SessionOperationError(`Unsupported mode: ${modeId}`, 400);
      }
      await this.applyModeOnAcp(state, modeId, true, () => assertNotClosed(state));
      return state.modes ? { ...state.modes, availableModes: [...state.modes.availableModes] } : null;
    });
  }

  respondPermission(
    sessionId: string,
    requestId: string,
    outcome: 'selected' | 'cancelled',
    optionId?: string
  ): boolean {
    const state = this.sessions.get(sessionId);
    if (!state) return false;
    if (outcome === 'selected') {
      this.assertSessionTrusted(state);
    }
    const entry = state.pendingPermissions.get(requestId);
    if (!entry) return false;

    state.pendingPermissions.delete(requestId);
    syncWaitTimer(state);
    try {
      if (outcome === 'selected' && optionId) {
        entry.respond({
          outcome: {
            outcome: 'selected',
            optionId,
          },
        });
      } else {
        entry.respond({
          outcome: {
            outcome: 'cancelled',
          },
        });
      }
    } finally {
      this.broadcastGlobal({ type: 'permission_resolved', sessionId, requestId });
    }
    return true;
  }

  respondElicitation(
    sessionId: string,
    requestId: string,
    action: 'accept' | 'decline' | 'cancel',
    content?: Record<string, unknown>
  ): boolean {
    const state = this.sessions.get(sessionId);
    if (!state) return false;
    if (action === 'accept') {
      this.assertSessionTrusted(state);
    }
    const entry = state.pendingElicitations.get(requestId);
    if (!entry) return false;

    state.pendingElicitations.delete(requestId);
    syncWaitTimer(state);
    try {
      if (action === 'accept') {
        entry.respond({ action: 'accept', content: content || {} });
      } else {
        entry.respond({ action });
      }
    } finally {
      this.broadcastGlobal({ type: 'elicitation_resolved', sessionId, requestId });
    }
    return true;
  }

  private handleSessionUpdate(params: Record<string, unknown>): void {
    const sessionId = String(params.sessionId || '');
    const update = params.update;
    if (!sessionId || !update || typeof update !== 'object') return;

    const state = this.sessions.get(sessionId);
    if (!state) return;

    const updateObj = update as Record<string, unknown>;
    if (state.silentRehydrate) {
      // Ignore replayed transcript blocks while silently re-attaching an already-loaded session to a new ACP process
      const t = String(updateObj.sessionUpdate || '');
      if (
        t === 'user_message_chunk' ||
        t === 'agent_thought_chunk' ||
        t === 'agent_message_chunk' ||
        t === 'tool_call' ||
        t === 'tool_call_update' ||
        t === 'plan'
      ) {
        return;
      }
    }

    const prevUsageUsed = state.usage?.used ?? 0;
    const isSessionInfoUpdate = String(updateObj.sessionUpdate || '') === 'session_info_update';
    const incomingAcpTitle =
      isSessionInfoUpdate && typeof updateObj.title === 'string' ? updateObj.title.trim() : '';
    const prevKnownTitle = incomingAcpTitle ? this.knownTitles.get(sessionId)?.trim() || '' : '';
    const prevActiveTitle = state.title;
    if (incomingAcpTitle) {
      this.knownTitles.set(sessionId, incomingAcpTitle);
      if (!state.isReplaying && !state.silentRehydrate) {
        this.liveTitleEpoch += 1;
        this.knownTitleLiveEpochs.set(sessionId, this.liveTitleEpoch);
      }
    }
    const rawPatches = applyAcpSessionUpdate(state, updateObj, this.attachments);
    const meta = this.sessionMeta?.get(sessionId) ?? null;
    const customTitle = meta?.title || undefined;
    let patches = rawPatches;
    if (isSessionInfoUpdate && customTitle) {
      // Preserve user's WebUI custom title when ACP pushes an automatic title update
      state.title = customTitle;
      const filteredPatches: SessionDeltaPatch[] = [];
      for (const p of rawPatches) {
        if (p.kind !== 'metadata_update') {
          filteredPatches.push(p);
          continue;
        }
        const copy = { ...p };
        delete copy.title;
        if (Object.keys(copy).length > 1) {
          filteredPatches.push(copy);
        }
      }
      patches = filteredPatches;
    }
    if (state.isReplaying || state.silentRehydrate) return;
    if (!this.isCwdCurrentlyTrusted(state.cwd)) {
      this.revokeUntrustedSession(state);
      return;
    }

    let bumpedMetaVersion: number | undefined;
    if (incomingAcpTitle && (incomingAcpTitle !== prevKnownTitle || (!customTitle && incomingAcpTitle !== prevActiveTitle))) {
      bumpedMetaVersion = ++this.metaVersionSeq;
      this.sessionMetaVersions.set(sessionId, bumpedMetaVersion);
      if (!customTitle) {
        patches = patches.map((p) =>
          p.kind === 'metadata_update' && p.title ? { ...p, metaVersion: bumpedMetaVersion } : p
        );
      }
    }

    for (const patch of patches) {
      this.broadcastSession(state, {
        type: 'session_delta',
        sessionId,
        patch,
      });
    }

    if (bumpedMetaVersion !== undefined) {
      this.broadcastGlobal({
        type: 'session_meta_updated',
        sessionId,
        title: customTitle || incomingAcpTitle || state.title,
        customTitle: customTitle ?? null,
        originalTitle: incomingAcpTitle,
        pinned: Boolean(meta?.pinned),
        archived: Boolean(meta?.archived),
        metaVersion: bumpedMetaVersion,
      });
    }

    const turn = state.activeTurn;
    if (turn) {
      const updateType = String(updateObj.sessionUpdate || '');
      const isAssistantProgressEvent =
        updateType === 'agent_thought_chunk' ||
        updateType === 'agent_message_chunk' ||
        updateType === 'tool_call' ||
        updateType === 'usage_update';

      if (
        turn.compactIsOpeningPrompt &&
        turn.compactUserMessageId &&
        !turn.isPureManualCompact &&
        !turn.midTurnCompactScanTriggered &&
        isAssistantProgressEvent
      ) {
        turn.midTurnCompactScanTriggered = true;
        turn.compactDurationMs = Math.max(0, Date.now() - (turn.compactStartedAtMs ?? turn.startedAtMs));
        void this.enqueueCompactionScan(state, {
          fallbackUserMsgId: turn.compactUserMessageId,
          compactDurationMs: turn.compactDurationMs,
          cancelledOrErrored: false,
          midTurn: true,
          turnRef: turn,
          expectedEpoch: state.turnEpoch ?? 0,
        }).catch(() => {});
      } else if (
        updateType === 'usage_update' &&
        (!turn.compactIsOpeningPrompt || turn.midTurnCompactScanTriggered) &&
        prevUsageUsed > 100_000 &&
        state.usage &&
        state.usage.used > 0 &&
        state.usage.used < prevUsageUsed * 0.6
      ) {
        void this.enqueueCompactionScan(state, {
          fallbackUserMsgId: turn.userMessageIds[turn.userMessageIds.length - 1] ?? null,
          cancelledOrErrored: false,
          midTurn: true,
          triggeredByUsageDrop: true,
          turnRef: turn,
          expectedEpoch: state.turnEpoch ?? 0,
        }).catch(() => {});
      }
    }

    if (state.activeTurn?.lastOpenTextBlock && !state.activeTurn.lastOpenTextBlock.provisionalFinalized) {
      this.scheduleTextIdleFinalize(state);
    } else {
      this.clearTextIdleTimer(sessionId);
    }
  }

  private handleServerRequest(evt: AcpServerRequestEvent): void {
    if (evt.method === 'elicitation/create') {
      const sessionId = String(evt.params.sessionId || '');
      const state = this.sessions.get(sessionId);
      if (!state) {
        evt.respond({ action: 'cancel' });
        return;
      }
      if (!this.isCwdCurrentlyTrusted(state.cwd)) {
        this.revokeUntrustedSession(state);
        evt.respond({ action: 'cancel' });
        return;
      }

      const requestId = `elicit_${String(evt.id)}_${crypto.randomBytes(3).toString('hex')}`;
      const rawSchema =
        evt.params.requestedSchema && typeof evt.params.requestedSchema === 'object'
          ? (evt.params.requestedSchema as PendingElicitation['requestedSchema'])
          : undefined;
      const elicitation: PendingElicitation = {
        requestId,
        sessionId,
        toolCallId: typeof evt.params.toolCallId === 'string' ? evt.params.toolCallId : undefined,
        mode: typeof evt.params.mode === 'string' ? evt.params.mode : 'form',
        message: typeof evt.params.message === 'string' ? evt.params.message : 'Agent 需要你做出选择',
        url: typeof evt.params.url === 'string' ? evt.params.url : undefined,
        requestedSchema: rawSchema,
        createdAt: new Date().toISOString(),
      };

      state.pendingElicitations.set(requestId, { elicitation, respond: evt.respond });
      syncWaitTimer(state);
      this.broadcastGlobal({ type: 'elicitation_requested', elicitation });
      return;
    }

    if (evt.method !== 'session/request_permission') {
      evt.reject(-32601, `Unsupported client method: ${evt.method}`);
      return;
    }

    const sessionId = String(evt.params.sessionId || '');
    const state = this.sessions.get(sessionId);
    if (!state) {
      evt.respond({ outcome: { outcome: 'cancelled' } });
      return;
    }
    if (!this.isCwdCurrentlyTrusted(state.cwd)) {
      this.revokeUntrustedSession(state);
      evt.respond({ outcome: { outcome: 'cancelled' } });
      return;
    }

    const rawToolCall = (evt.params.toolCall && typeof evt.params.toolCall === 'object'
      ? evt.params.toolCall
      : {}) as Record<string, unknown>;
    const rawOptions = Array.isArray(evt.params.options) ? evt.params.options : [];
    const options: PermissionOption[] = rawOptions
      .filter((o): o is Record<string, unknown> => Boolean(o && typeof o === 'object'))
      .map((o) => ({
        optionId: String(o.optionId || ''),
        name: String(o.name || o.optionId || 'Option'),
        kind: typeof o.kind === 'string' ? o.kind : undefined,
      }));

    const toolCallId = typeof rawToolCall.toolCallId === 'string' ? rawToolCall.toolCallId : undefined;
    const knownTool = toolCallId ? this.findToolCallInState(state, toolCallId) : undefined;
    const resolvedTitle =
      typeof rawToolCall.title === 'string' ? rawToolCall.title : knownTool?.title;
    const resolvedKind =
      typeof rawToolCall.kind === 'string' ? rawToolCall.kind : knownTool?.kind;
    const resolvedName =
      typeof rawToolCall.name === 'string' ? rawToolCall.name : knownTool?.name;
    const resolvedRawInput =
      rawToolCall.rawInput !== undefined ? rawToolCall.rawInput : knownTool?.rawInput;
    const resolvedLocations = Array.isArray(rawToolCall.locations)
      ? (rawToolCall.locations as Array<{ path: string; line?: number }>)
      : knownTool?.locations;

    // Evaluate Antigravity CLI settings.json permissions (deny > ask > allow, fail-closed to manual popup)
    if (this.applyCliPermissions && this.agySettingsPath) {
      const settings = readAgySettingsFile(this.agySettingsPath);
      const rules = extractCliPermissionRules(settings);
      const decision = evaluateCliPermission(
        {
          sessionCwd: state.cwd,
          additionalDirectories: this.getEffectiveAdditionalDirs(state),
          toolName: resolvedName,
          kind: resolvedKind,
          title: resolvedTitle,
          rawInput: resolvedRawInput,
          locations: resolvedLocations,
        },
        rules
      );

      if (decision.action === 'deny') {
        const rejectOpt =
          options.find((o) => o.kind === 'reject_once' || o.optionId === 'reject_once') ||
          options.find((o) => (o.kind || '').includes('reject'));
        console.log(
          `[permission] auto-denied (${decision.matchedRule}) tool=${resolvedName || resolvedKind || 'unknown'} session=${sessionId}`
        );
        if (rejectOpt) {
          evt.respond({ outcome: { outcome: 'selected', optionId: rejectOpt.optionId } });
        } else {
          evt.respond({ outcome: { outcome: 'cancelled' } });
        }
        return;
      }

      if (decision.action === 'allow') {
        const allowOnce = options.find((o) => o.kind === 'allow_once' || o.optionId === 'allow_once');
        if (allowOnce) {
          console.log(
            `[permission] auto-allowed allow_once (${decision.matchedRule}) tool=${resolvedName || resolvedKind || 'unknown'} session=${sessionId}`
          );
          evt.respond({ outcome: { outcome: 'selected', optionId: allowOnce.optionId } });
          return;
        }
      } else if (/Unparseable|Unsupported|Invalid/i.test(decision.reason)) {
        console.warn(
          `[permission] config warning (${decision.matchedRule || 'rule'}): ${decision.reason}; requiring manual approval for session=${sessionId}`
        );
      }
    }

    const requestId = `perm_${String(evt.id)}_${crypto.randomBytes(3).toString('hex')}`;
    const permission: PendingPermission = {
      requestId,
      sessionId,
      createdAt: new Date().toISOString(),
      toolCall: {
        toolCallId,
        title: resolvedTitle,
        kind: resolvedKind,
        rawInput: resolvedRawInput,
        locations: resolvedLocations,
      },
      options,
    };

    state.pendingPermissions.set(requestId, { permission, respond: evt.respond });
    syncWaitTimer(state);
    // Broadcast globally so even a device currently viewing another tab gets alerted
    this.broadcastGlobal({ type: 'permission_requested', permission });
  }

  private findToolCallInState(state: ManagedSessionState, toolCallId: string): ToolCallItem | undefined {
    for (let i = state.messages.length - 1; i >= 0; i--) {
      const msg = state.messages[i];
      if (msg.role !== 'assistant') continue;
      for (let j = msg.blocks.length - 1; j >= 0; j--) {
        const blk = msg.blocks[j];
        if (blk.kind === 'tool' && blk.tool.toolCallId === toolCallId) {
          return blk.tool;
        }
      }
    }
    return undefined;
  }

  private async syncSessionModeFromSettings(state: ManagedSessionState): Promise<void> {
    if (!this.applyCliPermissions || !this.agySettingsPath || !state.modes) return;
    const settings = readAgySettingsFile(this.agySettingsPath);
    const targetMode = mapApprovalModeToAcpModeId(settings.approvalMode);
    if (!targetMode || state.modes.currentModeId === targetMode) return;
    const isAvailable = state.modes.availableModes.some((m) => m.id === targetMode);
    if (!isAvailable) return;
    await this.applyModeOnAcp(state, targetMode, false).catch(() => {});
  }

  /**
   * Restores historical uploaded media cards (images, audio, video, PDF) for sessions reloaded via `session/load`.
   * Official `agy acp` omits uploaded media blocks when replaying `user_message_chunk`, while persisting
   * user uploads under `~/.gemini/antigravity(-cli)/brain/<uuid>/.user_uploaded/` and recording
   * turn-to-media links in `transcript_full.jsonl` / `transcript.jsonl` (`USER_INPUT.media` + legacy image metadata).
   * Media files are registered lazily by read-only path reference (zero bytes read until clicked).
   */
  private async hydrateHistoricalUploadedImages(state: ManagedSessionState): Promise<void> {
    if (!this.attachments || !SESSION_UUID_RE.test(state.sessionId)) return;

    try {
      for (const brainRoot of this.brainRoots) {
        const sessionDir = path.join(brainRoot, state.sessionId);
        const uploadDir = path.join(sessionDir, '.user_uploaded');
        let realUploadDir: string;
        try {
          const st = await fsp.stat(uploadDir);
          if (!st.isDirectory()) continue;
          realUploadDir = await fsp.realpath(uploadDir);
        } catch {
          continue;
        }

        const logsDir = path.join(sessionDir, '.system_generated', 'logs');
        const fullTranscript = path.join(logsDir, 'transcript_full.jsonl');
        const compactTranscript = path.join(logsDir, 'transcript.jsonl');
        const transcriptPath = fs.existsSync(fullTranscript)
          ? fullTranscript
          : fs.existsSync(compactTranscript)
            ? compactTranscript
            : null;
        if (!transcriptPath) continue;

        const records = await extractTranscriptImageRecords(transcriptPath);
        if (records.length === 0) continue;

        const userMessages = state.messages.filter((m) => m.role === 'user');
        if (userMessages.length === 0) return;

        let cursor = 0;
        for (const rec of records) {
          const reqNorm = normalizePromptText(rec.requestText);
          let matchIdx = -1;

          // Pass 1: exact normalized text match from cursor forward (disambiguate duplicate short prompts by closest userTurnIndex)
          let bestExactDist = Number.POSITIVE_INFINITY;
          for (let i = cursor; i < userMessages.length; i++) {
            if (getUserMessageText(userMessages[i]) === reqNorm) {
              const dist = Math.abs(i - rec.userTurnIndex);
              if (dist < bestExactDist) {
                bestExactDist = dist;
                matchIdx = i;
              }
            }
          }

          // Pass 1.5: match after stripping trailing `/cmd` tags that ACP replay omits
          if (matchIdx === -1) {
            const reqStripped = stripTrailingSlashTags(reqNorm);
            if (reqStripped && reqStripped !== reqNorm) {
              let bestStrippedDist = Number.POSITIVE_INFINITY;
              for (let i = cursor; i < userMessages.length; i++) {
                if (getUserMessageText(userMessages[i]) === reqStripped) {
                  const dist = Math.abs(i - rec.userTurnIndex);
                  if (dist < bestStrippedDist) {
                    bestStrippedDist = dist;
                    matchIdx = i;
                  }
                }
              }
            }
          }

          // Pass 2: prefix match fallback for long prompts
          if (matchIdx === -1 && reqNorm.length >= 24) {
            const reqPrefix = reqNorm.slice(0, 80);
            for (let i = cursor; i < userMessages.length; i++) {
              const msgText = getUserMessageText(userMessages[i]);
              if (msgText.length >= 24 && (msgText.startsWith(reqPrefix) || reqNorm.startsWith(msgText.slice(0, 80)))) {
                matchIdx = i;
                break;
              }
            }
          }

          if (matchIdx === -1) continue;
          cursor = matchIdx + 1;
          const targetMsg = userMessages[matchIdx];

          // Snapshot pre-existing ACP-replayed inline media blocks as a 1-to-1 consumption pool so future
          // ACP media replays won't duplicate historical `.user_uploaded/` cards, while preserving multiple
          // distinct same-size attachments inside one user message.
          const replayedMediaPool: Array<{ kind: 'image' | 'file'; mimeType: string; size: number }> = [];
          for (const blk of targetMsg.blocks) {
            if (blk.kind === 'image' && typeof blk.size === 'number') {
              replayedMediaPool.push({
                kind: 'image',
                mimeType: normalizeMimeType(blk.mimeType),
                size: blk.size,
              });
            } else if (blk.kind === 'file' && typeof blk.size === 'number') {
              replayedMediaPool.push({
                kind: 'file',
                mimeType: normalizeMimeType(blk.mimeType),
                size: blk.size,
              });
            }
          }

          for (const item of rec.mediaItems) {
            try {
              const nativePath = normalizeTranscriptMediaUri(item.uri);
              if (!nativePath) continue;
              const realFile = await fsp.realpath(nativePath);
              const rel = path.relative(realUploadDir, realFile);
              if (!rel || rel === '.' || rel.startsWith('..') || path.isAbsolute(rel)) {
                continue;
              }
              const st = await fsp.stat(realFile);
              if (!st.isFile()) continue;

              const stored = this.attachments.registerReadOnlyMedia(realFile, st.size, path.basename(realFile), {
                workspacePath: state.cwd,
                sessionId: state.sessionId,
                declaredMimeType: item.mimeType,
              });
              if (!stored) continue;

              const alreadyAttached = targetMsg.blocks.some(
                (b) => (b.kind === 'image' || b.kind === 'file') && b.attachmentId === stored.attachmentId
              );
              if (alreadyAttached) continue;

              const poolMatchIdx = replayedMediaPool.findIndex(
                (entry) =>
                  entry.kind === stored.kind &&
                  entry.mimeType === normalizeMimeType(stored.mimeType) &&
                  entry.size === stored.size
              );
              if (poolMatchIdx >= 0) {
                replayedMediaPool.splice(poolMatchIdx, 1);
                continue;
              }

              if (stored.kind === 'image') {
                targetMsg.blocks.push({
                  id: `blk_${crypto.randomBytes(5).toString('hex')}`,
                  kind: 'image',
                  mimeType: stored.mimeType,
                  attachmentId: stored.attachmentId,
                  name: stored.name,
                  size: stored.size,
                });
              } else {
                targetMsg.blocks.push({
                  id: `blk_${crypto.randomBytes(5).toString('hex')}`,
                  kind: 'file',
                  attachmentId: stored.attachmentId,
                  name: stored.name,
                  mimeType: stored.mimeType,
                  size: stored.size,
                  isText: false,
                });
              }
            } catch {
              // Skip missing or inaccessible uploaded media files gracefully
            }
          }
        }
        return;
      }
    } catch {
      // Never fail session load due to optional historical media hydration
    }
  }

  private finalizeActiveTurn(
    state: ManagedSessionState,
    forcedStatus?: TurnFinishStatus
  ): TurnFinishStatus | null {
    this.clearTextIdleTimer(state.sessionId);
    const turn = state.activeTurn;
    if (!turn) return null;
    const endMs = Date.now();
    const endIso = new Date(endMs).toISOString();
    const openThoughtPatches: SessionDeltaPatch[] = [];
    finalizeOpenThoughtBlock(state, openThoughtPatches, endMs);
    for (const patch of openThoughtPatches) {
      this.broadcastSession(state, {
        type: 'session_delta',
        sessionId: state.sessionId,
        patch,
      });
    }
    syncWaitTimer(state, endMs);
    const durationMs = Math.max(0, endMs - turn.startedAtMs);
    const waitMs = getCurrentWaitMs(turn, endMs);
    const isCancelledStopReason =
      turn.lastStopReason === 'cancelled' || turn.lastStopReason === 'canceled';
    const turnStatus: TurnFinishStatus =
      forcedStatus ??
      (isCancelledStopReason
        ? 'cancelled'
        : turn.hadError || state.lastError
          ? 'failed'
          : turn.lastStopReason
            ? 'completed'
            : turn.wasCancelled
              ? 'cancelled'
              : 'completed');

    const turnAssistantMsgs: ChatMessage[] = [];
    for (const msgId of turn.assistantMessageIds) {
      const m = state.messages.find((item) => item.id === msgId);
      if (m) turnAssistantMsgs.push(m);
    }

    // Freeze any still-open thought or tool timers in this turn so none can spin forever
    for (const msg of turnAssistantMsgs) {
      for (const blk of msg.blocks) {
        if (blk.kind === 'thought') {
          if (blk.startedAt && !blk.completedAt) {
            const startMs = Date.parse(blk.startedAt);
            const thoughtDur = Number.isFinite(startMs) ? Math.max(0, endMs - startMs) : 0;
            blk.completedAt = endIso;
            blk.durationMs = thoughtDur;
            this.broadcastSession(state, {
              type: 'session_delta',
              sessionId: state.sessionId,
              patch: {
                kind: 'message_meta_update',
                messageId: msg.id,
                blockMeta: {
                  blockId: blk.id,
                  startedAt: blk.startedAt,
                  completedAt: endIso,
                  durationMs: thoughtDur,
                },
              },
            });
          }
          continue;
        }
        if (blk.kind !== 'tool') continue;
        const t = blk.tool;
        if (!t.completedAt && t.startedAt) {
          const startMs = Date.parse(t.startedAt);
          const toolDur = Number.isFinite(startMs) ? Math.max(0, endMs - startMs) : 0;
          const nextStatus =
            isTerminalToolStatus(t.status)
              ? t.status
              : turnStatus === 'cancelled'
                ? 'cancelled'
                : turnStatus === 'failed'
                  ? 'failed'
                  : 'completed';
          blk.tool = {
            ...t,
            status: nextStatus,
            completedAt: endIso,
            durationMs: toolDur,
          };
          this.broadcastSession(state, {
            type: 'session_delta',
            sessionId: state.sessionId,
            patch: { kind: 'tool_upsert', messageId: msg.id, tool: blk.tool },
          });
        }
      }
    }

    const lastAssistantMsg = turnAssistantMsgs[turnAssistantMsgs.length - 1];
    if (lastAssistantMsg) {
      lastAssistantMsg.completedAt = endIso;
      lastAssistantMsg.durationMs = durationMs;
      lastAssistantMsg.waitMs = waitMs;
      lastAssistantMsg.timingSource = 'live';
      lastAssistantMsg.turnStatus = turnStatus;

      let lastTextIdx = -1;
      let lastToolIdx = -1;
      for (let i = 0; i < lastAssistantMsg.blocks.length; i++) {
        const b = lastAssistantMsg.blocks[i];
        if (b.kind === 'text') lastTextIdx = i;
        else if (b.kind === 'tool') lastToolIdx = i;
      }

      let finalBlockMeta:
        | {
            blockId: string;
            timestamp: string;
            elapsedMs: number;
            waitMs: number;
            isTurnFinal: boolean;
            timingSource: 'live';
          }
        | undefined;

      if (lastTextIdx !== -1 && lastTextIdx > lastToolIdx) {
        const finalBlk = lastAssistantMsg.blocks[lastTextIdx] as Extract<ChatBlock, { kind: 'text' }>;
        finalBlk.timestamp = endIso;
        finalBlk.elapsedMs = durationMs;
        finalBlk.waitMs = waitMs;
        finalBlk.isTurnFinal = true;
        finalBlk.timingSource = 'live';
        finalBlockMeta = {
          blockId: finalBlk.id,
          timestamp: endIso,
          elapsedMs: durationMs,
          waitMs,
          isTurnFinal: true,
          timingSource: 'live',
        };
      }

      this.broadcastSession(state, {
        type: 'session_delta',
        sessionId: state.sessionId,
        patch: {
          kind: 'message_meta_update',
          messageId: lastAssistantMsg.id,
          messageMeta: {
            completedAt: endIso,
            durationMs,
            waitMs,
            timingSource: 'live',
            turnStatus,
          },
          ...(finalBlockMeta ? { blockMeta: finalBlockMeta } : {}),
        },
      });
    }

    // Persist zero-plaintext metrics into local LRU cache
    if (this.turnMetrics && turn.userTurnIndices.length > 0) {
      const textBlocks: StoredTextBlockMetric[] = [];
      const thoughtBlocks: StoredThoughtBlockMetric[] = [];
      const tools: StoredToolMetric[] = [];
      for (const msg of turnAssistantMsgs) {
        for (const blk of msg.blocks) {
          if (blk.kind === 'text' && blk.timestamp && blk.elapsedMs !== undefined) {
            textBlocks.push({
              timestamp: blk.timestamp,
              elapsedMs: blk.elapsedMs,
              waitMs: blk.waitMs ?? 0,
              ...(blk.isTurnFinal ? { isTurnFinal: true } : {}),
            });
          } else if (blk.kind === 'thought' && blk.startedAt) {
            thoughtBlocks.push({
              startedAt: blk.startedAt,
              ...(blk.completedAt ? { completedAt: blk.completedAt } : {}),
              ...(blk.durationMs !== undefined ? { durationMs: blk.durationMs } : {}),
            });
          } else if (blk.kind === 'tool' && blk.tool.startedAt) {
            tools.push({
              toolCallId: blk.tool.toolCallId,
              startedAt: blk.tool.startedAt,
              ...(blk.tool.completedAt ? { completedAt: blk.tool.completedAt } : {}),
              ...(blk.tool.durationMs !== undefined ? { durationMs: blk.tool.durationMs } : {}),
            });
          }
        }
      }
      const steeringPrompts: StoredSteeringPromptMetric[] = [];
      for (let i = 1; i < turn.userTurnIndices.length; i++) {
        steeringPrompts.push({
          userTurnIndex: turn.userTurnIndices[i],
          textHash: turn.userTextHashes[i],
          sentAt: turn.userSentAts[i],
        });
      }
      this.turnMetrics.recordTurn({
        sessionId: state.sessionId,
        userTurnIndex: turn.userTurnIndices[0],
        textHash: turn.userTextHashes[0],
        sentAt: turn.userSentAts[0],
        ...(steeringPrompts.length > 0 ? { steeringPrompts } : {}),
        completedAt: endIso,
        durationMs,
        waitMs,
        status: turnStatus,
        textBlocks,
        ...(thoughtBlocks.length > 0 ? { thoughtBlocks } : {}),
        ...(tools.length > 0 ? { tools } : {}),
      });
    }

    state.activeTurn = null;
    state.turnStartedAt = null;
    return turnStatus;
  }

  private async hydrateSessionTiming(state: ManagedSessionState): Promise<{ trailingCompactPending: boolean }> {
    try {
      const userPositions: number[] = [];
      for (let i = 0; i < state.messages.length; i++) {
        if (state.messages[i].role === 'user') userPositions.push(i);
      }

      const claimedUserTurns = new Set<number>();
      if (userPositions.length > 0) {
        const userHashes = userPositions.map((pos) => hashPromptText(getUserMessageText(state.messages[pos])));
        // Layer 1: WebUI local exact cache (.agy-webui.turn-metrics.json)
        const cachedTurns = this.turnMetrics?.getSessionMetrics(state.sessionId) ?? [];
        if (cachedTurns.length > 0) {
          this.applyCachedMetricsToState(state, userPositions, userHashes, cachedTurns, claimedUserTurns);
        }
      }

      // Layer 2: CLI transcript.jsonl single-pass streaming scan for both un-hydrated timings AND CHECKPOINT dividers.
      // Never early-return when all turns are already claimed by Layer 1, otherwise WebUI-only sessions lose compaction history on reload.
      if (!SESSION_UUID_RE.test(state.sessionId)) {
        return { trailingCompactPending: false };
      }
      const transcriptPath = findSessionTranscriptPath(this.brainRoots, state.sessionId);
      if (!transcriptPath) {
        return { trailingCompactPending: false };
      }

      const parsed = await extractTranscriptRecords(transcriptPath);
      state.transcriptCursor = parsed.cursor;
      state.lastCompletedScanSeenUserTurns = parsed.cursor.seenUserTurns;
      state.pendingFallbackCompacts = [];
      if (!state.seenCheckpointStepIndices) {
        state.seenCheckpointStepIndices = new Set();
      }
      for (const cp of parsed.checkpoints) {
        state.seenCheckpointStepIndices.add(cp.stepIndex);
      }

      const turnIndexToUserMsgId =
        parsed.turns.length > 0 && userPositions.length > 0
          ? this.applyTranscriptTimingToState(state, userPositions, parsed.turns, claimedUserTurns)
          : new Map<number, string>();

      if (parsed.checkpoints.length > 0) {
        this.applyHistoricalCompactionsToState(state, parsed.checkpoints, turnIndexToUserMsgId);
      }
      return { trailingCompactPending: parsed.trailingCompactPending };
    } catch {
      // Never fail session load due to optional timing/compaction hydration
      return { trailingCompactPending: false };
    }
  }

  private applyCachedMetricsToState(
    state: ManagedSessionState,
    userPositions: number[],
    userHashes: string[],
    cachedTurns: StoredTurnMetric[],
    claimedUserTurns: Set<number>
  ): void {
    for (const entry of cachedTurns) {
      let openerIdx = -1;
      if (
        entry.userTurnIndex < userPositions.length &&
        !claimedUserTurns.has(entry.userTurnIndex) &&
        userHashes[entry.userTurnIndex] === entry.textHash
      ) {
        openerIdx = entry.userTurnIndex;
      } else {
        let bestDist = Number.POSITIVE_INFINITY;
        for (let i = 0; i < userPositions.length; i++) {
          if (claimedUserTurns.has(i)) continue;
          if (userHashes[i] === entry.textHash) {
            const dist = Math.abs(i - entry.userTurnIndex);
            if (dist < bestDist) {
              bestDist = dist;
              openerIdx = i;
            }
          }
        }
      }
      if (openerIdx === -1) continue;

      claimedUserTurns.add(openerIdx);
      const openerMsg = state.messages[userPositions[openerIdx]];
      if (!openerMsg.timestamp) {
        openerMsg.timestamp = entry.sentAt;
        openerMsg.timingSource = 'cache';
      }

      let lastTurnUserIdx = openerIdx;
      if (entry.steeringPrompts) {
        for (const sp of entry.steeringPrompts) {
          const offset = sp.userTurnIndex - entry.userTurnIndex;
          const candidateIdx = openerIdx + offset;
          if (
            candidateIdx > lastTurnUserIdx &&
            candidateIdx < userPositions.length &&
            !claimedUserTurns.has(candidateIdx) &&
            userHashes[candidateIdx] === sp.textHash
          ) {
            claimedUserTurns.add(candidateIdx);
            lastTurnUserIdx = candidateIdx;
            const steerMsg = state.messages[userPositions[candidateIdx]];
            if (!steerMsg.timestamp) {
              steerMsg.timestamp = sp.sentAt;
              steerMsg.timingSource = 'cache';
            }
          }
        }
      }

      const startMsgIdx = userPositions[openerIdx] + 1;
      const endMsgIdx =
        lastTurnUserIdx + 1 < userPositions.length ? userPositions[lastTurnUserIdx + 1] : state.messages.length;
      const assistantMsgs: ChatMessage[] = [];
      for (let mIdx = startMsgIdx; mIdx < endMsgIdx; mIdx++) {
        if (state.messages[mIdx].role === 'assistant') {
          assistantMsgs.push(state.messages[mIdx]);
        }
      }
      if (assistantMsgs.length === 0) continue;

      const textBlocks: Array<Extract<ChatBlock, { kind: 'text' }>> = [];
      const thoughtBlocks: Array<Extract<ChatBlock, { kind: 'thought' }>> = [];
      const toolMap = new Map<string, StoredToolMetric>();
      if (entry.tools) {
        for (const t of entry.tools) {
          toolMap.set(t.toolCallId, t);
        }
      }
      for (const aMsg of assistantMsgs) {
        for (const blk of aMsg.blocks) {
          if (blk.kind === 'text') {
            textBlocks.push(blk);
          } else if (blk.kind === 'thought') {
            thoughtBlocks.push(blk);
          } else if (blk.kind === 'tool' && toolMap.size > 0) {
            const tm = toolMap.get(blk.tool.toolCallId);
            if (tm && !blk.tool.startedAt) {
              blk.tool.startedAt = tm.startedAt;
              if (tm.completedAt) blk.tool.completedAt = tm.completedAt;
              if (tm.durationMs !== undefined) blk.tool.durationMs = tm.durationMs;
            }
          }
        }
      }

      if (thoughtBlocks.length > 0 && entry.thoughtBlocks && entry.thoughtBlocks.length > 0) {
        const count = Math.min(thoughtBlocks.length, entry.thoughtBlocks.length);
        const blockOffset = thoughtBlocks.length - count;
        const metricOffset = entry.thoughtBlocks.length - count;
        for (let i = 0; i < count; i++) {
          const blk = thoughtBlocks[blockOffset + i];
          const tm = entry.thoughtBlocks[metricOffset + i];
          if (!blk.startedAt) {
            blk.startedAt = tm.startedAt;
            if (tm.completedAt) blk.completedAt = tm.completedAt;
            if (tm.durationMs !== undefined) blk.durationMs = tm.durationMs;
          }
        }
      }

      if (textBlocks.length > 0 && entry.textBlocks.length > 0) {
        const count = Math.min(textBlocks.length, entry.textBlocks.length);
        const blockOffset = textBlocks.length - count;
        const metricOffset = entry.textBlocks.length - count;
        for (let i = 0; i < count; i++) {
          const blk = textBlocks[blockOffset + i];
          const tb = entry.textBlocks[metricOffset + i];
          if (!blk.timingSource) {
            blk.timestamp = tb.timestamp;
            blk.elapsedMs = tb.elapsedMs;
            blk.waitMs = tb.waitMs;
            blk.isTurnFinal = Boolean(tb.isTurnFinal);
            blk.timingSource = 'cache';
          }
        }
      }

      const lastAssistantMsg = assistantMsgs[assistantMsgs.length - 1];
      if (!lastAssistantMsg.timingSource) {
        lastAssistantMsg.completedAt = entry.completedAt;
        lastAssistantMsg.durationMs = entry.durationMs;
        lastAssistantMsg.waitMs = entry.waitMs;
        lastAssistantMsg.timingSource = 'cache';
        lastAssistantMsg.turnStatus = entry.status;
      }
    }
  }

  private applyTranscriptTimingToState(
    state: ManagedSessionState,
    userPositions: number[],
    transcriptTurns: TranscriptTimingRecord[],
    claimedUserTurns: Set<number>
  ): Map<number, string> {
    const turnIndexToUserMsgId = new Map<number, string>();
    const userTexts = userPositions.map((pos) => getUserMessageText(state.messages[pos]));
    let cursor = 0;
    for (const rec of transcriptTurns) {
      const reqNorm = normalizePromptText(rec.requestText);
      let matchIdx = -1;

      let bestExactDist = Number.POSITIVE_INFINITY;
      for (let i = cursor; i < userPositions.length; i++) {
        if (userTexts[i] === reqNorm) {
          const dist = Math.abs(i - rec.userTurnIndex);
          if (dist < bestExactDist) {
            bestExactDist = dist;
            matchIdx = i;
          }
        }
      }

      if (matchIdx === -1) {
        const reqStripped = stripTrailingSlashTags(reqNorm);
        if (reqStripped && reqStripped !== reqNorm) {
          let bestStrippedDist = Number.POSITIVE_INFINITY;
          for (let i = cursor; i < userPositions.length; i++) {
            if (userTexts[i] === reqStripped) {
              const dist = Math.abs(i - rec.userTurnIndex);
              if (dist < bestStrippedDist) {
                bestStrippedDist = dist;
                matchIdx = i;
              }
            }
          }
        }
      }

      if (matchIdx === -1 && reqNorm.length >= 24) {
        const reqPrefix = reqNorm.slice(0, 80);
        for (let i = cursor; i < userPositions.length; i++) {
          const msgText = userTexts[i];
          if (msgText.length >= 24 && (msgText.startsWith(reqPrefix) || reqNorm.startsWith(msgText.slice(0, 80)))) {
            matchIdx = i;
            break;
          }
        }
      }

      if (matchIdx === -1) continue;
      cursor = matchIdx + 1;
      const userMsg = state.messages[userPositions[matchIdx]];
      turnIndexToUserMsgId.set(rec.userTurnIndex, userMsg.id);
      if (claimedUserTurns.has(matchIdx)) continue;
      const sentMs = Date.parse(rec.sentAt);
      if (!Number.isFinite(sentMs)) continue;
      if (!userMsg.timestamp) {
        userMsg.timestamp = rec.sentAt;
        userMsg.timingSource = 'transcript';
      }

      const startMsgIdx = userPositions[matchIdx] + 1;
      const endMsgIdx = matchIdx + 1 < userPositions.length ? userPositions[matchIdx + 1] : state.messages.length;
      const assistantMsgs: ChatMessage[] = [];
      for (let mIdx = startMsgIdx; mIdx < endMsgIdx; mIdx++) {
        if (state.messages[mIdx].role === 'assistant') {
          assistantMsgs.push(state.messages[mIdx]);
        }
      }
      if (assistantMsgs.length === 0) continue;

      const lastAssistantMsg = assistantMsgs[assistantMsgs.length - 1];
      if (lastAssistantMsg.timingSource) continue;

      const textBlocks: Array<Extract<ChatBlock, { kind: 'text' }>> = [];
      for (const aMsg of assistantMsgs) {
        for (const blk of aMsg.blocks) {
          if (blk.kind === 'text') textBlocks.push(blk);
        }
      }

      let lastTextIdx = -1;
      let lastToolIdx = -1;
      for (let i = 0; i < lastAssistantMsg.blocks.length; i++) {
        const b = lastAssistantMsg.blocks[i];
        if (b.kind === 'text') lastTextIdx = i;
        else if (b.kind === 'tool') lastToolIdx = i;
      }
      const closesWithText = lastTextIdx !== -1 && lastTextIdx > lastToolIdx;

      if (textBlocks.length > 0 && rec.plannerTextTimes.length > 0) {
        const count = Math.min(textBlocks.length, rec.plannerTextTimes.length);
        const blockOffset = textBlocks.length - count;
        const timeOffset = rec.plannerTextTimes.length - count;
        for (let i = 0; i < count; i++) {
          const blk = textBlocks[blockOffset + i];
          const ts = rec.plannerTextTimes[timeOffset + i];
          const tsMs = Date.parse(ts);
          if (!Number.isFinite(tsMs)) continue;
          const isFinal = closesWithText && blockOffset + i === textBlocks.length - 1;
          blk.timestamp = ts;
          blk.elapsedMs = Math.max(0, tsMs - sentMs);
          blk.isTurnFinal = isFinal;
          blk.timingSource = 'transcript';
        }
        const endIso = rec.lastPlannerAt || rec.plannerTextTimes[rec.plannerTextTimes.length - 1];
        const endMs = Date.parse(endIso);
        if (Number.isFinite(endMs)) {
          lastAssistantMsg.completedAt = endIso;
          lastAssistantMsg.durationMs = Math.max(0, endMs - sentMs);
          lastAssistantMsg.timingSource = 'transcript';
          lastAssistantMsg.turnStatus = 'completed';
        }
      } else if (rec.lastPlannerAt) {
        const endMs = Date.parse(rec.lastPlannerAt);
        if (Number.isFinite(endMs)) {
          lastAssistantMsg.completedAt = rec.lastPlannerAt;
          lastAssistantMsg.durationMs = Math.max(0, endMs - sentMs);
          lastAssistantMsg.timingSource = 'transcript';
        }
      }
    }
    return turnIndexToUserMsgId;
  }

  private applyHistoricalCompactionsToState(
    state: ManagedSessionState,
    checkpoints: readonly TranscriptCheckpointRecord[],
    turnIndexToUserMsgId: ReadonlyMap<number, string>
  ): void {
    const existingIds = new Set(state.messages.map((m) => m.id));
    const exactTurnGroups = new Map<string, TranscriptCheckpointRecord[]>();
    const standaloneOps: Array<
      | { kind: 'fallback'; anchorUserMsgId: string; cp: TranscriptCheckpointRecord }
      | { kind: 'unmatched'; cp: TranscriptCheckpointRecord }
    > = [];

    for (const cp of checkpoints) {
      const msgId = `msg_compact_${cp.stepIndex}`;
      if (existingIds.has(msgId)) continue;
      existingIds.add(msgId);

      let anchorUserMsgId: string | undefined;
      let matchedTurnIdx = -1;
      for (let t = cp.afterUserTurnIndex; t >= 0; t -= 1) {
        const hit = turnIndexToUserMsgId.get(t);
        if (hit) {
          anchorUserMsgId = hit;
          matchedTurnIdx = t;
          break;
        }
      }

      if (anchorUserMsgId && matchedTurnIdx === cp.afterUserTurnIndex) {
        let group = exactTurnGroups.get(anchorUserMsgId);
        if (!group) {
          group = [];
          exactTurnGroups.set(anchorUserMsgId, group);
        }
        group.push(cp);
      } else if (anchorUserMsgId) {
        standaloneOps.push({ kind: 'fallback', anchorUserMsgId, cp });
      } else {
        standaloneOps.push({ kind: 'unmatched', cp });
      }
    }

    // 1) Place exact-turn checkpoints first so mid-turn auto-compactions split the turn's replayed assistant reply
    for (const [anchorUserMsgId, turnCps] of exactTurnGroups.entries()) {
      const anchorIdx = state.messages.findIndex((m) => m.id === anchorUserMsgId);
      if (anchorIdx < 0) {
        for (const cp of turnCps) {
          state.messages.push(buildCompactionMessage(cp));
        }
        continue;
      }

      let turnEndIdx = anchorIdx + 1;
      while (turnEndIdx < state.messages.length && state.messages[turnEndIdx].role !== 'user') {
        turnEndIdx += 1;
      }

      let assistantIdx = -1;
      for (let i = turnEndIdx - 1; i > anchorIdx; i -= 1) {
        if (state.messages[i].role === 'assistant') {
          assistantIdx = i;
          break;
        }
      }

      if (assistantIdx < 0) {
        // Pure /compact or turn with no assistant message: place right after user & existing system dividers
        let insertIdx = anchorIdx + 1;
        while (insertIdx < turnEndIdx && state.messages[insertIdx].role === 'system') {
          insertIdx += 1;
        }
        state.messages.splice(insertIdx, 0, ...turnCps.map((cp) => buildCompactionMessage(cp)));
        continue;
      }

      const preAssistantCps: TranscriptCheckpointRecord[] = [];
      const midAssistantCps: TranscriptCheckpointRecord[] = [];
      const postAssistantCps: TranscriptCheckpointRecord[] = [];
      for (const cp of turnCps) {
        const beforeTotal = totalBlockCounts(cp.turnBlocksBefore);
        const afterTotal = totalBlockCounts(cp.turnBlocksAfter);
        if (beforeTotal <= 0) {
          preAssistantCps.push(cp);
        } else if (afterTotal <= 0) {
          postAssistantCps.push(cp);
        } else {
          midAssistantCps.push(cp);
        }
      }

      const assistantMsg = state.messages[assistantIdx];
      const blocks = assistantMsg.blocks;
      const splitPoints = new Array<number>(midAssistantCps.length);
      let endIdx = blocks.length;
      for (let i = midAssistantCps.length - 1; i >= 0; i -= 1) {
        const curAfter = midAssistantCps[i].turnBlocksAfter ?? emptyBlockCounts();
        const nextAfter =
          i + 1 < midAssistantCps.length
            ? (midAssistantCps[i + 1].turnBlocksAfter ?? emptyBlockCounts())
            : emptyBlockCounts();
        const segmentQuota: TranscriptBlockCounts = {
          tools: Math.max(0, curAfter.tools - nextAfter.tools),
          thoughts: Math.max(0, curAfter.thoughts - nextAfter.thoughts),
          texts: Math.max(0, curAfter.texts - nextAfter.texts),
        };
        const splitIdx = findReverseBlockSplitIndex(blocks, endIdx, segmentQuota);
        splitPoints[i] = splitIdx;
        endIdx = splitIdx;
      }

      const items: Array<
        { kind: 'blocks'; blocks: ChatBlock[]; suffixKey: string } | { kind: 'system'; msg: ChatMessage }
      > = [];
      let cursorIdx = 0;
      for (let i = 0; i < midAssistantCps.length; i += 1) {
        const splitIdx = splitPoints[i];
        if (splitIdx > cursorIdx) {
          items.push({
            kind: 'blocks',
            blocks: blocks.slice(cursorIdx, splitIdx),
            suffixKey: `pre${midAssistantCps[i].stepIndex}`,
          });
        }
        items.push({ kind: 'system', msg: buildCompactionMessage(midAssistantCps[i]) });
        cursorIdx = splitIdx;
      }
      if (cursorIdx < blocks.length) {
        items.push({ kind: 'blocks', blocks: blocks.slice(cursorIdx), suffixKey: 'final' });
      }

      let blockItemCount = 0;
      let lastBlockItemIdx = -1;
      for (let i = 0; i < items.length; i += 1) {
        if (items[i].kind === 'blocks') {
          blockItemCount += 1;
          lastBlockItemIdx = i;
        }
      }

      const replacement: ChatMessage[] = preAssistantCps.map((cp) => buildCompactionMessage(cp));
      for (let i = 0; i < items.length; i += 1) {
        const item = items[i];
        if (item.kind === 'system') {
          replacement.push(item.msg);
        } else if (blockItemCount <= 1 || i === lastBlockItemIdx) {
          // Keep turn-level metadata (completedAt, durationMs, waitMs, turnStatus, timingSource, acpMessageId) on the final segment
          replacement.push({
            ...assistantMsg,
            blocks: item.blocks,
          });
        } else {
          // Earlier split segments retain per-block hydrated timestamps but omit turn-final footer metadata
          const nonFinalBlocks = item.blocks.map((blk) =>
            blk.kind === 'text' && blk.isTurnFinal ? { ...blk, isTurnFinal: false } : blk
          );
          replacement.push({
            id: `${assistantMsg.id}_${item.suffixKey}`,
            role: 'assistant',
            blocks: nonFinalBlocks,
          });
        }
      }
      for (const cp of postAssistantCps) {
        replacement.push(buildCompactionMessage(cp));
      }

      state.messages.splice(assistantIdx, 1, ...replacement);
    }

    // 2) Place fallback (earlier-turn) and unmatched checkpoints without ever splitting an older turn's Q&A pair
    for (const op of standaloneOps) {
      const msg = buildCompactionMessage(op.cp);
      if (op.kind === 'fallback') {
        const anchorIdx = state.messages.findIndex((m) => m.id === op.anchorUserMsgId);
        if (anchorIdx >= 0) {
          let insertIdx = anchorIdx + 1;
          while (insertIdx < state.messages.length && state.messages[insertIdx].role !== 'user') {
            insertIdx += 1;
          }
          state.messages.splice(insertIdx, 0, msg);
          continue;
        }
      }
      if (op.cp.afterUserTurnIndex < 0) {
        let insertIdx = 0;
        while (insertIdx < state.messages.length && state.messages[insertIdx].role === 'system') {
          insertIdx += 1;
        }
        state.messages.splice(insertIdx, 0, msg);
      } else {
        state.messages.push(msg);
      }
    }
  }

  private buildCompactionTurnSnapshot(
    state: ManagedSessionState,
    turn: ActiveTurnTiming | null | undefined
  ): FrozenCompactionTurnSnapshot | null {
    if (!turn) return null;
    const hasAssistantReply = turn.assistantMessageIds.some((id) => {
      const m = state.messages.find((x) => x.id === id);
      return Boolean(m && m.blocks.length > 0);
    });
    return {
      compactUserMessageId: turn.compactUserMessageId ?? null,
      isPureManualCompact: Boolean(turn.isPureManualCompact),
      compactDurationMs: turn.compactDurationMs,
      userMessageIds: [...turn.userMessageIds],
      userTurnIndices: [...turn.userTurnIndices],
      hasAssistantReply,
      hadUsageUpdate: Boolean(turn.hadUsageUpdate),
      hadUsageUpdateSinceCompact: Boolean(turn.hadUsageUpdateSinceCompact),
    };
  }

  private insertCompactionMessageInState(
    state: ManagedSessionState,
    msg: ChatMessage,
    afterMessageId?: string | null
  ): boolean {
    if (state.messages.some((m) => m.id === msg.id)) return false;

    let effectiveAfterId: string | undefined;
    let insertIdx = state.messages.length;
    if (afterMessageId) {
      const anchorIdx = state.messages.findIndex((m) => m.id === afterMessageId);
      if (anchorIdx >= 0) {
        let probeIdx = anchorIdx + 1;
        while (probeIdx < state.messages.length && state.messages[probeIdx].role === 'system') {
          probeIdx += 1;
        }
        if (probeIdx < state.messages.length) {
          effectiveAfterId = state.messages[probeIdx - 1].id;
          insertIdx = probeIdx;
        }
      }
    }

    // When appending a mid-turn compaction divider at the tail after an active assistant message,
    // finalize any open text/thought block first so pre-compaction timings are preserved and not overwritten.
    if (
      !effectiveAfterId &&
      !state.isReplaying &&
      state.activeTurn &&
      state.messages[state.messages.length - 1]?.role === 'assistant'
    ) {
      this.clearTextIdleTimer(state.sessionId);
      const prePatches: SessionDeltaPatch[] = [];
      finalizeOpenTextBlock(state, prePatches);
      finalizeOpenThoughtBlock(state, prePatches, Date.now());
      for (const patch of prePatches) {
        this.broadcastSession(state, {
          type: 'session_delta',
          sessionId: state.sessionId,
          patch,
        });
      }
    }

    if (effectiveAfterId) {
      state.messages.splice(insertIdx, 0, msg);
    } else {
      state.messages.push(msg);
    }

    state.stateVersion += 1;
    this.recordSessionStateVersion(state.sessionId, state.stateVersion);
    this.broadcastSession(state, {
      type: 'session_delta',
      sessionId: state.sessionId,
      patch: {
        kind: 'message_append',
        message: cloneMessage(msg),
        ...(effectiveAfterId ? { afterMessageId: effectiveAfterId } : {}),
      },
    });
    return true;
  }

  private enqueueCompactionScan(
    state: ManagedSessionState,
    opts: {
      fallbackUserMsgId: string | null;
      turnDurationMs?: number;
      compactDurationMs?: number;
      cancelledOrErrored: boolean;
      midTurn?: boolean;
      triggeredByUsageDrop?: boolean;
      turnSnapshot?: FrozenCompactionTurnSnapshot | null;
      turnRef?: ActiveTurnTiming | null;
      expectedEpoch?: number;
    }
  ): Promise<void> {
    const prev = state.compactScanChain ?? Promise.resolve();
    const next = prev
      .catch(() => {})
      .then(() => this.performCompactionScan(state, opts));
    state.compactScanChain = next;
    return next;
  }

  private detectAndEmitPostTurnCompaction(
    state: ManagedSessionState,
    opts: {
      fallbackUserMsgId: string;
      turnDurationMs?: number;
      cancelledOrErrored: boolean;
      turnSnapshot?: FrozenCompactionTurnSnapshot | null;
      turnRef?: ActiveTurnTiming | null;
      expectedEpoch?: number;
    }
  ): Promise<void> {
    return this.enqueueCompactionScan(state, {
      ...opts,
      compactDurationMs: opts.turnSnapshot?.compactDurationMs ?? opts.turnRef?.compactDurationMs ?? state.activeTurn?.compactDurationMs,
      midTurn: false,
    });
  }

  private async performCompactionScan(
    state: ManagedSessionState,
    opts: {
      fallbackUserMsgId: string | null;
      turnDurationMs?: number;
      compactDurationMs?: number;
      cancelledOrErrored: boolean;
      midTurn?: boolean;
      triggeredByUsageDrop?: boolean;
      turnSnapshot?: FrozenCompactionTurnSnapshot | null;
      turnRef?: ActiveTurnTiming | null;
      expectedEpoch?: number;
    }
  ): Promise<void> {
    if (this.sessions.get(state.sessionId) !== state) return;
    if (opts.expectedEpoch !== undefined && (state.turnEpoch ?? 0) !== opts.expectedEpoch) return;

    const scopedTurn = opts.turnRef ?? state.activeTurn;
    const snap = opts.turnSnapshot ?? this.buildCompactionTurnSnapshot(state, scopedTurn);
    const isManualCompact = Boolean(snap?.compactUserMessageId);
    const isPureManualCompact = Boolean(snap?.isPureManualCompact);
    const isMidTurn = Boolean(opts.midTurn);
    const anchorUserMsgId =
      isMidTurn && !isManualCompact
        ? null
        : snap?.compactUserMessageId || snap?.userMessageIds[0] || opts.fallbackUserMsgId;
    const hasAssistantReply = Boolean(snap?.hasAssistantReply);
    const currentUserTurnIndex =
      snap && snap.userTurnIndices.length > 0
        ? snap.userTurnIndices[snap.userTurnIndices.length - 1]
        : Math.max(0, state.messages.filter((m) => m.role === 'user').length - 1);

    if (!state.seenCheckpointStepIndices) {
      state.seenCheckpointStepIndices = new Set();
    }
    const prevCompletedSeenUserTurns = state.lastCompletedScanSeenUserTurns ?? 0;

    const scanNewCheckpoints = async (): Promise<{
      cursor: TranscriptTailCursor | null;
      fresh: TranscriptCheckpointRecord[];
      trailingCompactPending: boolean;
      lastUserTurnIndex: number;
    }> => {
      if (!SESSION_UUID_RE.test(state.sessionId)) {
        return {
          cursor: state.transcriptCursor ?? null,
          fresh: [],
          trailingCompactPending: false,
          lastUserTurnIndex: -1,
        };
      }
      const transcriptPath = findSessionTranscriptPath(this.brainRoots, state.sessionId);
      if (!transcriptPath) {
        return {
          cursor: state.transcriptCursor ?? null,
          fresh: [],
          trailingCompactPending: false,
          lastUserTurnIndex: -1,
        };
      }
      const res = await readTranscriptTailCheckpoints(transcriptPath, state.transcriptCursor ?? null);
      const fresh = res.checkpoints.filter((cp) => !state.seenCheckpointStepIndices!.has(cp.stepIndex));
      return {
        cursor: res.cursor,
        fresh,
        trailingCompactPending: res.trailingCompactPending,
        lastUserTurnIndex: res.cursor.lastUserTurnIndex,
      };
    };

    let detected = await scanNewCheckpoints();
    if (
      this.sessions.get(state.sessionId) !== state ||
      (opts.expectedEpoch !== undefined && (state.turnEpoch ?? 0) !== opts.expectedEpoch)
    ) {
      return;
    }
    if (detected.cursor) {
      state.transcriptCursor = detected.cursor;
    }
    if (detected.fresh.length === 0 && isManualCompact && !opts.cancelledOrErrored) {
      for (const delayMs of this.compactRetryDelaysMs) {
        if (delayMs > 0) {
          await new Promise((r) => setTimeout(r, delayMs));
        }
        if (
          this.sessions.get(state.sessionId) !== state ||
          (opts.expectedEpoch !== undefined && (state.turnEpoch ?? 0) !== opts.expectedEpoch) ||
          (isMidTurn && (scopedTurn?.wasCancelled || scopedTurn?.hadError))
        ) {
          return;
        }
        detected = await scanNewCheckpoints();
        if (
          this.sessions.get(state.sessionId) !== state ||
          (opts.expectedEpoch !== undefined && (state.turnEpoch ?? 0) !== opts.expectedEpoch)
        ) {
          return;
        }
        if (detected.cursor) {
          state.transcriptCursor = detected.cursor;
        }
        if (detected.fresh.length > 0) break;
      }
    }

    if (
      this.sessions.get(state.sessionId) !== state ||
      (opts.expectedEpoch !== undefined && (state.turnEpoch ?? 0) !== opts.expectedEpoch)
    ) {
      return;
    }

    let emittedAny = false;
    let emittedForCurrentTurn = false;
    let shouldMarkUsageStale = false;
    let lastEmittedHasPostCompactUsage = false;
    if (detected.fresh.length > 0) {
      let remainingManualCount = detected.fresh.filter((cp) => cp.trigger === 'manual').length;
      for (const cp of detected.fresh) {
        state.seenCheckpointStepIndices.add(cp.stepIndex);
        if (cp.trigger === 'manual') {
          const belongsToEarlierTurn =
            detected.lastUserTurnIndex >= 0 && cp.afterUserTurnIndex < detected.lastUserTurnIndex;
          // Prioritize exact/older known pending fallbacks BEFORE attributing a checkpoint to the
          // current `/compact` turn (e.g. Turn 0's delayed CHECKPOINT arrives during Turn 1 `/compact`
          // while Turn 1's USER_INPUT has not flushed yet, so `belongsToEarlierTurn` is still false).
          const hasPendingOlderTurnMatch =
            Boolean(state.pendingFallbackCompacts && state.pendingFallbackCompacts.length > 0) &&
            cp.afterUserTurnIndex >= 0 &&
            state.pendingFallbackCompacts!.some(
              (entry) =>
                entry.transcriptTurnIndex === cp.afterUserTurnIndex ||
                (entry.transcriptTurnIndex === null &&
                  cp.afterUserTurnIndex < currentUserTurnIndex &&
                  entry.userTurnIndex === cp.afterUserTurnIndex)
            );
          const allowReconcile =
            Boolean(state.pendingFallbackCompacts && state.pendingFallbackCompacts.length > 0) &&
            (hasPendingOlderTurnMatch || belongsToEarlierTurn || !isManualCompact || remainingManualCount > 1);
          remainingManualCount -= 1;
          if (allowReconcile && state.pendingFallbackCompacts) {
            let matchedIdx = -1;
            if (cp.afterUserTurnIndex >= 0) {
              while (
                state.pendingFallbackCompacts.length > 0 &&
                state.pendingFallbackCompacts[0].transcriptTurnIndex !== null &&
                state.pendingFallbackCompacts[0].transcriptTurnIndex < cp.afterUserTurnIndex
              ) {
                state.pendingFallbackCompacts.shift();
              }
              matchedIdx = state.pendingFallbackCompacts.findIndex(
                (entry) => entry.transcriptTurnIndex === cp.afterUserTurnIndex
              );
            }
            if (matchedIdx < 0 && belongsToEarlierTurn && cp.afterUserTurnIndex >= 0) {
              const turnsAgo = detected.lastUserTurnIndex - cp.afterUserTurnIndex;
              const expectedUserTurnIndex = currentUserTurnIndex - turnsAgo;
              // Transcript is append-only: once a checkpoint for a later turn arrives, any strictly
              // older unresolved fallback placeholder can never receive a checkpoint and must be pruned.
              while (
                state.pendingFallbackCompacts.length > 0 &&
                state.pendingFallbackCompacts[0].userTurnIndex < expectedUserTurnIndex
              ) {
                state.pendingFallbackCompacts.shift();
              }
              matchedIdx = state.pendingFallbackCompacts.findIndex(
                (entry) => entry.userTurnIndex === expectedUserTurnIndex
              );
            } else if (matchedIdx < 0 && cp.afterUserTurnIndex >= 0) {
              // Current turn's own USER_INPUT has not flushed yet (only a prior /compact flushed)
              // or multiple manual checkpoints arrived together; require matching turn index rather
              // than blindly shifting an unrelated stale placeholder.
              matchedIdx = state.pendingFallbackCompacts.findIndex(
                (entry) =>
                  entry.userTurnIndex === cp.afterUserTurnIndex ||
                  entry.userTurnIndex === currentUserTurnIndex - 1
              );
            }
            if (matchedIdx >= 0) {
              const [reconciled] = state.pendingFallbackCompacts.splice(matchedIdx, 1);
              const existingFallback = state.messages.find((m) => m.id === reconciled.messageId);
              const existingBlock = existingFallback?.blocks.find(
                (b): b is Extract<ChatBlock, { kind: 'compaction' }> => b.kind === 'compaction'
              );
              if (existingFallback && existingBlock) {
                existingBlock.compaction = {
                  ...existingBlock.compaction,
                  stepIndex: cp.stepIndex,
                  trigger: 'manual',
                  ...(cp.stepsSummarized !== undefined ? { stepsSummarized: cp.stepsSummarized } : {}),
                  ...(cp.beforeTokens !== undefined ? { beforeTokens: cp.beforeTokens } : {}),
                  ...(cp.summaryTokens !== undefined ? { summaryTokens: cp.summaryTokens } : {}),
                  ...(cp.afterTokens !== undefined ? { afterTokens: cp.afterTokens } : {}),
                  ...(cp.timestamp ? { timestamp: cp.timestamp } : {}),
                };
                if (cp.timestamp) {
                  existingFallback.timestamp = cp.timestamp;
                }
                state.stateVersion += 1;
                this.recordSessionStateVersion(state.sessionId, state.stateVersion);
                this.broadcastSession(state, {
                  type: 'session_delta',
                  sessionId: state.sessionId,
                  patch: {
                    kind: 'compaction_update',
                    messageId: existingFallback.id,
                    blockId: existingBlock.id,
                    compaction: { ...existingBlock.compaction },
                    ...(existingFallback.timestamp ? { timestamp: existingFallback.timestamp } : {}),
                  },
                });
              }
              continue;
            }
          }
        }
        const cpHasPriorAssistantBlocks = totalBlockCounts(cp.turnBlocksBefore) > 0;
        const isOpeningManualCp = isManualCompact && !cpHasPriorAssistantBlocks;
        const effectiveDurationMs = isOpeningManualCp
          ? typeof opts.compactDurationMs === 'number'
            ? opts.compactDurationMs
            : isPureManualCompact && !hasAssistantReply && typeof opts.turnDurationMs === 'number'
              ? opts.turnDurationMs
              : undefined
          : undefined;
        const usageBelowBefore =
          Boolean(state.usage && state.usage.used > 0) &&
          !(cp.beforeTokens !== undefined && state.usage!.used >= cp.beforeTokens);
        const hasPostCompactUsageFromLive = isOpeningManualCp
          ? Boolean(
              (scopedTurn?.hadUsageUpdateSinceCompact || snap?.hadUsageUpdateSinceCompact) &&
                usageBelowBefore
            )
          : Boolean(opts.triggeredByUsageDrop && usageBelowBefore);
        const hasPostCompactUsage = cp.afterTokens !== undefined || hasPostCompactUsageFromLive;
        const effectiveAfterTokens =
          cp.afterTokens ?? (hasPostCompactUsageFromLive && state.usage ? state.usage.used : undefined);
        const info: CompactionInfo = {
          stepIndex: cp.stepIndex,
          trigger: isOpeningManualCp ? 'manual' : cp.trigger,
          ...(cp.stepsSummarized !== undefined ? { stepsSummarized: cp.stepsSummarized } : {}),
          ...(cp.beforeTokens !== undefined ? { beforeTokens: cp.beforeTokens } : {}),
          ...(cp.summaryTokens !== undefined ? { summaryTokens: cp.summaryTokens } : {}),
          ...(effectiveAfterTokens !== undefined ? { afterTokens: effectiveAfterTokens } : {}),
          ...(effectiveDurationMs !== undefined ? { durationMs: effectiveDurationMs } : {}),
          ...(cp.timestamp ? { timestamp: cp.timestamp } : {}),
        };
        const effectiveAnchorId = cpHasPriorAssistantBlocks ? null : anchorUserMsgId;
        const msg = buildCompactionMessageFromInfo(info, `msg_compact_${cp.stepIndex}`, `blk_compact_${cp.stepIndex}`);
        if (this.insertCompactionMessageInState(state, msg, effectiveAnchorId)) {
          emittedAny = true;
          emittedForCurrentTurn = true;
          lastEmittedHasPostCompactUsage = hasPostCompactUsage;
        }
      }
      if (emittedAny && (!hasAssistantReply || (detected.trailingCompactPending && !lastEmittedHasPostCompactUsage))) {
        shouldMarkUsageStale = true;
      }
    }
    if (
      !emittedForCurrentTurn &&
      !isMidTurn &&
      isPureManualCompact &&
      !hasAssistantReply &&
      !opts.cancelledOrErrored &&
      anchorUserMsgId
    ) {
      // Fail-safe fallback when transcript.jsonl is unavailable or delayed beyond retry budget
      const nowMs = Date.now();
      const nowIso = new Date(nowMs).toISOString();
      const suffix = crypto.randomBytes(4).toString('hex');
      const info: CompactionInfo = {
        trigger: 'manual',
        ...(typeof opts.turnDurationMs === 'number' ? { durationMs: opts.turnDurationMs } : {}),
        timestamp: nowIso,
      };
      const msg = buildCompactionMessageFromInfo(info, `msg_compact_fb_${suffix}`, `blk_compact_fb_${suffix}`);
      if (this.insertCompactionMessageInState(state, msg, anchorUserMsgId)) {
        emittedAny = true;
        if (!state.pendingFallbackCompacts) {
          state.pendingFallbackCompacts = [];
        }
        const cursorAtCreate = detected.cursor ?? state.transcriptCursor ?? null;
        // Only bind `transcriptTurnIndex` when the transcript has observably advanced to a fresh
        // un-checkpointed `/compact` USER_INPUT for THIS turn (not a prior turn's `/compact` or an
        // ambiguous earlier un-flushed fallback). Otherwise leave `null` so offset matching applies.
        const hasAmbiguousEarlierFallback = state.pendingFallbackCompacts.some(
          (entry) =>
            entry.transcriptTurnIndex === null ||
            (cursorAtCreate !== null && entry.transcriptTurnIndex >= cursorAtCreate.lastUserTurnIndex)
        );
        const createdTranscriptTurnIndex =
          cursorAtCreate &&
          cursorAtCreate.lastUserWasCompact &&
          !cursorAtCreate.hadCheckpointSinceLastUser &&
          !cursorAtCreate.hadPlannerSinceLastUser &&
          cursorAtCreate.lastUserTurnIndex >= 0 &&
          cursorAtCreate.seenUserTurns > prevCompletedSeenUserTurns &&
          !hasAmbiguousEarlierFallback
            ? cursorAtCreate.lastUserTurnIndex
            : null;
        state.pendingFallbackCompacts.push({
          messageId: msg.id,
          userMessageId: anchorUserMsgId,
          userTurnIndex: currentUserTurnIndex,
          createdAtMs: nowMs,
          transcriptSeenUserTurnsAtCreate: cursorAtCreate?.seenUserTurns ?? 0,
          transcriptTurnIndex: createdTranscriptTurnIndex,
        });
      }
      shouldMarkUsageStale = true;
    }

    // Evict stale unresolved fallback placeholders (e.g. `/compact` on an empty session that never writes a CHECKPOINT)
    // only once transcript advancement proves the placeholder can no longer match, while keeping time & count bounds.
    if (!isMidTurn && state.pendingFallbackCompacts && state.pendingFallbackCompacts.length > 0) {
      const nowMs = Date.now();
      const FALLBACK_TTL_MS = 5 * 60 * 1000;
      const MAX_PENDING_FALLBACK_COMPACTS = 8;
      const latestCursor = detected.cursor ?? state.transcriptCursor ?? null;
      state.pendingFallbackCompacts = state.pendingFallbackCompacts.filter((entry) => {
        if (nowMs - entry.createdAtMs > FALLBACK_TTL_MS) return false;
        if (
          entry.transcriptTurnIndex !== null &&
          latestCursor &&
          latestCursor.lastUserTurnIndex > entry.transcriptTurnIndex
        ) {
          return false;
        }
        if (
          entry.transcriptTurnIndex === null &&
          currentUserTurnIndex > entry.userTurnIndex &&
          latestCursor &&
          latestCursor.seenUserTurns > entry.transcriptSeenUserTurnsAtCreate &&
          !latestCursor.lastUserWasCompact
        ) {
          return false;
        }
        return true;
      });
      if (state.pendingFallbackCompacts.length > MAX_PENDING_FALLBACK_COMPACTS) {
        state.pendingFallbackCompacts.splice(
          0,
          state.pendingFallbackCompacts.length - MAX_PENDING_FALLBACK_COMPACTS
        );
      }
    }

    const finalCursor = detected.cursor ?? state.transcriptCursor ?? null;
    if (!isMidTurn && finalCursor) {
      state.lastCompletedScanSeenUserTurns = Math.max(
        state.lastCompletedScanSeenUserTurns ?? 0,
        finalCursor.seenUserTurns
      );
    }

    if (emittedAny && shouldMarkUsageStale) {
      state.compactPendingUsageClear = true;
      if (state.usage) {
        state.usage = { ...state.usage, staleAfterCompact: true };
        state.stateVersion += 1;
        this.recordSessionStateVersion(state.sessionId, state.stateVersion);
        this.broadcastSession(state, {
          type: 'session_delta',
          sessionId: state.sessionId,
          patch: { kind: 'usage_update', usage: state.usage },
        });
      }
    }
  }

  private async waitForInitialMeta(state: ManagedSessionState, maxWaitMs: number): Promise<void> {
    const deadline = Date.now() + maxWaitMs;
    while (Date.now() < deadline) {
      if (state.acpCommands.length > 0 && state.usage !== null) return;
      await new Promise((r) => setTimeout(r, 40));
    }
  }

  private createEmptyState(sessionId: string, cwd: string, stateVersion = 0): ManagedSessionState {
    return {
      sessionId,
      cwd,
      additionalDirectories: [],
      acpConfirmedAdditionalDirectories: null,
      acpConfirmedModeId: null,
      additionalDirectoriesVersion: 0,
      title: '',
      isRunning: false,
      turnStartedAt: null,
      activeTurn: null,
      stateVersion,
      activePromptCount: 0,
      activePromptTokens: new Set(),
      turnEpoch: 0,
      isReplaying: false,
      silentRehydrate: false,
      pendingLocalPromptTexts: [],
      lastActiveAt: Date.now(),
      usage: null,
      compactPendingUsageClear: false,
      seenCheckpointStepIndices: new Set(),
      pendingFallbackCompacts: [],
      transcriptCursor: null,
      lastCompletedScanSeenUserTurns: 0,
      configOptions: [],
      modes: null,
      acpCommands: [],
      messages: [],
      pendingPermissions: new Map(),
      pendingElicitations: new Map(),
      subscribers: new Set(),
      lastError: null,
    };
  }

  private buildSnapshot(state: ManagedSessionState, messageLimit?: SessionMessageLimit): SessionSnapshot {
    const totalMessages = state.messages.length;
    let sliced: ChatMessage[];
    if (messageLimit === 'auto') {
      sliced = selectAdaptiveTailMessages(state.messages, 'mobile');
    } else if (messageLimit === 'auto-desktop') {
      sliced = selectAdaptiveTailMessages(state.messages, 'desktop');
    } else if (typeof messageLimit === 'number' && messageLimit > 0 && totalMessages > messageLimit) {
      sliced = state.messages.slice(-messageLimit);
    } else {
      sliced = state.messages;
    }
    const hasMoreMessages = sliced.length < totalMessages;
    const effectiveAdditionalDirs = this.getEffectiveAdditionalDirs(state);
    const meta = this.sessionMeta?.get(state.sessionId) ?? null;
    const originalTitle = this.knownTitles.get(state.sessionId)?.trim() || undefined;
    const fallbackTitle = this.forkFallbackTitles.get(state.sessionId)?.trim() || undefined;
    const customTitle = meta?.title || undefined;
    const resolvedTitle = customTitle || state.title || originalTitle || fallbackTitle || 'Untitled session';
    const metaVersion = this.sessionMetaVersions.get(state.sessionId) ?? 0;
    return {
      sessionId: state.sessionId,
      cwd: state.cwd,
      ...(effectiveAdditionalDirs.length > 0 ? { additionalDirectories: effectiveAdditionalDirs } : {}),
      ...(typeof state.additionalDirectoriesVersion === 'number'
        ? { additionalDirectoriesVersion: state.additionalDirectoriesVersion }
        : {}),
      title: resolvedTitle,
      ...(customTitle ? { customTitle } : {}),
      ...(originalTitle ? { originalTitle } : {}),
      ...(meta?.pinned ? { pinned: true } : {}),
      ...(meta?.archived ? { archived: true } : {}),
      metaVersion,
      isRunning: state.isRunning,
      turnStartedAt: state.isRunning ? (state.turnStartedAt ?? null) : null,
      activeTurnStartMessageId: state.isRunning ? (state.activeTurn?.userMessageIds[0] ?? null) : null,
      serverNow: new Date().toISOString(),
      stateVersion: state.stateVersion,
      ...(this.bootId ? { bootId: this.bootId } : {}),
      usage: state.usage,
      configOptions: state.configOptions,
      modes: state.modes,
      availableCommands: mergeSlashCommands(state.acpCommands),
      messages: sliced.map((m) => cloneMessage(m, true)),
      totalMessages,
      hasMoreMessages,
      recentUserPrompts: extractRecentUserPrompts(state.messages),
      pendingPermissions: Array.from(state.pendingPermissions.values()).map((e) => e.permission),
      pendingElicitations: Array.from(state.pendingElicitations.values()).map((e) => e.elicitation),
      lastError: state.lastError,
    };
  }

  private attachBootId(payload: ServerWsMessage): ServerWsMessage {
    if (!this.bootId) return payload;
    if (
      payload.type === 'session_delta' ||
      payload.type === 'session_snapshot' ||
      payload.type === 'session_run_state' ||
      payload.type === 'session_run_sync' ||
      payload.type === 'session_read' ||
      payload.type === 'session_meta_updated' ||
      payload.type === 'session_deleted'
    ) {
      return { ...payload, bootId: payload.bootId ?? this.bootId };
    }
    return payload;
  }

  private canSendToSocket(ws: WebSocket): boolean {
    if (ws.readyState !== ws.OPEN) return false;
    if (this.isSocketAuthorized && !this.isSocketAuthorized(ws)) {
      this.allSockets.delete(ws);
      this.socketDesiredSubs.delete(ws);
      this.socketSubSeq.delete(ws);
      for (const s of this.sessions.values()) {
        s.subscribers.delete(ws);
      }
      try {
        ws.close(4001, 'Session revoked');
      } catch {
        // ignore close errors
      }
      return false;
    }
    return true;
  }

  private broadcastSession(state: ManagedSessionState, payload: ServerWsMessage): void {
    if (this.sessions.get(state.sessionId) !== state) return;
    if (state.subscribers.size === 0) return;
    if (!this.isCwdCurrentlyTrusted(state.cwd)) {
      this.revokeUntrustedSession(state);
      return;
    }
    const serialized = JSON.stringify(this.attachBootId(payload));
    for (const ws of Array.from(state.subscribers)) {
      if (this.canSendToSocket(ws)) {
        ws.send(serialized);
      }
    }
  }

  broadcastGlobal(payload: ServerWsMessage): void {
    const serialized = JSON.stringify(this.attachBootId(payload));
    for (const ws of Array.from(this.allSockets)) {
      if (this.canSendToSocket(ws)) {
        ws.send(serialized);
      }
    }
  }

  private sendWs(ws: WebSocket, payload: ServerWsMessage): void {
    if (this.canSendToSocket(ws)) {
      ws.send(JSON.stringify(this.attachBootId(payload)));
    }
  }
}

function normalizeConfigOptions(raw: unknown): AcpConfigOption[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((o): o is Record<string, unknown> => Boolean(o && typeof o === 'object'))
    .map((o) => ({
      id: String(o.id || ''),
      name: String(o.name || o.id || ''),
      category: typeof o.category === 'string' ? o.category : undefined,
      type: String(o.type || 'select'),
      currentValue: String(o.currentValue || ''),
      options: Array.isArray(o.options)
        ? o.options
            .filter((c): c is Record<string, unknown> => Boolean(c && typeof c === 'object'))
            .map((c) => ({
              value: String(c.value || ''),
              name: String(c.name || c.value || ''),
              description: typeof c.description === 'string' ? c.description : undefined,
            }))
        : [],
    }));
}

const MAX_RECENT_USER_PROMPTS = 20;
const MAX_RECENT_USER_PROMPT_CHARS = 16_000;

function extractRecentUserPrompts(messages: readonly ChatMessage[]): SessionUserPromptEntry[] {
  const deduped: SessionUserPromptEntry[] = [];
  for (const msg of messages) {
    if (msg.role !== 'user') continue;
    const textParts: string[] = [];
    for (const block of msg.blocks) {
      if (block.kind === 'text' && block.text) {
        textParts.push(block.text);
      }
    }
    const combined = textParts.join('\n');
    if (!combined.trim() || combined.length > MAX_RECENT_USER_PROMPT_CHARS) continue;
    if (deduped.length > 0 && deduped[deduped.length - 1].text === combined) {
      // Keep the latest message ID so tail-window ID alignment matches the most recent duplicate
      deduped[deduped.length - 1] = { id: msg.id, text: combined };
      continue;
    }
    deduped.push({ id: msg.id, text: combined });
  }
  return deduped.length > MAX_RECENT_USER_PROMPTS
    ? deduped.slice(-MAX_RECENT_USER_PROMPTS)
    : deduped;
}

function summarizeUserMessageForOutline(msg: ChatMessage): { summary: string; attachmentCount: number } {
  const textParts: string[] = [];
  let imageCount = 0;
  const fileNames: string[] = [];
  for (const block of msg.blocks) {
    if (block.kind === 'text' && block.text) {
      textParts.push(block.text);
    } else if (block.kind === 'image') {
      imageCount += 1;
    } else if (block.kind === 'file') {
      fileNames.push(block.name || '文件');
    }
  }
  const attachmentCount = imageCount + fileNames.length;
  const collapsed = textParts.join(' ').replace(/\s+/g, ' ').trim();
  if (collapsed) {
    const summary =
      collapsed.length > MAX_OUTLINE_SUMMARY_CHARS
        ? `${collapsed.slice(0, MAX_OUTLINE_SUMMARY_CHARS - 1).trimEnd()}…`
        : collapsed;
    return { summary, attachmentCount };
  }
  if (fileNames.length === 1 && imageCount === 0) {
    return { summary: `[附件: ${fileNames[0]}]`, attachmentCount };
  }
  if (imageCount > 0 && fileNames.length === 0) {
    return { summary: imageCount > 1 ? `[图片 ×${imageCount}]` : '[图片]', attachmentCount };
  }
  if (attachmentCount > 0) {
    return { summary: `[附件 ×${attachmentCount}]`, attachmentCount };
  }
  return { summary: '(空消息)', attachmentCount: 0 };
}

function buildSessionOutline(messages: readonly ChatMessage[]): SessionOutlineItem[] {
  const items: SessionOutlineItem[] = [];
  let turnIndex = 0;
  for (const msg of messages) {
    if (msg.role !== 'user') continue;
    turnIndex += 1;
    const { summary, attachmentCount } = summarizeUserMessageForOutline(msg);
    items.push({
      turnIndex,
      messageId: msg.id,
      summary,
      ...(msg.timestamp ? { timestamp: msg.timestamp } : {}),
      ...(attachmentCount > 0 ? { attachmentCount } : {}),
    });
  }
  return items;
}

interface MessageSearchSegment {
  blockKind: SessionSearchBlockKind;
  text: string;
}

function extractMessageSearchSegments(msg: ChatMessage): MessageSearchSegment[] {
  const textBlocks: MessageSearchSegment[] = [];
  const planBlocks: MessageSearchSegment[] = [];
  const toolBlocks: MessageSearchSegment[] = [];
  const attachmentBlocks: MessageSearchSegment[] = [];
  const thoughtBlocks: MessageSearchSegment[] = [];
  for (const block of msg.blocks) {
    if (block.kind === 'text' && block.text) {
      textBlocks.push({ blockKind: 'text', text: block.text });
    } else if (block.kind === 'plan' && block.entries.length > 0) {
      const joined = block.entries.map((e) => e.content).filter(Boolean).join(' · ');
      if (joined) planBlocks.push({ blockKind: 'plan', text: joined });
    } else if (block.kind === 'tool') {
      const parts = [
        block.tool.name,
        block.tool.title,
        ...(block.tool.locations || []).map((loc) => loc.path),
      ].filter(Boolean);
      if (parts.length > 0) toolBlocks.push({ blockKind: 'tool', text: parts.join(' ') });
    } else if (block.kind === 'file' && block.name) {
      attachmentBlocks.push({ blockKind: 'file', text: block.name });
    } else if (block.kind === 'image' && block.name) {
      attachmentBlocks.push({ blockKind: 'image', text: block.name });
    } else if (block.kind === 'thought' && block.text) {
      thoughtBlocks.push({ blockKind: 'thought', text: block.text });
    }
  }
  // Priority order: user/assistant visible text > plan > tool titles/paths > attachment names > collapsed thoughts
  return [...textBlocks, ...planBlocks, ...toolBlocks, ...attachmentBlocks, ...thoughtBlocks];
}

function buildSearchSnippet(
  rawText: string,
  needle: string
): { count: number; snippet: string; matchStart: number; matchLength: number } | null {
  const flat = rawText.replace(/\s+/g, ' ').trim();
  if (!flat) return null;
  const lower = flat.toLowerCase();
  const firstIdx = lower.indexOf(needle);
  if (firstIdx === -1) return null;

  let count = 0;
  let pos = firstIdx;
  const step = Math.max(1, needle.length);
  while (pos !== -1) {
    count += 1;
    pos = lower.indexOf(needle, pos + step);
  }

  const contextBefore = 42;
  const windowStart = Math.max(0, firstIdx - contextBefore);
  const windowEnd = Math.min(
    flat.length,
    Math.max(windowStart + MAX_SEARCH_SNIPPET_CHARS, firstIdx + needle.length + 24)
  );
  const prefix = windowStart > 0 ? '…' : '';
  const suffix = windowEnd < flat.length ? '…' : '';
  const snippet = `${prefix}${flat.slice(windowStart, windowEnd)}${suffix}`;
  const snippetLower = snippet.toLowerCase();
  const hitInSnippet = snippetLower.indexOf(needle);
  // Guard rare Unicode case-folding length shifts so matchStart/matchLength always stay in-bounds
  const matchStart = hitInSnippet >= 0 && hitInSnippet + needle.length <= snippet.length ? hitInSnippet : 0;
  const matchLength = hitInSnippet >= 0 && hitInSnippet + needle.length <= snippet.length ? needle.length : 0;
  return { count, snippet, matchStart, matchLength };
}

function searchMessagesInMemory(
  messages: readonly ChatMessage[],
  query: string,
  scope: SessionSearchScope,
  limit: number
): { matches: SessionSearchMatch[]; totalMatches: number; truncated: boolean } {
  const needle = query.replace(/\s+/g, ' ').toLowerCase();
  const matches: SessionSearchMatch[] = [];
  let totalMatches = 0;
  let turnIndex = 0;

  for (const msg of messages) {
    if (msg.role === 'user') {
      turnIndex += 1;
    }
    if (scope === 'user' && msg.role !== 'user') continue;
    if (scope === 'assistant' && msg.role !== 'assistant') continue;

    const segments = extractMessageSearchSegments(msg);
    let bestHit: {
      blockKind: SessionSearchBlockKind;
      snippet: string;
      matchStart: number;
      matchLength: number;
    } | null = null;
    let totalMsgHits = 0;

    for (const seg of segments) {
      if (matches.length >= limit && bestHit) {
        // Already past limit and confirmed this message matches; no need to count further segments
        break;
      }
      const hit = buildSearchSnippet(seg.text, needle);
      if (!hit) continue;
      totalMsgHits += hit.count;
      if (!bestHit) {
        bestHit = {
          blockKind: seg.blockKind,
          snippet: hit.snippet,
          matchStart: hit.matchStart,
          matchLength: hit.matchLength,
        };
      }
    }

    if (!bestHit) continue;
    totalMatches += 1;
    if (matches.length < limit) {
      matches.push({
        messageId: msg.id,
        role: msg.role,
        turnIndex,
        blockKind: bestHit.blockKind,
        matchCount: totalMsgHits,
        snippet: bestHit.snippet,
        matchStart: bestHit.matchStart,
        matchLength: bestHit.matchLength,
        ...(msg.timestamp || msg.completedAt ? { timestamp: msg.timestamp || msg.completedAt } : {}),
      });
    }
  }

  return {
    matches,
    totalMatches,
    truncated: totalMatches > matches.length,
  };
}

const MAX_SNAPSHOT_TOOL_LOCATIONS = 20;

function cloneMessage(msg: ChatMessage, stripToolDetails = false): ChatMessage {
  return {
    ...msg,
    blocks: msg.blocks.map((b) => {
      if (b.kind === 'tool' && stripToolDetails) {
        const t = b.tool;
        const mutating = isMutatingToolCall(t);
        const keptLocations =
          mutating && Array.isArray(t.locations) && t.locations.length > 0
            ? t.locations
                .filter((loc): loc is { path: string; line?: number } =>
                  Boolean(loc && typeof loc.path === 'string' && loc.path.trim())
                )
                .slice(0, MAX_SNAPSHOT_TOOL_LOCATIONS)
                .map((loc) => ({
                  path: loc.path,
                  ...(typeof loc.line === 'number' && Number.isInteger(loc.line) && loc.line > 0
                    ? { line: loc.line }
                    : {}),
                }))
            : undefined;
        // Preserve compact per-tool changed file hints (paths + operation kinds) before stripping
        // rawInput/content so patch/move/write tools without ACP locations still summarize on reload (R31-03).
        const changedFiles = mutating ? extractToolChangedFileHints(t, MAX_SNAPSHOT_TOOL_LOCATIONS) : [];
        const locationsOmitted =
          Array.isArray(t.locations) &&
          t.locations.length > 0 &&
          (!keptLocations || keptLocations.length < t.locations.length);
        const hasDetail =
          t.rawInput !== undefined ||
          t.rawOutput !== undefined ||
          (Array.isArray(t.content) && t.content.length > 0) ||
          locationsOmitted;
        return {
          id: b.id,
          kind: 'tool',
          tool: {
            toolCallId: t.toolCallId,
            name: t.name,
            title: t.title,
            kind: t.kind,
            status: t.status,
            ...(t.startedAt ? { startedAt: t.startedAt } : {}),
            ...(t.completedAt ? { completedAt: t.completedAt } : {}),
            ...(t.durationMs !== undefined ? { durationMs: t.durationMs } : {}),
            ...(keptLocations && keptLocations.length > 0 ? { locations: keptLocations } : {}),
            ...(changedFiles.length > 0 ? { changedFiles } : {}),
            ...(hasDetail ? { detailOmitted: true } : {}),
          },
        };
      }
      if (b.kind === 'compaction') {
        return { id: b.id, kind: 'compaction', compaction: { ...b.compaction } };
      }
      return { ...b };
    }),
  };
}

function decodeURIComponentSafe(val: string): string {
  try {
    return decodeURIComponent(val);
  } catch {
    return val;
  }
}

function formatAttachmentBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function normalizePromptText(raw: string): string {
  return raw.replace(/\r\n/g, '\n').trim();
}

function getUserMessageText(msg: ChatMessage): string {
  const parts: string[] = [];
  for (const b of msg.blocks) {
    if (b.kind === 'text') parts.push(b.text);
  }
  return normalizePromptText(parts.join('\n'));
}

function normalizeTranscriptMediaUri(rawUri: string): string {
  const trimmed = rawUri.trim();
  if (!trimmed) return '';
  if (/^file:\/\//i.test(trimmed)) {
    try {
      const parsed = new URL(trimmed);
      let decoded = decodeURIComponent(parsed.pathname);
      if (process.platform === 'win32' && /^\/[a-zA-Z]:\//.test(decoded)) {
        decoded = decoded.slice(1);
      }
      return toNativePath(decoded);
    } catch {
      return '';
    }
  }
  return toNativePath(trimmed);
}

interface TranscriptMediaItem {
  uri: string;
  mimeType?: string;
}

async function extractTranscriptImageRecords(
  transcriptPath: string
): Promise<Array<{ requestText: string; mediaItems: TranscriptMediaItem[]; userTurnIndex: number }>> {
  const out: Array<{ requestText: string; mediaItems: TranscriptMediaItem[]; userTurnIndex: number }> = [];
  const stream = fs.createReadStream(transcriptPath, { encoding: 'utf8' });
  const rl = readline.createInterface({ input: stream, crlfDelay: Infinity });
  let seenUserTurns = 0;
  try {
    for await (const line of rl) {
      // Fast substring pre-filter skips 99%+ of non-user lines without JSON.parse
      if (!line.includes('"USER_INPUT"')) continue;
      let parsed: {
        type?: string;
        source?: string;
        content?: string;
        media?: Array<{ uri?: unknown; mime_type?: unknown; mimeType?: unknown }>;
      };
      try {
        parsed = JSON.parse(line) as typeof parsed;
      } catch {
        continue;
      }
      if (parsed.type !== 'USER_INPUT' || typeof parsed.content !== 'string') continue;

      const hasRequestTag = parsed.content.includes('<USER_REQUEST>');
      const isExplicit = parsed.source === 'USER_EXPLICIT' || hasRequestTag;
      const turnIdx = seenUserTurns;
      if (isExplicit) {
        seenUserTurns += 1;
      }

      const mediaItems: TranscriptMediaItem[] = [];
      const seenKeys = new Set<string>();
      const pushMedia = (uri: string, mimeType?: string) => {
        const nativePath = normalizeTranscriptMediaUri(uri);
        if (!nativePath || !nativePath.replace(/\\/g, '/').includes('.user_uploaded/')) return;
        const key = process.platform === 'win32' ? nativePath.toLowerCase() : nativePath;
        if (seenKeys.has(key)) return;
        seenKeys.add(key);
        mediaItems.push({ uri, ...(mimeType ? { mimeType } : {}) });
      };

      // Primary source: structured `USER_INPUT.media` array (covers image, audio, video, and PDF)
      if (Array.isArray(parsed.media)) {
        for (const entry of parsed.media) {
          if (!entry || typeof entry !== 'object') continue;
          const rawUri = typeof entry.uri === 'string' ? entry.uri.trim() : '';
          if (!rawUri) continue;
          const rawMime =
            typeof entry.mime_type === 'string'
              ? entry.mime_type.trim()
              : typeof entry.mimeType === 'string'
                ? entry.mimeType.trim()
                : undefined;
          pushMedia(rawUri, rawMime || undefined);
        }
      }

      // Backward-compatible fallback: legacy `<ADDITIONAL_METADATA>` uploaded image path list
      if (parsed.content.includes('.user_uploaded')) {
        const metaMatch = parsed.content.match(
          /The user has uploaded \d+ image\(s\):\r?\n([\s\S]*?)(?:\r?\nYou can embed|\r?\n<\/ADDITIONAL_METADATA>|$)/
        );
        if (metaMatch) {
          const legacyPaths = metaMatch[1]
            .split(/\r?\n/)
            .map((s) => s.replace(/^-\s*/, '').trim())
            .filter((s) => s.length > 0 && s.includes('.user_uploaded'));
          for (const p of legacyPaths) {
            pushMedia(p);
          }
        }
      }

      if (mediaItems.length === 0) continue;

      const reqMatch = parsed.content.match(/<USER_REQUEST>\r?\n([\s\S]*?)\r?\n<\/USER_REQUEST>/);
      out.push({
        requestText: reqMatch ? reqMatch[1] : '',
        mediaItems,
        userTurnIndex: turnIdx,
      });
    }
  } finally {
    rl.close();
    stream.destroy();
  }
  return out;
}

interface TranscriptTimingRecord {
  userTurnIndex: number;
  requestText: string;
  sentAt: string;
  plannerTextTimes: string[];
  lastPlannerAt?: string;
}

export interface TranscriptCheckpointRecord {
  stepIndex: number;
  afterUserTurnIndex: number;
  trigger: 'manual' | 'auto';
  stepsSummarized?: number;
  beforeTokens?: number;
  summaryTokens?: number;
  afterTokens?: number;
  timestamp?: string;
  /** Assistant block counts emitted in the same user turn BEFORE this checkpoint. */
  turnBlocksBefore?: TranscriptBlockCounts;
  /** Assistant block counts emitted in the same user turn AFTER this checkpoint (up to turn end). */
  turnBlocksAfter?: TranscriptBlockCounts;
}

export interface TranscriptExtractionResult {
  turns: TranscriptTimingRecord[];
  checkpoints: TranscriptCheckpointRecord[];
  trailingCompactPending: boolean;
  cursor: TranscriptTailCursor;
}

export function isCompactCommandText(text: string): boolean {
  return /^\s*\/compact(?:\s|$)/i.test(text);
}

export function isPureCompactCommandText(text: string): boolean {
  return /^\s*\/compact\s*$/i.test(text);
}

function stripTrailingSlashTags(text: string): string {
  return text.replace(/(?:\s*\/[a-z0-9_-]+)+$/i, '').trim();
}

function shouldStartNewReplayUserForMedia(state: ManagedSessionState): boolean {
  if (!state.isReplaying) return false;
  const last = state.messages[state.messages.length - 1];
  if (!last || last.role !== 'user' || last.blocks.length === 0) return false;
  if (!last.blocks.every((b) => b.kind === 'text')) return false;
  return isPureCompactCommandText(getUserMessageText(last));
}

function buildCompactionMessageFromInfo(
  info: CompactionInfo,
  messageId: string,
  blockId: string
): ChatMessage {
  return {
    id: messageId,
    role: 'system',
    ...(info.timestamp ? { timestamp: info.timestamp } : {}),
    blocks: [
      {
        id: blockId,
        kind: 'compaction',
        compaction: info,
      },
    ],
  };
}

function buildCompactionMessage(cp: TranscriptCheckpointRecord): ChatMessage {
  const info: CompactionInfo = {
    stepIndex: cp.stepIndex,
    trigger: cp.trigger,
    ...(cp.stepsSummarized !== undefined ? { stepsSummarized: cp.stepsSummarized } : {}),
    ...(cp.beforeTokens !== undefined ? { beforeTokens: cp.beforeTokens } : {}),
    ...(cp.summaryTokens !== undefined ? { summaryTokens: cp.summaryTokens } : {}),
    ...(cp.afterTokens !== undefined ? { afterTokens: cp.afterTokens } : {}),
    ...(cp.timestamp ? { timestamp: cp.timestamp } : {}),
  };
  return buildCompactionMessageFromInfo(info, `msg_compact_${cp.stepIndex}`, `blk_compact_${cp.stepIndex}`);
}

function findSessionTranscriptPath(brainRoots: readonly string[], sessionId: string): string | null {
  for (const brainRoot of brainRoots) {
    const logsDir = path.join(brainRoot, sessionId, '.system_generated', 'logs');
    const compactTranscript = path.join(logsDir, 'transcript.jsonl');
    const fullTranscript = path.join(logsDir, 'transcript_full.jsonl');
    if (fs.existsSync(compactTranscript)) return compactTranscript;
    if (fs.existsSync(fullTranscript)) return fullTranscript;
  }
  return null;
}

async function streamCompleteLinesFromOffset(
  filePath: string,
  startOffset: number,
  expectedIno: number | undefined,
  onLine: (line: string) => void,
  onReset?: () => void
): Promise<{ nextByteOffset: number; ino: number; resetFromStart: boolean }> {
  const fh = await fsp.open(filePath, 'r');
  try {
    const st = await fh.stat();
    const resetFromStart =
      startOffset > 0 && (st.size < startOffset || (expectedIno !== undefined && st.ino !== expectedIno));
    if (resetFromStart) {
      onReset?.();
    }
    const effectiveStart = resetFromStart ? 0 : Math.max(0, startOffset);
    if (st.size <= effectiveStart) {
      return { nextByteOffset: effectiveStart, ino: st.ino, resetFromStart };
    }

    const chunkBuf = Buffer.allocUnsafe(64 * 1024);
    let pos = effectiveStart;
    let carry: Buffer = Buffer.alloc(0);
    let consumedBytes = 0;

    while (pos < st.size) {
      const toRead = Math.min(chunkBuf.length, st.size - pos);
      const { bytesRead } = await fh.read(chunkBuf, 0, toRead, pos);
      if (bytesRead <= 0) break;
      pos += bytesRead;
      const slice = chunkBuf.subarray(0, bytesRead);
      const combined = carry.length > 0 ? Buffer.concat([carry, slice]) : slice;

      let lineStart = 0;
      while (lineStart < combined.length) {
        const nlIdx = combined.indexOf(0x0a, lineStart);
        if (nlIdx === -1) break;
        let lineEnd = nlIdx;
        if (lineEnd > lineStart && combined[lineEnd - 1] === 0x0d) {
          lineEnd -= 1;
        }
        onLine(combined.subarray(lineStart, lineEnd).toString('utf8'));
        consumedBytes += nlIdx + 1 - lineStart;
        lineStart = nlIdx + 1;
      }
      carry = lineStart < combined.length ? Buffer.from(combined.subarray(lineStart)) : Buffer.alloc(0);
    }

    return {
      nextByteOffset: effectiveStart + consumedBytes,
      ino: st.ino,
      resetFromStart,
    };
  } finally {
    await fh.close();
  }
}

function parseNonNegInt(val: unknown): number {
  return typeof val === 'number' && Number.isFinite(val) && val > 0 ? Math.floor(val) : 0;
}

function emptyBlockCounts(): TranscriptBlockCounts {
  return { tools: 0, thoughts: 0, texts: 0 };
}

function cloneBlockCounts(counts?: Partial<TranscriptBlockCounts> | null): TranscriptBlockCounts {
  return {
    tools: parseNonNegInt(counts?.tools),
    thoughts: parseNonNegInt(counts?.thoughts),
    texts: parseNonNegInt(counts?.texts),
  };
}

function totalBlockCounts(counts?: TranscriptBlockCounts | null): number {
  if (!counts) return 0;
  return counts.tools + counts.thoughts + counts.texts;
}

function addBlockCounts(target: TranscriptBlockCounts, delta: TranscriptBlockCounts): void {
  target.tools += delta.tools;
  target.thoughts += delta.thoughts;
  target.texts += delta.texts;
}

/**
 * Walks backward from `endIdx` across an assistant message's blocks using per-kind tail quotas
 * (`tools`, `thoughts`, `texts`). Stops immediately upon encountering a block whose kind already
 * has zero remaining quota so dropped/merged blocks never bleed across the checkpoint boundary.
 */
export function findReverseBlockSplitIndex(
  blocks: readonly ChatBlock[],
  endIdx: number,
  afterQuota: TranscriptBlockCounts
): number {
  let remTools = parseNonNegInt(afterQuota.tools);
  let remThoughts = parseNonNegInt(afterQuota.thoughts);
  let remTexts = parseNonNegInt(afterQuota.texts);
  let splitIdx = Math.max(0, Math.min(blocks.length, endIdx));
  let probe = splitIdx;

  while (probe > 0 && (remTools > 0 || remThoughts > 0 || remTexts > 0)) {
    const blk = blocks[probe - 1];
    if (blk.kind === 'tool') {
      if (remTools <= 0) break;
      remTools -= 1;
      probe -= 1;
      splitIdx = probe;
    } else if (blk.kind === 'thought') {
      if (remThoughts <= 0) break;
      remThoughts -= 1;
      probe -= 1;
      splitIdx = probe;
    } else if (blk.kind === 'text') {
      if (remTexts <= 0) break;
      remTexts -= 1;
      probe -= 1;
      splitIdx = probe;
    } else {
      // Non-counted block (e.g. in-place `plan`): only pull across split if an earlier counted block also belongs to `after`
      probe -= 1;
    }
  }

  return splitIdx;
}

function createTranscriptLineParser(initialCursor?: Partial<TranscriptTailCursor> | null) {
  let turns: TranscriptTimingRecord[] = [];
  let checkpoints: TranscriptCheckpointRecord[] = [];
  let seenUserTurns = 0;
  let lastUserTurnIndex = -1;
  let lastUserWasCompact = false;
  let hadPlannerSinceLastUser = false;
  let hadCheckpointSinceLastUser = false;
  let lastCheckpointStepIndex: number | null = null;
  let turnBlocksSinceLastUser = emptyBlockCounts();
  let currentTurnCheckpoints: TranscriptCheckpointRecord[] = [];
  let pendingCheckpoint: TranscriptCheckpointRecord | null = null;
  let trailingCompactPending = false;
  let current: TranscriptTimingRecord | null = null;

  const reset = (cursor?: Partial<TranscriptTailCursor> | null) => {
    turns = [];
    checkpoints = [];
    seenUserTurns = cursor?.seenUserTurns ?? 0;
    lastUserTurnIndex = cursor?.lastUserTurnIndex ?? -1;
    lastUserWasCompact = cursor?.lastUserWasCompact ?? false;
    hadPlannerSinceLastUser = cursor?.hadPlannerSinceLastUser ?? false;
    hadCheckpointSinceLastUser = cursor?.hadCheckpointSinceLastUser ?? false;
    lastCheckpointStepIndex = cursor?.lastCheckpointStepIndex ?? null;
    turnBlocksSinceLastUser = cloneBlockCounts(cursor?.turnBlocksSinceLastUser);
    currentTurnCheckpoints = [];
    pendingCheckpoint = null;
    trailingCompactPending = false;
    current = null;
  };

  reset(initialCursor);

  const pushLine = (line: string) => {
    if (!line) return;
    // Fast substring pre-filter skips bulky GENERIC tool-output lines without JSON.parse
    const isUserLine = line.includes('"USER_INPUT"');
    const isPlannerLine = !isUserLine && line.includes('"PLANNER_RESPONSE"');
    const isCheckpointLine = !isUserLine && !isPlannerLine && line.includes('"CHECKPOINT"');
    if (!isUserLine && !isPlannerLine && !isCheckpointLine) return;

    let parsed: {
      type?: string;
      source?: string;
      status?: string;
      step_index?: unknown;
      created_at?: string;
      content?: string;
      thinking?: string;
      tool_calls?: unknown[];
      input_tokens?: unknown;
      cache_read_tokens?: unknown;
      output_tokens?: unknown;
    };
    try {
      parsed = JSON.parse(line) as typeof parsed;
    } catch {
      return;
    }

    if (parsed.type === 'USER_INPUT' && typeof parsed.content === 'string') {
      const hasRequestTag = parsed.content.includes('<USER_REQUEST>');
      const isExplicit = parsed.source === 'USER_EXPLICIT' || hasRequestTag;
      if (!isExplicit) return;
      const turnIdx = seenUserTurns;
      seenUserTurns += 1;
      lastUserTurnIndex = turnIdx;
      const reqMatch = parsed.content.match(/<USER_REQUEST>\r?\n([\s\S]*?)\r?\n<\/USER_REQUEST>/);
      const requestText = normalizePromptText(reqMatch ? reqMatch[1] : parsed.content);
      lastUserWasCompact = isCompactCommandText(requestText);
      hadPlannerSinceLastUser = false;
      hadCheckpointSinceLastUser = false;
      turnBlocksSinceLastUser = emptyBlockCounts();
      currentTurnCheckpoints = [];
      if (typeof parsed.created_at !== 'string' || !Number.isFinite(Date.parse(parsed.created_at))) {
        current = null;
        return;
      }
      current = {
        userTurnIndex: turnIdx,
        requestText,
        sentAt: parsed.created_at,
        plannerTextTimes: [],
      };
      turns.push(current);
    } else if (parsed.type === 'CHECKPOINT' && parsed.status === 'DONE') {
      if (typeof parsed.step_index !== 'number' || !Number.isFinite(parsed.step_index)) return;
      const stepIndex = Math.floor(parsed.step_index);
      const rawSteps =
        lastCheckpointStepIndex !== null ? stepIndex - lastCheckpointStepIndex : stepIndex;
      const stepsSummarized = rawSteps > 0 ? rawSteps : undefined;
      const beforeSum = parseNonNegInt(parsed.input_tokens) + parseNonNegInt(parsed.cache_read_tokens);
      const summaryTokens = parseNonNegInt(parsed.output_tokens);
      const timestamp =
        typeof parsed.created_at === 'string' && Number.isFinite(Date.parse(parsed.created_at))
          ? parsed.created_at
          : undefined;
      const trigger: 'manual' | 'auto' = lastUserWasCompact && !hadPlannerSinceLastUser ? 'manual' : 'auto';
      const cp: TranscriptCheckpointRecord = {
        stepIndex,
        afterUserTurnIndex: lastUserTurnIndex,
        trigger,
        ...(stepsSummarized !== undefined ? { stepsSummarized } : {}),
        ...(beforeSum > 0 ? { beforeTokens: beforeSum } : {}),
        ...(summaryTokens > 0 ? { summaryTokens } : {}),
        ...(timestamp ? { timestamp } : {}),
        turnBlocksBefore: cloneBlockCounts(turnBlocksSinceLastUser),
        turnBlocksAfter: emptyBlockCounts(),
      };
      checkpoints.push(cp);
      currentTurnCheckpoints.push(cp);
      pendingCheckpoint = cp;
      trailingCompactPending = true;
      hadCheckpointSinceLastUser = true;
      lastCheckpointStepIndex = stepIndex;
    } else if (parsed.type === 'PLANNER_RESPONSE') {
      hadPlannerSinceLastUser = true;
      const plannerDelta: TranscriptBlockCounts = {
        tools: Array.isArray(parsed.tool_calls) ? parsed.tool_calls.length : 0,
        thoughts: typeof parsed.thinking === 'string' && parsed.thinking.trim().length > 0 ? 1 : 0,
        texts: typeof parsed.content === 'string' && parsed.content.trim().length > 0 ? 1 : 0,
      };
      addBlockCounts(turnBlocksSinceLastUser, plannerDelta);
      for (const cp of currentTurnCheckpoints) {
        if (!cp.turnBlocksAfter) {
          cp.turnBlocksAfter = emptyBlockCounts();
        }
        addBlockCounts(cp.turnBlocksAfter, plannerDelta);
      }
      if (pendingCheckpoint) {
        const afterSum = parseNonNegInt(parsed.input_tokens) + parseNonNegInt(parsed.cache_read_tokens);
        if (afterSum > 0) {
          pendingCheckpoint.afterTokens = afterSum;
        }
        pendingCheckpoint = null;
      }
      trailingCompactPending = false;
      if (current && typeof parsed.created_at === 'string' && Number.isFinite(Date.parse(parsed.created_at))) {
        current.lastPlannerAt = parsed.created_at;
        if (typeof parsed.content === 'string' && parsed.content.trim().length > 0) {
          current.plannerTextTimes.push(parsed.created_at);
        }
      }
    }
  };

  const finish = () => ({
    turns,
    checkpoints,
    trailingCompactPending,
    state: {
      lastCheckpointStepIndex,
      lastUserWasCompact,
      hadPlannerSinceLastUser,
      hadCheckpointSinceLastUser,
      seenUserTurns,
      lastUserTurnIndex,
      turnBlocksSinceLastUser: cloneBlockCounts(turnBlocksSinceLastUser),
    },
  });

  return { pushLine, reset, finish };
}

export async function extractTranscriptRecords(transcriptPath: string): Promise<TranscriptExtractionResult> {
  const parser = createTranscriptLineParser(null);
  const { nextByteOffset, ino } = await streamCompleteLinesFromOffset(
    transcriptPath,
    0,
    undefined,
    (line) => parser.pushLine(line),
    () => parser.reset(null)
  );
  const parsed = parser.finish();
  return {
    turns: parsed.turns,
    checkpoints: parsed.checkpoints,
    trailingCompactPending: parsed.trailingCompactPending,
    cursor: {
      path: transcriptPath,
      byteOffset: nextByteOffset,
      ino,
      ...parsed.state,
    },
  };
}

export async function readTranscriptTailCheckpoints(
  transcriptPath: string,
  prevCursor: TranscriptTailCursor | null
): Promise<{ checkpoints: TranscriptCheckpointRecord[]; trailingCompactPending: boolean; cursor: TranscriptTailCursor }> {
  const sameFile = Boolean(prevCursor && prevCursor.path === transcriptPath);
  const startOffset = sameFile && prevCursor ? prevCursor.byteOffset : 0;
  const expectedIno = sameFile && prevCursor ? prevCursor.ino : undefined;
  const parser = createTranscriptLineParser(sameFile ? prevCursor : null);
  const { nextByteOffset, ino } = await streamCompleteLinesFromOffset(
    transcriptPath,
    startOffset,
    expectedIno,
    (line) => parser.pushLine(line),
    () => parser.reset(null)
  );
  const parsed = parser.finish();
  return {
    checkpoints: parsed.checkpoints,
    trailingCompactPending: parsed.trailingCompactPending,
    cursor: {
      path: transcriptPath,
      byteOffset: nextByteOffset,
      ino,
      ...parsed.state,
    },
  };
}
