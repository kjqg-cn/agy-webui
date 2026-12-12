import {
  DEFAULT_PROMPT_SNIPPETS,
  MAX_PROMPT_SNIPPETS,
  MAX_PROMPT_SNIPPET_CONTENT_CHARS,
  MAX_PROMPT_SNIPPET_TITLE_CHARS,
  MAX_PROMPT_SNIPPETS_IMPORT_BYTES,
  MAX_PROMPT_SNIPPETS_IMPORT_RAW_BYTES,
  PROMPT_SNIPPETS_SCHEMA_VERSION,
  type AcpSlashCommand,
  type PromptSnippet,
  type PromptSnippetActionMode,
  type PromptSnippetsResponse,
} from '@shared/protocol';

export const PROMPT_SNIPPETS_STORAGE_KEY = 'agy_webui_prompt_snippets_v1';

const SNIPPET_ID_RE = /^[a-zA-Z0-9_-]{1,64}$/;

const QUICK_SLASH_PRIORITY: readonly string[] = [
  'compact',
  'plan',
  'usage',
  'config',
  'mcp',
  'permissions',
  'resume',
  'update',
  'help',
  'skills',
  'agents',
  'plugin',
  'hooks',
];

export interface PromptSnippetsImportResult {
  ok: true;
  snippets: PromptSnippet[];
  skippedCount: number;
  truncatedCount: number;
}

export interface PromptSnippetsImportFailure {
  ok: false;
  error: string;
}

export function cloneDefaultPromptSnippets(): PromptSnippet[] {
  return DEFAULT_PROMPT_SNIPPETS.map((s) => ({ ...s }));
}

export function createSnippetId(usedIds?: ReadonlySet<string>): string {
  for (let i = 0; i < 8; i += 1) {
    const candidate =
      typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
        ? `snip_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`
        : `snip_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
    if (!usedIds || !usedIds.has(candidate)) {
      return candidate;
    }
  }
  return `snip_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
}

function sanitizeSnippetItem(
  raw: unknown,
  usedIds: Set<string>,
  allowDefaultMode: boolean
): PromptSnippet | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  if (typeof obj.title !== 'string' || obj.title.includes('\0')) return null;
  if (typeof obj.content !== 'string' || obj.content.includes('\0')) return null;

  const title = obj.title.replace(/[\r\n\t]+/g, ' ').trim();
  const content = obj.content.replace(/\r\n/g, '\n');
  if (!title || title.length > MAX_PROMPT_SNIPPET_TITLE_CHARS) return null;
  if (!content.trim() || content.length > MAX_PROMPT_SNIPPET_CONTENT_CHARS) return null;

  let mode: PromptSnippetActionMode | null = null;
  if (obj.mode === 'insert' || obj.mode === 'send') {
    mode = obj.mode;
  } else if (allowDefaultMode && obj.mode === undefined) {
    mode = 'insert';
  }
  if (!mode) return null;

  const rawId = typeof obj.id === 'string' ? obj.id.trim() : '';
  const id =
    rawId && SNIPPET_ID_RE.test(rawId) && !usedIds.has(rawId)
      ? rawId
      : createSnippetId(usedIds);
  usedIds.add(id);

  return { id, title, content, mode };
}

export interface CachedPromptSnippetsState {
  snippets: PromptSnippet[];
  pendingSync: boolean;
}

export type SnippetsWriteKind = 'save' | 'migrate';

export interface SnippetsRefreshToken {
  readReqId: number;
  writeEpoch: number;
}

export interface SnippetsSaveToken {
  writeEpoch: number;
  kind: SnippetsWriteKind;
}

/**
 * Coordinates prompt-snippet GET refreshes, auto-migration PUTs, and user PUT saves:
 * - Enforces a strict single-writer lock so migration and user PUTs can never overlap or reorder on the server (R42-02).
 * - Prevents visibilitychange GETs from overlapping or invalidating an in-flight PUT receipt (R41-02).
 */
export class SnippetsSyncCoordinator {
  private writeEpoch = 0;
  private activeWrite: SnippetsSaveToken | null = null;
  private readReqId = 0;

  isWriteInFlight(): boolean {
    return this.activeWrite !== null;
  }

