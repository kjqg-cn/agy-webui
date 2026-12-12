import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  DEFAULT_PROMPT_SNIPPETS,
  MAX_PROMPT_SNIPPETS,
  MAX_PROMPT_SNIPPET_CONTENT_CHARS,
  MAX_PROMPT_SNIPPET_TITLE_CHARS,
  MAX_PROMPT_SNIPPETS_IMPORT_BYTES,
  MAX_PROMPT_SNIPPETS_IMPORT_RAW_BYTES,
  PROMPT_SNIPPETS_SCHEMA_VERSION,
  type PromptSnippet,
  type PromptSnippetsResponse,
} from '../shared/protocol.js';

export const SNIPPETS_FILE_NAME = '.agy-webui.snippets.json';

const SNIPPET_ID_RE = /^[a-zA-Z0-9_-]{1,64}$/;

interface SnippetsFilePayload {
  schemaVersion: number;
  updatedAt: string;
  snippets: PromptSnippet[];
}

export class SnippetStoreError extends Error {
  readonly statusCode: number;

  constructor(message: string, statusCode = 400) {
    super(message);
    this.name = 'SnippetStoreError';
    this.statusCode = statusCode;
  }
}

function cloneSnippets(list: readonly PromptSnippet[]): PromptSnippet[] {
  return list.map((s) => ({ ...s }));
}

function generateSnippetId(usedIds: ReadonlySet<string>): string {
  for (let i = 0; i < 8; i += 1) {
    const candidate = `snip_${crypto.randomBytes(6).toString('hex')}`;
    if (!usedIds.has(candidate)) return candidate;
  }
  return `snip_${Date.now().toString(36)}_${crypto.randomBytes(4).toString('hex')}`;
}

function normalizeTitle(raw: unknown): string | null {
  if (typeof raw !== 'string' || raw.includes('\0')) return null;
  const cleaned = raw.replace(/[\r\n\t]+/g, ' ').trim();
  if (!cleaned || cleaned.length > MAX_PROMPT_SNIPPET_TITLE_CHARS) return null;
  return cleaned;
}

function normalizeContent(raw: unknown): string | null {
  if (typeof raw !== 'string' || raw.includes('\0')) return null;
  const normalizedNewlines = raw.replace(/\r\n/g, '\n');
  if (!normalizedNewlines.trim() || normalizedNewlines.length > MAX_PROMPT_SNIPPET_CONTENT_CHARS) {
    return null;
  }
  return normalizedNewlines;
}

/**
 * Strictly validates and normalizes a client-supplied snippet list before persisting.
 */
export function validatePromptSnippetsInput(rawSnippets: unknown): PromptSnippet[] {
  if (!Array.isArray(rawSnippets)) {
    throw new SnippetStoreError('短语列表格式无效（需要数组）', 400);
  }
  if (rawSnippets.length > MAX_PROMPT_SNIPPETS) {
    throw new SnippetStoreError(`快捷短语最多保存 ${MAX_PROMPT_SNIPPETS} 条`, 400);
  }

  const usedIds = new Set<string>();
  const normalized: PromptSnippet[] = [];

  for (let i = 0; i < rawSnippets.length; i += 1) {
    const item = rawSnippets[i];
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      throw new SnippetStoreError(`第 ${i + 1} 条短语格式无效`, 400);
    }
    const obj = item as Record<string, unknown>;
    const title = normalizeTitle(obj.title);
    if (!title) {
      throw new SnippetStoreError(
        `第 ${i + 1} 条短语标题不能为空且不可超过 ${MAX_PROMPT_SNIPPET_TITLE_CHARS} 字`,
        400
      );
    }
    const content = normalizeContent(obj.content);
    if (!content) {
      throw new SnippetStoreError(
        `第 ${i + 1} 条短语内容不能为空且不可超过 ${MAX_PROMPT_SNIPPET_CONTENT_CHARS} 字`,
        400
      );
    }
    if (obj.mode !== 'insert' && obj.mode !== 'send') {
      throw new SnippetStoreError(`第 ${i + 1} 条短语触发模式无效（仅支持 insert / send）`, 400);
    }

    const rawId = typeof obj.id === 'string' ? obj.id.trim() : '';
    const id =
      rawId && SNIPPET_ID_RE.test(rawId) && !usedIds.has(rawId)
        ? rawId
        : generateSnippetId(usedIds);
    usedIds.add(id);

    normalized.push({
      id,
      title,
      content,
      mode: obj.mode,
    });
  }

  const serializedBytes = Buffer.byteLength(JSON.stringify(normalized), 'utf8');
  if (serializedBytes > MAX_PROMPT_SNIPPETS_IMPORT_BYTES) {
    throw new SnippetStoreError(
      `快捷短语总大小超过 ${Math.round(MAX_PROMPT_SNIPPETS_IMPORT_BYTES / 1024)} KB 限制`,
      413
    );
  }

  return normalized;
}

