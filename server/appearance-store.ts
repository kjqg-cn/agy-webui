import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  APPEARANCE_SCHEMA_VERSION,
  cloneAppearanceConfig,
  DEFAULT_APPEARANCE_CONFIG,
  MAX_APPEARANCE_IMPORT_RAW_BYTES,
  sanitizeAppearanceConfigFallback,
  validateAppearanceConfigInput,
  type AppearanceConfig,
  type AppearanceResponse,
} from '../shared/appearance.js';

export const APPEARANCE_FILE_NAME = '.agy-webui.appearance.json';

interface AppearanceFilePayload {
  schemaVersion: number;
  updatedAt: string;
  config: AppearanceConfig;
}

export class AppearanceStoreError extends Error {
  readonly statusCode: number;
  constructor(message: string, statusCode = 400) {
    super(message);
    this.statusCode = statusCode;
  }
}

export interface AppearanceStoreOptions {
  filePath?: string | null;
}

/**
 * Atomic, cross-device persistence store for WebUI appearance settings
 * (theme preset, accent, layout, workspace accents, token overrides, and validated custom CSS).
 * Never mutates in-memory state if disk persistence fails.
 */
export class AppearanceStore {
  private readonly filePath: string | null;
  private customConfig: AppearanceConfig | null = null;
  private updatedAt: string | null = null;

  constructor(options: AppearanceStoreOptions = {}) {
    this.filePath = options.filePath ?? null;
    this.loadFromDisk();
  }

  getAppearance(): AppearanceResponse {
    if (this.customConfig === null) {
      return {
        config: cloneAppearanceConfig(DEFAULT_APPEARANCE_CONFIG),
        updatedAt: null,
        isDefault: true,
      };
    }
    return {
      config: cloneAppearanceConfig(this.customConfig),
      updatedAt: this.updatedAt,
      isDefault: false,
    };
  }

  saveAppearance(rawConfig: unknown): AppearanceResponse {
    const validated = validateAppearanceConfigInput(rawConfig);
    if (!validated.ok) {
      throw new AppearanceStoreError(validated.error, validated.status);
    }
    const nextConfig = validated.config;
    const nextUpdatedAt = new Date().toISOString();
    this.persistToDisk(nextConfig, nextUpdatedAt);
    this.customConfig = nextConfig;
    this.updatedAt = nextUpdatedAt;
    return this.getAppearance();
  }

  private loadFromDisk(): void {
    if (!this.filePath) return;
    try {
      if (!fs.existsSync(this.filePath)) return;
      const raw = fs.readFileSync(this.filePath, 'utf8');
      if (Buffer.byteLength(raw, 'utf8') > MAX_APPEARANCE_IMPORT_RAW_BYTES) {
        console.warn(`[appearance] Ignoring oversized appearance file (${this.filePath}); using defaults.`);
        return;
      }
      const parsed = JSON.parse(raw) as { config?: unknown; updatedAt?: unknown } | null;
      if (!parsed || typeof parsed !== 'object' || !parsed.config || typeof parsed.config !== 'object') {
        console.warn(`[appearance] Ignoring invalid appearance file format (${this.filePath}); using defaults.`);
        return;
      }
      this.customConfig = sanitizeAppearanceConfigFallback(parsed.config);
      this.updatedAt =
        typeof parsed.updatedAt === 'string' && Number.isFinite(Date.parse(parsed.updatedAt))
          ? parsed.updatedAt
          : null;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.warn(`[appearance] Failed to read appearance (${this.filePath}): ${msg}; using defaults.`);
    }
  }

  private persistToDisk(config: AppearanceConfig, updatedAt: string): void {
    if (!this.filePath) return;
    const dir = path.dirname(this.filePath);
    const tmpPath = `${this.filePath}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
    const payload: AppearanceFilePayload = {
      schemaVersion: APPEARANCE_SCHEMA_VERSION,
      updatedAt,
      config,
    };
    try {
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(tmpPath, JSON.stringify(payload, null, 2), { encoding: 'utf8', mode: 0o600 });
      try {
        fs.chmodSync(tmpPath, 0o600);
      } catch {
        // Ignore chmod errors on Windows
      }
      fs.renameSync(tmpPath, this.filePath);
    } catch (err) {
      try {
        if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
      } catch {
        // Ignore cleanup failure
      }
      const msg = err instanceof Error ? err.message : String(err);
      throw new AppearanceStoreError(`持久化外观配置失败：${msg}`, 500);
    }
  }
}