  getActiveWriteKind(): SnippetsWriteKind | null {
    return this.activeWrite?.kind ?? null;
  }

  beginRefresh(): SnippetsRefreshToken | null {
    if (this.activeWrite !== null) return null;
    this.readReqId += 1;
    return { readReqId: this.readReqId, writeEpoch: this.writeEpoch };
  }

  canCommitRefresh(token: SnippetsRefreshToken): boolean {
    return (
      this.activeWrite === null &&
      this.writeEpoch === token.writeEpoch &&
      this.readReqId === token.readReqId
    );
  }

  beginSave(kind: SnippetsWriteKind = 'save'): SnippetsSaveToken | null {
    if (this.activeWrite !== null) return null;
    this.writeEpoch += 1;
    const token: SnippetsSaveToken = { writeEpoch: this.writeEpoch, kind };
    this.activeWrite = token;
    return token;
  }

  canCommitSave(token: SnippetsSaveToken): boolean {
    return this.activeWrite !== null && this.activeWrite.writeEpoch === token.writeEpoch;
  }

  finishSave(token?: SnippetsSaveToken): void {
    if (!this.activeWrite) return;
    if (!token || this.activeWrite.writeEpoch === token.writeEpoch) {
      this.activeWrite = null;
    }
  }
}

export type SnippetsReconcilePlan =
  | { action: 'use_server'; snippets: PromptSnippet[] }
  | { action: 'push_local'; snippets: PromptSnippet[] }
  | {
      action: 'conflict';
      reason: 'count_limit' | 'size_limit';
      localSnippets: PromptSnippet[];
      serverSnippets: PromptSnippet[];
      overflowCount: number;
    };

export function formatSnippetsReconcileConflict(
  plan: Extract<SnippetsReconcilePlan, { action: 'conflict' }>
): string {
  if (plan.reason === 'count_limit') {
    return `服务端已有 ${plan.serverSnippets.length} 条短语，自动合并本地待同步短语超出 ${MAX_PROMPT_SNIPPETS} 条上限（多出 ${plan.overflowCount} 条）；已保留本地数据，请先导出备份或清理后再同步。`;
  }
  return `自动合并本地待同步短语超出 ${Math.round(MAX_PROMPT_SNIPPETS_IMPORT_BYTES / 1024)} KB 上限；已保留本地数据，请先导出备份或清理后再同步。`;
}

/**
 * Reconciles a freshly fetched server snippet list with any pending local fallback edits saved while
 * running against an older backend before restart (R41-01, R42-01).
 * Never truncates or silently drops pending local items on count or byte-size overflow.
 */
export function resolveSnippetsServerReconcile(
  serverRes: Pick<PromptSnippetsResponse, 'snippets' | 'isDefault'>,
  localState: CachedPromptSnippetsState
): SnippetsReconcilePlan {
  if (!localState.pendingSync) {
    return { action: 'use_server', snippets: serverRes.snippets.map((s) => ({ ...s })) };
  }
  if (serverRes.isDefault) {
    const localCopy = localState.snippets.map((s) => ({ ...s }));
    if (measureCanonicalSnippetsBytes(localCopy) > MAX_PROMPT_SNIPPETS_IMPORT_BYTES) {
      return {
        action: 'conflict',
        reason: 'size_limit',
        localSnippets: localCopy,
        serverSnippets: serverRes.snippets.map((s) => ({ ...s })),
        overflowCount: 0,
      };
    }
    return { action: 'push_local', snippets: localCopy };
  }
  const merged = mergeImportedSnippets(serverRes.snippets, localState.snippets, 'merge');
  // Check truncation BEFORE addedCount === 0 so 50+1 and 49+2 never silently discard pending local items (R42-01)
  if (merged.truncatedCount > 0) {
    return {
      action: 'conflict',
      reason: 'count_limit',
      localSnippets: localState.snippets.map((s) => ({ ...s })),
      serverSnippets: serverRes.snippets.map((s) => ({ ...s })),
      overflowCount: merged.truncatedCount,
    };
  }
  if (merged.addedCount === 0) {
    return { action: 'use_server', snippets: serverRes.snippets.map((s) => ({ ...s })) };
  }
  if (measureCanonicalSnippetsBytes(merged.snippets) > MAX_PROMPT_SNIPPETS_IMPORT_BYTES) {
    return {
      action: 'conflict',
      reason: 'size_limit',
      localSnippets: localState.snippets.map((s) => ({ ...s })),
      serverSnippets: serverRes.snippets.map((s) => ({ ...s })),
      overflowCount: 0,
    };
  }
  return { action: 'push_local', snippets: merged.snippets };
}

