import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { MAX_SESSION_CUSTOM_TITLE_CHARS } from '../shared/protocol.js';

export const SESSION_META_FILE_NAME = '.agy-webui.session-meta.json';
const SESSION_META_SCHEMA_VERSION = 1;
const DEFAULT_MAX_SESSIONS = 2000;

export class SessionMetaStoreError extends Error {
  readonly statusCode: number;

  constructor(message: string, statusCode = 400, options?: ErrorOptions) {
    super(message, options);
    this.name = 'SessionMetaStoreError';
    this.statusCode = statusCode;
  }
}

export interface StoredSessionMeta {
  sessionId: string;
  title?: string;
  pinned?: boolean;
  archived?: boolean;
  updatedAt: number;
}

export interface SessionMetaRecord {
  title?: string;
  pinned: boolean;
  archived: boolean;
  updatedAt: number;
}

export interface SessionMetaPatch {
  title?: string | null;
  pinned?: boolean;
  archived?: boolean;
}

interface SessionMetaFilePayload {
  schemaVersion: number;
  entries: StoredSessionMeta[];
}

function stripControlChars(raw: string): string {
  // Replace CR/LF/TAB with space, drop all other C0/C1 control characters (avoids control-regex lint issues)
  let out = '';
  for (let i = 0; i < raw.length; i++) {
    const code = raw.charCodeAt(i);
    if (code === 0x09 || code === 0x0a || code === 0x0d) {
      out += ' ';
    } else if (code < 0x20 || (code >= 0x7f && code <= 0x9f)) {
      continue;
    } else {
      out += raw[i];
    }
  }
  return out.replace(/\s+/g, ' ').trim();
}

export function validateSessionCustomTitle(raw: unknown): string | null {
  if (raw === null) return null;
  if (typeof raw !== 'string') {
    throw new SessionMetaStoreError('会话名称必须是字符串或 null', 400);
  }
  if (raw.includes('\0')) {
    throw new SessionMetaStoreError('会话名称不能包含非法空字符', 400);
  }
  const cleaned = stripControlChars(raw);
  if (!cleaned) return null;
  if (Array.from(cleaned).length > MAX_SESSION_CUSTOM_TITLE_CHARS) {
    throw new SessionMetaStoreError(`会话名称最多 ${MAX_SESSION_CUSTOM_TITLE_CHARS} 个字符`, 400);
  }
  return cleaned;
}

function sanitizeStoredEntry(raw: unknown): StoredSessionMeta | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const sessionId = typeof obj.sessionId === 'string' ? obj.sessionId.trim() : '';
  if (!sessionId || sessionId.length > 128 || sessionId.includes('\0')) return null;

  let title: string | undefined;
  if (typeof obj.title === 'string') {
    const cleaned = stripControlChars(obj.title);
    if (cleaned) {
      const chars = Array.from(cleaned);
      title =
        chars.length > MAX_SESSION_CUSTOM_TITLE_CHARS
          ? chars.slice(0, MAX_SESSION_CUSTOM_TITLE_CHARS).join('')
          : cleaned;
    }
  }
  const pinned = obj.pinned === true;
  const archived = obj.archived === true;
  if (!title && !pinned && !archived) return null;

  const updatedAt =
    typeof obj.updatedAt === 'number' && Number.isFinite(obj.updatedAt) ? obj.updatedAt : Date.now();
  return {
    sessionId,
    ...(title ? { title } : {}),
    ...(pinned ? { pinned: true } : {}),
    ...(archived ? { archived: true } : {}),
    updatedAt,
  };
}

/**
 * Lightweight atomic `0o600` LRU store for WebUI per-session metadata
 * (custom display title, pinned, archived) persisted across restarts and devices.
 */
export class SessionMetaStore {
  private readonly filePath: string | null;
  private readonly maxEntries: number;
  private readonly entries = new Map<string, StoredSessionMeta>();
  private persistenceWarned = false;

  constructor(options: { filePath?: string | null; maxEntries?: number } = {}) {
    this.filePath = options.filePath ?? null;
    this.maxEntries = Math.max(1, options.maxEntries ?? DEFAULT_MAX_SESSIONS);
    if (this.filePath) {
      this.loadFromDisk();
    }
  }