export class SnippetStore {
  private readonly filePath: string | null;
  private customSnippets: PromptSnippet[] | null = null;
  private updatedAt: string | null = null;

  constructor(options: { filePath?: string | null } = {}) {
    this.filePath = options.filePath ?? null;
    if (this.filePath) {
      this.loadFromDisk();
    }
  }

  private loadFromDisk(): void {
    if (!this.filePath) return;
    try {
      if (!fs.existsSync(this.filePath)) return;
      const raw = fs.readFileSync(this.filePath, 'utf8');
      if (Buffer.byteLength(raw, 'utf8') > MAX_PROMPT_SNIPPETS_IMPORT_RAW_BYTES) {
        console.warn(`[snippets] Ignoring oversized snippets file (${this.filePath}); using defaults.`);
        return;
      }
      const parsed = JSON.parse(raw) as { snippets?: unknown; updatedAt?: unknown } | null;
      if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.snippets)) {
        console.warn(`[snippets] Ignoring invalid snippets file format (${this.filePath}); using defaults.`);
        return;
      }
      const usedIds = new Set<string>();
      const valid: PromptSnippet[] = [];
      for (const item of parsed.snippets as unknown[]) {
        if (valid.length >= MAX_PROMPT_SNIPPETS) break;
        if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
        const obj = item as Record<string, unknown>;
        const title = normalizeTitle(obj.title);
        const content = normalizeContent(obj.content);
        const mode = obj.mode === 'send' ? 'send' : obj.mode === 'insert' ? 'insert' : null;
        if (!title || !content || !mode) continue;
        const rawId = typeof obj.id === 'string' ? obj.id.trim() : '';
        const id =
          rawId && SNIPPET_ID_RE.test(rawId) && !usedIds.has(rawId)
            ? rawId
            : generateSnippetId(usedIds);
        usedIds.add(id);
        valid.push({ id, title, content, mode });
      }
      this.customSnippets = valid;
      this.updatedAt =
        typeof parsed.updatedAt === 'string' && Number.isFinite(Date.parse(parsed.updatedAt))
          ? parsed.updatedAt
          : null;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.warn(`[snippets] Failed to read snippets (${this.filePath}): ${msg}; using defaults.`);
    }
  }

  private persistToDisk(snippets: PromptSnippet[], updatedAt: string): void {
    if (!this.filePath) return;
    const dir = path.dirname(this.filePath);
    const tmpPath = `${this.filePath}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
    const payload: SnippetsFilePayload = {
      schemaVersion: PROMPT_SNIPPETS_SCHEMA_VERSION,
      updatedAt,
      snippets,
    };
    try {
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(tmpPath, `${JSON.stringify(payload, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
      try {
        fs.chmodSync(tmpPath, 0o600);
      } catch {
        // Windows ignores POSIX chmod
      }
      fs.renameSync(tmpPath, this.filePath);
    } catch (err) {
      try {
        if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
      } catch {
        // ignore cleanup failure
      }
      const msg = err instanceof Error ? err.message : String(err);
      throw new SnippetStoreError(`保存快捷短语失败：${msg}`, 500);
    }
  }

  getSnippets(): PromptSnippetsResponse {
    if (this.customSnippets === null) {
      return {
        snippets: cloneSnippets(DEFAULT_PROMPT_SNIPPETS),
        updatedAt: null,
        isDefault: true,
      };
    }
    return {
      snippets: cloneSnippets(this.customSnippets),
      updatedAt: this.updatedAt,
      isDefault: false,
    };
  }

  saveSnippets(rawSnippets: unknown): PromptSnippetsResponse {
    const normalized = validatePromptSnippetsInput(rawSnippets);
    const updatedAt = new Date().toISOString();
    this.persistToDisk(normalized, updatedAt);
    this.customSnippets = normalized;
    this.updatedAt = updatedAt;
    return {
      snippets: cloneSnippets(normalized),
      updatedAt,
      isDefault: false,
    };
  }
}
