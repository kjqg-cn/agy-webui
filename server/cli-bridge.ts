import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type {
  AcpConfigOption,
  AcpConfigOptionChoice,
  AcpModesState,
  CliCommandResult,
  McpListResponse,
  McpServerInfo,
  McpServerStatus,
  McpToggleResponse,
  PluginInfo,
  PluginToggleResponse,
  QuotaBucket,
  QuotaGroup,
  UsageSummary,
} from '../shared/protocol.js';
import { readAgySettingsFile, type ServerConfig } from './config.js';
import {
  resolveCustomizationRoots,
  scanLocalAgents,
  scanLocalHooks,
  scanLocalSkills,
} from './local-customizations.js';

const execFileAsync = promisify(execFile);

export class McpError extends Error {
  readonly statusCode: number;
  constructor(message: string, statusCode = 500, options?: ErrorOptions) {
    super(message, options);
    this.name = 'McpError';
    this.statusCode = statusCode;
  }
}

export class PluginError extends Error {
  readonly statusCode: number;
  constructor(message: string, statusCode = 500, options?: ErrorOptions) {
    super(message, options);
    this.name = 'PluginError';
    this.statusCode = statusCode;
  }
}

export class ConversationCliError extends Error {
  readonly statusCode: number;
  constructor(message: string, statusCode = 500, options?: ErrorOptions) {
    super(message, options);
    this.name = 'ConversationCliError';
    this.statusCode = statusCode;
  }
}

const SAFE_CONVERSATION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{1,127}$/;

export function isValidConversationId(raw: unknown): raw is string {
  return typeof raw === 'string' && SAFE_CONVERSATION_ID_RE.test(raw);
}

const MCP_LIST_TTL_MS = 30_000;
const PLUGIN_LIST_TTL_MS = 60_000;
const MCP_SERVER_NAME_RE = /^[A-Za-z0-9_][A-Za-z0-9._:@-]{0,127}$/;
const SWR_INFO_COMMANDS = new Set(['plugin', 'agents', 'skills', 'hooks', 'changelog', 'help']);
const PLUGIN_DEPENDENT_INFO_COMMANDS = new Set(['plugin', 'agents', 'skills', 'hooks']);
export const LOCAL_FAST_INFO_COMMANDS = new Set(['skills', 'agents', 'hooks']);

const ALLOWED_CLI_INFO_COMMANDS = new Set([
  'usage',
  'credits',
  'permissions',
  'skills',
  'agents',
  'plugin',
  'hooks',
  'changelog',
  'help',
]);

const INFO_COMMAND_TTL_MS: Record<string, number> = {
  usage: 5 * 60 * 1000,
  credits: 5 * 60 * 1000,
  changelog: 30 * 60 * 1000,
  help: 30 * 60 * 1000,
  permissions: 0, // Instant local file read (<2ms)
  skills: 5 * 60 * 1000,
  agents: 5 * 60 * 1000,
  plugin: 5 * 60 * 1000,
  hooks: 5 * 60 * 1000,
};

const QUOTA_MANUAL_COOLDOWN_MS = 60_000;

export class CliBridge {
  private readonly config: ServerConfig;
  private cachedVersion: string | null = null;
  private cachedUsage: { value: UsageSummary; expiresAt: number; startedAtMs: number } | null = null;
  private cachedCredits: {
    value: { remaining: number; upgradeUri?: string } | undefined;
    error?: string;
    fetchedAt: number;
    expiresAt: number;
    isError?: boolean;
  } | null = null;
  private lastUsageAttemptAt = 0;
  private inFlightUsage: Promise<UsageSummary> | null = null;
  private inFlightUsageIncludesCredits = false;
  private inFlightCredits: Promise<{
    ok: boolean;
    value: { remaining: number; upgradeUri?: string } | undefined;
    error?: string;
  }> | null = null;
  private readonly infoCache = new Map<string, { value: CliCommandResult; fetchedAt: number; expiresAt: number }>();
  private readonly inFlightInfo = new Map<string, Promise<CliCommandResult>>();
  private cachedModelOptions: AcpConfigOptionChoice[] | null = null;
  private inFlightModels: Promise<AcpConfigOptionChoice[]> | null = null;
  private cachedConversationSizes: { value: Map<string, string>; expiresAt: number } | null = null;
  private inFlightConversationSizes: Promise<Map<string, string>> | null = null;
  private cachedMcpList: { value: McpListResponse; expiresAt: number } | null = null;
  private inFlightMcpList: Promise<McpListResponse> | null = null;
  private inFlightMcpMutation: Promise<McpToggleResponse> | null = null;
  private mcpMutationEpoch = 0;
  private cachedPlugins: { value: PluginInfo[]; raw: string; parseOk: boolean; fetchedAt: string; expiresAt: number } | null = null;
  private inFlightPluginList: Promise<{ plugins: PluginInfo[]; raw: string; parseOk: boolean; fetchedAt: string }> | null = null;
  private inFlightPluginMutation: Promise<PluginToggleResponse> | null = null;
  private pluginMutationEpoch = 0;
  private maintenanceBlocked = false;
  private readonly activeChildPromises = new Set<Promise<void>>();

  constructor(config: ServerConfig) {
    this.config = config;
  }

  setMaintenanceBlocked(blocked: boolean): void {
    this.maintenanceBlocked = blocked;
  }

  hasActiveChildProcesses(): boolean {
    return (
      this.activeChildPromises.size > 0 ||
      this.inFlightModels !== null ||
      this.inFlightConversationSizes !== null ||
      this.inFlightInfo.size > 0 ||
      this.inFlightMcpList !== null ||
      this.inFlightMcpMutation !== null ||
      this.inFlightPluginList !== null ||
      this.inFlightPluginMutation !== null
    );
  }