export interface SnippetsSyncHost {
  coordinator: SnippetsSyncCoordinator;
  getSnippets: () => Promise<PromptSnippetsResponse>;
  saveSnippets: (snippets: PromptSnippet[]) => Promise<PromptSnippetsResponse>;
  readLocalState: () => CachedPromptSnippetsState;
  getCurrentState: () => CachedPromptSnippetsState;
  commitSynced: (snippets: PromptSnippet[]) => void;
  commitLocalFallback: (snippets: PromptSnippet[]) => void;
  commitConflict: (localSnippets: PromptSnippet[], errorMessage: string) => void;
  markUnsynced: (preservePending?: boolean) => void;
  setSyncing: (syncing: boolean) => void;
  onUnauthorized: () => void;
  getErrorStatus: (err: unknown) => number | null;
}

export async function executeSnippetsRefresh(host: SnippetsSyncHost): Promise<void> {
  const { coordinator } = host;
  const storedBefore = host.readLocalState();
  const currentBefore = host.getCurrentState();
  const pendingBefore = currentBefore.pendingSync || storedBefore.pendingSync;

  let migrateToken: SnippetsSaveToken | null = null;
  let readToken: SnippetsRefreshToken | null = null;
  if (pendingBefore) {
    migrateToken = coordinator.beginSave('migrate');
    if (!migrateToken) return;
    host.setSyncing(true);
  } else {
    readToken = coordinator.beginRefresh();
    if (!readToken) return;
  }

  const canCommitCurrent = () =>
    migrateToken
      ? coordinator.canCommitSave(migrateToken)
      : Boolean(readToken && coordinator.canCommitRefresh(readToken));

  try {
    const res = await host.getSnippets();
    if (!canCommitCurrent()) return;

    const stored = host.readLocalState();
    const current = host.getCurrentState();
    const hasPendingLocal = current.pendingSync || stored.pendingSync;
    const localSnippets = stored.pendingSync ? stored.snippets : current.snippets;
    const plan = resolveSnippetsServerReconcile(res, {
      snippets: localSnippets,
      pendingSync: hasPendingLocal,
    });

    if (plan.action === 'conflict') {
      host.commitConflict(plan.localSnippets, formatSnippetsReconcileConflict(plan));
      return;
    }

    if (plan.action === 'push_local') {
      if (!migrateToken) {
        migrateToken = coordinator.beginSave('migrate');
        if (!migrateToken) return;
        host.setSyncing(true);
      }
      const pushed = await host.saveSnippets(plan.snippets);
      if (!coordinator.canCommitSave(migrateToken)) return;
      host.commitSynced(pushed.snippets);
      return;
    }

    host.commitSynced(plan.snippets);
  } catch (err) {
    if (!canCommitCurrent()) return;
    const status = host.getErrorStatus(err);
    if (status === 401) {
      host.onUnauthorized();
      return;
    }
    if (migrateToken) {
      host.markUnsynced(true);
    } else if (status === 404) {
      host.markUnsynced(false);
    }
  } finally {
    if (migrateToken) {
      coordinator.finishSave(migrateToken);
      host.setSyncing(coordinator.isWriteInFlight());
    }
  }
}

export interface SavePromptSnippetsOptions {
  /**
   * Explicitly overwrite the server list instead of reconciling with unseen server snippets
   * when local pendingSync/conflict edits exist (used for replace-import and reset-to-defaults).
   */
  overwriteServer?: boolean;
}

export interface SavePromptSnippetsResult {
  ok: boolean;
  localOnly?: boolean;
  mergedWithServer?: boolean;
  conflict?: string;
  error?: string;
}

