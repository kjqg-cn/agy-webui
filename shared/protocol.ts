export interface WorkspaceInfo {
  id: string;
  name: string;
  path: string;
  normalizedPath: string;
  exists: boolean;
  source: 'settings' | 'env' | 'fallback';
}

export interface GitStatusSummary {
  isRepo: boolean;
  branch: string;
  dirty: boolean;
  ahead: number;
  behind: number;
  changedCount: number;
  files: Array<{ status: string; path: string }>;
}

export interface FilePreviewResponse {
  path: string;
  displayPath: string;
  workspaceName: string;
  content: string;
  totalLines: number;
  truncated: boolean;
  isMarkdown: boolean;
}

export interface FilePreviewRequest {
  path: string;
  cwd?: string;
  startLine?: number;
  endLine?: number;
  attachmentId?: string;
  /** Server target-resolved preview type (prevents outer preview entry from re-guessing reverse-aliased extensions). */
  resolvedPreviewKind?: 'text' | 'image' | WorkspaceMediaKind;
  localContent?: {
    content: string;
    truncated?: boolean;
    isMarkdown?: boolean;
  };
}

export type WorkspaceMediaKind = 'audio' | 'video' | 'pdf';

export const WORKSPACE_MEDIA_MIME_BY_EXT: Readonly<Record<string, string>> = {
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.ogg': 'audio/ogg',
  '.m4a': 'audio/mp4',
  '.aac': 'audio/aac',
  '.flac': 'audio/flac',
  '.opus': 'audio/opus',
  '.weba': 'audio/webm',
  '.mp4': 'video/mp4',
  '.m4v': 'video/mp4',
  '.webm': 'video/webm',
  '.mov': 'video/quicktime',
  '.ogv': 'video/ogg',
  '.pdf': 'application/pdf',
};

export const SAFE_INLINE_MEDIA_MIMES: ReadonlySet<string> = new Set([
  'audio/mpeg',
  'audio/mp3',
  'audio/wav',
  'audio/x-wav',
  'audio/wave',
  'audio/ogg',
  'audio/mp4',
  'audio/x-m4a',
  'audio/aac',
  'audio/flac',
  'audio/x-flac',
  'audio/opus',
  'audio/webm',
  'video/mp4',
  'video/webm',
  'video/quicktime',
  'video/ogg',
  'application/pdf',
]);

export function getWorkspaceMediaMimeByExt(rawPath: string | undefined): string | null {
  if (!rawPath) return null;
  const cleaned = rawPath.trim().replace(/\\/g, '/');
  const lastSegment = cleaned.split('/').pop() || '';
  const dotIdx = lastSegment.lastIndexOf('.');
  if (dotIdx <= 0) return null;
  const ext = lastSegment.slice(dotIdx).toLowerCase();
  return WORKSPACE_MEDIA_MIME_BY_EXT[ext] ?? null;
}

export function isSafeInlineMediaMime(rawMime: string | undefined): boolean {
  if (!rawMime || typeof rawMime !== 'string') return false;
  const base = rawMime.split(';')[0]?.trim().toLowerCase() || '';
  return SAFE_INLINE_MEDIA_MIMES.has(base);
}

export function classifyMediaKind(
  rawMime?: string | null,
  fileName?: string | null
): WorkspaceMediaKind | null {
  const base = typeof rawMime === 'string' ? rawMime.split(';')[0]?.trim().toLowerCase() || '' : '';
  if (base && base !== 'application/octet-stream') {
    if (!SAFE_INLINE_MEDIA_MIMES.has(base)) return null;
    if (base === 'application/pdf') return 'pdf';
    if (base.startsWith('audio/')) return 'audio';
    if (base.startsWith('video/')) return 'video';
    return null;
  }
  const byExt = getWorkspaceMediaMimeByExt(fileName || undefined);
  if (!byExt) return null;
  if (byExt === 'application/pdf') return 'pdf';
  if (byExt.startsWith('audio/')) return 'audio';
  if (byExt.startsWith('video/')) return 'video';
  return null;
}

export interface WorkspaceTreeEntry {
  name: string;
  /** Workspace-relative POSIX path, e.g. "src/components/App.tsx" */
  path: string;
  kind: 'dir' | 'file';
  /** Byte size for files (omitted for dirs) */
  size?: number;
  /** True for build/cache output directories shown dimmed (e.g. dist, coverage) */
  ignored?: boolean;
  /** True when the file is a previewable workspace image */
  isImage?: boolean;
  /** Set when the file is a previewable workspace audio, video, or PDF file */
  mediaKind?: WorkspaceMediaKind;
}