  /**
   * Waits up to `timeoutMs` for all in-flight CLI subprocess queries to exit before `agy update`
   * runs, preventing Windows binary file-lock conflicts (R01-12).
   */
  async waitForIdle(timeoutMs = 15_000): Promise<boolean> {
    const deadline = Date.now() + timeoutMs;
    while (this.hasActiveChildProcesses()) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) return false;
      const pending: Array<Promise<unknown>> = [
        ...this.activeChildPromises,
        ...this.inFlightInfo.values(),
      ];
      if (this.inFlightModels) pending.push(this.inFlightModels);
      if (this.inFlightConversationSizes) pending.push(this.inFlightConversationSizes);
      if (this.inFlightMcpList) pending.push(this.inFlightMcpList);
      if (this.inFlightMcpMutation) pending.push(this.inFlightMcpMutation);
      if (this.inFlightPluginList) pending.push(this.inFlightPluginList);
      if (this.inFlightPluginMutation) pending.push(this.inFlightPluginMutation);
      if (pending.length === 0) return true;
      let timer: NodeJS.Timeout | undefined;
      const settledInTime = await Promise.race([
        Promise.allSettled(pending).then(() => true),
        new Promise<boolean>((resolve) => {
          timer = setTimeout(() => resolve(false), remaining);
        }),
      ]);
      if (timer) clearTimeout(timer);
      if (!settledInTime) return false;
    }
    return true;
  }

  private execAgy(
    args: string[],
    options: { timeout: number; maxBuffer?: number }
  ): Promise<{ stdout: string; stderr: string }> {
    if (this.maintenanceBlocked) {
      return Promise.reject(new Error('正在更新 Antigravity CLI，已暂停 CLI 查询'));
    }
    const task = execFileAsync(this.config.agyBin, args, {
      ...options,
      windowsHide: true,
      encoding: 'utf8',
      env: this.config.childEnv,
    });
    const tracker = task.then(
      () => undefined,
      () => undefined
    );
    this.activeChildPromises.add(tracker);
    void tracker.finally(() => {
      this.activeChildPromises.delete(tracker);
    });
    return task;
  }

  clearVersionCache(): void {
    this.cachedVersion = null;
  }

  private async fetchMcpListFresh(): Promise<McpListResponse> {
    try {
      const { stdout } = await this.execAgy(['mcp', 'list'], {
        timeout: 15_000,
        maxBuffer: 2 * 1024 * 1024,
      });
      const parsed = parseAgyMcpListOutput(stdout);
      return {
        ...parsed,
        fetchedAt: new Date().toISOString(),
      };
    } catch (err) {
      throw this.wrapMcpCliError(err, '读取 MCP 服务器列表失败');
    }
  }

  private wrapMcpCliError(err: unknown, fallbackPrefix: string): McpError {
    if (err instanceof McpError) return err;
    const e = err as { killed?: boolean; stderr?: string; stdout?: string; message?: string };
    const rawMsg =
      (typeof e.stderr === 'string' && e.stderr.trim()) ||
      (typeof e.stdout === 'string' && e.stdout.trim()) ||
      (typeof e.message === 'string' && e.message.trim()) ||
      fallbackPrefix;
    if (/正在更新 Antigravity CLI/i.test(rawMsg)) {
      return new McpError('正在更新 Antigravity CLI，请稍候完成后再试', 503, { cause: err });
    }
    const safeDetail = sanitizeMcpCommandOrUrl(rawMsg).slice(0, 500);
    if (e.killed) {
      return new McpError(`${fallbackPrefix}（CLI 执行超时）`, 504, { cause: err });
    }
    return new McpError(`${fallbackPrefix}：${safeDetail}`, 502, { cause: err });
  }

  async listMcpServers(forceRefresh = false): Promise<McpListResponse> {
    if (this.maintenanceBlocked) {
      throw new McpError('正在更新 Antigravity CLI，请稍候完成后再试', 503);
    }
    const now = Date.now();
    if (!forceRefresh && !this.inFlightMcpMutation && this.cachedMcpList && now < this.cachedMcpList.expiresAt) {
      return this.cachedMcpList.value;
    }
    if (this.inFlightMcpList && !forceRefresh) {
      return this.inFlightMcpList;
    }

    const startEpoch = this.mcpMutationEpoch;
    const task = this.fetchMcpListFresh()
      .then((result) => {
        if (startEpoch === this.mcpMutationEpoch) {
          this.cachedMcpList = {
            value: result,
            expiresAt: Date.now() + MCP_LIST_TTL_MS,
          };
        }
        return result;
      })
      .finally(() => {
        if (this.inFlightMcpList === task) {
          this.inFlightMcpList = null;
        }
      });

    this.inFlightMcpList = task;
    return task;
  }

  async setMcpServerEnabled(rawName: string, enabled: boolean): Promise<McpToggleResponse> {
    if (typeof rawName !== 'string' || !isValidMcpServerName(rawName)) {
      throw new McpError('无效的 MCP 服务器名称', 400);
    }
    const name = rawName;
    if (this.maintenanceBlocked) {
      throw new McpError('正在更新 Antigravity CLI，请稍候完成后再试', 503);
    }
    if (this.inFlightMcpMutation) {
      throw new McpError('已有 MCP 变更操作正在执行，请稍候', 409);
    }

    this.mcpMutationEpoch += 1;
    this.cachedMcpList = null;

    const action = enabled ? 'enable' : 'disable';
    const task = (async (): Promise<McpToggleResponse> => {
      const current = await this.fetchMcpListFresh();
      if (current.parseFailed) {
        throw new McpError('无法解析当前 MCP 服务器列表，已拒绝执行启停操作', 502);
      }
      const existing = current.servers.find((s) => s.name === name);
      if (!existing) {
        throw new McpError(`MCP 服务器不存在：${name}`, 404);
      }

      try {
        await this.execAgy(['mcp', action, name], {
          timeout: 15_000,
          maxBuffer: 1024 * 1024,
        });
      } catch (err) {
        throw this.wrapMcpCliError(err, enabled ? `启用 MCP 服务器 "${name}" 失败` : `停用 MCP 服务器 "${name}" 失败`);
      }

      this.mcpMutationEpoch += 1;
      this.cachedMcpList = null;

      let updated: McpListResponse;
      try {
        updated = await this.fetchMcpListFresh();
      } catch (err) {
        throw new McpError(
          `MCP 服务器 "${name}" 状态已变更，但刷新列表失败，请手动刷新确认`,
          502,
          { cause: err }
        );
      }

      this.cachedMcpList = {
        value: updated,
        expiresAt: Date.now() + MCP_LIST_TTL_MS,
      };
      return {
        ok: true,
        server: updated.servers.find((s) => s.name === name),
        ...updated,
      };
    })().finally(() => {
      if (this.inFlightMcpMutation === task) {
        this.inFlightMcpMutation = null;
      }
    });

    this.inFlightMcpMutation = task;
    return task;
  }

  private wrapPluginCliError(err: unknown, fallbackPrefix: string): PluginError {
    if (err instanceof PluginError) return err;
    const e = err as { killed?: boolean; stderr?: string; stdout?: string; message?: string };
    const rawMsg =
      (typeof e.stderr === 'string' && e.stderr.trim()) ||
      (typeof e.stdout === 'string' && e.stdout.trim()) ||
      (typeof e.message === 'string' && e.message.trim()) ||
      fallbackPrefix;
    if (/正在更新 Antigravity CLI/i.test(rawMsg)) {
      return new PluginError('正在更新 Antigravity CLI，请稍候完成后再试', 503, { cause: err });
    }
    const safeDetail = sanitizeMcpCommandOrUrl(rawMsg).slice(0, 500);
    if (e.killed) {
      return new PluginError(`${fallbackPrefix}（CLI 执行超时）`, 504, { cause: err });
    }
    return new PluginError(`${fallbackPrefix}：${safeDetail}`, 502, { cause: err });
  }

  private async fetchPluginListFresh(): Promise<{
    plugins: PluginInfo[];
    raw: string;
    parseOk: boolean;
    fetchedAt: string;
  }> {
    try {
      const { stdout } = await this.execAgy(['plugin', 'list', '--json'], {
        timeout: 15_000,
        maxBuffer: 2 * 1024 * 1024,
      });
      const parsed = parseAgyPluginListJson(stdout);
      return {
        ...parsed,
        fetchedAt: new Date().toISOString(),
      };
    } catch (err) {
      throw this.wrapPluginCliError(err, '读取已安装插件列表失败');
    }
  }

  private buildPluginCommandResult(snapshot: {
    plugins: PluginInfo[];
    raw: string;
    parseOk: boolean;
    fetchedAt: string;
  }): CliCommandResult {
    return {
      command: 'plugin',
      status: 'SUCCESS',
      source: 'cli',
      fetchedAt: snapshot.fetchedAt,
      response: snapshot.parseOk ? formatPluginListResponse(snapshot.plugins) : snapshot.raw || '(无内容)',
      ...(snapshot.parseOk ? { data: { plugins: snapshot.plugins } } : {}),
    };
  }

  private async getPluginListSnapshot(forceRefresh = false): Promise<{
    plugins: PluginInfo[];
    raw: string;
    parseOk: boolean;
    fetchedAt: string;
  }> {
    if (this.maintenanceBlocked) {
      throw new PluginError('正在更新 Antigravity CLI，请稍候完成后再试', 503);
    }
    const now = Date.now();
    if (!forceRefresh && !this.inFlightPluginMutation && this.cachedPlugins) {
      const cached = this.cachedPlugins;
      const snap = {
        plugins: cached.value,
        raw: cached.raw,
        parseOk: cached.parseOk,
        fetchedAt: cached.fetchedAt,
      };
      if (now < cached.expiresAt) {
        return snap;
      }
      // Stale-while-revalidate
      if (!this.inFlightPluginList) {
        void this.startPluginListRefresh().catch(() => {});
      }
      return snap;
    }
    if (this.inFlightPluginList && !forceRefresh) {
      return this.inFlightPluginList;
    }
    return this.startPluginListRefresh();
  }

  private startPluginListRefresh(): Promise<{
    plugins: PluginInfo[];
    raw: string;
    parseOk: boolean;
    fetchedAt: string;
  }> {
    const startEpoch = this.pluginMutationEpoch;
    const task = this.fetchPluginListFresh()
      .then((snap) => {
        if (startEpoch === this.pluginMutationEpoch) {
          this.cachedPlugins = {
            value: snap.plugins,
            raw: snap.raw,
            parseOk: snap.parseOk,
            fetchedAt: snap.fetchedAt,
            expiresAt: Date.now() + PLUGIN_LIST_TTL_MS,
          };
        }
        return snap;
      })
      .finally(() => {
        if (this.inFlightPluginList === task) {
          this.inFlightPluginList = null;
        }
      });
    this.inFlightPluginList = task;
    return task;
  }

  private invalidatePluginDependentCaches(): void {
    this.cachedPlugins = null;
    for (const cmd of PLUGIN_DEPENDENT_INFO_COMMANDS) {
      this.infoCache.delete(cmd);
    }
  }

  async setPluginEnabled(rawName: string, enabled: boolean): Promise<PluginToggleResponse> {
    if (typeof rawName !== 'string' || !isValidPluginName(rawName)) {
      throw new PluginError('无效的插件名称', 400);
    }
    const name = rawName;
    if (this.maintenanceBlocked) {
      throw new PluginError('正在更新 Antigravity CLI，请稍候完成后再试', 503);
    }
    if (this.inFlightPluginMutation) {
      throw new PluginError('已有插件变更操作正在执行，请稍候', 409);
    }

    this.pluginMutationEpoch += 1;
    this.invalidatePluginDependentCaches();

    const action = enabled ? 'enable' : 'disable';
    const task = (async (): Promise<PluginToggleResponse> => {
      const current = await this.fetchPluginListFresh();
      if (!current.parseOk) {
        throw new PluginError('无法解析当前插件列表，已拒绝执行启停操作', 502);
      }
      const existing = current.plugins.find((p) => p.name === name);
      if (!existing) {
        throw new PluginError(`插件不存在：${name}`, 404);
      }

      try {
        await this.execAgy(['plugin', action, name], {
          timeout: 15_000,
          maxBuffer: 1024 * 1024,
        });
      } catch (err) {
        throw this.wrapPluginCliError(err, enabled ? `启用插件 "${name}" 失败` : `停用插件 "${name}" 失败`);
      }

      this.pluginMutationEpoch += 1;
      this.invalidatePluginDependentCaches();

      let updated: { plugins: PluginInfo[]; raw: string; parseOk: boolean; fetchedAt: string };
      try {
        updated = await this.fetchPluginListFresh();
      } catch (err) {
        throw new PluginError(
          `插件 "${name}" 状态已变更，但刷新列表失败，请手动刷新确认`,
          502,
          { cause: err }
        );
      }

      const now = Date.now();
      this.cachedPlugins = {
        value: updated.plugins,
        raw: updated.raw,
        parseOk: updated.parseOk,
        fetchedAt: updated.fetchedAt,
        expiresAt: now + PLUGIN_LIST_TTL_MS,
      };
      const result = this.buildPluginCommandResult(updated);
      this.infoCache.set('plugin', {
        value: result,
        fetchedAt: now,
        expiresAt: now + (INFO_COMMAND_TTL_MS.plugin ?? 5 * 60 * 1000),
      });

      return {
        ok: true,
        plugin: updated.plugins.find((p) => p.name === name),
        result,
      };
    })().finally(() => {
      if (this.inFlightPluginMutation === task) {
        this.inFlightPluginMutation = null;
      }
    });

    this.inFlightPluginMutation = task;
    return task;
  }

  async getVersion(forceRefresh = false): Promise<string> {
    if (!forceRefresh && this.cachedVersion) return this.cachedVersion;
    try {
      const { stdout } = await this.execAgy(['--version'], { timeout: 10_000 });
      const ver = stdout.trim();
      if (ver) this.cachedVersion = ver;
      return ver || 'unknown';
    } catch {
      return 'unknown';
    }
  }

  async prewarmModels(): Promise<AcpConfigOptionChoice[]> {
    if (this.cachedModelOptions) return this.cachedModelOptions;
    if (this.inFlightModels) return this.inFlightModels;

    this.inFlightModels = this.execAgy(['models'], {
      timeout: 15_000,
      maxBuffer: 1024 * 1024,
    })
      .then(({ stdout }) => {
        const parsed = parseAgyModelsOutput(stdout);
        if (parsed.length > 0) this.cachedModelOptions = parsed;
        return parsed;
      })
      .catch(() => [])
      .finally(() => {
        this.inFlightModels = null;
      });

    return this.inFlightModels;
  }

  private fetchConversationSizesRaw(): Promise<string> {
    return this.execAgy(['conversations', 'list', '--limit', '0'], {
      timeout: 8_000,
      maxBuffer: 2 * 1024 * 1024,
    }).then(({ stdout }) => stdout);
  }

  private startConversationSizesRefresh(): Promise<Map<string, string>> {
    if (this.inFlightConversationSizes) return this.inFlightConversationSizes;

    const task = this.fetchConversationSizesRaw()
      .then((stdout) => {
        const parsed = parseConversationsListSizes(stdout);
        this.cachedConversationSizes = { value: parsed, expiresAt: Date.now() + 60_000 };
        return parsed;
      })
      .catch(() => {
        // Negative-cache failures for 60s (preserving any prior snapshot) to avoid repeated 8s stalls
        const fallback = this.cachedConversationSizes?.value ?? new Map<string, string>();
        this.cachedConversationSizes = { value: fallback, expiresAt: Date.now() + 60_000 };
        return fallback;
      })
      .finally(() => {
        if (this.inFlightConversationSizes === task) {
          this.inFlightConversationSizes = null;
        }
      });

    this.inFlightConversationSizes = task;
    return task;
  }

  /**
   * Reads saved conversation disk sizes via official `agy conversations list --limit 0`
   * (pure local scan, cached 60s with single-flight deduplication, stale-while-revalidate,
   * 60s failure backoff, and optional bounded wait budget so `/api/sessions` stays snappy).
   */
  async getConversationSizes(forceRefresh = false, maxWaitMs?: number): Promise<Map<string, string>> {
    const now = Date.now();
    if (!forceRefresh && this.cachedConversationSizes) {
      if (now < this.cachedConversationSizes.expiresAt) {
        return this.cachedConversationSizes.value;
      }
      // Stale-while-revalidate: serve previous snapshot immediately and refresh in background
      void this.startConversationSizesRefresh();
      return this.cachedConversationSizes.value;
    }

    const task = this.startConversationSizesRefresh();
    if (typeof maxWaitMs === 'number' && maxWaitMs >= 0) {
      const fallback = this.cachedConversationSizes?.value ?? new Map<string, string>();
      if (maxWaitMs === 0) {
        return fallback;
      }
      let timer: NodeJS.Timeout | null = null;
      try {
        return await Promise.race([
          task,
          new Promise<Map<string, string>>((resolve) => {
            timer = setTimeout(() => resolve(fallback), maxWaitMs);
          }),
        ]);
      } finally {
        if (timer) clearTimeout(timer);
      }
    }
    return task;
  }

  /**
   * Permanently deletes a single saved local conversation via official `agy conversations clean -y <id>`.
   * Validates the conversation ID strictly against CLI flag/path injection, respects maintenance lock,
   * tracks the child process in `activeChildPromises` for `waitForIdle()`, and invalidates cached sizes.
   */
  async deleteConversation(sessionId: string): Promise<void> {
    if (!isValidConversationId(sessionId)) {
      throw new ConversationCliError('无效的会话 ID 格式', 400);
    }
    if (this.maintenanceBlocked) {
      throw new ConversationCliError('正在更新 Antigravity CLI，请稍候完成后再试', 503);
    }
    try {
      await this.execAgy(['conversations', 'clean', '-y', sessionId], {
        timeout: 30_000,
        maxBuffer: 1024 * 1024,
      });
      this.cachedConversationSizes = null;
    } catch (err) {
      if (err instanceof ConversationCliError) throw err;
      const e = err as { killed?: boolean; stderr?: string; stdout?: string; message?: string };
      const rawMsg =
        (typeof e.stderr === 'string' && e.stderr.trim()) ||
        (typeof e.stdout === 'string' && e.stdout.trim()) ||
        (typeof e.message === 'string' && e.message.trim()) ||
        '删除本地会话失败';
      if (/正在更新 Antigravity CLI/i.test(rawMsg)) {
        throw new ConversationCliError('正在更新 Antigravity CLI，请稍候完成后再试', 503, { cause: err });
      }
      if (/not found/i.test(rawMsg)) {
        throw new ConversationCliError(`未找到对应的本地会话记录：${sessionId}`, 404, { cause: err });
      }
      if (e.killed) {
        this.cachedConversationSizes = null;
        throw new ConversationCliError('删除本地会话超时，请稍后刷新确认状态', 504, { cause: err });
      }
      throw new ConversationCliError(`删除本地会话失败：${rawMsg.slice(0, 400)}`, 502, { cause: err });
    }
  }

  getDefaultSessionOptions(): { configOptions: AcpConfigOption[]; modes: AcpModesState } {
    const settings = readAgySettingsFile(this.config.agySettingsPath);
    const models: AcpConfigOptionChoice[] =
      this.cachedModelOptions && this.cachedModelOptions.length > 0
        ? this.cachedModelOptions
        : [
            { value: 'gemini-4-neon', name: 'Gemini 4 Neon' },
            { value: 'gemini-4-carbon', name: 'Gemini 4 Carbon' },
            { value: 'gemini-4-argon', name: 'Gemini 4 Argon' },
            { value: 'gemini-4-hydrogen', name: 'Gemini 4 Hydrogen' },
            { value: 'gemini-3.8-flash', name: 'Gemini 3.8 Flash' },
          ];

    const prefs = extractSettingsModelPrefs(settings, models);
    const currentThought = prefs.thoughtLevel || 'high';

    const approval = typeof settings.approvalMode === 'string' ? settings.approvalMode : 'default';
    const currentModeId = approval === 'auto-edit' ? 'accept-edits' : approval === 'plan' ? 'plan' : 'default';

    const modes: AcpModesState = {
      currentModeId,
      availableModes: [
        { id: 'default', name: 'Default', description: 'Ask before edits and commands, per your permission settings.' },
        { id: 'accept-edits', name: 'Accept edits', description: 'Approve file edits in the workspace without asking.' },
        { id: 'plan', name: 'Plan', description: 'Plan carefully before executing a task.' },
      ],
    };

    const configOptions: AcpConfigOption[] = [
      {
        id: 'model',
        name: 'Model',
        category: 'model',
        type: 'select',
        currentValue: prefs.model || models[0]?.value || 'gemini-4-neon',
        options: models,
      },
      {
        id: 'thought_level',
        name: 'Thinking Level',
        category: 'thought_level',
        type: 'select',
        currentValue: ['low', 'medium', 'high', 'xhigh'].includes(currentThought) ? currentThought : 'high',
        options: [
          { value: 'low', name: 'Low' },
          { value: 'medium', name: 'Medium' },
          { value: 'high', name: 'High' },
          { value: 'xhigh', name: 'Xhigh' },
        ],
      },
    ];

    return { configOptions, modes };
  }

  async runInfoCommand(
    rawName: string,
    forceRefresh = false,
    bypassQuotaCooldown = false,
    source?: 'local' | 'cli'
  ): Promise<CliCommandResult> {
    const name = rawName.replace(/^\/+/, '').trim().toLowerCase();
    const canonical = name === 'quota' ? 'usage' : name;
    if (!ALLOWED_CLI_INFO_COMMANDS.has(canonical)) {
      throw new Error(`Unsupported CLI command: /${rawName}`);
    }

    // Fast path: read permissions directly from settings.json (<2ms instead of ~5s cold CLI boot)
    if (canonical === 'permissions') {
      return this.readLocalPermissions();
    }

    const forceCli = source === 'cli' && LOCAL_FAST_INFO_COMMANDS.has(canonical);
    const ttlMs =
      canonical === 'usage' || canonical === 'credits'
        ? this.config.quotaCacheTtlMs
        : INFO_COMMAND_TTL_MS[canonical] ?? 0;
    const now = Date.now();
    if (ttlMs > 0 && !forceCli) {
      const cached = this.infoCache.get(canonical);
      if (cached) {
        if (!forceRefresh && now < cached.expiresAt) {
          return cached.value;
        }
        // Stale-while-revalidate for read-only info tabs (excluding quota/credits which keep strict cooldowns)
        if (!forceRefresh && SWR_INFO_COMMANDS.has(canonical)) {
          if (!this.maintenanceBlocked && !this.inFlightInfo.has(canonical)) {
            void this.fetchAndCacheInfoCommand(canonical, ttlMs, false, false).catch(() => {});
          }
          return cached.value;
        }
        // Prevent direct `/api/cli/usage` or `/api/cli/credits` calls from bypassing the 60s manual cooldown
        if (
          forceRefresh &&
          !bypassQuotaCooldown &&
          (canonical === 'usage' || canonical === 'credits') &&
          now - cached.fetchedAt >= 0 &&
          now - cached.fetchedAt < QUOTA_MANUAL_COOLDOWN_MS
        ) {
          return cached.value;
        }
      }
    }

    const flightKey = forceCli ? `${canonical}:cli` : canonical;
    const existing = this.inFlightInfo.get(flightKey);
    if (existing && !forceRefresh) return existing;

    return this.fetchAndCacheInfoCommand(canonical, ttlMs, forceRefresh, forceCli);
  }

  private fetchAndCacheInfoCommand(
    canonical: string,
    ttlMs: number,
    forceRefresh: boolean,
    forceCli: boolean
  ): Promise<CliCommandResult> {
    const flightKey = forceCli ? `${canonical}:cli` : canonical;
    const startPluginEpoch = this.pluginMutationEpoch;
    const task = this.executeInfoCommand(canonical, forceRefresh, forceCli)
      .then((res) => {
        const epochSafe =
          !PLUGIN_DEPENDENT_INFO_COMMANDS.has(canonical) || startPluginEpoch === this.pluginMutationEpoch;
        if (ttlMs > 0 && res.status === 'SUCCESS' && epochSafe) {
          const ts = Date.now();
          this.infoCache.set(canonical, { value: res, fetchedAt: ts, expiresAt: ts + ttlMs });
        }
        return res;
      })
      .finally(() => {
        if (this.inFlightInfo.get(flightKey) === task) {
          this.inFlightInfo.delete(flightKey);
        }
      });

    this.inFlightInfo.set(flightKey, task);
    return task;
  }

  private readLocalPermissions(): CliCommandResult {
    const settings = readAgySettingsFile(this.config.agySettingsPath);
    const perms = (settings.permissions && typeof settings.permissions === 'object'
      ? settings.permissions
      : {}) as { allow?: string[]; deny?: string[]; ask?: string[] };
    const allow = Array.isArray(perms.allow) ? perms.allow : [];
    const deny = Array.isArray(perms.deny) ? perms.deny : [];
    const ask = Array.isArray(perms.ask) ? perms.ask : [];
    const lines = [
      ...allow.map((r) => `global\tallow\t${r}`),
      ...deny.map((r) => `global\tdeny\t${r}`),
      ...ask.map((r) => `global\task\t${r}`),
    ];
    return {
      command: 'permissions',
      status: 'SUCCESS',
      source: 'local',
      fetchedAt: new Date().toISOString(),
      response: lines.join('\n'),
      data: {
        settingsPath: this.config.agySettingsPath,
        approvalMode: settings.approvalMode ?? 'default',
        permissions: [{ scope: 'global', allow, deny, ask }],
      },
    };
  }

  private async runFastSubcommand(command: string, args: string[], maxChars = 80_000): Promise<CliCommandResult> {
    const { stdout } = await this.execAgy(args, {
      timeout: 15_000,
      maxBuffer: 4 * 1024 * 1024,
    });
    const trimmed = stdout.trim();
    const response =
      trimmed.length > maxChars
        ? `${trimmed.slice(0, maxChars)}\n\n... [已截断，完整内容超过 ${maxChars} 字符]`
        : trimmed || `(无内容)`;
    return {
      command,
      status: 'SUCCESS',
      source: 'cli',
      fetchedAt: new Date().toISOString(),
      response,
    };
  }

  private async getEnabledPluginsForLocalScan(forceRefresh: boolean): Promise<PluginInfo[]> {
    try {
      const snap = await this.getPluginListSnapshot(forceRefresh);
      return snap.plugins.filter((p) => p.enabled);
    } catch {
      return [];
    }
  }

  private async executeInfoCommand(
    canonical: string,
    forceRefresh = false,
    forceCli = false
  ): Promise<CliCommandResult> {
    if (canonical === 'plugin') {
      const snap = await this.getPluginListSnapshot(forceRefresh || forceCli);
      return this.buildPluginCommandResult(snap);
    }

    // Local fast path (<20ms) for hooks / agents / skills unless caller explicitly asks for CLI cross-check
    if (!forceCli && (canonical === 'hooks' || canonical === 'agents' || canonical === 'skills')) {
      const roots = resolveCustomizationRoots(this.config.agySettingsPath);
      const enabledPlugins = await this.getEnabledPluginsForLocalScan(forceRefresh);
      if (canonical === 'hooks') {
        return scanLocalHooks(roots, enabledPlugins, sanitizeMcpCommandOrUrl);
      }
      if (canonical === 'agents') {
        return scanLocalAgents(roots, enabledPlugins);
      }
      return scanLocalSkills(roots, enabledPlugins);
    }

    // Direct non-print subcommands skip full language server & cloud bootstrap (3x-20x faster)
    if (canonical === 'changelog') {
      return this.runFastSubcommand('changelog', ['changelog'], 60_000);
    }
    if (canonical === 'agents') {
      return this.runFastSubcommand('agents', ['agents']);
    }

    let stdout: string;
    let stderr: string;
    try {
      const res = await this.execAgy(['-p', `/${canonical}`, '--output-format', 'json'], {
        timeout: 30_000,
        maxBuffer: 4 * 1024 * 1024,
      });
      stdout = res.stdout;
      stderr = res.stderr;
    } catch (err) {
      const e = err as { killed?: boolean; signal?: string; stdout?: string; stderr?: string; message?: string };
      const errStdout = typeof e.stdout === 'string' ? e.stdout : '';
      const errStderr = typeof e.stderr === 'string' ? e.stderr : '';
      const parsedErr = parseLastJsonLine(errStdout);
      if (parsedErr) {
        return {
          command: canonical,
          status: String(parsedErr.status || 'ERROR'),
          source: 'cli',
          fetchedAt: new Date().toISOString(),
          response: String(parsedErr.response || ''),
          error: typeof parsedErr.error === 'string' ? parsedErr.error : errStderr.trim() || e.message,
        };
      }
      const hint = e.killed
        ? `agy -p /${canonical} 超时（请检查代理配置 AGY_PROXY / HTTP_PROXY，当前代理: ${this.config.proxySummary}）`
        : errStderr.trim() || e.message || `Failed to run /${canonical}`;
      throw new Error(hint, { cause: err });
    }

    const parsed = parseLastJsonLine(stdout);
    if (!parsed) {
      return {
        command: canonical,
        status: 'ERROR',
        source: 'cli',
        fetchedAt: new Date().toISOString(),
        response: stdout.trim(),
        error: stderr.trim() || 'Unable to parse CLI JSON response',
      };
    }

    const commandObj = parsed.command as { name?: string; data?: unknown } | undefined;
    const rawResult: CliCommandResult = {
      command: commandObj?.name || canonical,
      status: String(parsed.status || 'SUCCESS'),
      source: 'cli',
      fetchedAt: new Date().toISOString(),
      response: String(parsed.response || ''),
      data: commandObj?.data,
      error: typeof parsed.error === 'string' ? parsed.error : undefined,
    };
    return canonical === 'hooks' ? sanitizeCliHooksResult(rawResult) : rawResult;
  }

  /**
   * Passively returns the last fetched usage summary from memory without spawning `agy`.
   */
  getCachedUsage(): UsageSummary | null {
    return this.cachedUsage?.value ?? null;
  }

  /**
   * Returns the latest valid cached usage along with the timestamp (`startedAtMs`) when its
   * `/usage` query was initiated (before `/credits` completed), so deferred turn-end settles
   * never mistake a pre-finish fetch whose `/credits` resolved late for a post-finish refresh.
   */
  getCachedUsageSnapshot(): { usage: UsageSummary; startedAtMs: number } | null {
    if (!this.cachedUsage || this.cachedUsage.value.error) return null;
    return { usage: this.cachedUsage.value, startedAtMs: this.cachedUsage.startedAtMs };
  }

  /**
   * Returns how many milliseconds remain until the next passive `/usage` refresh is eligible
   * (0 if stale/eligible now), using the same TTL, optional shorter Option B settle cooldown,
   * upstream error backoff, and clock-rollback rules as `refreshUsageIfStale`.
   */
  getNextPassiveUsageRefreshDelayMs(opts?: { minCooldownMs?: number }): number {
    const now = Date.now();
    const hasError = Boolean(this.cachedUsage?.value.error);
    const requestedMinMs = opts?.minCooldownMs;
    const useShorterSettle =
      !hasError &&
      typeof requestedMinMs === 'number' &&
      Number.isFinite(requestedMinMs) &&
      requestedMinMs < this.config.quotaCacheTtlMs;
    const effectiveCooldownMs = useShorterSettle
      ? Math.min(this.config.quotaCacheTtlMs, Math.max(QUOTA_MANUAL_COOLDOWN_MS, requestedMinMs))
      : this.config.quotaCacheTtlMs;

    let waitMs = 0;
    if (this.cachedUsage) {
      if (useShorterSettle) {
        const fetchedAtMs = Date.parse(this.cachedUsage.value.fetchedAt || '');
        if (Number.isFinite(fetchedAtMs)) {
          const age = now - fetchedAtMs;
          if (age >= 0 && age < effectiveCooldownMs) {
            waitMs = Math.max(waitMs, effectiveCooldownMs - age);
          }
        }
      } else if (this.cachedUsage.expiresAt > now) {
        const ttlRemaining = this.cachedUsage.expiresAt - now;
        if (ttlRemaining <= this.config.quotaCacheTtlMs) {
          waitMs = Math.max(waitMs, ttlRemaining);
        }
      }
    }
    if (this.lastUsageAttemptAt > 0) {
      const elapsed = now - this.lastUsageAttemptAt;
      if (elapsed >= 0 && elapsed < effectiveCooldownMs) {
        waitMs = Math.max(waitMs, effectiveCooldownMs - elapsed);
      }
    }
    return Math.max(0, waitMs);
  }

  /**
   * Passively refreshes `/usage` when both the cache window and attempt backoff have elapsed
   * and no fetch is in flight. By default requires the full `quotaCacheTtlMs` (5 min);
   * callers may pass a shorter `minCooldownMs` (clamped to >= 60s manual cooldown, and only
   * honored when the last cached result succeeded so upstream errors always keep full backoff).
   * Skipping `/credits` cuts cold `agy -p` launches in half.
   */
  async refreshUsageIfStale(opts?: { minCooldownMs?: number }): Promise<UsageSummary | null> {
    const now = Date.now();
    const hasError = Boolean(this.cachedUsage?.value.error);
    const requestedMinMs = opts?.minCooldownMs;
    const useShorterSettle =
      !hasError &&
      typeof requestedMinMs === 'number' &&
      Number.isFinite(requestedMinMs) &&
      requestedMinMs < this.config.quotaCacheTtlMs;
    const effectiveCooldownMs = useShorterSettle
      ? Math.min(this.config.quotaCacheTtlMs, Math.max(QUOTA_MANUAL_COOLDOWN_MS, requestedMinMs))
      : this.config.quotaCacheTtlMs;

    if (this.cachedUsage) {
      if (useShorterSettle) {
        const fetchedAtMs = Date.parse(this.cachedUsage.value.fetchedAt || '');
        if (Number.isFinite(fetchedAtMs) && now - fetchedAtMs >= 0 && now - fetchedAtMs < effectiveCooldownMs) {
          return null;
        }
      } else if (now < this.cachedUsage.expiresAt) {
        return null;
      }
    }
    const elapsed = now - this.lastUsageAttemptAt;
    if (this.lastUsageAttemptAt > 0 && elapsed >= 0 && elapsed < effectiveCooldownMs) {
      return null;
    }
    if (this.inFlightUsage) {
      return null;
    }
    return this.getUsage(useShorterSettle, false);
  }

  private extractCreditsFromResult(
    res: CliCommandResult | null | undefined
  ): { remaining: number; upgradeUri?: string } | undefined {
    if (!res || res.status !== 'SUCCESS') return undefined;
    const cdata = res.data as { remaining_credits?: number; upgrade_uri?: string } | undefined;
    if (cdata && typeof cdata.remaining_credits === 'number') {
      return {
        remaining: cdata.remaining_credits,
        upgradeUri: cdata.upgrade_uri,
      };
    }
    return undefined;
  }

  /**
   * Fetches AI Credits independently of passive `/usage` refreshes using its own TTL and 60s
   * manual cooldown so passive turn-end quota refreshes never short-circuit explicit Credits queries (R01-13).
   * Shared by both cold and warm cache paths so transient `/credits` failures always use 15s backoff
   * instead of being cached for the full normal TTL as an empty balance (R08-10).
   */
  private async ensureCredits(
    forceRefresh: boolean
  ): Promise<{ ok: boolean; value: { remaining: number; upgradeUri?: string } | undefined; error?: string }> {
    const now = Date.now();
    if (this.cachedCredits) {
      if (!forceRefresh && now < this.cachedCredits.expiresAt) {
        return {
          ok: !this.cachedCredits.isError,
          value: this.cachedCredits.value,
          error: this.cachedCredits.error,
        };
      }
      if (this.cachedCredits.isError && now < this.cachedCredits.expiresAt) {
        return {
          ok: false,
          value: this.cachedCredits.value,
          error: this.cachedCredits.error,
        };
      }
      const ageMs = now - this.cachedCredits.fetchedAt;
      if (forceRefresh && !this.cachedCredits.isError && ageMs >= 0 && ageMs < QUOTA_MANUAL_COOLDOWN_MS) {
        return {
          ok: true,
          value: this.cachedCredits.value,
          error: this.cachedCredits.error,
        };
      }
    }
    if (this.inFlightCredits) return this.inFlightCredits;

    const task = this.runInfoCommand('credits', true, true)
      .then((res) => {
        const ts = Date.now();
        if (res.status === 'SUCCESS') {
          const parsed = this.extractCreditsFromResult(res);
          // Cache even `undefined` for accounts without Credits so subsequent calls respect TTL & 60s cooldown (R14-04)
          this.cachedCredits = {
            value: parsed,
            error: undefined,
            fetchedAt: ts,
            expiresAt: ts + this.config.quotaCacheTtlMs,
            isError: false,
          };
          return { ok: true, value: parsed };
        }
        const errMsg = res.error || 'Failed to read /credits';
        const preserved = this.cachedCredits?.value;
        this.cachedCredits = {
          value: preserved,
          error: errMsg,
          fetchedAt: ts,
          expiresAt: ts + 15_000,
          isError: true,
        };
        return { ok: false, value: preserved, error: errMsg };
      })
      .catch((err) => {
        const ts = Date.now();
        const errMsg = err instanceof Error ? err.message : String(err);
        const preserved = this.cachedCredits?.value;
        this.cachedCredits = {
          value: preserved,
          error: errMsg,
          fetchedAt: ts,
          expiresAt: ts + 15_000,
          isError: true,
        };
        return { ok: false, value: preserved, error: errMsg };
      })
      .finally(() => {
        if (this.inFlightCredits === task) {
          this.inFlightCredits = null;
        }
      });

    this.inFlightCredits = task;
    return task;
  }

  private mergeCreditsIntoCache(
    summary: UsageSummary,
    creditsResult: { ok: boolean; value: { remaining: number; upgradeUri?: string } | undefined; error?: string }
  ): UsageSummary {
    const merged: UsageSummary = { ...summary };
    if (creditsResult.ok) {
      // Authoritative success: update or explicitly clear old stale balance when account has no remaining_credits (R11-09)
      if (creditsResult.value) {
        merged.credits = creditsResult.value;
      } else {
        delete merged.credits;
      }
      delete merged.creditsError;
    } else {
      const preserved = creditsResult.value ?? summary.credits;
      if (preserved) {
        merged.credits = preserved;
      }
      if (creditsResult.error) {
        merged.creditsError = creditsResult.error;
      }
    }

    if (this.cachedUsage && !this.cachedUsage.value.error) {
      const updatedCached: UsageSummary = { ...this.cachedUsage.value };
      if (creditsResult.ok) {
        if (creditsResult.value) {
          updatedCached.credits = creditsResult.value;
        } else {
          delete updatedCached.credits;
        }
        delete updatedCached.creditsError;
      } else {
        const preserved = creditsResult.value ?? updatedCached.credits;
        if (preserved) {
          updatedCached.credits = preserved;
        }
        if (creditsResult.error) {
          updatedCached.creditsError = creditsResult.error;
        }
      }
      this.cachedUsage = {
        ...this.cachedUsage,
        value: updatedCached,
      };
    }
    return merged;
  }

  async getUsage(forceRefresh = false, includeCredits = true): Promise<UsageSummary> {
    const now = Date.now();
    // Enforce a minimum 60s cooldown on valid cached quota even for manual refreshes
    // to avoid hammering cloud quota endpoints from rapid clicks or multiple tabs.
    if (this.cachedUsage) {
      const isValid = !this.cachedUsage.value.error;
      const ageMs = now - new Date(this.cachedUsage.value.fetchedAt).getTime();
      const canReuseQuota =
        (!forceRefresh && now < this.cachedUsage.expiresAt) ||
        (forceRefresh && isValid && Number.isFinite(ageMs) && ageMs >= 0 && ageMs < QUOTA_MANUAL_COOLDOWN_MS);
      if (canReuseQuota) {
        if (!includeCredits) {
          return this.cachedUsage.value;
        }
        const creditsResult = await this.ensureCredits(forceRefresh);
        return this.mergeCreditsIntoCache(this.cachedUsage.value, creditsResult);
      }
    }

    if (this.inFlightUsage) {
      if (!includeCredits || this.inFlightUsageIncludesCredits) {
        return this.inFlightUsage;
      }
      const [baseSummary, creditsResult] = await Promise.all([
        this.inFlightUsage,
        this.ensureCredits(forceRefresh),
      ]);
      return this.mergeCreditsIntoCache(baseSummary, creditsResult);
    }

    const prevValid = this.cachedUsage && !this.cachedUsage.value.error ? this.cachedUsage.value : null;
    const prevValidStartedAtMs =
      this.cachedUsage && !this.cachedUsage.value.error ? this.cachedUsage.startedAtMs : 0;
    const prevCreditsEntry = this.cachedCredits;
    const fetchStartedAtMs = now;
    this.lastUsageAttemptAt = now;
    this.inFlightUsageIncludesCredits = includeCredits;

    const task = this.fetchUsageAndCredits(includeCredits, forceRefresh)
      .then((summary) => {
        if (summary.error) {
          // Preserve last known valid quota buckets when a refresh fails, and use a short 15s negative cache
          const merged: UsageSummary = prevValid
            ? {
                ...prevValid,
                fetchedAt: prevValid.fetchedAt,
                error: summary.error,
              }
            : summary;
          this.cachedUsage = {
            value: merged,
            expiresAt: Date.now() + 15_000,
            startedAtMs: prevValidStartedAtMs,
          };
          return merged;
        }
        // Real executions update `this.cachedCredits` inside `ensureCredits`; this fallback only handles
        // test doubles that override `fetchUsageAndCredits` directly without calling `ensureCredits`.
        if (
          includeCredits &&
          this.cachedCredits === prevCreditsEntry &&
          (!prevCreditsEntry ||
            summary.credits !== prevCreditsEntry.value ||
            summary.creditsError !== prevCreditsEntry.error)
        ) {
          const ts = Date.now();
          const hasCreditsErr = Boolean(summary.creditsError);
          this.cachedCredits = {
            value: summary.credits,
            error: summary.creditsError,
            fetchedAt: ts,
            expiresAt: ts + (hasCreditsErr ? 15_000 : this.config.quotaCacheTtlMs),
            isError: hasCreditsErr,
          };
        }
        const authoritativeNoCredits =
          includeCredits && Boolean(this.cachedCredits && !this.cachedCredits.isError && !summary.credits && !this.cachedCredits.value);
        const attachedCredits = authoritativeNoCredits
          ? undefined
          : summary.credits ?? this.cachedCredits?.value ?? prevValid?.credits;
        const activeCreditsError =
          includeCredits
            ? summary.creditsError ?? (this.cachedCredits?.isError ? this.cachedCredits.error : undefined)
            : this.cachedCredits?.isError && Date.now() < this.cachedCredits.expiresAt
              ? this.cachedCredits.error
              : undefined;
        const mergedSuccess: UsageSummary = { ...summary };
        if (authoritativeNoCredits) {
          delete mergedSuccess.credits;
        } else if (!mergedSuccess.credits && attachedCredits) {
          mergedSuccess.credits = attachedCredits;
        }
        if (activeCreditsError) {
          mergedSuccess.creditsError = activeCreditsError;
        } else {
          delete mergedSuccess.creditsError;
        }
        this.cachedUsage = {
          value: mergedSuccess,
          expiresAt: Date.now() + this.config.quotaCacheTtlMs,
          startedAtMs: fetchStartedAtMs,
        };
        return mergedSuccess;
      })
      .finally(() => {
        if (this.inFlightUsage === task) {
          this.inFlightUsage = null;
          this.inFlightUsageIncludesCredits = false;
        }
      });

    this.inFlightUsage = task;
    return task;
  }

  private async fetchUsageAndCredits(includeCredits = true, forceRefresh = false): Promise<UsageSummary> {
    const [usageRes, creditsRes] = await Promise.allSettled([
      this.runInfoCommand('usage', true, true),
      includeCredits ? this.ensureCredits(forceRefresh) : Promise.resolve(null),
    ]);

    const fetchedAt = new Date().toISOString();
    const summary: UsageSummary = {
      fetchedAt,
      groups: [],
    };

    if (usageRes.status === 'fulfilled' && usageRes.value.status === 'SUCCESS') {
      const data = usageRes.value.data as
        | {
            description?: string;
            groups?: Array<{
              name?: string;
              description?: string;
              buckets?: Array<{
                id?: string;
                name?: string;
                window?: string;
                remaining_fraction?: number;
                reset_time?: string;
                description?: string;
              }>;
            }>;
          }
        | undefined;

      summary.description = data?.description;
      const groups: QuotaGroup[] = (data?.groups || []).map((g) => ({
        name: g.name || 'Models',
        description: g.description,
        buckets: (g.buckets || []).map((b): QuotaBucket => {
          const frac = typeof b.remaining_fraction === 'number' ? b.remaining_fraction : 0;
          return {
            id: b.id || '',
            name: b.name || '',
            window: b.window || '',
            remainingFraction: frac,
            remainingPercent: Math.round(frac * 1000) / 10,
            resetTime: b.reset_time || '',
            description: b.description,
          };
        }),
      }));
      summary.groups = groups;

      const allBuckets = groups.flatMap((g) => g.buckets);
      summary.gemini5h = allBuckets.find((b) => b.id === 'gemini-5h');
      summary.geminiWeekly = allBuckets.find((b) => b.id === 'gemini-weekly');
      summary.thirdParty5h = allBuckets.find((b) => b.id === '3p-5h');
      summary.thirdPartyWeekly = allBuckets.find((b) => b.id === '3p-weekly');
    } else {
      const errMsg =
        usageRes.status === 'rejected'
          ? usageRes.reason instanceof Error
            ? usageRes.reason.message
            : String(usageRes.reason)
          : usageRes.value.error || 'Failed to read /usage';
      summary.error = errMsg;
    }

    if (creditsRes.status === 'fulfilled' && creditsRes.value) {
      if (creditsRes.value.value) {
        summary.credits = creditsRes.value.value;
      }
      if (creditsRes.value.error) {
        summary.creditsError = creditsRes.value.error;
      }
    }

    return summary;
  }
}