export async function executeSnippetsSave(
  host: SnippetsSyncHost,
  nextSnippets: PromptSnippet[],
  options: SavePromptSnippetsOptions = {}
): Promise<SavePromptSnippetsResult> {
  const { coordinator } = host;
  const activeKind = coordinator.getActiveWriteKind();
  const saveToken = coordinator.beginSave('save');
  if (!saveToken) {
    return {
      ok: false,
      error:
        activeKind === 'migrate'
          ? '正在同步服务端短语，请等待同步完成后再保存'
          : '短语正在保存中，请稍后再试',
    };
  }
  host.setSyncing(true);
  try {
    const stored = host.readLocalState();
    const current = host.getCurrentState();
    const hasPendingLocal = current.pendingSync || stored.pendingSync;

    // When local pendingSync/conflict edits exist, incremental edits (add/edit/delete/reorder/merge)
    // must reconcile against live server state before pushing so unseen server snippets are never wiped (R43-01).
    if (hasPendingLocal && !options.overwriteServer) {
      const serverRes = await host.getSnippets();
      if (!coordinator.canCommitSave(saveToken)) {
        return { ok: true };
      }
      const plan = resolveSnippetsServerReconcile(serverRes, {
        snippets: nextSnippets,
        pendingSync: true,
      });
      if (plan.action === 'conflict') {
        const msg = formatSnippetsReconcileConflict(plan);
        host.commitConflict(plan.localSnippets, msg);
        return { ok: true, localOnly: true, conflict: msg };
      }
      if (plan.action === 'use_server') {
        host.commitSynced(plan.snippets);
        return { ok: true, mergedWithServer: true };
      }
      const pushed = await host.saveSnippets(plan.snippets);
      if (!coordinator.canCommitSave(saveToken)) {
        return { ok: true };
      }
      host.commitSynced(pushed.snippets);
      return { ok: true, mergedWithServer: !serverRes.isDefault };
    }

    const res = await host.saveSnippets(nextSnippets);
    if (!coordinator.canCommitSave(saveToken)) {
      return { ok: true };
    }
    host.commitSynced(res.snippets);
    return { ok: true };
  } catch (err) {
    if (!coordinator.canCommitSave(saveToken)) {
      return { ok: false, error: '已有更新的保存操作' };
    }
    const status = host.getErrorStatus(err);
    if (status === 401) {
      host.onUnauthorized();
      return { ok: false, error: '登录会话已过期，请重新登录' };
    }
    if (status === 404) {
      host.commitLocalFallback(nextSnippets);
      return { ok: true, localOnly: true };
    }
    const msg = err instanceof Error ? err.message : '保存快捷短语失败，请稍后重试';
    return { ok: false, error: msg };
  } finally {
    coordinator.finishSave(saveToken);
    host.setSyncing(coordinator.isWriteInFlight());
  }
}

export function parseCachedPromptSnippetsState(
  raw: string | null | undefined
): CachedPromptSnippetsState | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as unknown;
    const isEnvelope = Boolean(
      parsed && !Array.isArray(parsed) && typeof parsed === 'object' && Array.isArray((parsed as { snippets?: unknown }).snippets)
    );
    const list = Array.isArray(parsed)
      ? parsed
      : isEnvelope
        ? ((parsed as { snippets: unknown[] }).snippets)
        : null;
    if (!list) return null;
    const usedIds = new Set<string>();
    const out: PromptSnippet[] = [];
    for (const item of list) {
      if (out.length >= MAX_PROMPT_SNIPPETS) break;
      const clean = sanitizeSnippetItem(item, usedIds, false);
      if (clean) out.push(clean);
    }
    const pendingSync = isEnvelope && (parsed as { pendingSync?: unknown }).pendingSync === true;
    return { snippets: out, pendingSync };
  } catch {
    return null;
  }
}

export function parseCachedPromptSnippets(raw: string | null | undefined): PromptSnippet[] | null {
  return parseCachedPromptSnippetsState(raw)?.snippets ?? null;
}

export function readCachedPromptSnippetsState(
  storage: Pick<Storage, 'getItem'> | null | undefined = typeof localStorage !== 'undefined' ? localStorage : null
): CachedPromptSnippetsState {
  if (!storage) return { snippets: cloneDefaultPromptSnippets(), pendingSync: false };
  try {
    const parsed = parseCachedPromptSnippetsState(storage.getItem(PROMPT_SNIPPETS_STORAGE_KEY));
    return parsed ?? { snippets: cloneDefaultPromptSnippets(), pendingSync: false };
  } catch {
    return { snippets: cloneDefaultPromptSnippets(), pendingSync: false };
  }
}

