import crypto from 'node:crypto';
import fsp from 'node:fs/promises';
import os from 'node:os';
import express, { Router, type NextFunction, type Request, type Response } from 'express';
import { isSafeInlineMediaMime, type SessionSearchScope, type SystemStatus } from '../shared/protocol.js';
import type { AcpClient } from './acp-client.js';
import {
  AttachmentError,
  isSafeInlineImageMime,
  MAX_ATTACHMENT_BYTES,
  type AttachmentStore,
} from './attachment-store.js';
import { isHttpsRequest, type AuthService } from './auth.js';
import { ConversationCliError, LOCAL_FAST_INFO_COMMANDS, McpError, PluginError, type CliBridge } from './cli-bridge.js';
import { readAgySettingsFile, readWebuiVersion, type ServerConfig } from './config.js';
import {
  CONTIGUOUS_JUMP_MAX_GAP,
  DEFAULT_SESSION_PAGE_LIMIT,
  DEFAULT_SESSION_SEARCH_LIMIT,
  MAX_SESSION_SEARCH_LIMIT,
  MAX_SESSION_SEARCH_QUERY_CHARS,
  SessionOperationError,
  type SessionManager,
  type SessionMessageLimit,
} from './session-manager.js';
import { AppearanceStore, AppearanceStoreError } from './appearance-store.js';
import { SessionMetaStoreError } from './session-meta-store.js';
import { SnippetStore, SnippetStoreError } from './snippet-store.js';
import { UpdateError, type UpdateService } from './update-service.js';
import { MAX_WORKSPACE_MEDIA_BYTES, WorkspaceError, type WorkspaceService } from './workspace-service.js';
import {
  parseAttachmentIds,
  parseClientMessageId,
  parseImages,
  parsePreferredConfig,
  validateCookieWriteOrigin,
} from './ws-guard.js';

export type ParsedByteRange =
  | { kind: 'none' }
  | { kind: 'invalid' }
  | { kind: 'range'; start: number; end: number };

/**
 * Parses a single HTTP `Range: bytes=...` header per RFC 9110.
 * Ignores unknown range units and multi-range headers (falling back to 200 OK full content per RFC 9110 §14.2),
 * while rejecting malformed or unsatisfiable single `bytes=` ranges so callers return HTTP 416.
 */
export function parseSingleByteRange(rangeHeader: string | undefined, totalSize: number): ParsedByteRange {
  if (!rangeHeader || typeof rangeHeader !== 'string') return { kind: 'none' };
  const trimmed = rangeHeader.trim();
  if (!trimmed) return { kind: 'none' };
  if (!/^bytes=/i.test(trimmed)) return { kind: 'none' };
  const rangeSpec = trimmed.slice(6).trim();
  if (rangeSpec.includes(',')) return { kind: 'none' };
  const match = /^(\d*)-(\d*)$/.exec(rangeSpec);
  if (!match) return { kind: 'invalid' };
  const [, startStr, endStr] = match;
  if (!startStr && !endStr) return { kind: 'invalid' };
  if (!Number.isSafeInteger(totalSize) || totalSize <= 0) return { kind: 'invalid' };

  if (!startStr) {
    const suffix = Number(endStr);
    if (!Number.isSafeInteger(suffix) || suffix <= 0) return { kind: 'invalid' };
    return { kind: 'range', start: Math.max(0, totalSize - suffix), end: totalSize - 1 };
  }

  const start = Number(startStr);
  if (!Number.isSafeInteger(start) || start < 0 || start >= totalSize) return { kind: 'invalid' };
  if (!endStr) {
    return { kind: 'range', start, end: totalSize - 1 };
  }

  const rawEnd = Number(endStr);
  if (!Number.isSafeInteger(rawEnd) || rawEnd < start) return { kind: 'invalid' };
  return { kind: 'range', start, end: Math.min(rawEnd, totalSize - 1) };
}

function buildWeakFileEtag(size: number, mtimeMs: number | undefined): string | undefined {
  if (typeof mtimeMs !== 'number' || !Number.isFinite(mtimeMs)) return undefined;
  return `W/"${size.toString(16)}-${Math.trunc(mtimeMs).toString(16)}"`;
}