function parseLastJsonLine(stdout: string): Record<string, unknown> | null {
  const lines = stdout
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i--) {
    try {
      const parsed = JSON.parse(lines[i]);
      if (parsed && typeof parsed === 'object') return parsed as Record<string, unknown>;
    } catch {
      // continue scanning backwards
    }
  }
  return null;
}

export function parseAgyModelsOutput(stdout: string): AcpConfigOptionChoice[] {
  const seen = new Set<string>();
  const out: AcpConfigOptionChoice[] = [];
  for (const line of stdout.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || !trimmed.includes('\t')) continue;
    const [rawSlug, rawLabel] = trimmed.split('\t').map((s) => s.trim());
    if (!rawSlug || !rawLabel) continue;
    // Group effort-suffixed slugs (e.g. gemini-4-neon-high -> gemini-4-neon) matching ACP configOptions
    const effortSuffix = rawSlug.match(/^(.*)-(low|medium|high|xhigh|max)$/i);
    const isFixedEffortModel = /gpt-oss/i.test(rawSlug);
    const baseSlug = effortSuffix && !isFixedEffortModel ? effortSuffix[1] : rawSlug;
    const baseLabel =
      effortSuffix && !isFixedEffortModel
        ? rawLabel.replace(/\s*\((low|medium|high|xhigh|extra|max)\)\s*$/i, '').trim()
        : rawLabel;

    if (seen.has(baseSlug)) continue;
    seen.add(baseSlug);
    out.push({ value: baseSlug, name: baseLabel || baseSlug });
  }
  return out;
}