export const MAX_SESSION_ADDITIONAL_DIRECTORIES = 8;

export interface WorkspaceSearchEntry {
  /** Workspace-relative POSIX path */
  path: string;
  /** Owning workspace root path (populated in multi-directory searches) */
  cwd?: string;
  /** Human-readable workspace name (populated in multi-directory searches) */
  workspaceName?: string;
  /** True when the resolved file target is a previewable workspace image */
  isImage?: boolean;
  /** Set when the resolved file target is a previewable workspace audio, video, or PDF file */
  mediaKind?: WorkspaceMediaKind;
}

export interface WorkspaceFilesSearchResponse {
  files: string[];
  entries?: WorkspaceSearchEntry[];
}

export interface WorkspaceTreeResponse {
  cwd: string;
  workspaceName: string;
  /** Workspace-relative POSIX directory path ("" for workspace root) */
  dir: string;
  entries: WorkspaceTreeEntry[];
  totalEntries: number;
  truncated: boolean;
}

export interface AttachmentMeta {
  attachmentId: string;
  kind: 'image' | 'file';
  name: string;
  mimeType: string;
  size: number;
  isText: boolean;
}

export interface QuotaBucket {
  id: string;
  name: string;
  window: '5h' | 'weekly' | string;
  remainingFraction: number;
  remainingPercent: number;
  resetTime: string;
  description?: string;
}

export interface QuotaGroup {
  name: string;
  description?: string;
  buckets: QuotaBucket[];
}

export interface UsageSummary {
  fetchedAt: string;
  description?: string;
  groups: QuotaGroup[];
  gemini5h?: QuotaBucket;
  geminiWeekly?: QuotaBucket;
  thirdParty5h?: QuotaBucket;
  thirdPartyWeekly?: QuotaBucket;
  credits?: {
    remaining: number;
    upgradeUri?: string;
  };
  creditsError?: string;
  error?: string;
}

export interface AcpSessionCapabilities {
  additionalDirectories: boolean;
  resume: boolean;
  fork: boolean;
}

export interface SystemStatus {
  bootId?: string;
  webuiVersion?: string;
  agyVersion: string;
  acpServerName: string;
  acpConnected: boolean;
  hostname: string;
  platform: string;
  workspaces: WorkspaceInfo[];
  processPerSession: boolean;
  defaultConfigOptions: AcpConfigOption[];
  defaultModes: AcpModesState;
  cachedUsage?: UsageSummary | null;
  capabilities?: AcpSessionCapabilities;
}

export const MAX_SESSION_CUSTOM_TITLE_CHARS = 120;

export interface SessionSummary {
  sessionId: string;
  cwd: string;
  normalizedCwd: string;
  workspaceName: string;
  title: string;
  /** User-defined WebUI custom display title (when set). */
  customTitle?: string;
  /** Underlying ACP/CLI title preserved so clearing customTitle restores it cleanly. */
  originalTitle?: string;
  pinned?: boolean;
  archived?: boolean;
  /** Monotonic per-process metadata version used to reject stale HTTP/WS overwrites. */
  metaVersion?: number;
  updatedAt: string;
  size?: string;
  isTrustedWorkspace: boolean;
  isRunning?: boolean;
  pendingPermissionCount?: number;
  pendingElicitationCount?: number;
}

export interface SessionMetaPatchRequest {
  /** Custom display title; pass empty string or null to clear and restore the original CLI title. */
  title?: string | null;
  pinned?: boolean;
  archived?: boolean;
}

export interface SessionMetaUpdateResponse {
  ok: true;
  sessionId: string;
  title: string;
  customTitle: string | null;
  originalTitle?: string;
  pinned: boolean;
  archived: boolean;
  metaVersion?: number;
  bootId?: string;
}

export interface DeleteSessionResponse {
  ok: true;
  deleted: true;
  sessionId: string;
  bootId?: string;
}

export interface AcpConfigOptionChoice {
  value: string;
  name: string;
  description?: string;
}

export interface AcpConfigOption {
  id: string;
  name: string;
  category?: string;
  type: string;
  currentValue: string;
  options: AcpConfigOptionChoice[];
}

export interface AcpModeInfo {
  id: string;
  name: string;
  description?: string;
}

export interface AcpModesState {
  currentModeId: string;
  availableModes: AcpModeInfo[];
}