export function readCachedPromptSnippets(
  storage: Pick<Storage, 'getItem'> | null | undefined = typeof localStorage !== 'undefined' ? localStorage : null
): PromptSnippet[] {
  return readCachedPromptSnippetsState(storage).snippets;
}

export function writeCachedPromptSnippets(
  snippets: readonly PromptSnippet[],
  storage: Pick<Storage, 'setItem'> | null | undefined = typeof localStorage !== 'undefined' ? localStorage : null,
  options: { pendingSync?: boolean } = {}
): void {
  if (!storage) return;
  try {
    storage.setItem(
      PROMPT_SNIPPETS_STORAGE_KEY,
      JSON.stringify({
        schemaVersion: PROMPT_SNIPPETS_SCHEMA_VERSION,
        ...(options.pendingSync ? { pendingSync: true } : {}),
        snippets,
      })
    );
  } catch {
    // Ignore storage quota or private-browsing failures
  }
}

export function measureCanonicalSnippetsBytes(snippets: readonly PromptSnippet[]): number {
  return new TextEncoder().encode(JSON.stringify(snippets)).length;
}

export function serializeSnippetsExport(snippets: readonly PromptSnippet[]): string {
  return JSON.stringify(
    {
      schemaVersion: PROMPT_SNIPPETS_SCHEMA_VERSION,
      exportedAt: new Date().toISOString(),
      snippets: snippets.map((s) => ({
        id: s.id,
        title: s.title,
        content: s.content,
        mode: s.mode,
      })),
    },
    null,
    2
  );
}

export function parseSnippetsImportJson(
  rawJson: string
): PromptSnippetsImportResult | PromptSnippetsImportFailure {
  const trimmed = rawJson.trim();
  if (!trimmed) {
    return { ok: false, error: '请先粘贴或选择要导入的 JSON 内容' };
  }
  const rawByteLength = new TextEncoder().encode(trimmed).length;
  if (rawByteLength > MAX_PROMPT_SNIPPETS_IMPORT_RAW_BYTES) {
    return {
      ok: false,
      error: `导入文件超过 ${Math.round(MAX_PROMPT_SNIPPETS_IMPORT_RAW_BYTES / 1024)} KB 解析上限`,
    };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return { ok: false, error: 'JSON 格式解析失败，请检查括号与引号是否完整' };
  }

  const rawList = Array.isArray(parsed)
    ? parsed
    : parsed && typeof parsed === 'object' && Array.isArray((parsed as { snippets?: unknown }).snippets)
      ? ((parsed as { snippets: unknown[] }).snippets)
      : null;

  if (!rawList) {
    return { ok: false, error: 'JSON 根节点须为数组或包含 snippets 数组字段' };
  }
  if (rawList.length === 0) {
    return {
      ok: true,
      snippets: [],
      skippedCount: 0,
      truncatedCount: 0,
    };
  }

  const usedIds = new Set<string>();
  const valid: PromptSnippet[] = [];
  let skippedCount = 0;
  let truncatedCount = 0;

  for (const item of rawList) {
    const clean = sanitizeSnippetItem(item, usedIds, true);
    if (!clean) {
      skippedCount += 1;
      continue;
    }
    if (valid.length >= MAX_PROMPT_SNIPPETS) {
      truncatedCount += 1;
      continue;
    }
    valid.push(clean);
  }

  if (valid.length === 0) {
    return {
      ok: false,
      error: `未解析出有效短语（标题须 1–${MAX_PROMPT_SNIPPET_TITLE_CHARS} 字，内容须 1–${MAX_PROMPT_SNIPPET_CONTENT_CHARS} 字，mode 为 insert 或 send）`,
    };
  }

  // Enforce the exact same canonical compact-JSON 64 KiB cap as the server (R41-04)
  if (measureCanonicalSnippetsBytes(valid) > MAX_PROMPT_SNIPPETS_IMPORT_BYTES) {
    return {
      ok: false,
      error: `导入短语总大小超过 ${Math.round(MAX_PROMPT_SNIPPETS_IMPORT_BYTES / 1024)} KB 限制`,
    };
  }

  return {
    ok: true,
    snippets: valid,
    skippedCount,
    truncatedCount,
  };
}