/**
 * Parses `agy conversations list` tabular stdout into a `sessionId -> size` map (e.g. `"43.1 MB"`).
 */
export function parseConversationsListSizes(stdout: string): Map<string, string> {
  const sizes = new Map<string, string>();
  for (const line of stdout.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const match = trimmed.match(
      /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|[a-zA-Z0-9_-]{8,})\s+(\d+(?:\.\d+)?\s*(?:B|KB|MB|GB|TB))\s+\d{4}-\d{2}-\d{2}\s+/i
    );
    if (!match) continue;
    const id = match[1];
    const size = match[2].replace(/\s+/, ' ').toUpperCase();
    sizes.set(id, size);
  }
  return sizes;
}

function normalizeThoughtLevelValue(raw: string): string | undefined {
  const lower = raw.trim().toLowerCase();
  if (lower === 'extra' || lower === 'max' || lower === 'xhigh') return 'xhigh';
  if (lower === 'low' || lower === 'medium' || lower === 'high') return lower;
  return undefined;
}

/**
 * Extracts preferred base ACP `model` slug and `thoughtLevel` from Antigravity CLI `settings.json`.
 * Handles both display labels (`"Gemini 4 Neon (XHigh)"`), suffixed slugs (`"gemini-4-neon-xhigh"`),
 * fixed-effort slugs (`"gpt-oss-120b-medium"`), and standalone effort keys (`thoughtLevel` / `effort`).
 */