export interface AcpSlashCommand {
  name: string;
  description: string;
  source: 'acp' | 'webui';
  aliases?: string[];
}

export interface ContextUsage {
  used: number;
  size: number;
  percentage: number;
  /** True right after compaction while `used` still reflects the pre-compact measurement until the next model turn. */
  staleAfterCompact?: boolean;
}

export interface CompactionInfo {
  /** CHECKPOINT step_index (for deterministic IDs and deduplication; undefined on fallback banners). */
  stepIndex?: number;
  /** Whether triggered by manual `/compact` or automatic context compaction. */
  trigger: 'manual' | 'auto';
  /** Number of trajectory steps summarized by this compaction. */
  stepsSummarized?: number;
  /** Pre-compaction context size in tokens (`input_tokens + cache_read_tokens`). */
  beforeTokens?: number;
  /** Generated compaction summary length in tokens (`output_tokens`). */
  summaryTokens?: number;
  /** Measured post-compaction context size on the next model call (populated on replay / subsequent turns). */
  afterTokens?: number;
  /** Compaction duration in milliseconds (populated on live pure `/compact`). */
  durationMs?: number;
  /** ISO-8601 timestamp. */
  timestamp?: string;
}

export interface ImageAttachment {
  name?: string;
  mimeType: string;
  data: string; // base64 without data: prefix
}

export type TimingSource = 'live' | 'cache' | 'transcript';
export type TurnFinishStatus = 'completed' | 'cancelled' | 'failed';
export type ToolFileChangeKind = 'created' | 'modified' | 'deleted';

export interface ToolChangedFileHint {
  path: string;
  changeKind: ToolFileChangeKind;
  line?: number;
}

export interface ToolCallItem {
  toolCallId: string;
  name: string;
  title: string;
  kind?: string;
  status: string;
  startedAt?: string;
  completedAt?: string;
  durationMs?: number;
  rawInput?: unknown;
  rawOutput?: unknown;
  content?: Array<{
    type: string;
    text?: string;
    path?: string;
    oldText?: string;
    newText?: string;
    content?: { type?: string; text?: string };
  }>;
  locations?: Array<{ path: string; line?: number }>;
  changedFiles?: ToolChangedFileHint[];
  detailOmitted?: boolean;
}

export interface PlanEntry {
  content: string;
  status: 'pending' | 'in_progress' | 'completed' | string;
  priority?: string;
}

export type ChatBlock =
  | {
      id: string;
      kind: 'text';
      text: string;
      timestamp?: string;
      elapsedMs?: number;
      waitMs?: number;
      isTurnFinal?: boolean;
      timingSource?: TimingSource;
    }
  | {
      id: string;
      kind: 'thought';
      text: string;
      startedAt?: string;
      completedAt?: string;
      durationMs?: number;
    }
  | {
      id: string;
      kind: 'image';
      mimeType: string;
      data?: string;
      attachmentId?: string;
      name?: string;
      size?: number;
    }
  | {
      id: string;
      kind: 'file';
      attachmentId?: string;
      name: string;
      mimeType: string;
      size: number;
      isText?: boolean;
    }
  | { id: string; kind: 'tool'; tool: ToolCallItem }
  | { id: string; kind: 'plan'; entries: PlanEntry[] }
  | { id: string; kind: 'compaction'; compaction: CompactionInfo };

export interface ChatMessage {
  id: string;
  role: 'user' | 'assistant' | 'system';
  /** ACP step-keyed messageId from agent_thought_chunk / agent_message_chunk (used for per-turn session/fork). */
  acpMessageId?: string;
  /** Client-generated idempotency key echoed on live user messages so WS delivery can confirm stalled HTTP 202s. */
  clientMessageId?: string;
  timestamp?: string;
  completedAt?: string;
  durationMs?: number;
  waitMs?: number;
  timingSource?: TimingSource;
  turnStatus?: TurnFinishStatus;
  blocks: ChatBlock[];
}

export interface PermissionOption {
  optionId: string;
  name: string;
  kind?: 'allow_once' | 'allow_always' | 'reject_once' | 'reject_always' | string;
}

export interface PendingPermission {
  requestId: string;
  sessionId: string;
  createdAt: string;
  toolCall: {
    toolCallId?: string;
    title?: string;
    kind?: string;
    rawInput?: unknown;
    locations?: Array<{ path: string; line?: number }>;
  };
  options: PermissionOption[];
}

export interface ElicitationChoice {
  const: string;
  title?: string;
}