export function mergeImportedSnippets(
  existing: readonly PromptSnippet[],
  imported: readonly PromptSnippet[],
  strategy: 'merge' | 'replace'
): {
  snippets: PromptSnippet[];
  addedCount: number;
  skippedDuplicates: number;
  truncatedCount: number;
} {
  if (strategy === 'replace') {
    const usedIds = new Set<string>();
    const next: PromptSnippet[] = [];
    for (const item of imported.slice(0, MAX_PROMPT_SNIPPETS)) {
      const id =
        SNIPPET_ID_RE.test(item.id) && !usedIds.has(item.id) ? item.id : createSnippetId(usedIds);
      usedIds.add(id);
      next.push({ ...item, id });
    }
    return {
      snippets: next,
      addedCount: next.length,
      skippedDuplicates: 0,
      truncatedCount: Math.max(0, imported.length - MAX_PROMPT_SNIPPETS),
    };
  }

  const usedIds = new Set(existing.map((s) => s.id));
  const existingKeys = new Set(existing.map((s) => `${s.mode}\0${s.title}\0${s.content}`));
  const merged = existing.map((s) => ({ ...s }));
  let addedCount = 0;
  let skippedDuplicates = 0;
  let truncatedCount = 0;

  for (const item of imported) {
    const dedupKey = `${item.mode}\0${item.title}\0${item.content}`;
    if (existingKeys.has(dedupKey)) {
      skippedDuplicates += 1;
      continue;
    }
    if (merged.length >= MAX_PROMPT_SNIPPETS) {
      truncatedCount += 1;
      continue;
    }
    const id =
      SNIPPET_ID_RE.test(item.id) && !usedIds.has(item.id) ? item.id : createSnippetId(usedIds);
    usedIds.add(id);
    existingKeys.add(dedupKey);
    merged.push({ ...item, id });
    addedCount += 1;
  }

  return {
    snippets: merged,
    addedCount,
    skippedDuplicates,
    truncatedCount,
  };
}

/**
 * Inserts snippet text at the current cursor/selection position in the composer textarea.
 */
export function insertSnippetAtCursor(
  currentText: string,
  selectionStart: number,
  selectionEnd: number,
  snippetContent: string
): { nextText: string; caretPos: number } {
  const start = Math.max(0, Math.min(selectionStart, currentText.length));
  const end = Math.max(start, Math.min(selectionEnd, currentText.length));
  const nextText = `${currentText.slice(0, start)}${snippetContent}${currentText.slice(end)}`;
  return {
    nextText,
    caretPos: start + snippetContent.length,
  };
}

/**
 * Resolves whether clicking a snippet should immediately send or safely downgrade to cursor insertion
 * (never overwrites or drops an in-progress draft or pending attachments).
 */
export function resolveSnippetClickBehavior(
  snippet: Pick<PromptSnippet, 'mode'>,
  currentText: string,
  pendingAttachmentCount: number,
  forceInsert = false
): PromptSnippetActionMode {
  if (forceInsert || snippet.mode !== 'send') {
    return 'insert';
  }
  if (currentText.trim().length > 0 || pendingAttachmentCount > 0) {
    return 'insert';
  }
  return 'send';
}

/**
 * Picks high-frequency slash commands that are actually present in the current session's `availableCommands`.
 */
export function selectQuickSlashCommands(
  availableCommands: readonly AcpSlashCommand[],
  limit = 9
): AcpSlashCommand[] {
  if (!availableCommands || availableCommands.length === 0 || limit <= 0) return [];
  const byLowerName = new Map<string, AcpSlashCommand>();
  for (const cmd of availableCommands) {
    const key = cmd.name.trim().toLowerCase();
    if (key && !byLowerName.has(key)) {
      byLowerName.set(key, cmd);
    }
  }
  const picked: AcpSlashCommand[] = [];
  const seen = new Set<string>();
  for (const name of QUICK_SLASH_PRIORITY) {
    if (picked.length >= limit) break;
    const match = byLowerName.get(name);
    if (match && !seen.has(name)) {
      seen.add(name);
      picked.push(match);
    }
  }
  return picked;
}