export function extractSettingsModelPrefs(
  settings: Record<string, unknown>,
  availableModels?: AcpConfigOptionChoice[]
): { model?: string; thoughtLevel?: string } {
  const configuredModel = typeof settings.model === 'string' ? settings.model.trim() : '';
  const isFixedEffortModel = /gpt-oss/i.test(configuredModel);

  let thoughtLevel: string | undefined;
  const parenEffort = configuredModel.match(/\((low|medium|high|xhigh|extra|max)\)\s*$/i);
  if (parenEffort && !isFixedEffortModel) {
    thoughtLevel = normalizeThoughtLevelValue(parenEffort[1]);
  } else if (!isFixedEffortModel) {
    const slugEffort = configuredModel.match(/-(low|medium|high|xhigh|max)$/i);
    if (slugEffort) {
      thoughtLevel = normalizeThoughtLevelValue(slugEffort[1]);
    }
  }

  if (!thoughtLevel) {
    for (const key of ['thoughtLevel', 'thinkingLevel', 'reasoningEffort', 'effort']) {
      const val = settings[key];
      if (typeof val === 'string' && val.trim()) {
        const normalized = normalizeThoughtLevelValue(val);
        if (normalized) {
          thoughtLevel = normalized;
          break;
        }
      }
    }
  }

  let model: string | undefined;
  if (configuredModel) {
    const baseModel = isFixedEffortModel
      ? configuredModel
      : configuredModel
          .replace(/\s*\((low|medium|high|xhigh|extra|max)\)\s*$/i, '')
          .replace(/-(low|medium|high|xhigh|max)$/i, '')
          .trim();

    if (availableModels && availableModels.length > 0) {
      const lowerFull = configuredModel.toLowerCase();
      const lowerBase = baseModel.toLowerCase();
      const matched = availableModels.find(
        (m) =>
          m.value.toLowerCase() === lowerFull ||
          m.value.toLowerCase() === lowerBase ||
          m.name.toLowerCase() === lowerFull ||
          m.name.toLowerCase() === lowerBase ||
          lowerFull.startsWith(`${m.name.toLowerCase()} `)
      );
      if (matched) model = matched.value;
    } else if (/^[a-z0-9][a-z0-9._-]+$/i.test(baseModel)) {
      model = baseModel.toLowerCase();
    }
  }

  return { model, thoughtLevel };
}