export interface ElicitationPropertySchema {
  type: 'string' | 'number' | 'integer' | 'boolean' | 'array' | string;
  title?: string;
  description?: string;
  enum?: string[];
  oneOf?: ElicitationChoice[];
  items?: {
    type?: string;
    enum?: string[];
    anyOf?: ElicitationChoice[];
    oneOf?: ElicitationChoice[];
  };
  default?: unknown;
  minimum?: number;
  maximum?: number;
}

export interface PendingElicitation {
  requestId: string;
  sessionId: string;
  toolCallId?: string;
  mode: 'form' | 'url' | string;
  message: string;
  url?: string;
  requestedSchema?: {
    type: 'object';
    properties: Record<string, ElicitationPropertySchema>;
    required?: string[];
  };
  createdAt: string;
}

export interface SessionUserPromptEntry {
  id: string;
  text: string;
}

export interface SessionSnapshot {
  sessionId: string;
  cwd: string;
  /** Live-trusted additional workspace directories attached to this session (excluding primary `cwd`). */
  additionalDirectories?: string[];
  /** Monotonic per-session directory mutation version used to reject stale HTTP/WS writes. */
  additionalDirectoriesVersion?: number;
  title: string;
  /** User-defined WebUI custom display title (when set). */
  customTitle?: string;
  /** Underlying ACP/CLI title preserved so clearing customTitle restores it cleanly. */
  originalTitle?: string;
  pinned?: boolean;
  archived?: boolean;
  metaVersion?: number;
  isRunning: boolean;
  turnStartedAt?: string | null;
  /** ID of the first user message in the currently active running turn (null when idle). */
  activeTurnStartMessageId?: string | null;
  serverNow?: string;
  stateVersion?: number;
  bootId?: string;
  usage: ContextUsage | null;
  configOptions: AcpConfigOption[];
  modes: AcpModesState | null;
  availableCommands: AcpSlashCommand[];
  messages: ChatMessage[];
  totalMessages?: number;
  hasMoreMessages?: boolean;
  /** True when viewing a detached historical window that does not include the live tail */
  hasNewerMessages?: boolean;
  recentUserPrompts?: SessionUserPromptEntry[];
  pendingPermissions: PendingPermission[];
  pendingElicitations: PendingElicitation[];
  lastError?: string | null;
}

export type SessionMessagesWindowMode = 'contiguous' | 'around';
export type SessionMessagesDirection = 'before' | 'after';

export type ForkSessionAnchor = 'latest-completed';

export interface ForkSessionRequest {
  cwd?: string;
  /** Optional explicit additional directories for the forked session (defaults to inheriting the source session's trusted additional directories). */
  additionalDirectories?: string[];
  /** Optional ACP step messageId (e.g. "step-9") or in-memory ChatMessage.id to branch after that turn. */
  messageId?: string;
  /**
   * Optional server-resolved anchor (`'latest-completed'`) used by mid-turn `/btw` side chats
   * to branch cleanly after the most recent completed assistant turn while the parent session is still running.
   */
  anchor?: ForkSessionAnchor;
  clientRequestId?: string;
  model?: string;
  thoughtLevel?: string;
  mode?: string;
}

export interface ForkSessionResponse extends SessionSnapshot {
  forkedFromSessionId: string;
  forkedAtMessageId?: string;
  /** Total messages copied into the forked session at fork time (used by side chat to isolate new turns). */
  baseMessageCount: number;
  /** Exact number of user turns copied into the forked session across the full unpaginated history. */
  baseTurnCount: number;
  /** ID of the last copied message at fork time, or null when forked from an empty session. */
  forkBoundaryMessageId: string | null;
}

export interface SessionMessagesPage {
  messages: ChatMessage[];
  totalMessages: number;
  hasMoreMessages: boolean;
  hasNewerMessages?: boolean;
  windowMode?: SessionMessagesWindowMode;
  direction?: SessionMessagesDirection;
  reachedTarget?: boolean;
  cursorExpired?: boolean;
  stateVersion?: number;
  bootId?: string;
}

export interface SessionOutlineItem {
  turnIndex: number;
  messageId: string;
  summary: string;
  timestamp?: string;
  attachmentCount?: number;
}

export interface SessionOutlineResponse {
  sessionId: string;
  totalMessages: number;
  totalTurns: number;
  items: SessionOutlineItem[];
  stateVersion?: number;
  bootId?: string;
}

export type SessionSearchScope = 'all' | 'user' | 'assistant';
export type SessionSearchBlockKind = 'text' | 'thought' | 'tool' | 'plan' | 'file' | 'image';