  private loadFromDisk(): void {
    if (!this.filePath) return;
    try {
      if (!fs.existsSync(this.filePath)) return;
      const raw = fs.readFileSync(this.filePath, 'utf8');
      const parsed = JSON.parse(raw) as Partial<SessionMetaFilePayload>;
      if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.entries)) {
        console.warn(`[session-meta] Ignoring invalid file format (${this.filePath}); starting fresh.`);
        return;
      }
      for (const item of parsed.entries) {
        const clean = sanitizeStoredEntry(item);
        if (!clean) continue;
        this.entries.set(clean.sessionId, clean);
      }
      this.evictOverflowMap(this.entries);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.warn(`[session-meta] Failed to read ${this.filePath}: ${msg}; continuing in-memory.`);
    }
  }

  private evictOverflowMap(map: Map<string, StoredSessionMeta>): void {
    if (map.size <= this.maxEntries) return;
    const sorted = Array.from(map.entries()).sort((a, b) => {
      // Preserve pinned entries ahead of unpinned entries when evicting LRU overflow
      const aPinned = a[1].pinned ? 1 : 0;
      const bPinned = b[1].pinned ? 1 : 0;
      if (aPinned !== bPinned) return aPinned - bPinned;
      return a[1].updatedAt - b[1].updatedAt;
    });
    const toDrop = map.size - this.maxEntries;
    for (let i = 0; i < toDrop; i++) {
      map.delete(sorted[i][0]);
    }
  }

  private writeEntriesToDisk(entries: StoredSessionMeta[], throwOnError: boolean): void {
    if (!this.filePath) return;
    const dir = path.dirname(this.filePath);
    const tmpPath = `${this.filePath}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
    const payload: SessionMetaFilePayload = {
      schemaVersion: SESSION_META_SCHEMA_VERSION,
      entries,
    };
    try {
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(tmpPath, JSON.stringify(payload), { encoding: 'utf8', mode: 0o600 });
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
      if (throwOnError) {
        throw new SessionMetaStoreError('保存会话元数据失败，请检查服务端磁盘权限', 500, { cause: err });
      }
      if (!this.persistenceWarned) {
        this.persistenceWarned = true;
        const msg = err instanceof Error ? err.message : String(err);
        console.warn(`[session-meta] Failed to persist ${this.filePath}: ${msg}; continuing in-memory.`);
      }
    }
  }

  get(sessionId: string): SessionMetaRecord | null {
    if (!sessionId) return null;
    const entry = this.entries.get(sessionId);
    if (!entry) return null;
    return {
      ...(entry.title ? { title: entry.title } : {}),
      pinned: Boolean(entry.pinned),
      archived: Boolean(entry.archived),
      updatedAt: entry.updatedAt,
    };
  }

  patch(sessionId: string, patch: SessionMetaPatch): SessionMetaRecord {
    const sid = typeof sessionId === 'string' ? sessionId.trim() : '';
    if (!sid || sid.length > 128 || sid.includes('\0')) {
      throw new SessionMetaStoreError('无效的会话 ID', 400);
    }
    const hasTitle = Object.prototype.hasOwnProperty.call(patch, 'title');
    const hasPinned = Object.prototype.hasOwnProperty.call(patch, 'pinned');
    const hasArchived = Object.prototype.hasOwnProperty.call(patch, 'archived');
    if (!hasTitle && !hasPinned && !hasArchived) {
      throw new SessionMetaStoreError('缺少可更新字段（title / pinned / archived）', 400);
    }

    const prev = this.entries.get(sid);
    let nextTitle = prev?.title;
    if (hasTitle) {
      const validated = validateSessionCustomTitle(patch.title);
      nextTitle = validated ?? undefined;
    }
    let nextPinned = Boolean(prev?.pinned);
    if (hasPinned) {
      if (typeof patch.pinned !== 'boolean') {
        throw new SessionMetaStoreError('pinned 字段必须是布尔值', 400);
      }
      nextPinned = patch.pinned;
    }
    let nextArchived = Boolean(prev?.archived);
    if (hasArchived) {
      if (typeof patch.archived !== 'boolean') {
        throw new SessionMetaStoreError('archived 字段必须是布尔值', 400);
      }
      nextArchived = patch.archived;
    }

    const now = Date.now();
    const nextMap = new Map(this.entries);
    if (!nextTitle && !nextPinned && !nextArchived) {
      nextMap.delete(sid);
    } else {
      nextMap.delete(sid);
      nextMap.set(sid, {
        sessionId: sid,
        ...(nextTitle ? { title: nextTitle } : {}),
        ...(nextPinned ? { pinned: true } : {}),
        ...(nextArchived ? { archived: true } : {}),
        updatedAt: now,
      });
      this.evictOverflowMap(nextMap);
    }

    // Persist before mutating in-memory state so disk write failures never leave memory diverged
    this.writeEntriesToDisk(Array.from(nextMap.values()), true);
    this.entries.clear();
    for (const [k, v] of nextMap.entries()) {
      this.entries.set(k, v);
    }

    return {
      ...(nextTitle ? { title: nextTitle } : {}),
      pinned: nextPinned,
      archived: nextArchived,
      updatedAt: now,
    };
  }

  delete(sessionId: string): boolean {
    if (!sessionId) return false;
    if (!this.entries.delete(sessionId)) return false;
    this.writeEntriesToDisk(Array.from(this.entries.values()), false);
    return true;
  }

  size(): number {
    return this.entries.size;
  }
}