const ANSI_ESCAPE_RE = new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*m`, 'g');
const MCP_EMPTY_MESSAGE_RE = /^no mcp servers configured\.?$/i;
const MCP_TABLE_HEADER_RE = /^NAME\s+TYPE\s+STATUS(?:\s+.+)?$/i;
const MCP_TABLE_DIVIDER_RE = /^[-=\s]+$/;
const MCP_TABLE_ROW_RE = /^(\S+)\s+(\S+)\s+(\S+)(?:\s+(.*))?$/;
const MCP_HEADERLESS_ROW_RE = /^(\S+)\s+(stdio|http|https|sse|streamable-http)\s+(enabled|disabled)(?:\s+(.*))?$/i;
const MCP_JSON_SENSITIVE_KEY_RE = /(token|secret|password|passwd|apikey|api_key|authorization|cookie|credential|private_?key)/i;
const MCP_JSON_SENSITIVE_CONTAINERS = new Set(['env', 'headers', 'httpheaders']);
const MCP_SERVER_MAP_KEYS = new Set(['mcpservers']);
const MCP_SECRET_FLAG_ONLY_RE = /^--(?:api[-_]?key|apikey|token|access[-_]?token|auth[-_]?token|secret|password|passwd|bearer|credential|private[-_]?key)$/i;
const MCP_SECRET_FLAG_EQ_ARG_RE = /^(--(?:api[-_]?key|apikey|token|access[-_]?token|auth[-_]?token|secret|password|passwd|bearer|credential|private[-_]?key)=)(.*)$/is;
const MCP_ENV_FLAG_QUOTED_ASSIGN_RE = /^((?:--env|-e)=)(["'])(.+)\2$/is;
const MCP_ENV_ASSIGN_ARG_RE = /^((?:(?:--env|-e)=)?(?:[A-Za-z_][A-Za-z0-9_]*)?(?:token|secret|password|passwd|apikey|api_key|authorization|cookie|credential|private_?key|access_?key)[A-Za-z0-9_]*=)(.*)$/is;
const MCP_SENSITIVE_HEADER_ARG_RE = /^((?:authorization|cookie|[a-z0-9_-]*(?:api[-_]?key|token|secret|password|credential))\s*:\s*(?:(?:bearer|basic|token|digest|apikey)\s+)?)(.*)$/is;
const MCP_SENSITIVE_HEADER_BARE_NAME_RE = /^(?:authorization|cookie|[a-z0-9_-]*(?:api[-_]?key|token|secret|password|credential))$/i;
const MCP_AUTH_SCHEME_RE = /^(?:bearer|basic|token|digest|apikey)$/i;
const MCP_HEADER_COLON_OR_SCHEME_RE = /^([^:\s]+)\s*:(?:\s*(bearer|basic|token|digest|apikey))?$/i;
const MCP_COLON_SCHEME_RE = /^:(bearer|basic|token|digest|apikey)$/i;
const MCP_HEADER_FLAG_ONLY_RE = /^(?:-H|--header)$/i;
const MCP_HEADER_FLAG_EQ_RE = /^((?:-H|--header)=)(.*)$/is;
const MCP_URL_PREFIX_RE = /^(?:https?|wss?):\/\//i;
const MAX_MCP_RAW_CHARS = 40_000;

/**
 * Tokens that unambiguously start a new known secret-bearing option, sensitive header, or MCP URL
 * after an empty-value header (e.g. `-H X-Empty: -H "X-Custom: ..."`).
 * Deliberately does NOT match arbitrary `--long-flag` shapes so credentials starting with `-` / `--`
 * (valid per RFC 6750 §2.1) are never left unredacted (R37-01).
 */
function isEmptyHeaderBarrier(token: string, hasFollowingToken: boolean): boolean {
  const trimmed = token.trim();
  if (MCP_URL_PREFIX_RE.test(trimmed)) return true;
  if (MCP_HEADER_FLAG_EQ_RE.test(trimmed) || MCP_SECRET_FLAG_EQ_ARG_RE.test(trimmed)) return true;
  if (hasFollowingToken && (MCP_HEADER_FLAG_ONLY_RE.test(trimmed) || MCP_SECRET_FLAG_ONLY_RE.test(trimmed))) {
    return true;
  }
  const headerLead = trimmed.match(MCP_HEADER_COLON_OR_SCHEME_RE);
  return Boolean(headerLead && MCP_SENSITIVE_HEADER_BARE_NAME_RE.test(headerLead[1]));
}

export function isValidMcpServerName(name: string): boolean {
  if (typeof name !== 'string') return false;
  if (!name || name.startsWith('-')) return false;
  return MCP_SERVER_NAME_RE.test(name);
}

function redactUrlSecrets(raw: string): string {
  let out = raw;
  // 1. Embedded URL credentials: https://user:pass@host/mcp
  out = out.replace(/([a-zA-Z][a-zA-Z0-9+.-]*:\/\/)([^/\s@]+:[^/\s@]+)@/g, '$1***:***@');
  // 2. Sensitive URL query params: ?api_key=xxx&token=yyy (preserves subsequent &foo=bar params)
  out = out.replace(
    /([?&](?:api[_-]?key|apikey|token|access[_-]?token|auth[_-]?token|secret|password|passwd|key|credential|bearer)=)([^&#\s]+)/gi,
    '$1[REDACTED]'
  );
  return out;
}

function redactHeaderValueString(raw: string): string {
  if (MCP_URL_PREFIX_RE.test(raw.trim())) {
    return redactUrlSecrets(raw);
  }
  const colonIdx = raw.indexOf(':');
  if (colonIdx > 0) {
    const headerName = raw.slice(0, colonIdx).trim();
    const rest = raw.slice(colonIdx + 1).trim();
    const schemeMatch = rest.match(/^(bearer|basic|token|digest|apikey)\s+/i);
    if (schemeMatch) {
      return `${headerName}: ${schemeMatch[1]} [REDACTED]`;
    }
    return `${headerName}: [REDACTED]`;
  }
  return redactUrlSecrets(raw);
}

/**
 * Redacts a single complete CLI argument (either a discrete JSON `args` element
 * or a shell-tokenized segment with outer quotes already stripped).
 */
function redactSingleMcpToken(token: string): string {
  const flagEqMatch = token.match(MCP_SECRET_FLAG_EQ_ARG_RE);
  if (flagEqMatch) {
    return `${flagEqMatch[1]}[REDACTED]`;
  }
  const headerEqMatch = token.match(MCP_HEADER_FLAG_EQ_RE);
  if (headerEqMatch) {
    const val = headerEqMatch[2];
    if (val.length >= 2 && ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'")))) {
      const q = val[0];
      return `${headerEqMatch[1]}${q}${redactHeaderValueString(val.slice(1, -1))}${q}`;
    }
    return `${headerEqMatch[1]}${redactHeaderValueString(val)}`;
  }
  const envQuotedMatch = token.match(MCP_ENV_FLAG_QUOTED_ASSIGN_RE);
  if (envQuotedMatch) {
    const innerRedacted = redactSingleMcpToken(envQuotedMatch[3]);
    return `${envQuotedMatch[1]}${envQuotedMatch[2]}${innerRedacted}${envQuotedMatch[2]}`;
  }
  const envAssignMatch = token.match(MCP_ENV_ASSIGN_ARG_RE);
  if (envAssignMatch) {
    return `${envAssignMatch[1]}[REDACTED]`;
  }
  const headerArgMatch = token.match(MCP_SENSITIVE_HEADER_ARG_RE);
  if (headerArgMatch) {
    return `${headerArgMatch[1]}[REDACTED]`;
  }
  return redactUrlSecrets(token);
}

function consumeJsonSchemeCredential(args: unknown[], credIdx: number, out: unknown[]): number {
  if (credIdx >= args.length) return credIdx - 1;
  const cred = args[credIdx];
  if (typeof cred === 'string') {
    const trimmed = cred.trim();
    if (MCP_URL_PREFIX_RE.test(trimmed)) {
      return credIdx - 1;
    }
    // Fail closed when a token immediately after an auth scheme also looks like a known multi-token secret/header flag:
    // redact the token itself AND continue redacting its payload so neither interpretation can leak (R37-01).
    if (MCP_SECRET_FLAG_ONLY_RE.test(trimmed)) {
      out.push('[REDACTED]');
      if (credIdx + 1 < args.length) {
        const after = args[credIdx + 1];
        if (!(typeof after === 'string' && isEmptyHeaderBarrier(after, credIdx + 2 < args.length))) {
          out.push('[REDACTED]');
          return credIdx + 1;
        }
      }
      return credIdx;
    }
    if (MCP_HEADER_FLAG_ONLY_RE.test(trimmed)) {
      out.push('[REDACTED]');
      if (credIdx + 1 < args.length) {
        const after = args[credIdx + 1];
        if (!(typeof after === 'string' && isEmptyHeaderBarrier(after, credIdx + 2 < args.length))) {
          return consumeJsonHeaderFlagValue(args, credIdx + 1, out);
        }
      }
      return credIdx;
    }
    const nestedLead = trimmed.match(MCP_HEADER_COLON_OR_SCHEME_RE);
    if (nestedLead && MCP_SENSITIVE_HEADER_BARE_NAME_RE.test(nestedLead[1])) {
      out.push('[REDACTED]');
      return consumeJsonHeaderTail(args, credIdx + 1, Boolean(nestedLead[2]), out);
    }
  }
  out.push('[REDACTED]');
  return credIdx;
}

function consumeJsonHeaderTail(
  args: unknown[],
  nextIdx: number,
  schemeAlreadyConsumed: boolean,
  out: unknown[]
): number {
  if (nextIdx >= args.length) return nextIdx - 1;
  if (schemeAlreadyConsumed) {
    return consumeJsonSchemeCredential(args, nextIdx, out);
  }
  const maybeNext = args[nextIdx];
  if (typeof maybeNext === 'string') {
    const trimmedNext = maybeNext.trim();
    if (isEmptyHeaderBarrier(trimmedNext, nextIdx + 1 < args.length)) {
      return nextIdx - 1;
    }
    if (MCP_AUTH_SCHEME_RE.test(trimmedNext) && nextIdx + 1 < args.length) {
      out.push(maybeNext);
      return consumeJsonSchemeCredential(args, nextIdx + 1, out);
    }
  }
  out.push('[REDACTED]');
  return nextIdx;
}

function consumeJsonHeaderFlagValue(args: unknown[], valIdx: number, out: unknown[]): number {
  const next = args[valIdx];
  if (typeof next !== 'string') {
    out.push('[REDACTED]');
    return valIdx;
  }
  const trimmedNext = next.trim();
  const colonOrScheme = trimmedNext.match(MCP_HEADER_COLON_OR_SCHEME_RE);
  if (colonOrScheme && valIdx + 1 < args.length) {
    const [, hdrName, scheme] = colonOrScheme;
    if (!scheme) {
      const following = args[valIdx + 1];
      if (typeof following === 'string' && isEmptyHeaderBarrier(following, valIdx + 2 < args.length)) {
        out.push(next);
        return valIdx;
      }
    }
    out.push(scheme ? `${hdrName}: ${scheme}` : `${hdrName}:`);
    return consumeJsonHeaderTail(args, valIdx + 1, Boolean(scheme), out);
  }
  if (!trimmedNext.includes(':') && valIdx + 1 < args.length && typeof args[valIdx + 1] === 'string') {
    const colonItem = (args[valIdx + 1] as string).trim();
    if (colonItem === ':') {
      out.push(next);
      out.push(args[valIdx + 1]);
      return consumeJsonHeaderTail(args, valIdx + 2, false, out);
    }
    if (MCP_COLON_SCHEME_RE.test(colonItem)) {
      out.push(next);
      out.push(args[valIdx + 1]);
      return consumeJsonHeaderTail(args, valIdx + 2, true, out);
    }
    if (colonItem.startsWith(':')) {
      out.push(next);
      out.push(':[REDACTED]');
      return valIdx + 1;
    }
  }
  out.push(redactHeaderValueString(next));
  return valIdx;
}

function redactMcpArgsSequence(args: unknown[]): unknown[] {
  const out: unknown[] = [];
  for (let i = 0; i < args.length; i++) {
    const item = args[i];
    if (typeof item !== 'string') {
      out.push(redactMcpJsonValue(item, 'args'));
      continue;
    }
    const trimmed = item.trim();
    if (MCP_SECRET_FLAG_ONLY_RE.test(trimmed)) {
      out.push(item);
      if (i + 1 < args.length) {
        out.push('[REDACTED]');
        i += 1;
      }
      continue;
    }
    if (MCP_HEADER_FLAG_ONLY_RE.test(trimmed)) {
      out.push(item);
      if (i + 1 < args.length) {
        i = consumeJsonHeaderFlagValue(args, i + 1, out);
      }
      continue;
    }
    const headerEqMatch = trimmed.match(MCP_HEADER_FLAG_EQ_RE);
    if (headerEqMatch && i + 1 < args.length) {
      const val = headerEqMatch[2];
      const isQuotedVal =
        val.length >= 2 && ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'")));
      if (!isQuotedVal) {
        const colonOrScheme = val.trim().match(MCP_HEADER_COLON_OR_SCHEME_RE);
        if (colonOrScheme) {
          const [, hdrName, scheme] = colonOrScheme;
          if (!scheme) {
            const following = args[i + 1];
            if (typeof following === 'string' && isEmptyHeaderBarrier(following, i + 2 < args.length)) {
              out.push(item);
              continue;
            }
          }
          out.push(`${headerEqMatch[1]}${scheme ? `${hdrName}: ${scheme}` : `${hdrName}:`}`);
          i = consumeJsonHeaderTail(args, i + 1, Boolean(scheme), out);
          continue;
        }
      }
    }
    const sensitiveHeaderLead = trimmed.match(MCP_HEADER_COLON_OR_SCHEME_RE);
    if (sensitiveHeaderLead && MCP_SENSITIVE_HEADER_BARE_NAME_RE.test(sensitiveHeaderLead[1]) && i + 1 < args.length) {
      const [, hdrName, scheme] = sensitiveHeaderLead;
      if (!scheme) {
        const maybeNext = args[i + 1];
        if (typeof maybeNext === 'string' && isEmptyHeaderBarrier(maybeNext, i + 2 < args.length)) {
          out.push(item);
          continue;
        }
      }
      out.push(scheme ? `${hdrName}: ${scheme}` : item);
      i = consumeJsonHeaderTail(args, i + 1, Boolean(scheme), out);
      continue;
    }
    if (
      MCP_SENSITIVE_HEADER_BARE_NAME_RE.test(trimmed) &&
      i + 1 < args.length &&
      typeof args[i + 1] === 'string'
    ) {
      const colonItem = (args[i + 1] as string).trim();
      if (colonItem === ':') {
        out.push(item);
        out.push(args[i + 1]);
        i = consumeJsonHeaderTail(args, i + 2, false, out);
        continue;
      }
      if (MCP_COLON_SCHEME_RE.test(colonItem)) {
        out.push(item);
        out.push(args[i + 1]);
        i = consumeJsonHeaderTail(args, i + 2, true, out);
        continue;
      }
      if (colonItem.startsWith(':')) {
        out.push(item);
        out.push(':[REDACTED]');
        i += 1;
        continue;
      }
    }
    out.push(redactSingleMcpToken(trimmed));
  }
  return out;
}

interface ShellLineSegment {
  kind: 'space' | 'token';
  raw: string;
  quote: '"' | "'" | null;
  inner: string;
}

function findMatchingQuote(line: string, openQuoteIdx: number): number {
  const q = line[openQuoteIdx];
  for (let k = openQuoteIdx + 1; k < line.length; k++) {
    if (q === '"' && line[k] === '\\' && k + 1 < line.length) {
      k += 1;
      continue;
    }
    if (line[k] === q) return k;
  }
  return -1;
}

/**
 * Splits a single CLI line into whitespace and shell tokens, recognizing outer quotes only at token
 * start (plus `KEY="value with spaces"` value quotes) so literal quotes inside unquoted values like
 * `--password=abc"def` stay intact within a single token (R34-01).
 */