export interface SessionSearchMatch {
  messageId: string;
  role: 'user' | 'assistant' | 'system';
  turnIndex: number;
  blockKind: SessionSearchBlockKind;
  matchCount: number;
  snippet: string;
  matchStart: number;
  matchLength: number;
  timestamp?: string;
}

export interface SessionSearchResponse {
  sessionId: string;
  query: string;
  scope: SessionSearchScope;
  totalMessages: number;
  totalMatches: number;
  truncated: boolean;
  matches: SessionSearchMatch[];
  stateVersion?: number;
  bootId?: string;
}

export type ClientWsMessage =
  | {
      type: 'subscribe';
      sessionId: string;
      skipSnapshot?: boolean;
      messageLimit?: number | 'auto' | 'auto-desktop';
      preferredConfig?: { model?: string; thoughtLevel?: string };
    }
  | { type: 'unsubscribe'; sessionId: string }
  | {
      type: 'prompt';
      sessionId: string;
      text: string;
      images?: ImageAttachment[];
      attachmentIds?: string[];
      clientMessageId?: string;
      preferredMode?: string;
    }
  | { type: 'cancel'; sessionId: string }
  | { type: 'set_config'; sessionId: string; configId: string; value: string }
  | { type: 'set_mode'; sessionId: string; modeId: string }
  | {
      type: 'permission_response';
      sessionId: string;
      requestId: string;
      outcome: 'selected' | 'cancelled';
      optionId?: string;
    }
  | {
      type: 'elicitation_response';
      sessionId: string;
      requestId: string;
      action: 'accept' | 'decline' | 'cancel';
      content?: Record<string, unknown>;
    }
  | { type: 'mark_read'; sessionId: string }
  | { type: 'sync_quota' }
  | { type: 'ping' };

export interface SessionFinishNotice {
  sessionId: string;
  turnStatus: TurnFinishStatus;
  finishedAt: string;
}

export interface SessionReadNotice {
  sessionId: string;
  readAt: string;
}

export type ServerWsMessage =
  | { type: 'pong' }
  | { type: 'session_snapshot'; snapshot: SessionSnapshot; bootId?: string }
  | { type: 'session_delta'; sessionId: string; patch: SessionDeltaPatch; bootId?: string }
  | {
      type: 'session_run_state';
      sessionId: string;
      isRunning: boolean;
      turnStatus?: TurnFinishStatus;
      title?: string;
      workspaceName?: string;
      updatedAt?: string;
      bootId?: string;
    }
  | {
      type: 'session_run_sync';
      runningSessionIds: string[];
      recentFinishes: SessionFinishNotice[];
      recentReads?: SessionReadNotice[];
      bootId?: string;
    }
  | {
      type: 'session_read';
      sessionId: string;
      readAt: string;
      bootId?: string;
    }
  | {
      type: 'session_meta_updated';
      sessionId: string;
      title: string;
      customTitle: string | null;
      originalTitle?: string;
      pinned: boolean;
      archived: boolean;
      metaVersion?: number;
      bootId?: string;
    }
  | {
      type: 'session_deleted';
      sessionId: string;
      bootId?: string;
    }
  | { type: 'permission_requested'; permission: PendingPermission }
  | { type: 'permission_resolved'; sessionId: string; requestId: string }
  | { type: 'elicitation_requested'; elicitation: PendingElicitation }
  | { type: 'elicitation_resolved'; sessionId: string; requestId: string }
  | { type: 'pending_sync'; permissions: PendingPermission[]; elicitations: PendingElicitation[] }
  | { type: 'quota_updated'; usage: UsageSummary }
  | {
      type: 'acp_status';
      connected: boolean;
      version: string;
      capabilities?: AcpSessionCapabilities;
      error?: string;
      bootId?: string;
    }
  | { type: 'error'; sessionId?: string; message: string };