function matchesIfNoneMatch(header: string | undefined, etag: string): boolean {
  if (!header || typeof header !== 'string') return false;
  const trimmed = header.trim();
  if (!trimmed) return false;
  if (trimmed === '*') return true;
  const normalize = (tag: string) => tag.trim().replace(/^W\//i, '');
  const target = normalize(etag);
  return trimmed.split(',').some((candidate) => normalize(candidate) === target);
}

async function streamFileWithRange(
  req: Request,
  res: Response,
  opts: {
    diskPath: string;
    name: string;
    mimeType: string;
    allowInline: boolean;
    rawBinary?: boolean;
    cacheControl: string;
    computeEtag?: boolean;
    maxBytes?: number;
    onFinish?: () => void;
  }
): Promise<void> {
  let finished = false;
  const finishOnce = () => {
    if (finished) return;
    finished = true;
    opts.onFinish?.();
  };

  const sendStreamFailure = (status: number, error: string) => {
    finishOnce();
    if (!res.headersSent) {
      res.removeHeader('Content-Range');
      res.removeHeader('Content-Disposition');
      res.removeHeader('Accept-Ranges');
      res.removeHeader('Content-Length');
      res.setHeader('X-Frame-Options', 'DENY');
      res.setHeader('Content-Security-Policy', "default-src 'none'; frame-ancestors 'none'");
      res.setHeader('Cache-Control', 'no-store');
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      res.status(status).json({ error });
    } else {
      res.destroy();
    }
  };

  let handle: fsp.FileHandle | null = null;
  let liveSize: number;
  let liveMtimeMs: number;
  try {
    handle = await fsp.open(opts.diskPath, 'r');
    const stat = await handle.stat();
    if (!stat.isFile()) {
      await handle.close().catch(() => {});
      sendStreamFailure(400, '目标路径不是普通文件');
      return;
    }
    if (typeof opts.maxBytes === 'number' && stat.size > opts.maxBytes) {
      await handle.close().catch(() => {});
      sendStreamFailure(
        413,
        `媒体文件体积超过 ${Math.round(opts.maxBytes / (1024 * 1024))} MB 流式预览限制`
      );
      return;
    }
    liveSize = stat.size;
    liveMtimeMs = stat.mtimeMs;
  } catch {
    if (handle) {
      await handle.close().catch(() => {});
    }
    sendStreamFailure(500, '媒体文件读取失败');
    return;
  }

  const rangeHeader = typeof req.headers.range === 'string' ? req.headers.range : undefined;
  const parsedRange = parseSingleByteRange(rangeHeader, liveSize);
  const encodedName = encodeURIComponent(opts.name);
  const etag = opts.computeEtag ? buildWeakFileEtag(liveSize, liveMtimeMs) : undefined;

  const writeSecurityHeaders = () => {
    if (opts.rawBinary) {
      // Raw binary fetch for in-app Canvas/PDF.js rendering: never frameable, never executable as a document
      res.setHeader('X-Frame-Options', 'DENY');
      res.setHeader('Content-Security-Policy', 'sandbox');
    } else if (opts.allowInline) {
      if (opts.mimeType === 'application/pdf') {
        // Allow same-origin iframe & top-level native PDF viewer rendering while blocking third-party framing & scripts
        res.setHeader('X-Frame-Options', 'SAMEORIGIN');
        res.setHeader(
          'Content-Security-Policy',
          "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'self'; object-src 'self'"
        );
      } else if (isSafeInlineMediaMime(opts.mimeType)) {
        // Keep same-origin cookies working for standalone media tabs' follow-up Range requests while blocking scripts & framing
        res.setHeader('X-Frame-Options', 'DENY');
        res.setHeader(
          'Content-Security-Policy',
          "default-src 'none'; media-src 'self'; style-src 'unsafe-inline'; frame-ancestors 'none'"
        );
      } else if (isSafeInlineImageMime(opts.mimeType)) {
        res.setHeader('X-Frame-Options', 'DENY');
        res.setHeader(
          'Content-Security-Policy',
          "default-src 'none'; img-src 'self'; style-src 'unsafe-inline'; frame-ancestors 'none'"
        );
      }
    } else {
      // Force sandbox + attachment disposition for non-whitelisted files or explicit downloads (prevents SVG/HTML stored XSS)
      res.setHeader('Content-Security-Policy', 'sandbox');
    }
  };

  res.setHeader('X-Content-Type-Options', 'nosniff');

  if (
    etag &&
    !rangeHeader &&
    (req.method === 'GET' || req.method === 'HEAD') &&
    matchesIfNoneMatch(typeof req.headers['if-none-match'] === 'string' ? req.headers['if-none-match'] : undefined, etag)
  ) {
    await handle.close().catch(() => {});
    // Must override global X-Frame-Options: DENY / frame-ancestors 'none' on 304 too, otherwise Chrome merges DENY onto cached PDF iframes
    writeSecurityHeaders();
    res.setHeader('Cache-Control', opts.cacheControl);
    res.setHeader('ETag', etag);
    res.status(304).end();
    finishOnce();
    return;
  }

  if (parsedRange.kind === 'invalid') {
    await handle.close().catch(() => {});
    res.setHeader('Cache-Control', opts.cacheControl);
    res.setHeader('Accept-Ranges', 'bytes');
    res.setHeader('Content-Range', `bytes */${liveSize}`);
    res.status(416).end();
    finishOnce();
    return;
  }

  const start = parsedRange.kind === 'range' ? parsedRange.start : 0;
  const end = parsedRange.kind === 'range' ? parsedRange.end : Math.max(0, liveSize - 1);
  const contentLength = liveSize === 0 ? 0 : end - start + 1;
  const statusCode = parsedRange.kind === 'range' ? 206 : 200;

  const writeMediaHeaders = () => {
    res.setHeader('Cache-Control', opts.cacheControl);
    if (etag) {
      res.setHeader('ETag', etag);
    }
    res.setHeader('Accept-Ranges', 'bytes');
    res.setHeader('Content-Type', opts.rawBinary ? 'application/octet-stream' : opts.mimeType || 'application/octet-stream');
    writeSecurityHeaders();
    if (!opts.rawBinary) {
      if (opts.allowInline) {
        res.setHeader('Content-Disposition', `inline; filename*=UTF-8''${encodedName}`);
      } else {
        res.setHeader('Content-Disposition', `attachment; filename*=UTF-8''${encodedName}`);
      }
    }
    if (parsedRange.kind === 'range') {
      res.setHeader('Content-Range', `bytes ${start}-${end}/${liveSize}`);
    }
    res.setHeader('Content-Length', String(contentLength));
    res.status(statusCode);
  };

  if (req.method === 'HEAD' || contentLength === 0) {
    await handle.close().catch(() => {});
    writeMediaHeaders();
    res.end();
    finishOnce();
    return;
  }

  if (finished || res.destroyed || res.writableEnded) {
    await handle.close().catch(() => {});
    finishOnce();
    return;
  }

  let stream: ReturnType<fsp.FileHandle['createReadStream']>;
  try {
    stream = handle.createReadStream({ start, end, autoClose: true });
  } catch {
    await handle.close().catch(() => {});
    sendStreamFailure(500, '媒体文件读取失败');
    return;
  }
  writeMediaHeaders();
  stream.on('error', () => {
    sendStreamFailure(500, '媒体文件读取失败');
  });
  res.on('close', () => {
    if (!res.writableEnded) {
      stream.destroy();
    }
    finishOnce();
  });
  stream.on('end', finishOnce);
  stream.pipe(res);
}

export interface RouteDeps {
  config: ServerConfig;
  auth: AuthService;
  acp: AcpClient;
  cli: CliBridge;
  workspaces: WorkspaceService;
  sessions: SessionManager;
  attachments?: AttachmentStore;
  snippets?: SnippetStore;
  appearance?: AppearanceStore;
  updates?: UpdateService;
  bootId?: string;
  webuiVersion?: string;
  disconnectSessionSockets?: (sessionId: string) => void;
  disconnectAllSockets?: () => void;
}

export function createApiRouter(deps: RouteDeps): Router {
  const router = Router();
  const {
    config,
    auth,
    acp,
    cli,
    workspaces,
    sessions,
    attachments,
    updates,
    disconnectSessionSockets,
    disconnectAllSockets,
  } = deps;
  const snippets = deps.snippets ?? new SnippetStore();
  const appearance = deps.appearance ?? new AppearanceStore();
  const bootId = deps.bootId || crypto.randomBytes(6).toString('hex');
  const runningWebuiVersion = deps.webuiVersion || readWebuiVersion(config.runtimeRoot || config.projectRoot || undefined);

  const rejectIfUpdating = (res: Response): boolean => {
    if (updates?.isUpdating()) {
      res.status(503).json({ error: '正在执行系统更新，请稍候完成后再操作' });
      return true;
    }
    return false;
  };

  const rejectIfCliMaintenance = (res: Response): boolean => {
    if (updates?.isCliMaintenanceActive()) {
      res.status(503).json({ error: '正在更新 Antigravity CLI，请稍候完成后再试' });
      return true;
    }
    return false;
  };

  const readSingleHeader = (value: string | string[] | undefined): string | undefined => {
    if (value === undefined) return undefined;
    if (Array.isArray(value)) return value.length === 1 ? value[0] : '';
    return value;
  };

  const isTrustedCookieWriteOrigin = (req: Request): boolean =>
    validateCookieWriteOrigin({
      originHeader: readSingleHeader(req.headers.origin),
      refererHeader: readSingleHeader(req.headers.referer),
      secFetchSiteHeader: readSingleHeader(req.headers['sec-fetch-site']),
      hostHeader: readSingleHeader(req.headers.host),
      allowedOrigins: config.allowedOrigins ?? [],
      isHttps: isHttpsRequest(req, config.trustProxy ?? 'loopback'),
    });

  const enforceCookieWriteOrigin = (req: Request, res: Response, next: NextFunction): void => {
    if (req.method === 'GET' || req.method === 'HEAD' || req.method === 'OPTIONS') {
      next();
      return;
    }
    if (res.locals.authMethod !== 'cookie') {
      next();
      return;
    }
    if (!isTrustedCookieWriteOrigin(req)) {
      console.warn(
        `[auth] ${new Date().toISOString()} rejected reason=origin method=${req.method} path=${req.path} ${auth.formatClientLogMeta(req)}`
      );
      res.status(403).json({ error: 'Untrusted request origin' });
      return;
    }
    next();
  };

  // Public auth endpoints
  router.get('/auth/me', (req: Request, res: Response) => {
    const result = auth.authenticateRequest(req);
    if (result.rateLimited) {
      const retryAfter = result.retryAfterSec ?? 60;
      res.setHeader('Retry-After', String(retryAfter));
      res.status(429).json({
        authenticated: false,
        error: `Too many authentication attempts. Retry in ${retryAfter}s.`,
      });
      return;
    }
    res.json({ authenticated: result.authenticated });
  });

  router.post('/auth/login', (req: Request, res: Response) => {
    const ip = auth.getClientIp(req);
    const clientMeta = auth.formatClientLogMeta(req);
    const limit = auth.checkLoginRateLimit(ip);
    if (!limit.allowed) {
      const retryAfter = limit.retryAfterSec ?? 60;
      console.warn(`[auth] ${new Date().toISOString()} login rate-limited ${clientMeta} retryAfter=${retryAfter}s`);
      res.setHeader('Retry-After', String(retryAfter));
      res.status(429).json({
        error: `Too many login attempts. Retry in ${retryAfter}s.`,
      });
      return;
    }

    const token = typeof req.body?.token === 'string' ? req.body.token : '';
    if (!auth.verifyRawToken(token)) {
      auth.recordGlobalAuthFailure();
      console.warn(`[auth] ${new Date().toISOString()} login failed ${clientMeta}`);
      res.status(401).json({ error: 'Invalid access token' });
      return;
    }

    auth.clearLoginRateLimit(ip);
    auth.setSessionCookie(res, req);
    console.log(`[auth] ${new Date().toISOString()} login ok ${clientMeta}`);
    res.json({ ok: true });
  });

  router.post('/auth/logout', (req: Request, res: Response) => {
    const result = auth.authenticateRequest(req);
    if (result.rateLimited) {
      const retryAfter = result.retryAfterSec ?? 60;
      res.setHeader('Retry-After', String(retryAfter));
      res.status(429).json({
        error: `Too many authentication attempts. Retry in ${retryAfter}s.`,
      });
      return;
    }
    if (result.authenticated && result.method === 'cookie' && !isTrustedCookieWriteOrigin(req)) {
      console.warn(
        `[auth] ${new Date().toISOString()} rejected reason=origin method=${req.method} path=${req.path} ${auth.formatClientLogMeta(req)}`
      );
      res.status(403).json({ error: 'Untrusted request origin' });
      return;
    }

    const rawScope = req.body?.scope;
    if (rawScope !== undefined && rawScope !== 'current' && rawScope !== 'all') {
      res.status(400).json({ error: 'Invalid logout scope' });
      return;
    }

    const effectiveScope: 'current' | 'all' =
      rawScope === 'all' ? 'all' : rawScope === 'current' ? 'current' : result.sessionId ? 'current' : 'all';

    let revokeError: string | undefined;
    if (result.authenticated) {
      console.log(`[auth] ${new Date().toISOString()} logout scope=${effectiveScope} ${auth.formatClientLogMeta(req)}`);
      if (effectiveScope === 'all') {
        const revokeRes = auth.revokeAllSessions();
        if (!revokeRes.persisted) {
          revokeError = revokeRes.error || 'Failed to persist session revocation epoch';
        }
        disconnectAllSockets?.();
      } else if (result.sessionId) {
        auth.revokeSession(result.sessionId);
        if (disconnectSessionSockets) {
          disconnectSessionSockets(result.sessionId);
        } else {
          disconnectAllSockets?.();
        }
      }
    }
    auth.clearSessionCookie(res, req);
    if (revokeError) {
      res.status(500).json({
        ok: false,
        persisted: false,
        error: `已退出当前连接，但持久化会话撤销纪元失败，请检查项目目录写权限或更换 AUTH_TOKEN：${revokeError}`,
      });
      return;
    }
    res.json({ ok: true, scope: effectiveScope });
  });

  // Everything below requires authentication; Cookie-authenticated writes also require a trusted origin (R28-01)
  router.use(auth.requireAuth);
  router.use(enforceCookieWriteOrigin);

  router.get('/status', async (_req: Request, res: Response) => {
    try {
      const acpStatus = acp.getStatus();
      const agyVersion =
        acpStatus.version !== 'unknown'
          ? acpStatus.version
          : updates?.isCliMaintenanceActive()
            ? 'unknown'
            : await cli.getVersion();
      const learned = sessions.getLearnedDefaults();
      const fallback = cli.getDefaultSessionOptions();
      const payload: SystemStatus = {
        bootId,
        webuiVersion: runningWebuiVersion,
        agyVersion,
        acpServerName: acpStatus.serverName,
        acpConnected: acpStatus.connected,
        hostname: os.hostname(),
        platform: process.platform,
        workspaces: workspaces.listTrusted(),
        processPerSession: config.processPerSession,
        defaultConfigOptions: learned.configOptions || fallback.configOptions,
        defaultModes: learned.modes || fallback.modes,
        cachedUsage: typeof cli.getCachedUsage === 'function' ? cli.getCachedUsage() : null,
        capabilities: typeof acp.getSessionCapabilities === 'function' ? acp.getSessionCapabilities() : undefined,
      };
      res.json(payload);
    } catch (err) {
      handleRouteError(res, err);
    }
  });

  router.get('/usage', async (req: Request, res: Response) => {
    try {
      if (rejectIfCliMaintenance(res)) return;
      const force = req.query.refresh === '1' || req.query.refresh === 'true';
      const usage = await cli.getUsage(force);
      res.json(usage);
    } catch (err) {
      handleRouteError(res, err);
    }
  });

  router.get('/config', (_req: Request, res: Response) => {
    const settings = readAgySettingsFile(config.agySettingsPath);
    res.json({
      settingsPath: config.agySettingsPath,
      settings: sanitizeSettingsForDisplay(settings),
    });
  });

  router.get('/snippets', (_req: Request, res: Response) => {
    try {
      res.json(snippets.getSnippets());
    } catch (err) {
      handleRouteError(res, err);
    }
  });

  router.put('/snippets', (req: Request, res: Response) => {
    try {
      const body = req.body && typeof req.body === 'object' ? (req.body as Record<string, unknown>) : null;
      if (!body || !('snippets' in body)) {
        res.status(400).json({ error: '缺少 snippets 字段' });
        return;
      }
      const saved = snippets.saveSnippets(body.snippets);
      res.json(saved);
    } catch (err) {
      handleRouteError(res, err);
    }
  });

  router.get('/appearance', (_req: Request, res: Response) => {
    try {
      res.json(appearance.getAppearance());
    } catch (err) {
      handleRouteError(res, err);
    }
  });

  router.put('/appearance', (req: Request, res: Response) => {
    try {
      const body = req.body && typeof req.body === 'object' ? (req.body as Record<string, unknown>) : null;
      if (!body || !('config' in body)) {
        res.status(400).json({ error: '缺少 config 字段' });
        return;
      }
      const saved = appearance.saveAppearance(body.config);
      res.json(saved);
    } catch (err) {
      handleRouteError(res, err);
    }
  });

  router.get('/cli/:command', async (req: Request, res: Response) => {
    try {
      if (rejectIfCliMaintenance(res)) return;
      const force = req.query.refresh === '1' || req.query.refresh === 'true';
      const normalizedCmd = req.params.command.replace(/^\/+/, '').trim().toLowerCase();
      const source = req.query.source === 'cli' && LOCAL_FAST_INFO_COMMANDS.has(normalizedCmd) ? 'cli' : undefined;
      const result = await cli.runInfoCommand(req.params.command, force, false, source);
      res.json(result);
    } catch (err) {
      handleRouteError(res, err);
    }
  });

  router.post('/plugins/:name/enable', async (req: Request, res: Response) => {
    try {
      if (rejectIfUpdating(res) || rejectIfCliMaintenance(res)) return;
      const result = await cli.setPluginEnabled(req.params.name, true);
      res.json(result);
    } catch (err) {
      handleRouteError(res, err);
    }
  });

  router.post('/plugins/:name/disable', async (req: Request, res: Response) => {
    try {
      if (rejectIfUpdating(res) || rejectIfCliMaintenance(res)) return;
      const result = await cli.setPluginEnabled(req.params.name, false);
      res.json(result);
    } catch (err) {
      handleRouteError(res, err);
    }
  });

  router.get('/mcp', async (req: Request, res: Response) => {
    try {
      if (rejectIfCliMaintenance(res)) return;
      const force = req.query.refresh === '1' || req.query.refresh === 'true';
      const result = await cli.listMcpServers(force);
      res.json(result);
    } catch (err) {
      handleRouteError(res, err);
    }
  });

  router.post('/mcp/:name/enable', async (req: Request, res: Response) => {
    try {
      if (rejectIfUpdating(res) || rejectIfCliMaintenance(res)) return;
      const result = await cli.setMcpServerEnabled(req.params.name, true);
      res.json(result);
    } catch (err) {
      handleRouteError(res, err);
    }
  });

  router.post('/mcp/:name/disable', async (req: Request, res: Response) => {
    try {
      if (rejectIfUpdating(res) || rejectIfCliMaintenance(res)) return;
      const result = await cli.setMcpServerEnabled(req.params.name, false);
      res.json(result);
    } catch (err) {
      handleRouteError(res, err);
    }
  });

  router.get('/sessions', async (req: Request, res: Response) => {
    try {
      if (rejectIfCliMaintenance(res)) return;
      const workspace = typeof req.query.workspace === 'string' ? req.query.workspace : undefined;
      const force = req.query.refresh === '1' || req.query.refresh === 'true';
      if (workspace) {
        workspaces.assertTrusted(workspace);
      }
      // Strictly restrict session enumeration to trustedWorkspaces; enrich with cached/SWR local disk sizes
      // using a bounded wait budget so slow CLI cold starts never stall sidebar loading.
      const sizeWaitBudgetMs = force
        ? (config.sessionSizeRefreshWaitMs ?? 2000)
        : (config.sessionSizeWaitMs ?? 500);
      const cliPaused = Boolean(updates?.isCliMaintenanceActive());
      const [list, sizeMap] = await Promise.all([
        sessions.listSessions(workspace, false),
        !cliPaused && typeof cli.getConversationSizes === 'function'
          ? cli.getConversationSizes(force, sizeWaitBudgetMs).catch(() => new Map<string, string>())
          : Promise.resolve(new Map<string, string>()),
      ]);
      const liveList =
        typeof sessions.refreshLiveSessionListFlags === 'function'
          ? sessions.refreshLiveSessionListFlags(list)
          : list;
      const enriched =
        sizeMap.size > 0
          ? liveList.map((s) => {
              const size = sizeMap.get(s.sessionId);
              return size ? { ...s, size } : s;
            })
          : liveList;
      res.json({ sessions: enriched, ...(bootId ? { bootId } : {}) });
    } catch (err) {
      handleRouteError(res, err);
    }
  });

  router.post('/sessions', async (req: Request, res: Response) => {
    try {
      if (rejectIfUpdating(res)) return;
      const body = req.body && typeof req.body === 'object' ? (req.body as Record<string, unknown>) : {};
      const cwd = typeof body.cwd === 'string' ? body.cwd : '';
      const clientRequestId = parseClientMessageId(body.clientRequestId);
      if (clientRequestId === null) {
        res.status(400).json({
          error: 'session clientRequestId must be an 8-64 char alphanumeric/dash/underscore string',
        });
        return;
      }
      const initialPrefs = {
        model: typeof body.model === 'string' ? body.model : undefined,
        thoughtLevel: typeof body.thoughtLevel === 'string' ? body.thoughtLevel : undefined,
        mode: typeof body.mode === 'string' ? body.mode : undefined,
        ...('additionalDirectories' in body ? { additionalDirectories: body.additionalDirectories } : {}),
      };
      const snapshot = await sessions.createSession(cwd, initialPrefs, clientRequestId);
      res.status(201).json({ ...snapshot, bootId });
    } catch (err) {
      handleRouteError(res, err);
    }
  });

  router.put('/sessions/:id/directories', async (req: Request, res: Response) => {
    try {
      if (rejectIfUpdating(res) || rejectIfCliMaintenance(res)) return;
      const body = req.body && typeof req.body === 'object' ? (req.body as Record<string, unknown>) : null;
      if (!body || !('additionalDirectories' in body)) {
        res.status(400).json({ error: '缺少 additionalDirectories 字段' });
        return;
      }
      const snapshot = await sessions.setSessionAdditionalDirectories(req.params.id, body.additionalDirectories);
      res.json({ ...snapshot, bootId });
    } catch (err) {
      handleRouteError(res, err);
    }
  });

  router.patch('/sessions/:id/meta', async (req: Request, res: Response) => {
    try {
      if (rejectIfUpdating(res) || rejectIfCliMaintenance(res)) return;
      const body =
        req.body && typeof req.body === 'object' && !Array.isArray(req.body)
          ? (req.body as Record<string, unknown>)
          : null;
      if (!body) {
        res.status(400).json({ error: '请求体必须是 JSON 对象' });
        return;
      }
      const patch: { title?: string | null; pinned?: boolean; archived?: boolean } = {};
      if (Object.prototype.hasOwnProperty.call(body, 'title')) {
        patch.title = body.title as string | null;
      }
      if (Object.prototype.hasOwnProperty.call(body, 'pinned')) {
        patch.pinned = body.pinned as boolean;
      }
      if (Object.prototype.hasOwnProperty.call(body, 'archived')) {
        patch.archived = body.archived as boolean;
      }
      const result = await sessions.updateSessionMeta(req.params.id, patch, {
        assertNotMaintenance: () => {
          if (updates?.isUpdating() || updates?.isCliMaintenanceActive()) {
            throw new SessionOperationError('当前正在执行升级或维护任务，请稍候完成后再试', 503);
          }
        },
      });
      res.json({ ...result, bootId });
    } catch (err) {
      handleRouteError(res, err);
    }
  });

  router.delete('/sessions/:id/permanent', async (req: Request, res: Response) => {
    try {
      if (rejectIfUpdating(res) || rejectIfCliMaintenance(res)) return;
      const body =
        req.body && typeof req.body === 'object' && !Array.isArray(req.body)
          ? (req.body as Record<string, unknown>)
          : null;
      const confirmSessionId = body ? body.confirmSessionId : undefined;
      const result = await sessions.deleteSessionPermanently(req.params.id, confirmSessionId, {
        assertNotMaintenance: () => {
          if (updates?.isUpdating() || updates?.isCliMaintenanceActive()) {
            throw new SessionOperationError('当前正在执行升级或维护任务，请稍候完成后再试', 503);
          }
        },
      });
      res.json({ ...result, bootId });
    } catch (err) {
      handleRouteError(res, err);
    }
  });

  router.post('/sessions/:id/fork', async (req: Request, res: Response) => {
    try {
      if (rejectIfUpdating(res) || rejectIfCliMaintenance(res)) return;
      const body = req.body && typeof req.body === 'object' ? (req.body as Record<string, unknown>) : {};
      const parseOptionalString = (field: string): string | undefined => {
        const val = body[field];
        if (val === undefined) return undefined;
        if (typeof val !== 'string') {
          throw new SessionOperationError(`Invalid fork parameter: ${field} must be a string`, 400);
        }
        const trimmed = val.trim();
        return trimmed || undefined;
      };
      const cwd = parseOptionalString('cwd');
      const messageId = parseOptionalString('messageId');
      let anchor: 'latest-completed' | undefined;
      if (body.anchor !== undefined) {
        if (typeof body.anchor !== 'string' || body.anchor.trim() !== 'latest-completed') {
          res.status(400).json({ error: `Unsupported fork anchor: ${String(body.anchor)}` });
          return;
        }
        anchor = 'latest-completed';
      }
      const model = parseOptionalString('model');
      const thoughtLevel = parseOptionalString('thoughtLevel');
      let mode: string | undefined;
      if (body.mode !== undefined) {
        if (typeof body.mode !== 'string') {
          res.status(400).json({ error: 'Invalid fork parameter: mode must be a string' });
          return;
        }
        const trimmedMode = body.mode.trim();
        if (!trimmedMode || trimmedMode.length > 64 || /[\s\0]/.test(trimmedMode)) {
          res.status(400).json({ error: 'Invalid fork parameter: mode must be a valid mode id' });
          return;
        }
        mode = trimmedMode;
      }
      const clientRequestId = parseClientMessageId(body.clientRequestId);
      if (clientRequestId === null) {
        res.status(400).json({
          error: 'session clientRequestId must be an 8-64 char alphanumeric/dash/underscore string',
        });
        return;
      }
      const rawLimit = typeof req.query.limit === 'string' ? req.query.limit.trim().toLowerCase() : '';
      let messageLimit: SessionMessageLimit = 'auto';
      if (rawLimit === 'auto-desktop') {
        messageLimit = 'auto-desktop';
      } else if (rawLimit !== '' && rawLimit !== 'auto') {
        const parsed = Number(rawLimit);
        if (Number.isFinite(parsed) && parsed === 0) {
          messageLimit = undefined;
        } else if (Number.isFinite(parsed) && parsed > 0) {
          messageLimit = Math.min(500, Math.floor(parsed));
        }
      }
      const forked = await sessions.forkSession(req.params.id, {
        cwd,
        ...('additionalDirectories' in body ? { additionalDirectories: body.additionalDirectories } : {}),
        messageId,
        anchor,
        clientRequestId,
        model,
        thoughtLevel,
        mode,
        messageLimit,
      });
      res.status(201).json({ ...forked, bootId });
    } catch (err) {
      handleRouteError(res, err);
    }
  });

  router.get('/sessions/:id', async (req: Request, res: Response) => {
    try {
      const cwd = typeof req.query.cwd === 'string' ? req.query.cwd : undefined;
      const reload = req.query.reload === '1' || req.query.reload === 'true';
      if (reload && rejectIfCliMaintenance(res)) return;
      const rawLimit = typeof req.query.limit === 'string' ? req.query.limit.trim().toLowerCase() : '';
      let messageLimit: SessionMessageLimit = 'auto';
      if (rawLimit === 'auto-desktop') {
        messageLimit = 'auto-desktop';
      } else if (rawLimit !== '' && rawLimit !== 'auto') {
        const parsed = Number(rawLimit);
        if (Number.isFinite(parsed) && parsed === 0) {
          messageLimit = undefined;
        } else if (Number.isFinite(parsed) && parsed > 0) {
          messageLimit = Math.min(500, Math.floor(parsed));
        }
      }
      const model = typeof req.query.model === 'string' && req.query.model.trim() ? req.query.model.trim() : undefined;
      const thoughtLevel =
        typeof req.query.thoughtLevel === 'string' && req.query.thoughtLevel.trim()
          ? req.query.thoughtLevel.trim()
          : undefined;
      const preferredConfig = model || thoughtLevel ? { model, thoughtLevel } : undefined;
      const startedAt = Date.now();
      const snapshot = await sessions.loadOrGetSession(req.params.id, cwd, reload, preferredConfig, messageLimit);
      const loadMs = Date.now() - startedAt;
      console.log(
        `[session] ${new Date().toISOString()} load id=${req.params.id.slice(0, 8)} messages=${snapshot.messages.length}/${snapshot.totalMessages ?? snapshot.messages.length} loadMs=${loadMs}`
      );
      res.json({ ...snapshot, bootId });
    } catch (err) {
      handleRouteError(res, err);
    }
  });

  router.get('/sessions/:id/messages', async (req: Request, res: Response) => {
    try {
      const before = typeof req.query.before === 'string' ? req.query.before.trim() : '';
      const after = typeof req.query.after === 'string' ? req.query.after.trim() : '';
      const until = typeof req.query.until === 'string' ? req.query.until.trim() : '';
      const cwd = typeof req.query.cwd === 'string' ? req.query.cwd : undefined;
      if (until) {
        const rawGap = typeof req.query.contiguousMaxGap === 'string' ? Number(req.query.contiguousMaxGap) : CONTIGUOUS_JUMP_MAX_GAP;
        const contiguousMaxGap =
          Number.isFinite(rawGap) && rawGap >= 0 ? Math.min(50, Math.floor(rawGap)) : CONTIGUOUS_JUMP_MAX_GAP;
        const page = await sessions.getMessagesUntil(req.params.id, before, until, {
          afterMessageId: after || undefined,
          contiguousMaxGap,
          rawCwd: cwd,
        });
        res.json(page);
        return;
      }
      const rawLimit = typeof req.query.limit === 'string' ? Number(req.query.limit) : DEFAULT_SESSION_PAGE_LIMIT;
      const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.min(200, Math.floor(rawLimit)) : DEFAULT_SESSION_PAGE_LIMIT;
      if (before) {
        const page = await sessions.getMessagesBefore(req.params.id, before, limit, cwd);
        res.json(page);
        return;
      }
      if (after) {
        const page = await sessions.getMessagesAfter(req.params.id, after, limit, cwd);
        res.json(page);
        return;
      }
      res.status(400).json({ error: 'Missing required query parameter: before, after, or until' });
    } catch (err) {
      handleRouteError(res, err);
    }
  });

  router.get('/sessions/:id/outline', async (req: Request, res: Response) => {
    try {
      const cwd = typeof req.query.cwd === 'string' ? req.query.cwd : undefined;
      const outline = await sessions.getSessionOutline(req.params.id, cwd);
      res.json(outline);
    } catch (err) {
      handleRouteError(res, err);
    }
  });

  router.get('/sessions/:id/search', async (req: Request, res: Response) => {
    try {
      const q = typeof req.query.q === 'string' ? req.query.q.trim() : '';
      if (!q) {
        res.status(400).json({ error: 'Missing required query parameter: q' });
        return;
      }
      if (q.length > MAX_SESSION_SEARCH_QUERY_CHARS) {
        res.status(400).json({ error: `Search query must be at most ${MAX_SESSION_SEARCH_QUERY_CHARS} characters` });
        return;
      }
      const rawScope = typeof req.query.scope === 'string' ? req.query.scope.trim().toLowerCase() : 'all';
      if (rawScope !== 'all' && rawScope !== 'user' && rawScope !== 'assistant') {
        res.status(400).json({ error: 'Invalid scope parameter: expected all, user, or assistant' });
        return;
      }
      const scope: SessionSearchScope = rawScope;
      const rawLimit = typeof req.query.limit === 'string' ? Number(req.query.limit) : DEFAULT_SESSION_SEARCH_LIMIT;
      const limit =
        Number.isFinite(rawLimit) && rawLimit > 0
          ? Math.min(MAX_SESSION_SEARCH_LIMIT, Math.floor(rawLimit))
          : DEFAULT_SESSION_SEARCH_LIMIT;
      const cwd = typeof req.query.cwd === 'string' ? req.query.cwd : undefined;
      const result = await sessions.searchSessionMessages(req.params.id, q, { scope, limit, cwd });
      res.json(result);
    } catch (err) {
      handleRouteError(res, err);
    }
  });

  router.get('/sessions/:id/tools/:toolCallId', async (req: Request, res: Response) => {
    try {
      const cwd = typeof req.query.cwd === 'string' ? req.query.cwd : undefined;
      const tool = await sessions.getToolCallDetail(req.params.id, req.params.toolCallId, cwd);
      if (!tool) {
        res.status(404).json({ error: 'Tool call detail not found' });
        return;
      }
      res.json({ tool });
    } catch (err) {
      handleRouteError(res, err);
    }
  });

  router.post('/sessions/:id/prompt', async (req: Request, res: Response) => {
    try {
      if (rejectIfUpdating(res)) return;
      const body = req.body && typeof req.body === 'object' ? (req.body as Record<string, unknown>) : {};
      if (body.text !== undefined && typeof body.text !== 'string') {
        res.status(400).json({ error: 'prompt text must be a string' });
        return;
      }
      const text = typeof body.text === 'string' ? body.text : '';
      const cwd = typeof body.cwd === 'string' && body.cwd.trim() ? body.cwd.trim() : undefined;
      const images = parseImages(body.images);
      if (images === null) {
        res.status(400).json({ error: 'prompt images must be an array of valid image attachments' });
        return;
      }
      const attachmentIds = parseAttachmentIds(body.attachmentIds);
      if (attachmentIds === null) {
        res.status(400).json({ error: 'prompt attachmentIds must be an array of valid attachment IDs' });
        return;
      }
      const preferredConfig = parsePreferredConfig(body.preferredConfig);
      if (preferredConfig === null) {
        res.status(400).json({ error: 'prompt preferredConfig must be an object' });
        return;
      }
      let preferredMode: string | undefined;
      if (body.preferredMode !== undefined) {
        if (typeof body.preferredMode !== 'string') {
          res.status(400).json({ error: 'prompt preferredMode must be a string' });
          return;
        }
        const trimmedMode = body.preferredMode.trim();
        if (!trimmedMode || trimmedMode.length > 64 || /[\s\0]/.test(trimmedMode)) {
          res.status(400).json({ error: 'prompt preferredMode is invalid' });
          return;
        }
        preferredMode = trimmedMode;
      }
      const clientMessageId = parseClientMessageId(body.clientMessageId);
      if (clientMessageId === null) {
        res.status(400).json({
          error: 'prompt clientMessageId must be an 8-64 char alphanumeric/dash/underscore string',
        });
        return;
      }
      const { message, reloaded, stateVersion, completion } = await sessions.acceptAndStartPrompt(
        req.params.id,
        text,
        images,
        attachmentIds,
        cwd,
        preferredConfig,
        clientMessageId,
        preferredMode
      );
      void completion.catch(() => {});
      res.status(202).json({ ok: true, message, reloaded, stateVersion, bootId });
    } catch (err) {
      handleRouteError(res, err);
    }
  });

  router.post('/sessions/:id/mode', async (req: Request, res: Response) => {
    try {
      if (rejectIfUpdating(res)) return;
      const body = req.body && typeof req.body === 'object' ? (req.body as Record<string, unknown>) : {};
      const modeId = typeof body.modeId === 'string' ? body.modeId.trim() : '';
      if (!modeId || modeId.length > 64 || /[\s\0]/.test(modeId)) {
        res.status(400).json({ error: 'Invalid modeId' });
        return;
      }
      const modes = await sessions.setMode(req.params.id, modeId);
      res.json({ ok: true, modes });
    } catch (err) {
      handleRouteError(res, err);
    }
  });

  router.post('/sessions/:id/cancel', async (req: Request, res: Response) => {
    try {
      await sessions.cancelTurn(req.params.id);
      res.json({ ok: true });
    } catch (err) {
      handleRouteError(res, err);
    }
  });

  router.post('/sessions/:id/permissions/:requestId', (req: Request, res: Response) => {
    try {
      const body = req.body && typeof req.body === 'object' ? (req.body as Record<string, unknown>) : {};
      const outcome = body.outcome;
      if (outcome !== 'selected' && outcome !== 'cancelled') {
        res.status(400).json({ error: 'permission outcome must be selected or cancelled' });
        return;
      }
      const optionId = typeof body.optionId === 'string' && body.optionId.trim() ? body.optionId.trim() : undefined;
      if (outcome === 'selected' && !optionId) {
        res.status(400).json({ error: 'permission optionId is required when outcome is selected' });
        return;
      }
      const resolved = sessions.respondPermission(req.params.id, req.params.requestId, outcome, optionId);
      res.json({ ok: true, resolved });
    } catch (err) {
      handleRouteError(res, err);
    }
  });

  router.post('/sessions/:id/elicitations/:requestId', (req: Request, res: Response) => {
    try {
      const body = req.body && typeof req.body === 'object' ? (req.body as Record<string, unknown>) : {};
      const action = body.action;
      if (action !== 'accept' && action !== 'decline' && action !== 'cancel') {
        res.status(400).json({ error: 'elicitation action must be accept, decline, or cancel' });
        return;
      }
      if (body.content !== undefined && (!body.content || typeof body.content !== 'object' || Array.isArray(body.content))) {
        res.status(400).json({ error: 'elicitation content must be an object' });
        return;
      }
      const resolved = sessions.respondElicitation(
        req.params.id,
        req.params.requestId,
        action,
        body.content as Record<string, unknown> | undefined
      );
      res.json({ ok: true, resolved });
    } catch (err) {
      handleRouteError(res, err);
    }
  });

  router.post(
    '/uploads',
    express.raw({ type: 'application/octet-stream', limit: MAX_ATTACHMENT_BYTES }),
    async (req: Request, res: Response) => {
      try {
        if (!attachments) {
          res.status(503).json({ error: 'Attachment uploads are not enabled' });
          return;
        }
        if (!Buffer.isBuffer(req.body) || req.body.length === 0) {
          res.status(400).json({ error: 'Uploaded file body is empty' });
          return;
        }
        const rawHeaderName = req.headers['x-file-name'];
        const rawName =
          typeof rawHeaderName === 'string'
            ? decodeHeaderFileName(rawHeaderName)
            : typeof req.query.name === 'string'
              ? req.query.name
              : undefined;
        const rawHeaderMime = req.headers['x-file-mime'];
        const rawMime =
          typeof rawHeaderMime === 'string'
            ? rawHeaderMime
            : typeof req.query.mimeType === 'string'
              ? req.query.mimeType
              : undefined;
        const rawHeaderWorkspace = req.headers['x-workspace-path'];
        const rawWorkspacePath =
          typeof rawHeaderWorkspace === 'string'
            ? decodeHeaderFileName(rawHeaderWorkspace).trim()
            : typeof req.query.cwd === 'string'
              ? req.query.cwd.trim()
              : '';
        const ownerWorkspace = rawWorkspacePath ? workspaces.assertTrusted(rawWorkspacePath).path : undefined;
        const stored = await attachments.saveBuffer(
          req.body,
          rawName,
          rawMime,
          ownerWorkspace ? { workspacePath: ownerWorkspace } : undefined
        );
        res.status(201).json(attachments.toPublicMeta(stored));
      } catch (err) {
        handleRouteError(res, err);
      }
    }
  );

  router.get('/attachments/:id', async (req: Request, res: Response) => {
    try {
      if (!attachments) {
        res.status(404).json({ error: 'Attachment not found' });
        return;
      }
      const id = req.params.id;
      const meta = attachments.get(id);
      if (!meta) {
        res.status(404).json({ error: '附件不存在或已过期清理' });
        return;
      }
      if (meta.workspacePath) {
        try {
          workspaces.assertTrusted(meta.workspacePath);
        } catch (trustErr) {
          if (meta.sessionIds && meta.sessionIds.size > 0) {
            for (const sid of Array.from(meta.sessionIds)) {
              attachments.revokeBySession(sid);
            }
          } else if (meta.sessionId) {
            attachments.revokeBySession(meta.sessionId);
          } else {
            attachments.revoke(id);
          }
          throw trustErr;
        }
      }

      if (req.query.preview === '1' || req.query.preview === 'true') {
        const preview = await attachments.readTextPreview(id);
        if (!preview) {
          res.status(404).json({ error: '附件不存在或已过期清理' });
          return;
        }
        res.setHeader('Cache-Control', 'private, no-store');
        res.json(preview);
        return;
      }

      const target = await attachments.openReadableTarget(id);
      if (!target) {
        res.status(404).json({ error: '附件文件不存在或已过期清理' });
        return;
      }

      const forceDownload = req.query.download === '1' || req.query.download === 'true';
      const allowInline =
        !forceDownload && (isSafeInlineImageMime(meta.mimeType) || isSafeInlineMediaMime(meta.mimeType));
      const isInlinePdf = allowInline && meta.mimeType === 'application/pdf';
      const rawBinary = isInlinePdf && (req.query.raw === '1' || req.query.raw === 'true');
      const pinned = attachments.pin(id);
      await streamFileWithRange(req, res, {
        diskPath: target.diskPath,
        name: meta.name,
        mimeType: meta.mimeType || 'application/octet-stream',
        allowInline,
        rawBinary,
        cacheControl: isInlinePdf ? 'private, no-cache' : 'private, no-store',
        computeEtag: isInlinePdf,
        onFinish: pinned ? () => attachments.unpin(id) : undefined,
      });
    } catch (err) {
      handleRouteError(res, err);
    }
  });

  router.delete('/sessions/:id', async (req: Request, res: Response) => {
    try {
      await sessions.closeSession(req.params.id);
      res.json({ ok: true });
    } catch (err) {
      handleRouteError(res, err);
    }
  });

  router.get('/workspaces/git/status', async (req: Request, res: Response) => {
    try {
      const cwd = typeof req.query.cwd === 'string' ? req.query.cwd : '';
      const status = await workspaces.getGitStatus(cwd);
      res.json(status);
    } catch (err) {
      handleRouteError(res, err);
    }
  });

  router.get('/workspaces/git/diff', async (req: Request, res: Response) => {
    try {
      const cwd = typeof req.query.cwd === 'string' ? req.query.cwd : '';
      const file = typeof req.query.file === 'string' ? req.query.file : undefined;
      const result = await workspaces.getGitDiff(cwd, file);
      res.json(result);
    } catch (err) {
      handleRouteError(res, err);
    }
  });

  router.get('/workspaces/files', async (req: Request, res: Response) => {
    try {
      const cwd = typeof req.query.cwd === 'string' ? req.query.cwd : '';
      const q = typeof req.query.q === 'string' ? req.query.q : '';
      const rawExtra = req.query.extraCwd;
      const extraCwds: string[] = Array.isArray(rawExtra)
        ? rawExtra.filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
        : typeof rawExtra === 'string' && rawExtra.trim().length > 0
          ? [rawExtra]
          : [];
      const entries =
        extraCwds.length > 0
          ? await workspaces.searchMultiWorkspaceFileEntries(cwd, extraCwds, q, 30)
          : await workspaces.searchFileEntries(cwd, q, 30);
      res.json({ files: entries.map((e) => e.path), entries });
    } catch (err) {
      handleRouteError(res, err);
    }
  });

  router.get('/workspaces/tree', async (req: Request, res: Response) => {
    try {
      const cwd = typeof req.query.cwd === 'string' ? req.query.cwd : '';
      const dir = typeof req.query.dir === 'string' ? req.query.dir : '';
      const rawLimit =
        typeof req.query.limit === 'string' && req.query.limit.trim() !== ''
          ? Number(req.query.limit)
          : undefined;
      const tree = await workspaces.listWorkspaceTree(cwd, dir, rawLimit);
      res.json(tree);
    } catch (err) {
      handleRouteError(res, err);
    }
  });

  router.get('/workspaces/file', async (req: Request, res: Response) => {
    try {
      const filePath = typeof req.query.path === 'string' ? req.query.path : '';
      const cwd = typeof req.query.cwd === 'string' ? req.query.cwd : undefined;
      const preview = await workspaces.readFilePreview(filePath, cwd);
      res.json(preview);
    } catch (err) {
      handleRouteError(res, err);
    }
  });

  router.get('/workspaces/image', async (req: Request, res: Response) => {
    try {
      const filePath = typeof req.query.path === 'string' ? req.query.path : '';
      const cwd = typeof req.query.cwd === 'string' ? req.query.cwd : undefined;
      const image = await workspaces.readWorkspaceImage(filePath, cwd);
      const encodedName = encodeURIComponent(image.name);
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('X-Frame-Options', 'DENY');
      res.setHeader('Cache-Control', 'private, no-store');
      res.setHeader('Content-Type', image.mimeType);
      res.setHeader('Content-Disposition', `inline; filename*=UTF-8''${encodedName}`);
      if (image.isSvg) {
        // Sandbox standalone SVG navigation so embedded scripts can never run in app origin
        res.setHeader('Content-Security-Policy', 'sandbox');
      } else {
        res.setHeader(
          'Content-Security-Policy',
          "default-src 'none'; img-src 'self'; style-src 'unsafe-inline'; frame-ancestors 'none'"
        );
      }
      res.setHeader('Content-Length', String(image.data.length));
      res.end(image.data);
    } catch (err) {
      handleRouteError(res, err);
    }
  });

  router.get('/workspaces/media', async (req: Request, res: Response) => {
    try {
      const filePath = typeof req.query.path === 'string' ? req.query.path : '';
      const cwd = typeof req.query.cwd === 'string' ? req.query.cwd : undefined;
      const forceDownload = req.query.download === '1' || req.query.download === 'true';
      const media = await workspaces.resolveWorkspaceMedia(filePath, cwd);
      const isInlinePdf = !forceDownload && media.mimeType === 'application/pdf';
      const rawBinary = isInlinePdf && (req.query.raw === '1' || req.query.raw === 'true');
      await streamFileWithRange(req, res, {
        diskPath: media.path,
        name: media.name,
        mimeType: media.mimeType,
        allowInline: !forceDownload,
        rawBinary,
        cacheControl: isInlinePdf ? 'private, no-cache' : 'private, no-store',
        computeEtag: isInlinePdf,
        maxBytes: MAX_WORKSPACE_MEDIA_BYTES,
      });
    } catch (err) {
      handleRouteError(res, err);
    }
  });

  router.get('/updates/check', async (req: Request, res: Response) => {
    try {
      if (!updates) {
        res.status(503).json({ error: 'Update service is not enabled' });
        return;
      }
      const force = req.query.refresh === '1' || req.query.refresh === 'true';
      const result = await updates.checkUpdates(force);
      res.json(result);
    } catch (err) {
      handleRouteError(res, err);
    }
  });

  router.get('/updates/status', (_req: Request, res: Response) => {
    try {
      if (!updates) {
        res.status(503).json({ error: 'Update service is not enabled' });
        return;
      }
      res.json(updates.getUpdateStatus());
    } catch (err) {
      handleRouteError(res, err);
    }
  });

  router.post('/updates/cli', async (_req: Request, res: Response) => {
    try {
      if (!updates) {
        res.status(503).json({ error: 'Update service is not enabled' });
        return;
      }
      const job = await updates.startCliUpdate();
      res.status(job.state === 'running' ? 202 : 200).json({ ok: true, job });
    } catch (err) {
      handleRouteError(res, err);
    }
  });

  router.post('/updates/webui', async (_req: Request, res: Response) => {
    try {
      if (!updates) {
        res.status(503).json({ error: 'Update service is not enabled' });
        return;
      }
      const job = await updates.startWebuiUpdate();
      res.status(job.state === 'running' ? 202 : 200).json({ ok: true, job });
    } catch (err) {
      handleRouteError(res, err);
    }
  });

  router.post('/updates/webui/confirm-pending', async (req: Request, res: Response) => {
    try {
      if (!updates) {
        res.status(503).json({ error: 'Update service is not enabled' });
        return;
      }
      const body = (req.body && typeof req.body === 'object' ? req.body : {}) as {
        jobId?: unknown;
        backupDirName?: unknown;
      };
      const result = await updates.confirmPendingWebuiCleanup({
        jobId: typeof body.jobId === 'string' ? body.jobId : undefined,
        backupDirName: typeof body.backupDirName === 'string' ? body.backupDirName : undefined,
      });
      res.json(result);
    } catch (err) {
      handleRouteError(res, err);
    }
  });

  // Catch-all JSON 404 for unmatched /api/* endpoints (never fall through to Express HTML error pages)
  router.use((req: Request, res: Response) => {
    res.status(404).json({ error: `API endpoint not found: ${req.method} ${req.path}` });
  });

  return router;
}

const SENSITIVE_KEY_PATTERN = /(token|secret|password|passwd|apikey|api_key|authorization|cookie|credential|private_?key)/i;
const SENSITIVE_CONTAINER_KEYS = new Set(['env', 'headers', 'httpheaders']);

export function sanitizeSettingsForDisplay(value: unknown, parentKey = ''): unknown {
  if (typeof value === 'string') {
    // Redact embedded credentials in URLs like http://user:pass@host:port
    if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\/[^/\s@]+:[^/\s@]+@/.test(value)) {
      return value.replace(/^([a-zA-Z][a-zA-Z0-9+.-]*:\/\/)[^/\s@]+:[^/\s@]+@/, '$1***:***@');
    }
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => sanitizeSettingsForDisplay(item, parentKey));
  }
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    const parentLower = parentKey.toLowerCase();
    const isSensitiveContainer = SENSITIVE_CONTAINER_KEYS.has(parentLower);
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (isSensitiveContainer || SENSITIVE_KEY_PATTERN.test(k)) {
        out[k] = '[REDACTED]';
      } else {
        out[k] = sanitizeSettingsForDisplay(v, k);
      }
    }
    return out;
  }
  return value;
}

function decodeHeaderFileName(raw: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

function handleRouteError(res: Response, err: unknown): void {
  if (err instanceof UpdateError) {
    res.status(err.statusCode).json({ error: err.message, ...(err.logs ? { logs: err.logs } : {}) });
    return;
  }
  if (
    err instanceof WorkspaceError ||
    err instanceof AttachmentError ||
    err instanceof McpError ||
    err instanceof PluginError ||
    err instanceof ConversationCliError ||
    err instanceof SnippetStoreError ||
    err instanceof AppearanceStoreError ||
    err instanceof SessionMetaStoreError ||
    err instanceof SessionOperationError
  ) {
    res.status(err.statusCode).json({ error: err.message });
    return;
  }
  const msg = err instanceof Error ? err.message : String(err);
  if (/ACP client (?:is )?paused (?:for|during) CLI update/i.test(msg)) {
    res.status(503).json({ error: '正在更新 Antigravity CLI，请稍候完成后再试' });
    return;
  }
  const statusCode = /^Session not found:/i.test(msg)
    ? 404
    : /unsupported|^Prompt cannot be empty$|附件已失效/i.test(msg)
      ? 400
      : 500;
  res.status(statusCode).json({ error: msg });
}