function tokenizeShellLine(line: string): ShellLineSegment[] {
  const segments: ShellLineSegment[] = [];
  let i = 0;
  while (i < line.length) {
    if (/\s/.test(line[i])) {
      let j = i + 1;
      while (j < line.length && /\s/.test(line[j])) j += 1;
      const raw = line.slice(i, j);
      segments.push({ kind: 'space', raw, quote: null, inner: raw });
      i = j;
      continue;
    }
    if (line[i] === '"' || line[i] === "'") {
      const q = line[i] as '"' | "'";
      const closeIdx = findMatchingQuote(line, i);
      if (closeIdx >= 0) {
        segments.push({
          kind: 'token',
          raw: line.slice(i, closeIdx + 1),
          quote: q,
          inner: line.slice(i + 1, closeIdx),
        });
        i = closeIdx + 1;
      } else {
        segments.push({
          kind: 'token',
          raw: line.slice(i),
          quote: q,
          inner: line.slice(i + 1),
        });
        i = line.length;
      }
      continue;
    }
    // Unquoted token: consume until whitespace; if `=` is immediately followed by a matched quoted value, keep it in this token
    let j = i;
    while (j < line.length && !/\s/.test(line[j])) {
      if (line[j] === '=' && j + 1 < line.length && (line[j + 1] === '"' || line[j + 1] === "'")) {
        const closeIdx = findMatchingQuote(line, j + 1);
        if (closeIdx >= 0) {
          j = closeIdx + 1;
          continue;
        }
      }
      j += 1;
    }
    const raw = line.slice(i, j);
    segments.push({ kind: 'token', raw, quote: null, inner: raw });
    i = j;
  }
  return segments;
}

function wrapWithOptionalQuote(value: string, quote: '"' | "'" | null, raw: string): string {
  if (!quote) return value;
  const closed = raw.length >= 2 && raw.endsWith(quote);
  return closed ? `${quote}${value}${quote}` : `${quote}${value}`;
}

function redactTextHeaderFlagValue(
  segments: ShellLineSegment[],
  tokenIndices: number[],
  valTi: number
): number {
  const nextSeg = segments[tokenIndices[valTi]];
  if (nextSeg.quote) {
    const redacted = redactHeaderValueString(nextSeg.inner);
    nextSeg.raw = wrapWithOptionalQuote(redacted, nextSeg.quote, nextSeg.raw);
    return valTi;
  }
  // Unquoted `-H Header:Bearer <tok>` or `-H Header: [Bearer] <tok>` (R35-01)
  const colonOrScheme = nextSeg.inner.match(MCP_HEADER_COLON_OR_SCHEME_RE);
  if (colonOrScheme) {
    const [, hdrName, scheme] = colonOrScheme;
    nextSeg.raw = scheme ? `${hdrName}: ${scheme}` : `${hdrName}:`;
    return redactNextHeaderCredential(segments, tokenIndices, valTi + 1, Boolean(scheme));
  }
  // Unquoted `-H Header : [Bearer] <tok>` (space before colon)
  if (!nextSeg.inner.includes(':')) {
    const consumed = redactSpaceBeforeColonHeader(segments, tokenIndices, valTi);
    if (consumed >= 0) {
      return consumed;
    }
  }
  if (nextSeg.inner.includes(':')) {
    nextSeg.raw = redactHeaderValueString(nextSeg.inner);
  } else {
    nextSeg.raw = '[REDACTED]';
  }
  return valTi;
}

function redactSchemeCredentialText(
  segments: ShellLineSegment[],
  tokenIndices: number[],
  credTi: number
): number {
  if (credTi >= tokenIndices.length) return credTi - 1;
  const credSeg = segments[tokenIndices[credTi]];
  if (!credSeg.quote) {
    const trimmed = credSeg.inner.trim();
    if (MCP_URL_PREFIX_RE.test(trimmed)) {
      return credTi - 1;
    }
    if (MCP_SECRET_FLAG_ONLY_RE.test(trimmed)) {
      credSeg.raw = '[REDACTED]';
      if (credTi + 1 < tokenIndices.length) {
        const afterSeg = segments[tokenIndices[credTi + 1]];
        if (!(!afterSeg.quote && isEmptyHeaderBarrier(afterSeg.inner, credTi + 2 < tokenIndices.length))) {
          afterSeg.raw = wrapWithOptionalQuote('[REDACTED]', afterSeg.quote, afterSeg.raw);
          return credTi + 1;
        }
      }
      return credTi;
    }
    if (MCP_HEADER_FLAG_ONLY_RE.test(trimmed)) {
      credSeg.raw = '[REDACTED]';
      if (credTi + 1 < tokenIndices.length) {
        const afterSeg = segments[tokenIndices[credTi + 1]];
        if (!(!afterSeg.quote && isEmptyHeaderBarrier(afterSeg.inner, credTi + 2 < tokenIndices.length))) {
          return redactTextHeaderFlagValue(segments, tokenIndices, credTi + 1);
        }
      }
      return credTi;
    }
    const nestedLead = trimmed.match(MCP_HEADER_COLON_OR_SCHEME_RE);
    if (nestedLead && MCP_SENSITIVE_HEADER_BARE_NAME_RE.test(nestedLead[1])) {
      credSeg.raw = '[REDACTED]';
      return redactNextHeaderCredential(segments, tokenIndices, credTi + 1, Boolean(nestedLead[2]));
    }
    if (
      MCP_SENSITIVE_HEADER_BARE_NAME_RE.test(trimmed) &&
      credTi + 1 < tokenIndices.length &&
      !segments[tokenIndices[credTi + 1]].quote &&
      segments[tokenIndices[credTi + 1]].inner.startsWith(':')
    ) {
      credSeg.raw = '[REDACTED]';
      const consumed = redactSpaceBeforeColonHeader(segments, tokenIndices, credTi);
      return consumed >= 0 ? consumed : credTi;
    }
  }
  credSeg.raw = wrapWithOptionalQuote('[REDACTED]', credSeg.quote, credSeg.raw);
  return credTi;
}

function redactNextHeaderCredential(
  segments: ShellLineSegment[],
  tokenIndices: number[],
  nextTi: number,
  schemeAlreadyConsumed: boolean
): number {
  if (nextTi >= tokenIndices.length) return nextTi - 1;
  if (schemeAlreadyConsumed) {
    return redactSchemeCredentialText(segments, tokenIndices, nextTi);
  }
  const seg = segments[tokenIndices[nextTi]];
  if (!seg.quote && isEmptyHeaderBarrier(seg.inner, nextTi + 1 < tokenIndices.length)) {
    return nextTi - 1;
  }
  if (
    !seg.quote &&
    MCP_SENSITIVE_HEADER_BARE_NAME_RE.test(seg.inner) &&
    nextTi + 1 < tokenIndices.length &&
    !segments[tokenIndices[nextTi + 1]].quote &&
    segments[tokenIndices[nextTi + 1]].inner.startsWith(':')
  ) {
    return nextTi - 1;
  }
  if (!seg.quote && MCP_AUTH_SCHEME_RE.test(seg.inner) && nextTi + 1 < tokenIndices.length) {
    return redactSchemeCredentialText(segments, tokenIndices, nextTi + 1);
  }
  seg.raw = wrapWithOptionalQuote('[REDACTED]', seg.quote, seg.raw);
  return nextTi;
}

/**
 * Handles unquoted `Header : ...` / `Header :Bearer ...` / `Header :secret` where a space precedes `:`.
 * Returns the last consumed token index, or `-1` if the next token does not begin with `:`.
 */
function redactSpaceBeforeColonHeader(
  segments: ShellLineSegment[],
  tokenIndices: number[],
  headerTi: number
): number {
  const colonTi = headerTi + 1;
  if (colonTi >= tokenIndices.length) return -1;
  const colonSeg = segments[tokenIndices[colonTi]];
  if (colonSeg.quote || !colonSeg.inner.startsWith(':')) return -1;

  if (colonSeg.inner === ':') {
    return redactNextHeaderCredential(segments, tokenIndices, colonTi + 1, false);
  }
  if (MCP_COLON_SCHEME_RE.test(colonSeg.inner)) {
    return redactNextHeaderCredential(segments, tokenIndices, colonTi + 1, true);
  }
  colonSeg.raw = ':[REDACTED]';
  return colonTi;
}

function sanitizeMcpSingleLine(line: string): string {
  if (!line) return line;
  const segments = tokenizeShellLine(line);
  const tokenIndices: number[] = [];
  for (let idx = 0; idx < segments.length; idx++) {
    if (segments[idx].kind === 'token') tokenIndices.push(idx);
  }

  for (let ti = 0; ti < tokenIndices.length; ti++) {
    const segIdx = tokenIndices[ti];
    const seg = segments[segIdx];
    const tokenText = seg.inner;

    if (!seg.quote && MCP_SECRET_FLAG_ONLY_RE.test(tokenText)) {
      if (ti + 1 < tokenIndices.length) {
        const nextSeg = segments[tokenIndices[ti + 1]];
        nextSeg.raw = '[REDACTED]';
        ti += 1;
      }
      continue;
    }

    if (!seg.quote && MCP_HEADER_FLAG_ONLY_RE.test(tokenText)) {
      if (ti + 1 < tokenIndices.length) {
        ti = redactTextHeaderFlagValue(segments, tokenIndices, ti + 1);
      }
      continue;
    }

    // Unquoted `--header=Authorization:Bearer <tok>` / `--header=Authorization: [Bearer] <tok>`
    if (!seg.quote) {
      const headerEqMatch = tokenText.match(MCP_HEADER_FLAG_EQ_RE);
      if (headerEqMatch) {
        const val = headerEqMatch[2];
        const isQuotedVal =
          val.length >= 2 && ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'")));
        if (!isQuotedVal) {
          const colonOrScheme = val.match(MCP_HEADER_COLON_OR_SCHEME_RE);
          if (colonOrScheme && ti + 1 < tokenIndices.length) {
            const [, hdrName, scheme] = colonOrScheme;
            seg.raw = `${headerEqMatch[1]}${scheme ? `${hdrName}: ${scheme}` : `${hdrName}:`}`;
            ti = redactNextHeaderCredential(segments, tokenIndices, ti + 1, Boolean(scheme));
            continue;
          }
          if (!val.includes(':')) {
            const consumed = redactSpaceBeforeColonHeader(segments, tokenIndices, ti);
            if (consumed >= 0) {
              ti = consumed;
              continue;
            }
          }
        }
      }
    }

    // Standalone sensitive header without -H: `Authorization:Bearer <tok>`, `Authorization: Bearer <tok>`, `Authorization : Bearer <tok>`
    if (!seg.quote) {
      const colonOrScheme = tokenText.match(MCP_HEADER_COLON_OR_SCHEME_RE);
      if (colonOrScheme && MCP_SENSITIVE_HEADER_BARE_NAME_RE.test(colonOrScheme[1]) && ti + 1 < tokenIndices.length) {
        const [, hdrName, scheme] = colonOrScheme;
        seg.raw = scheme ? `${hdrName}: ${scheme}` : `${hdrName}:`;
        ti = redactNextHeaderCredential(segments, tokenIndices, ti + 1, Boolean(scheme));
        continue;
      }
      if (MCP_SENSITIVE_HEADER_BARE_NAME_RE.test(tokenText)) {
        const consumed = redactSpaceBeforeColonHeader(segments, tokenIndices, ti);
        if (consumed >= 0) {
          ti = consumed;
          continue;
        }
      }
    }

    const redacted = redactSingleMcpToken(tokenText);
    if (redacted !== tokenText) {
      seg.raw = wrapWithOptionalQuote(redacted, seg.quote, seg.raw);
    }
  }

  return segments.map((s) => s.raw).join('');
}

/**
 * Redacts embedded credentials, sensitive query parameters, CLI secret flags, auth headers,
 * and sensitive KEY=VALUE assignments (preserving outer quote boundaries while handling literal
 * quotes inside unquoted values) from MCP command/URL strings and raw CLI output.
 */
export function sanitizeMcpCommandOrUrl(raw: string): string {
  if (!raw) return raw;
  return raw
    .split('\n')
    .map((line) => sanitizeMcpSingleLine(line))
    .join('\n');
}