export type SessionDeltaPatch =
  | {
      kind: 'message_append';
      message: ChatMessage;
      /** Optional anchor message ID to insert a system event message right after (defaults to tail append). */
      afterMessageId?: string;
    }
  | {
      kind: 'block_text_delta';
      messageId: string;
      blockId: string;
      blockKind: 'text' | 'thought';
      delta: string;
      startedAt?: string;
    }
  | { kind: 'tool_upsert'; messageId: string; tool: ToolCallItem }
  | { kind: 'plan_update'; messageId: string; entries: PlanEntry[] }
  | { kind: 'usage_update'; usage: ContextUsage }
  | {
      kind: 'running_state';
      isRunning: boolean;
      lastError?: string | null;
      stateVersion?: number;
      turnStartedAt?: string | null;
      activeTurnStartMessageId?: string | null;
      serverNow?: string;
    }
  | {
      kind: 'message_meta_update';
      messageId: string;
      messageMeta?: {
        acpMessageId?: string;
        timestamp?: string;
        completedAt?: string;
        durationMs?: number;
        waitMs?: number;
        timingSource?: TimingSource;
        turnStatus?: TurnFinishStatus;
      };
      blockMeta?: {
        blockId: string;
        timestamp?: string;
        elapsedMs?: number;
        waitMs?: number;
        isTurnFinal?: boolean;
        timingSource?: TimingSource;
        startedAt?: string;
        completedAt?: string;
        durationMs?: number;
      };
    }
  | {
      kind: 'compaction_update';
      messageId: string;
      blockId?: string;
      compaction: CompactionInfo;
      timestamp?: string;
    }
  | {
      kind: 'metadata_update';
      title?: string;
      metaVersion?: number;
      configOptions?: AcpConfigOption[];
      modes?: AcpModesState;
      availableCommands?: AcpSlashCommand[];
      additionalDirectories?: string[];
      additionalDirectoriesVersion?: number;
    };

export interface CliCommandResult {
  command: string;
  status: string;
  response: string;
  data?: unknown;
  error?: string;
  source?: 'local' | 'cli';
  fetchedAt?: string;
}

export interface PluginInfo {
  name: string;
  enabled: boolean;
  version?: string;
  source?: string;
  path?: string;
  skills?: string[];
  agents?: string[];
  hooks?: string[];
}

export interface PluginToggleResponse {
  ok: true;
  plugin?: PluginInfo;
  result: CliCommandResult;
}

export type McpServerStatus = 'enabled' | 'disabled' | 'unknown';

export interface McpServerInfo {
  name: string;
  type: string;
  status: McpServerStatus;
  target: string;
}

export interface McpListResponse {
  servers: McpServerInfo[];
  raw: string;
  parseFailed: boolean;
  fetchedAt: string;
}

export interface McpToggleResponse extends McpListResponse {
  ok: true;
  server?: McpServerInfo;
}

export type SelfUpdateRestartMode = 'exit' | 'spawn';

export interface UpdateCommitItem {
  hash: string;
  subject: string;
}

export interface PendingUpdateMarkerInfo {
  valid: boolean;
  protocolVersion: number;
  storageMode?: 'legacy' | 'release';
  phase: 'swapping' | 'restarting' | 'rollback_failed' | 'legacy';
  restartMode: SelfUpdateRestartMode | null;
  jobId: string | null;
  ownerPid?: number | null;
  ownerAlive?: boolean | null;
  backupDirName: string | null;
  releaseDirName?: string | null;
  backupExists: boolean;
  targetHead: string | null;
  prevHead: string | null;
  currentHeadMatchesTarget: boolean;
  canConfirmCleanup: boolean;
}

export interface WebuiUpdateCheckInfo {
  currentVersion: string;
  latestVersion: string | null;
  currentCommit: string | null;
  latestCommit: string | null;
  branch: string | null;
  upstream: string | null;
  isGitRepo: boolean;
  behindCount: number;
  aheadCount: number;
  hasUpdate: boolean;
  workingTreeClean: boolean;
  dirtyFiles: string[];
  dirtyTruncatedCount?: number;
  canFastForward: boolean;
  selfUpdateEnabled: boolean;
  restartMode: SelfUpdateRestartMode;
  commits: UpdateCommitItem[];
  releaseUrl: string;
  releaseVersion?: string | null;
  publishedAt?: string | null;
  releaseNotes?: string | null;
  pendingWarning?: string;
  pendingMarker?: PendingUpdateMarkerInfo | null;
  error?: string;
}

export interface CliUpdateCheckInfo {
  currentVersion: string;
  latestVersion: string | null;
  hasUpdate: boolean;
  publishedAt?: string | null;
  releaseNotes?: string | null;
  releaseUrl: string;
  error?: string;
}

export interface UpdateCheckResponse {
  checkedAt: string;
  fromCache?: boolean;
  cacheTtlSec?: number;
  busy: boolean;
  updateInFlight: boolean;
  webui: WebuiUpdateCheckInfo;
  cli: CliUpdateCheckInfo;
}

