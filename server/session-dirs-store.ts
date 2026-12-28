import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { MAX_SESSION_ADDITIONAL_DIRECTORIES } from '../shared/protocol.js';

export const SESSION_DIRS_FILE_NAME = '.agy-webui.session-dirs.json';
const SESSION_DIRS_SCHEMA_VERSION = 1;
const DEFAULT_MAX_SESSIONS = 500;

interface StoredSessionDirsEntry {
  sessionId: string;
  dirs: string[];
  updatedAt: number;
}

interface SessionDirsFilePayload {
  schemaVersion: number;
  entries: StoredSessionDirsEntry[];
}

function sanitizeStoredEntry(raw: unknown): StoredSessionDirsEntry | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const sessionId = typeof obj.sessionId === 'string' ? obj.sessionId.trim() : '';
  if (!sessionId || sessionId.length > 128) return null;
  if (!Array.isArray(obj.dirs)) return null;
  const dirs: string[] = [];
  for (const item of obj.dirs) {
    if (typeof item !== 'string') continue;
    const trimmed = item.trim();
    if (!trimmed || trimmed.includes('\0')) continue;
    if (!dirs.includes(trimmed)) {
      dirs.push(trimmed);
    }
    if (dirs.length >= MAX_SESSION_ADDITIONAL_DIRECTORIES) break;
  }
  if (dirs.length === 0) return null;
  const updatedAt =
    typeof obj.updatedAt === 'number' && Number.isFinite(obj.updatedAt) ? obj.updatedAt : Date.now();
  return { sessionId, dirs, updatedAt };
}

/**
 * Lightweight atomic `0o600` LRU store for per-session `additionalDirectories`.
 * ACP `session/list` / `session/load` / `session/resume` do not echo `additionalDirectories`
 * back, so the client must persist and re-send them across reloads and restarts.
 * Every consumer MUST re-validate returned directories against live `WorkspaceService.assertTrusted()`.
 */
export class SessionDirsStore {
  private readonly filePath: string | null;
  private readonly maxEntries: number;
  private readonly entries = new Map<string, StoredSessionDirsEntry>();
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
      const parsed = JSON.parse(raw) as Partial<SessionDirsFilePayload>;
      if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.entries)) {
        console.warn(`[session-dirs] Ignoring invalid file format (${this.filePath}); starting fresh.`);
        return;
      }
      for (const item of parsed.entries) {
        const clean = sanitizeStoredEntry(item);
        if (!clean) continue;
        this.entries.set(clean.sessionId, clean);
      }
      this.evictOverflow();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.warn(`[session-dirs] Failed to read ${this.filePath}: ${msg}; continuing in-memory.`);
    }
  }

  private evictOverflow(): void {
    if (this.entries.size <= this.maxEntries) return;
    const sorted = Array.from(this.entries.entries()).sort((a, b) => a[1].updatedAt - b[1].updatedAt);
    const toDrop = this.entries.size - this.maxEntries;
    for (let i = 0; i < toDrop; i++) {
      this.entries.delete(sorted[i][0]);
    }
  }

  private persistToDisk(): void {
    if (!this.filePath) return;
    const dir = path.dirname(this.filePath);
    const tmpPath = `${this.filePath}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
    const payload: SessionDirsFilePayload = {
      schemaVersion: SESSION_DIRS_SCHEMA_VERSION,
      entries: Array.from(this.entries.values()),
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
      if (!this.persistenceWarned) {
        this.persistenceWarned = true;
        const msg = err instanceof Error ? err.message : String(err);
        console.warn(`[session-dirs] Failed to persist ${this.filePath}: ${msg}; falling back to memory.`);
      }
    }
  }

  get(sessionId: string): string[] {
    if (!sessionId) return [];
    const entry = this.entries.get(sessionId);
    return entry ? [...entry.dirs] : [];
  }

  set(sessionId: string, dirs: readonly string[]): void {
    const sid = sessionId.trim();
    if (!sid) return;
    const cleaned: string[] = [];
    for (const raw of dirs) {
      if (typeof raw !== 'string') continue;
      const trimmed = raw.trim();
      if (!trimmed || trimmed.includes('\0')) continue;
      if (!cleaned.includes(trimmed)) {
        cleaned.push(trimmed);
      }
      if (cleaned.length >= MAX_SESSION_ADDITIONAL_DIRECTORIES) break;
    }
    if (cleaned.length === 0) {
      if (this.entries.delete(sid)) {
        this.persistToDisk();
      }
      return;
    }
    this.entries.delete(sid);
    this.entries.set(sid, { sessionId: sid, dirs: cleaned, updatedAt: Date.now() });
    this.evictOverflow();
    this.persistToDisk();
  }

  delete(sessionId: string): void {
    if (!sessionId) return;
    if (this.entries.delete(sessionId)) {
      this.persistToDisk();
    }
  }

  size(): number {
    return this.entries.size;
  }
}