function redactMcpJsonValue(value: unknown, parentKey = ''): unknown {
  if (typeof value === 'string') return sanitizeMcpCommandOrUrl(value);
  if (Array.isArray(value)) {
    const keyLower = parentKey.toLowerCase();
    if (
      keyLower === 'args' ||
      keyLower === 'argv' ||
      keyLower === 'commandargs' ||
      (value.length > 0 && value.every((item) => typeof item === 'string'))
    ) {
      return redactMcpArgsSequence(value);
    }
    return value.map((item) => redactMcpJsonValue(item, parentKey));
  }
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    const parentLower = parentKey.toLowerCase();
    const isSensitiveContainer = MCP_JSON_SENSITIVE_CONTAINERS.has(parentLower);
    const isServerMap = MCP_SERVER_MAP_KEYS.has(parentLower);
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      // Preserve server identifier keys inside `mcpServers` map while redacting each server config object (R33-02)
      if (isServerMap && v && typeof v === 'object' && !Array.isArray(v)) {
        out[k] = redactMcpJsonValue(v, '');
      } else if (isSensitiveContainer || MCP_JSON_SENSITIVE_KEY_RE.test(k)) {
        out[k] = '[REDACTED]';
      } else {
        out[k] = redactMcpJsonValue(v, k);
      }
    }
    return out;
  }
  return value;
}

function normalizeMcpStatus(raw: unknown): McpServerStatus {
  if (typeof raw === 'boolean') return raw ? 'enabled' : 'disabled';
  const s = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  if (s === 'enabled' || s === 'active' || s === 'on') return 'enabled';
  if (s === 'disabled' || s === 'inactive' || s === 'off') return 'disabled';
  return 'unknown';
}

function clampMcpRaw(raw: string): string {
  if (raw.length <= MAX_MCP_RAW_CHARS) return raw;
  return `${raw.slice(0, MAX_MCP_RAW_CHARS)}\n\n... [已截断，完整内容超过 ${MAX_MCP_RAW_CHARS} 字符]`;
}

/**
 * Parses `agy mcp list` stdout into structured MCP server entries with sensitive fields redacted.
 * Supports official Go tabwriter output (`NAME TYPE STATUS COMMAND/URL`), empty message,
 * optional JSON output, and graceful `parseFailed: true` raw fallback on unrecognized layouts.
 */
export function parseAgyMcpListOutput(stdout: string): {
  servers: McpServerInfo[];
  raw: string;
  parseFailed: boolean;
} {
  const cleaned = stdout.replace(ANSI_ESCAPE_RE, '').replace(/\r\n/g, '\n').trim();
  if (!cleaned) {
    return { servers: [], raw: '', parseFailed: false };
  }

  if (MCP_EMPTY_MESSAGE_RE.test(cleaned)) {
    return { servers: [], raw: cleaned, parseFailed: false };
  }

  if (cleaned.startsWith('[') || cleaned.startsWith('{')) {
    try {
      const parsed = JSON.parse(cleaned) as unknown;
      const redactedParsed = redactMcpJsonValue(parsed);
      const safeRaw = clampMcpRaw(JSON.stringify(redactedParsed, null, 2));
      const servers: McpServerInfo[] = [];

      const pushEntry = (entry: Record<string, unknown>, fallbackName?: string): boolean => {
        const name = typeof entry.name === 'string' && entry.name.trim() ? entry.name.trim() : fallbackName || '';
        if (!name) return false;
        const url = typeof entry.url === 'string' ? entry.url : typeof entry.serverUrl === 'string' ? entry.serverUrl : '';
        const cmd = typeof entry.command === 'string' ? entry.command : '';
        const args = Array.isArray(entry.args) ? entry.args.filter((a): a is string => typeof a === 'string') : [];
        const rawTarget =
          typeof entry.target === 'string'
            ? entry.target
            : url || [cmd, ...args].filter(Boolean).join(' ');
        const type =
          typeof entry.type === 'string' && entry.type.trim()
            ? entry.type.trim().toLowerCase()
            : url
              ? 'http'
              : cmd
                ? 'stdio'
                : 'unknown';
        const status =
          typeof entry.disabled === 'boolean'
            ? entry.disabled
              ? 'disabled'
              : 'enabled'
            : typeof entry.enabled === 'boolean'
              ? entry.enabled
                ? 'enabled'
                : 'disabled'
              : normalizeMcpStatus(entry.status);
        servers.push({
          name,
          type,
          status,
          target: sanitizeMcpCommandOrUrl(rawTarget.trim()),
        });
        return true;
      };

      if (Array.isArray(redactedParsed)) {
        const ok = redactedParsed.every(
          (item) => item && typeof item === 'object' && pushEntry(item as Record<string, unknown>)
        );
        return { servers: ok ? servers : [], raw: safeRaw, parseFailed: !ok };
      }
      if (redactedParsed && typeof redactedParsed === 'object') {
        const obj = redactedParsed as Record<string, unknown>;
        if (Array.isArray(obj.servers)) {
          const ok = obj.servers.every(
            (item) => item && typeof item === 'object' && pushEntry(item as Record<string, unknown>)
          );
          return { servers: ok ? servers : [], raw: safeRaw, parseFailed: !ok };
        }
        if (obj.mcpServers && typeof obj.mcpServers === 'object' && !Array.isArray(obj.mcpServers)) {
          const entries = Object.entries(obj.mcpServers as Record<string, unknown>);
          const ok = entries.every(
            ([name, item]) => item && typeof item === 'object' && pushEntry(item as Record<string, unknown>, name)
          );
          return { servers: ok ? servers : [], raw: safeRaw, parseFailed: !ok };
        }
      }
      return { servers: [], raw: safeRaw, parseFailed: true };
    } catch {
      // Fall through to text parsing
    }
  }

  const lines = cleaned.split('\n').map((l) => l.trim()).filter(Boolean);
  const safeRaw = clampMcpRaw(lines.map((l) => sanitizeMcpCommandOrUrl(l)).join('\n'));
  const headerIdx = lines.findIndex((line) => MCP_TABLE_HEADER_RE.test(line));

  if (headerIdx >= 0) {
    const servers: McpServerInfo[] = [];
    let parseFailed = false;
    for (let i = headerIdx + 1; i < lines.length; i++) {
      const line = lines[i];
      if (MCP_TABLE_DIVIDER_RE.test(line)) continue;
      const m = line.match(MCP_TABLE_ROW_RE);
      if (!m) {
        parseFailed = true;
        continue;
      }
      servers.push({
        name: m[1],
        type: m[2].toLowerCase(),
        status: normalizeMcpStatus(m[3]),
        target: sanitizeMcpCommandOrUrl((m[4] || '').trim()),
      });
    }
    if (parseFailed) {
      return { servers: [], raw: safeRaw, parseFailed: true };
    }
    return { servers, raw: safeRaw, parseFailed: false };
  }

  const headerlessServers: McpServerInfo[] = [];
  for (const line of lines) {
    const m = line.match(MCP_HEADERLESS_ROW_RE);
    if (!m) {
      return { servers: [], raw: safeRaw, parseFailed: true };
    }
    headerlessServers.push({
      name: m[1],
      type: m[2].toLowerCase(),
      status: normalizeMcpStatus(m[3]),
      target: sanitizeMcpCommandOrUrl((m[4] || '').trim()),
    });
  }
  return { servers: headerlessServers, raw: safeRaw, parseFailed: false };
}

const PLUGIN_EMPTY_MESSAGE_RE = /^no plugins installed\.?$/i;

export function isValidPluginName(name: string): boolean {
  if (typeof name !== 'string') return false;
  if (!name || name.startsWith('-')) return false;
  return MCP_SERVER_NAME_RE.test(name);
}

function toStringArray(val: unknown): string[] {
  if (!Array.isArray(val)) return [];
  return val.filter((item): item is string => typeof item === 'string' && item.trim().length > 0);
}

/**
 * Parses `agy plugin list --json` output into structured `PluginInfo[]`.
 * Handles empty outputs, `[]`, and graceful `parseOk: false` fallback on unexpected CLI formats.
 */
export function parseAgyPluginListJson(stdout: string): {
  plugins: PluginInfo[];
  raw: string;
  parseOk: boolean;
} {
  const cleaned = stdout.replace(ANSI_ESCAPE_RE, '').replace(/\r\n/g, '\n').trim();
  if (!cleaned || PLUGIN_EMPTY_MESSAGE_RE.test(cleaned)) {
    return { plugins: [], raw: cleaned || 'No plugins installed.', parseOk: true };
  }

  try {
    const parsed = JSON.parse(cleaned) as unknown;
    const list = Array.isArray(parsed)
      ? parsed
      : parsed && typeof parsed === 'object' && Array.isArray((parsed as { plugins?: unknown }).plugins)
        ? (parsed as { plugins: unknown[] }).plugins
        : null;
    if (!list) {
      return { plugins: [], raw: cleaned, parseOk: false };
    }
    const plugins: PluginInfo[] = [];
    for (const item of list) {
      if (!item || typeof item !== 'object') {
        return { plugins: [], raw: cleaned, parseOk: false };
      }
      const obj = item as Record<string, unknown>;
      const name = typeof obj.name === 'string' ? obj.name.trim() : '';
      if (!name) {
        return { plugins: [], raw: cleaned, parseOk: false };
      }
      const enabled =
        typeof obj.enabled === 'boolean'
          ? obj.enabled
          : typeof obj.disabled === 'boolean'
            ? !obj.disabled
            : true;
      plugins.push({
        name,
        enabled,
        ...(typeof obj.version === 'string' && obj.version.trim() ? { version: obj.version.trim() } : {}),
        ...(typeof obj.source === 'string' && obj.source.trim() ? { source: obj.source.trim() } : {}),
        ...(typeof obj.path === 'string' && obj.path.trim() ? { path: obj.path.trim() } : {}),
        skills: toStringArray(obj.skills),
        agents: toStringArray(obj.agents),
        hooks: toStringArray(obj.hooks),
      });
    }
    return { plugins, raw: cleaned, parseOk: true };
  } catch {
    return { plugins: [], raw: cleaned, parseOk: false };
  }
}

export function formatPluginListResponse(plugins: PluginInfo[]): string {
  if (plugins.length === 0) return 'No plugins installed.';
  const lines = ['Installed plugins:'];
  for (const p of plugins) {
    const meta = [p.enabled ? 'enabled' : 'disabled', p.version].filter(Boolean).join(', ');
    lines.push(`- ${p.name} (${meta})`);
    if (p.source) lines.push(`    Source:     ${p.source}`);
    const parts: string[] = [];
    if (p.skills && p.skills.length > 0) parts.push(`${p.skills.length} skill${p.skills.length > 1 ? 's' : ''}`);
    if (p.agents && p.agents.length > 0) parts.push(`${p.agents.length} agent${p.agents.length > 1 ? 's' : ''}`);
    if (p.hooks && p.hooks.length > 0) parts.push(`${p.hooks.length} hook${p.hooks.length > 1 ? 's' : ''}`);
    if (parts.length > 0) lines.push(`    Components: ${parts.join(', ')}`);
  }
  return lines.join('\n');
}

export function sanitizeCliHooksResult(result: CliCommandResult): CliCommandResult {
  const safeResponse = result.response
    ? result.response
        .split(/\r?\n/)
        .map((line) => sanitizeMcpCommandOrUrl(line))
        .join('\n')
    : result.response;

  let safeData = result.data;
  if (result.data && typeof result.data === 'object' && !Array.isArray(result.data)) {
    const obj = result.data as Record<string, unknown>;
    if (Array.isArray(obj.hooks)) {
      safeData = {
        ...obj,
        hooks: obj.hooks.map((hook) => {
          if (!hook || typeof hook !== 'object') return hook;
          const h = hook as Record<string, unknown>;
          if (!Array.isArray(h.actions)) return h;
          return {
            ...h,
            actions: h.actions.map((act) => {
              if (!act || typeof act !== 'object') return act;
              const a = act as Record<string, unknown>;
              return typeof a.command === 'string'
                ? { ...a, command: sanitizeMcpCommandOrUrl(a.command) }
                : a;
            }),
          };
        }),
      };
    }
  }

  return {
    ...result,
    response: safeResponse,
    data: safeData,
  };
}