export type UpdateJobKind = 'cli' | 'webui';
export type UpdateJobState = 'idle' | 'running' | 'restarting' | 'succeeded' | 'failed';

export interface UpdateJobStatus {
  jobId: string | null;
  kind: UpdateJobKind | null;
  state: UpdateJobState;
  phase: string | null;
  startedAt: string | null;
  finishedAt: string | null;
  bootId?: string;
  fromVersion?: string;
  toVersion?: string;
  fromCommit?: string | null;
  toCommit?: string | null;
  updated?: boolean;
  restarting?: boolean;
  restartMode?: SelfUpdateRestartMode;
  output?: string;
  error?: string;
  warning?: string;
  rolledBack?: boolean;
}

export interface UpdateStartResponse {
  ok: true;
  job: UpdateJobStatus;
}

export class SessionStateVersionTracker {
  private bootId: string | null = null;
  private readonly versions = new Map<string, number>();
  private readonly retiredBootIds = new Set<string>();

  /**
   * Advances or initializes the active server generation from an authoritative source
   * (live WebSocket `acp_status` handshake or non-stale `GET /api/status`).
   * Previously retired generations are rejected so delayed responses from an older server
   * can never roll back a newer confirmed generation (R11-05).
   */
  syncBootId(incomingBootId?: string): boolean {
    if (!incomingBootId) return false;
    if (this.retiredBootIds.has(incomingBootId)) return false;
    const changed = Boolean(this.bootId && this.bootId !== incomingBootId);
    if (changed && this.bootId) {
      this.retiredBootIds.add(this.bootId);
      if (this.retiredBootIds.size > 50) {
        const oldest = this.retiredBootIds.values().next().value;
        if (oldest !== undefined) this.retiredBootIds.delete(oldest);
      }
      this.versions.clear();
    }
    this.bootId = incomingBootId;
    return changed;
  }

  getBootId(): string | null {
    return this.bootId;
  }

  /**
   * Read-only check indicating whether an incoming `bootId` is compatible with the currently
   * confirmed server generation (returns `false` for retired generations or mismatches).
   */
  isActiveGeneration(incomingBootId?: string): boolean {
    if (!incomingBootId) return true;
    if (this.retiredBootIds.has(incomingBootId)) return false;
    if (!this.bootId) return true;
    return incomingBootId === this.bootId;
  }

  isRetiredBootId(incomingBootId?: string): boolean {
    return Boolean(incomingBootId && this.retiredBootIds.has(incomingBootId));
  }

  getVersion(sessionId: string): number {
    return this.versions.get(sessionId) ?? -1;
  }

  private matchesActiveGeneration(incomingBootId?: string): boolean {
    if (!incomingBootId) return true;
    if (this.retiredBootIds.has(incomingBootId)) return false;
    if (!this.bootId) {
      this.bootId = incomingBootId;
      return true;
    }
    return incomingBootId === this.bootId;
  }

  shouldApplySnapshot(sessionId: string, stateVersion?: number, incomingBootId?: string): boolean {
    if (!this.matchesActiveGeneration(incomingBootId)) return false;
    if (typeof stateVersion !== 'number') return true;
    const prev = this.versions.get(sessionId) ?? -1;
    if (stateVersion < prev) return false;
    this.versions.set(sessionId, stateVersion);
    return true;
  }

  shouldApplyDelta(sessionId: string, stateVersion?: number, incomingBootId?: string): boolean {
    if (!this.matchesActiveGeneration(incomingBootId)) return false;
    if (typeof stateVersion !== 'number') return true;
    const prev = this.versions.get(sessionId) ?? -1;
    if (stateVersion < prev) return false;
    this.versions.set(sessionId, stateVersion);
    return true;
  }

  shouldApplyPromptAck(sessionId: string, stateVersion?: number, incomingBootId?: string): boolean {
    if (!this.matchesActiveGeneration(incomingBootId)) return false;
    if (typeof stateVersion !== 'number' || stateVersion < 0) return true;
    const prev = this.versions.get(sessionId) ?? -1;
    if (stateVersion <= prev) return false;
    this.versions.set(sessionId, stateVersion);
    return true;
  }

  reset(): void {
    this.bootId = null;
    this.versions.clear();
    this.retiredBootIds.clear();
  }
}

export const WEBUI_BRIDGED_COMMANDS: AcpSlashCommand[] = [
  { name: 'new', description: '开始新的草稿会话', source: 'webui', aliases: ['clear'] },
  { name: 'resume', description: '切换或恢复历史会话', source: 'webui' },
  { name: 'fork', description: '从当前会话分叉出新会话（共享同一工作目录）', source: 'webui' },
  { name: 'btw', description: '在右侧面板开启当前会话的临时侧聊', source: 'webui' },
  { name: 'add-dir', description: '管理当前会话的附加工作区目录', source: 'webui' },
  { name: 'files', description: '打开右侧项目文件树面板', source: 'webui' },
  { name: 'diff', description: '打开右侧 Git 变更与 Diff 面板', source: 'webui' },
  { name: 'outline', description: '打开右侧当前会话提问目录', source: 'webui' },
  { name: 'search', description: '打开右侧跨分页会话搜索', source: 'webui' },
  { name: 'context', description: '查看当前会话上下文用量详情', source: 'webui' },
  { name: 'theme', description: '打开外观与主题工作台', source: 'webui' },
  { name: 'copy', description: '复制本会话最后一条助手回复', source: 'webui' },
  { name: 'model', description: '查看或切换当前会话模型', source: 'webui' },
  { name: 'effort', description: '查看或切换当前会话思考强度', source: 'webui' },
  { name: 'usage', description: '查看 5H / 7D 模型额度与 Credits', source: 'webui', aliases: ['quota'] },
  { name: 'credits', description: '查看 AI Credits 余额', source: 'webui' },
  { name: 'config', description: '查看当前 settings.json 配置（已脱敏）', source: 'webui', aliases: ['settings'] },
  { name: 'mcp', description: '管理 MCP 服务器列表与启停状态', source: 'webui' },
  { name: 'permissions', description: '查看当前 allow / deny / ask 权限规则', source: 'webui' },
  { name: 'skills', description: '列出所有可用 Skills', source: 'webui' },
  { name: 'agents', description: '列出自定义 Agents', source: 'webui' },
  { name: 'plugin', description: '查看已安装插件', source: 'webui' },
  { name: 'hooks', description: '查看已配置 Hooks', source: 'webui' },
  { name: 'changelog', description: '查看 CLI 更新日志', source: 'webui' },
  { name: 'update', description: '检查并更新 AGY WebUI 与 AGY CLI', source: 'webui', aliases: ['updates'] },
  { name: 'help', description: '查看 CLI 命令帮助', source: 'webui' },
];

export type PromptSnippetActionMode = 'insert' | 'send';

export interface PromptSnippet {
  id: string;
  title: string;
  content: string;
  mode: PromptSnippetActionMode;
}

export interface PromptSnippetsResponse {
  snippets: PromptSnippet[];
  updatedAt: string | null;
  isDefault: boolean;
}

export const PROMPT_SNIPPETS_SCHEMA_VERSION = 1;
export const MAX_PROMPT_SNIPPETS = 50;
export const MAX_PROMPT_SNIPPET_TITLE_CHARS = 40;
export const MAX_PROMPT_SNIPPET_CONTENT_CHARS = 2000;
export const MAX_PROMPT_SNIPPETS_IMPORT_BYTES = 64 * 1024;
/** Generous raw-text parsing cap (2x compact payload limit) so pretty-printed 64 KiB exports always re-import cleanly. */
export const MAX_PROMPT_SNIPPETS_IMPORT_RAW_BYTES = MAX_PROMPT_SNIPPETS_IMPORT_BYTES * 2;

export const DEFAULT_PROMPT_SNIPPETS: readonly PromptSnippet[] = [
  {
    id: 'builtin_plan_only',
    title: '先给方案不改代码',
    content: '请先调研相关代码并给出简洁开发方案，先不要修改代码。',
    mode: 'insert',
  },
  {
    id: 'builtin_review_fix',
    title: '按规则审查修复',
    content: '请严格按 AGENTS.md 核实以下审查报告中的每一项问题，真问题按根因修复并补最小必要回归测试：',
    mode: 'insert',
  },
  {
    id: 'builtin_continue',
    title: '继续推进',
    content: '继续',
    mode: 'send',
  },
  {
    id: 'builtin_commit_msg',
    title: '整理提交信息',
    content: '请整理目前工作区的所有变更，输出一版精炼的提交信息（先不要提交）。',
    mode: 'send',
  },
  {
    id: 'builtin_min_verify',
    title: '最小验证检查',
    content: '请运行最小必要验证（lint、类型检查、相关单测与构建），并汇报实际通过与未运行的检查范围。',
    mode: 'send',
  },
];

export * from './appearance.js';
