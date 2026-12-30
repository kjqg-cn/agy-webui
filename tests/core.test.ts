import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import zlib from 'node:zlib';
import express from 'express';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { createServer as createViteServer, loadConfigFromFile } from 'vite';
import { WebSocket, WebSocketServer } from 'ws';
import {
  buildTreeGitBadges,
  extractSideChatMessages,
  formatTreeFileSize,
  isTreeDirDirty,
  isWorkspaceImagePath,
  lookupTreeGitStatus,
  MAX_RENDER_TREE_DEPTH,
  mergeFileTreeSearchMatchItems,
  mergeFileTreeSearchMatches,
  parseLocalPanelSlashCommand,
  parseSideChatStore,
  parseStoredWorkspacePanelTab,
  promoteSideChatSession,
  recordSideChatBinding,
  removeDeletedSessionFromSideChatStore,
  resolvePlanToggleTarget,
  resolveWorkspaceLightboxTarget,
  shouldAllowTreeDirectoryRecursion,
  sortSidebarSessions,
  unbindSideChatForParent,
} from '../client/lib/workspacePanel.js';
import { api, ApiError } from '../client/lib/api.js';
import {
  computeCenteredScrollLeft,
  computeComposerPopoverMaxHeight,
  computeMessageJumpScrollTop,
  detectNewTailUserMessage,
  resolveNextChatPinnedState,
  resolvePrependScrollAction,
} from '../client/lib/chatScroll.js';
import {
  computeCtrlLeftAcrossNewline,
  extractSessionUserHistory,
  INITIAL_COMPOSER_HISTORY_STATE,
  INITIAL_COMPOSER_LAYOUT_STATE,
  isCaretOnFirstLine,
  isCaretOnLastLine,
  mergeSessionUserHistory,
  resolveComposerLayoutState,
  resolveComposerSessionSwitch,
  stepComposerHistory,
} from '../client/lib/composerKeys.js';
import { buildElicitationContent } from '../client/lib/elicitation.js';
import {
  canRenderInlinePdfIframe,
  clampImagePanOffset,
  computeAnchoredZoom,
  computeImageFitDimensions,
  computePdfCanvasDimensions,
  PDF_MAX_CANVAS_DIM,
  PDF_MAX_CANVAS_PIXELS,
  stepImageZoom,
} from '../client/lib/mediaPreview.js';
import {
  clearPdfBytesCache,
  fetchPdfBytesWithCache,
  pdfByteCache,
  PdfByteCache,
  toRawPdfFetchUrl,
} from '../client/lib/pdfCache.js';
import {
  parseShieldsBadge,
  rehypeSafeHtml,
  sanitizeHtmlElementProperties,
  sanitizeSafeHtmlUrl,
  transformSafeHtmlTree,
  type HastElementNode,
  type HastRootNode,
  type SimpleDomNodeLike,
} from '../client/lib/markdownSafeHtml.js';
import {
  formatToolCardTitle,
  isCaseInsensitiveWorkspace,
  parseFileLinkHref,
  resolveMatchingGitFilePath,
  toDisplayRelativePath,
} from '../client/lib/fileLinks.js';
import { highlightCodeToLines } from '../client/lib/codeHighlight.js';
import {
  CODE_BLOCK_MAX_CHARS,
  FILE_VIEWER_MAX_LINES,
  inferHighlightLanguageFromPath,
  isMermaidLanguage,
  MERMAID_MAX_CHARS,
  normalizeHighlightLanguage,
  parseHljsHtmlToLines,
  sanitizeMermaidSvg,
  shouldHighlightCode,
  shouldRenderMermaid,
} from '../client/lib/highlightMeta.js';
import {
  computeNextQuotaTimerDelayMs,
  DEFAULT_NOTIFICATION_VOLUME,
  DESKTOP_NOTIFICATION_STORAGE_KEY,
  formatCompactionMetaParts,
  formatDuration,
  formatFullLocalTime,
  formatLiveDuration,
  formatMessageTime,
  formatResetCountdown,
  formatTokens,
  LEGACY_SOUND_STORAGE_KEY,
  NOTIFICATION_VOLUME_STORAGE_KEY,
  notificationVolumeToGain,
  parseDesktopNotificationEnabled,
  parseNotificationVolume,
  readStoredDesktopNotificationEnabled,
  readStoredNotificationVolume,
  resolveDisplayUsage,
  writeStoredDesktopNotificationEnabled,
  writeStoredNotificationVolume,
} from '../client/lib/format.js';
import {
  cloneDefaultPromptSnippets,
  executeSnippetsRefresh,
  executeSnippetsSave,
  insertSnippetAtCursor,
  measureCanonicalSnippetsBytes,
  mergeImportedSnippets,
  parseSnippetsImportJson,
  PROMPT_SNIPPETS_STORAGE_KEY,
  readCachedPromptSnippets,
  readCachedPromptSnippetsState,
  resolveSnippetClickBehavior,
  resolveSnippetsServerReconcile,
  selectQuickSlashCommands,
  serializeSnippetsExport,
  SnippetsSyncCoordinator,
  writeCachedPromptSnippets,
  type SnippetsSyncHost,
} from '../client/lib/promptSnippets.js';
import {
  applySessionListRefresh,
  applySessionRead,
  applySessionRunState,
  applySessionRunSync,
  clearSessionUnread,
  createInitialSessionActivity,
  filterSessionsForWorkspaceScope,
  isSameWorkspacePath,
  markSessionLocallyRunning,
  MAX_STORED_UNREAD_SESSIONS,
  readStoredUnreadSessions,
  removeStoredSessionUnread,
  resolveVisibleSessions,
  syncUnreadFromStorage,
  UNREAD_SESSIONS_STORAGE_KEY,
  writeStoredUnreadSessions,
  type SessionsListScope,
} from '../client/lib/sessionActivity.js';
import {
  applySessionDelta,
  hasCompletedTurnBeforeActiveTurn,
  mergeAroundMessagesPage,
  mergeIncomingSessionSnapshot,
  mergeNewerMessagesPage,
  mergeOlderMessagesPage,
  mergeReturnToLatestSnapshot,
  resolveActiveTurnStartIndex,
  shouldApplyRunningFromPromptAck,
  type ClientSessionSnapshot,
} from '../client/lib/sessionWindow.js';
import {
  APPEARANCE_CSS_HOOKS_REFERENCE,
  AppearanceSyncCoordinator,
  acquireThemeColorOverlay,
  applyAppearanceToDocument,
  applyWorkspaceAccentBinding,
  acquireChatOverlayLock,
  blendHexWithOverlay,
  buildCssPreviewConfirmSaveInput,
  buildCustomTokensCss,
  buildRemoveWorkspaceAccentUpdater,
  cancelActiveWorkspaceTransition,
  clampWorkspaceTransitionDurationMs,
  createNextCssPreviewState,
  DEFAULT_LOCAL_APPEARANCE_PREFS,
  DEFAULT_WORKSPACE_TRANSITION_MS,
  executeAppearanceRefresh,
  executeAppearanceSave,
  formatWorkspaceAccentDisplay,
  getActiveChatOverlayCount,
  getEffectiveThemeColor,
  hasActiveChatOverlay,
  isSafeThemeMode,
  lockChromeEnterPace,
  lockControlEnterPace,
  lockIconPopPace,
  lockItemEnterPace,
  MAX_WORKSPACE_TRANSITION_MS,
  migrateLegacyWorkspaceAccents,
  MIN_WORKSPACE_TRANSITION_MS,
  parseAppearanceThemePack,
  parseLocalAppearancePrefs,
  readCachedAppearanceState,
  resolveAppearanceSaveInput,
  resolveEffectiveAccent,
  resolveEffectiveDark,
  resolveManifestHref,
  resolveWorkspaceAccentBindingKey,
  resolveWorkspaceAccentRemovalTarget,
  runWithThemeTransition,
  runWithWorkspaceTransition,
  serializeAppearanceThemePack,
  shouldAutoMigrateLegacyWorkspaceAccents,
  WORKSPACE_TRANSITION_DURATION_PRESETS,
  WORKSPACE_TRANSITION_PRESETS,
  writeCachedAppearanceConfig,
  type AppearanceSyncHost,
} from '../client/lib/theme.js';
import {
  collectTurnChangedFilesByMessageId,
  extractTurnChangedFiles,
  isCompletedMutatingTool,
  resolveAssistantTurnChangeBuckets,
} from '../client/lib/turnChanges.js';
import {
  cloneAppearanceConfig,
  DEFAULT_APPEARANCE_CONFIG,
  DEFAULT_PROMPT_SNIPPETS,
  classifyMediaKind,
  getWorkspaceMediaMimeByExt,
  isSafeInlineMediaMime,
  MAX_CUSTOM_CSS_BYTES,
  MAX_PROMPT_SNIPPETS,
  MAX_PROMPT_SNIPPETS_IMPORT_BYTES,
  SessionStateVersionTracker,
  validateAppearanceConfigInput,
  validateCustomCssSecurity,
  type AppearanceConfig,
  type ChatBlock,
  type ChatMessage,
  type PromptSnippet,
  type SessionMessagesPage,
  type SessionSummary,
  type ToolCallItem,
} from '../shared/protocol.js';
import type { AcpClient } from '../server/acp-client.js';
import {
  APPEARANCE_FILE_NAME,
  AppearanceStore,
  AppearanceStoreError,
} from '../server/appearance-store.js';
import { AttachmentStore, matchesSafeInlineMagic } from '../server/attachment-store.js';
import {
  AuthService,
  formatClientLogMeta,
  getClientIp,
  isHttpsRequest,
  isLoopbackAddress,
  parseCookies,
  parseTrustProxyMode,
  toRateLimitKey,
} from '../server/auth.js';
import type { CliBridge } from '../server/cli-bridge.js';
import { acceptsGzip, createJsonGzipMiddleware } from '../server/compression.js';
import {
  isWeakAuthToken,
  normalizeWorkspacePath,
  parseWindowsProxyServer,
  resolveProjectRoot,
  type ServerConfig,
} from '../server/config.js';
import {
  compileGoStyleRegex,
  evaluateCliPermission,
  extractCliPermissionRules,
  mapApprovalModeToAcpModeId,
  type CliPermissionRules,
} from '../server/permission-policy.js';
import {
  getInfoToggleImpact,
  matchesSearchQuery,
  parseAgentsResult,
  parseChangelogResult,
  parseConfigSettings,
  parseHelpResult,
  parseHooksResult,
  parsePermissionsResult,
  parsePluginsResult,
  parseSkillsResult,
  splitInlineCodeSegments,
} from '../client/lib/infoParsers.js';
import { createApiRouter, parseSingleByteRange, sanitizeSettingsForDisplay } from '../server/routes.js';
import { SESSION_DIRS_FILE_NAME, SessionDirsStore } from '../server/session-dirs-store.js';
import { applyAcpSessionUpdate, SessionManager } from '../server/session-manager.js';
import {
  SNIPPETS_FILE_NAME,
  SnippetStore,
  SnippetStoreError,
  validatePromptSnippetsInput,
} from '../server/snippet-store.js';
import {
  hashPromptText,
  TURN_METRICS_FILE_NAME,
  TurnMetricsStore,
} from '../server/turn-metrics-store.js';
import {
  isSensitiveFileName,
  isSensitiveFilePath,
  parseGitStatusPorcelain,
  WorkspaceError,
  WorkspaceService,
} from '../server/workspace-service.js';
import {
  createWsSessionGuard,
  parseClientWsMessage,
  validateCookieWriteOrigin,
  validateWsOrigin,
} from '../server/ws-guard.js';

test('normalizeWorkspacePath handles Windows ACP leading-slash paths and case insensitivity', () => {
  const fromSettings = normalizeWorkspacePath('D:\\Workspaces\\Demo\\agy-webui', 'win32');
  const fromAcp = normalizeWorkspacePath('/D:/Workspaces/Demo/agy-webui/', 'win32');
  const mixedCase = normalizeWorkspacePath('d:/workspaces/demo/agy-webui', 'win32');

  assert.equal(fromSettings, 'd:/workspaces/demo/agy-webui');
  assert.equal(fromAcp, fromSettings);
  assert.equal(mixedCase, fromSettings);
});

test('normalizeWorkspacePath handles POSIX paths cleanly', () => {
  const p1 = normalizeWorkspacePath('/Users/alice/dev/repo/', 'darwin');
  const p2 = normalizeWorkspacePath('/Users/alice/dev/repo', 'darwin');
  assert.equal(p1, '/Users/alice/dev/repo');
  assert.equal(p2, p1);
});

test('AuthService verifies token, signs/validates/revokes session cookies, and rate limits', () => {
  const auth = new AuthService('super-secret-token-12345');
  assert.equal(auth.verifyRawToken('super-secret-token-12345'), true);
  assert.equal(auth.verifyRawToken('wrong-token'), false);

  const now = 1_700_000_000_000;
  const cookie = auth.createSessionCookieValue(now);
  const otherDeviceCookie = auth.createSessionCookieValue(now);
  assert.notEqual(cookie, otherDeviceCookie, 'Each login must mint a unique per-device session cookie');
  assert.equal(auth.verifySessionCookieValue(cookie, now + 60_000), true);
  assert.equal(auth.verifySessionCookieValue(otherDeviceCookie, now + 60_000), true);
  assert.equal(auth.verifySessionCookieValue(`${cookie}tampered`, now + 60_000), false);
  // Expired after 31 days
  assert.equal(auth.verifySessionCookieValue(cookie, now + 31 * 86_400_000), false);

  // Per-device session revocation invalidates ONLY the target sid while keeping other devices active
  const deviceSid = cookie.split('.')[3];
  assert.equal(auth.revokeSession(deviceSid), true);
  assert.equal(auth.verifySessionCookieValue(cookie, now + 60_000), false);
  assert.equal(auth.verifySessionCookieValue(otherDeviceCookie, now + 60_000), true);

  // Server-side epoch revocation invalidates ALL remaining cookies immediately (R13)
  auth.revokeAllSessions();
  assert.equal(auth.verifySessionCookieValue(otherDeviceCookie, now + 60_000), false);
  const freshCookie = auth.createSessionCookieValue(now + 60_000);
  assert.equal(auth.verifySessionCookieValue(freshCookie, now + 120_000), true);

  const parsed = parseCookies(`foo=bar; agy_webui_session=${freshCookie}`);
  assert.equal(parsed.agy_webui_session, freshCookie);

  for (let i = 0; i < 15; i++) {
    assert.equal(auth.checkLoginRateLimit('10.0.0.5', now).allowed, true);
  }
  assert.equal(auth.checkLoginRateLimit('10.0.0.5', now).allowed, false);
  auth.clearLoginRateLimit('10.0.0.5');
  assert.equal(auth.checkLoginRateLimit('10.0.0.5', now).allowed, true);
});

test('R01: parseClientWsMessage rejects null, primitives, arrays, and malformed payloads safely', () => {
  assert.equal(parseClientWsMessage('null').ok, false);
  assert.equal(parseClientWsMessage('123').ok, false);
  assert.equal(parseClientWsMessage('[]').ok, false);
  assert.equal(parseClientWsMessage('{bad json').ok, false);
  assert.equal(parseClientWsMessage('{}').ok, false);
  assert.equal(parseClientWsMessage(JSON.stringify({ type: 'subscribe', sessionId: 123 })).ok, false);
  assert.equal(
    parseClientWsMessage(JSON.stringify({ type: 'prompt', sessionId: 's1', text: 'hi', images: 'not-array' })).ok,
    false
  );
  assert.equal(
    parseClientWsMessage(
      JSON.stringify({ type: 'prompt', sessionId: 's1', text: 'hi', images: [{ mimeType: 'text/plain', data: 'abc' }] })
    ).ok,
    false
  );

  const valid = parseClientWsMessage(
    JSON.stringify({
      type: 'prompt',
      sessionId: 's1',
      text: 'hello',
      images: [{ mimeType: 'image/png', data: 'AAAA', name: 'a.png' }],
    })
  );
  assert.equal(valid.ok, true);
});

test('R04: validateWsOrigin blocks cross-origin/different-port CSWSH while permitting same-host and ALLOWED_ORIGINS', () => {
  assert.equal(validateWsOrigin(undefined, '127.0.0.1:3080', []), true);
  assert.equal(validateWsOrigin('http://127.0.0.1:3080', '127.0.0.1:3080', []), true);
  assert.equal(validateWsOrigin('http://127.0.0.1:5173', '127.0.0.1:3080', []), false);
  assert.equal(validateWsOrigin('https://evil.example', '127.0.0.1:3080', []), false);
  assert.equal(validateWsOrigin('not-a-url', '127.0.0.1:3080', []), false);
  assert.equal(
    validateWsOrigin('https://agy.example.com', '127.0.0.1:3080', ['https://agy.example.com']),
    true
  );
});

test('R05 & R15: isWeakAuthToken detects short/common tokens and resolveProjectRoot finds agy-webui root', async () => {
  assert.equal(isWeakAuthToken('admin123'), true);
  assert.equal(isWeakAuthToken('12345678901'), true);
  assert.equal(isWeakAuthToken('password123'), true);
  assert.equal(isWeakAuthToken('xK9_pQ2mN8vL4rT7zW1cB5yF'), false);

  const root = resolveProjectRoot();
  const expectedRoot = path.resolve(import.meta.dirname, '..');
  assert.equal(path.resolve(root), expectedRoot);
  const pkg = JSON.parse(await fs.readFile(path.join(root, 'package.json'), 'utf8')) as { name?: string };
  assert.equal(pkg.name, 'agy-webui');
});

test('R16: parseGitStatusPorcelain extracts branch, ahead/behind, renames, and unquoted paths', () => {
  const sample = [
    '## main...origin/main [ahead 2, behind 1]',
    ' M server/index.ts',
    'R  old/name.ts -> new/name.ts',
    '?? "docs/中文说明.md"',
  ].join('\n');
  const parsed = parseGitStatusPorcelain(sample);
  assert.equal(parsed.isRepo, true);
  assert.equal(parsed.branch, 'main');
  assert.equal(parsed.ahead, 2);
  assert.equal(parsed.behind, 1);
  assert.equal(parsed.dirty, true);
  assert.equal(parsed.changedCount, 3);
  assert.deepEqual(parsed.files[0], { status: 'M', path: 'server/index.ts' });
  assert.deepEqual(parsed.files[1], { status: 'R', path: 'new/name.ts' });
  assert.deepEqual(parsed.files[2], { status: '??', path: 'docs/中文说明.md' });
});

test('parseWindowsProxyServer handles plain host:port, URLs, and multi-protocol WinINET strings', () => {
  assert.deepEqual(parseWindowsProxyServer('127.0.0.1:20808'), {
    httpProxy: 'http://127.0.0.1:20808',
    httpsProxy: 'http://127.0.0.1:20808',
  });
  assert.deepEqual(parseWindowsProxyServer('http://127.0.0.1:7890'), {
    httpProxy: 'http://127.0.0.1:7890',
    httpsProxy: 'http://127.0.0.1:7890',
  });
  assert.deepEqual(parseWindowsProxyServer('http=127.0.0.1:7890;https=127.0.0.1:7891'), {
    httpProxy: 'http://127.0.0.1:7890',
    httpsProxy: 'http://127.0.0.1:7891',
  });
  assert.deepEqual(parseWindowsProxyServer('socks=127.0.0.1:10808'), {
    httpProxy: 'socks5://127.0.0.1:10808',
    httpsProxy: 'socks5://127.0.0.1:10808',
  });
});

test('R13: sanitizeSettingsForDisplay redacts sensitive keys, env, headers, and proxy credentials', () => {
  const sanitized = sanitizeSettingsForDisplay({
    model: 'gemini-4-neon',
    proxy: 'http://alice:supersecret@127.0.0.1:7890',
    mcpServers: {
      demo: {
        command: 'node',
        env: { GITHUB_TOKEN: 'ghp_123', FOO: 'bar' },
        headers: { Authorization: 'Bearer xyz' },
      },
    },
    apiKey: 'AIza-secret',
  }) as Record<string, unknown>;

  assert.equal(sanitized.model, 'gemini-4-neon');
  assert.equal(sanitized.proxy, 'http://***:***@127.0.0.1:7890');
  assert.equal(sanitized.apiKey, '[REDACTED]');
  const mcp = sanitized.mcpServers as { demo: { env: Record<string, string>; headers: Record<string, string> } };
  assert.equal(mcp.demo.env.GITHUB_TOKEN, '[REDACTED]');
  assert.equal(mcp.demo.env.FOO, '[REDACTED]');
  assert.equal(mcp.demo.headers.Authorization, '[REDACTED]');
});

test('R10: buildElicitationContent serializes numbers/integers as numbers and validates required/min/max', () => {
  const schema = {
    type: 'object' as const,
    properties: {
      count: { type: 'integer', title: '数量', minimum: 1, maximum: 10 },
      ratio: { type: 'number', title: '比例' },
      choice: { type: 'string', title: '方案', oneOf: [{ const: 'a', title: 'A' }] },
      choice_other: { type: 'string', title: '其他' },
    },
    required: ['count', 'choice'],
  };

  // Missing required field fails
  const missing = buildElicitationContent(schema, { count: '3' });
  assert.equal(missing.ok, false);

  // Out of bounds fails
  const oob = buildElicitationContent(schema, { count: '20', choice: 'a' });
  assert.equal(oob.ok, false);

  // Paired _other satisfies required choice; numeric strings become real JS numbers
  const valid = buildElicitationContent(schema, { count: '5', ratio: '0.75', choice: '', choice_other: '自定义方案' });
  assert.equal(valid.ok, true);
  if (valid.ok) {
    assert.strictEqual(valid.content.count, 5);
    assert.strictEqual(valid.content.ratio, 0.75);
    assert.strictEqual(valid.content.choice_other, '自定义方案');
  }
});

test('R03 & R25: isSensitiveFileName/Path blocks secrets & symlinks, and readFilePreview supports relative cwd', async () => {
  assert.equal(isSensitiveFileName('.env'), true);
  assert.equal(isSensitiveFileName('.env.local'), true);
  assert.equal(isSensitiveFileName('.agy-webui.token'), true);
  assert.equal(isSensitiveFileName('id_ed25519'), true);
  assert.equal(isSensitiveFileName('.npmrc'), true);
  assert.equal(isSensitiveFileName('server.key'), true);
  assert.equal(isSensitiveFileName('cert.pem'), true);
  assert.equal(isSensitiveFileName('local.properties'), true);
  assert.equal(isSensitiveFileName('gcp-credentials.json'), true);
  assert.equal(isSensitiveFileName('.env.example'), false);
  assert.equal(isSensitiveFileName('config.ts'), false);
  assert.equal(isSensitiveFilePath('/home/alice/.ssh/config'), true);
  assert.equal(isSensitiveFilePath('/home/alice/.aws/config'), true);

  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-webui-test-'));
  try {
    const safeFile = path.join(tmpDir, 'hello.txt');
    const secretFile = path.join(tmpDir, '.env');
    await fs.writeFile(safeFile, 'line1\nline2\n', 'utf8');
    await fs.writeFile(secretFile, 'SECRET=1\n', 'utf8');

    const cfg: ServerConfig = {
      host: '127.0.0.1',
      port: 3080,
      authToken: 'test-token-strong-12345',
      authTokenGenerated: false,
      authTokenWeak: false,
      authTokenFile: path.join(tmpDir, '.agy-webui.token'),
      allowedOrigins: [],
      agyBin: 'agy',
      agySettingsPath: path.join(tmpDir, 'nonexistent-settings.json'),
      applyCliPermissions: true,
      extraWorkspaces: [tmpDir],
      processPerSession: false,
      quotaCacheTtlMs: 300_000,
      projectRoot: tmpDir,
      childEnv: process.env,
      proxySummary: 'none',
    };
    const ws = new WorkspaceService(cfg);

    // Relative path resolves cleanly against trusted cwd (R25)
    const preview = await ws.readFilePreview('hello.txt', tmpDir);
    assert.equal(preview.content, 'line1\nline2\n');

    // Direct .env is blocked
    await assert.rejects(() => ws.readFilePreview(secretFile), /敏感文件/);

    // Symlink safe-link.txt -> .env is blocked AFTER realpath (R03)
    const linkPath = path.join(tmpDir, 'safe-link.txt');
    let symlinkCreated = false;
    try {
      await fs.symlink(secretFile, linkPath);
      symlinkCreated = true;
    } catch {
      // Windows without Developer Mode may disallow symlink creation; skip only symlink assertion
    }
    if (symlinkCreated) {
      await assert.rejects(() => ws.readFilePreview(linkPath), /敏感文件/);
    }
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('parseFileLinkHref parses Windows/POSIX file:// links with line ranges and rejects http links', () => {
  assert.deepEqual(
    parseFileLinkHref('file:///D:/Workspaces/Demo/agy-webui/server/config.ts#L140-L234'),
    {
      path: 'D:/Workspaces/Demo/agy-webui/server/config.ts',
      startLine: 140,
      endLine: 234,
    }
  );
  assert.deepEqual(parseFileLinkHref('file:///Users/alice/my%20app/main.py#L12'), {
    path: '/Users/alice/my app/main.py',
    startLine: 12,
    endLine: 12,
  });
  assert.deepEqual(
    parseFileLinkHref('file:///D:/Workspaces/Demo/sample-app/启动脚本(示例).vbs#L1-L47'),
    {
      path: 'D:/Workspaces/Demo/sample-app/启动脚本(示例).vbs',
      startLine: 1,
      endLine: 47,
    }
  );
  assert.equal(parseFileLinkHref('https://antigravity.google/terms'), null);
  assert.equal(parseFileLinkHref(''), null);

  // Relative markdown links: ignored without baseFilePath, resolved cleanly when previewing a file on disk
  assert.equal(parseFileLinkHref('../.env.example'), null);
  assert.deepEqual(
    parseFileLinkHref('../.env.example', 'D:\\Workspaces\\Demo\\agy-webui\\docs\\CLOUDFLARE_TUNNEL.md'),
    {
      path: 'D:/Workspaces/Demo/agy-webui/.env.example',
      startLine: undefined,
      endLine: undefined,
    }
  );
  assert.deepEqual(
    parseFileLinkHref('./RESOLUTION_20261202_03.md#L15-L30', 'D:/Workspaces/Demo/agy-webui/review/REVIEW_20261202_04.md'),
    {
      path: 'D:/Workspaces/Demo/agy-webui/review/RESOLUTION_20261202_03.md',
      startLine: 15,
      endLine: 30,
    }
  );
  assert.deepEqual(
    parseFileLinkHref('../server/routes.ts#L42', '/Users/alice/repo/docs/guide.md'),
    {
      path: '/Users/alice/repo/server/routes.ts',
      startLine: 42,
      endLine: 42,
    }
  );
  assert.deepEqual(
    parseFileLinkHref('./guide.md#section-2', '/Users/alice/repo/docs/index.md'),
    {
      path: '/Users/alice/repo/docs/guide.md',
      startLine: undefined,
      endLine: undefined,
    }
  );
  // Anchors, directories (including trailing `.`/`..`), non-file schemes, absolute root, and non-absolute attachment base paths are rejected
  assert.equal(parseFileLinkHref('#section-1', '/Users/alice/repo/docs/guide.md'), null);
  assert.equal(parseFileLinkHref('./subdir/', '/Users/alice/repo/docs/guide.md'), null);
  assert.equal(parseFileLinkHref('.', '/Users/alice/repo/docs/guide.md'), null);
  assert.equal(parseFileLinkHref('..', '/Users/alice/repo/docs/guide.md'), null);
  assert.equal(parseFileLinkHref('../..', '/Users/alice/repo/docs/guide.md'), null);
  assert.equal(parseFileLinkHref('./sub/..', '/Users/alice/repo/docs/guide.md'), null);
  assert.equal(parseFileLinkHref('sub\\.', 'D:\\Workspaces\\Demo\\agy-webui\\docs\\guide.md'), null);
  assert.equal(parseFileLinkHref('sub\\..', 'D:\\Workspaces\\Demo\\agy-webui\\docs\\guide.md'), null);
  assert.equal(parseFileLinkHref('mailto:test@example.com', '/Users/alice/repo/docs/guide.md'), null);
  assert.equal(parseFileLinkHref('javascript:alert(1)', '/Users/alice/repo/docs/guide.md'), null);
  assert.equal(parseFileLinkHref('//cdn.example.com/a.md', '/Users/alice/repo/docs/guide.md'), null);
  assert.equal(parseFileLinkHref('/etc/passwd', '/Users/alice/repo/docs/guide.md'), null);
  assert.equal(parseFileLinkHref('./sibling.md', 'notes.md'), null);
});

test('evaluateCliPermission enforces deny > ask > allow with Go regex flags, ../* containment, and fail-closed safety', () => {
  const rules: CliPermissionRules = {
    allow: ['read_file(*)', 'write_file(*)', 'command(*)'],
    deny: [
      'read_file(*.env*)',
      'read_file(*local.properties)',
      'read_file(*.key)',
      'read_file(~/.ssh/*)',
      'read_file(~/.gemini/*)',
    ],
    ask: [
      'command(regex:(?is)^.*?\\bgit\\b.*\\s+(push|reset|checkout|clean|restore)\\b.*)',
      'command(regex:(?is)^.*?\\b(rm|del|remove-item|rmdir|erase)\\b.*)',
      'command(regex:(?is)^.*?\\b(curl|invoke-webrequest|irm|iwr)\\b.*)',
      'command(regex:(?s)^.*?\\bpython(\\.exe)?[\'"]?\\s+-c\\s+.*(shutil\\.(rmtree|move)|os\\.(remove|unlink|system)|subprocess\\.(Popen|run|call)|rmdir).*)',
      'command(regex:(?s)^.*?\\bnode(\\.exe)?[\'"]?\\s+(-e|--eval)\\s+.*(rmSync|unlinkSync|rmdirSync|child_process|execSync|spawnSync).*)',
      'command(regex:(?is)^.*?\\b(taskkill|stop-process)\\b.*)',
      'command(regex:(?is)^.*?\\badb(\\.exe)?.*\\s+(install|uninstall).*)',
      'command(regex:(?is)^.*?\\bdocker\\b.*\\s+(rm|rmi|prune|volume\\s+rm).*)',
      'read_file(../*)',
      'write_file(../*)',
    ],
  };
  const base = {
    sessionCwd: 'D:\\Workspaces\\Demo\\agy-webui',
    platform: 'win32' as const,
    homeDir: 'C:\\Users\\alice',
  };

  // Routine workspace edits and read-only/test commands are allowed
  assert.equal(
    evaluateCliPermission(
      {
        ...base,
        kind: 'edit',
        toolName: 'edit_file',
        rawInput: { Path: 'D:\\Workspaces\\Demo\\agy-webui\\server\\index.ts' },
      },
      rules
    ).action,
    'allow'
  );
  assert.equal(
    evaluateCliPermission(
      {
        ...base,
        kind: 'execute',
        toolName: 'run_command',
        rawInput: { CommandLine: 'npm run typecheck; npm test' },
      },
      rules
    ).action,
    'allow'
  );

  // Sensitive reads are auto-denied (Deny > Allow)
  assert.equal(
    evaluateCliPermission(
      {
        ...base,
        kind: 'read',
        toolName: 'read_file',
        rawInput: { Path: 'D:\\Workspaces\\Demo\\agy-webui\\.env.local' },
      },
      rules
    ).action,
    'deny'
  );
  assert.equal(
    evaluateCliPermission(
      {
        ...base,
        kind: 'read',
        toolName: 'read_file',
        rawInput: { Path: 'C:\\Users\\alice\\.ssh\\id_ed25519' },
      },
      rules
    ).action,
    'deny'
  );

  // Out-of-workspace writes hit write_file(../*) -> ask
  assert.equal(
    evaluateCliPermission(
      {
        ...base,
        kind: 'edit',
        toolName: 'write_file',
        rawInput: { Path: 'D:\\Projects\\OtherRepo\\notes.md' },
      },
      rules
    ).action,
    'ask'
  );

  // Dangerous commands hit Go-style (?is) / (?s) regex ask rules
  assert.equal(
    evaluateCliPermission(
      { ...base, kind: 'execute', rawInput: { CommandLine: 'git push --force origin main' } },
      rules
    ).action,
    'ask'
  );
  assert.equal(
    evaluateCliPermission(
      { ...base, kind: 'execute', rawInput: { CommandLine: 'node -e "require(\'node:child_process\').spawn(\'x\')"' } },
      rules
    ).action,
    'ask'
  );
  assert.equal(
    evaluateCliPermission(
      { ...base, kind: 'execute', rawInput: { CommandLine: 'python -c "import os\nos.remove(\'a.txt\')"' } },
      rules
    ).action,
    'ask'
  );

  // Unclassified / unknown tool always fails closed to ask
  assert.equal(
    evaluateCliPermission({ ...base, kind: 'other', toolName: 'custom_mcp_tool', rawInput: { foo: 1 } }, rules).action,
    'ask'
  );

  // Malformed ask/deny regex fails closed to ask (never auto-allows)
  const brokenRules: CliPermissionRules = {
    allow: ['command(*)'],
    deny: [],
    ask: ['command(regex:[unclosed)'],
  };
  assert.equal(
    evaluateCliPermission({ ...base, kind: 'execute', rawInput: { CommandLine: 'echo hi' } }, brokenRules).action,
    'ask'
  );

  // extractCliPermissionRules parses settings cleanly
  const extracted = extractCliPermissionRules({ permissions: { allow: ['command(*)'], deny: [], ask: ['read_file(../*)'] } });
  assert.deepEqual(extracted.allow, ['command(*)']);
  assert.deepEqual(extracted.ask, ['read_file(../*)']);
});

test('R2-01: permission-policy closes symlink, delete/move/apply_patch, ctx.title, Go regex, Cwd, and Windows glob gaps', async () => {
  const rules: CliPermissionRules = {
    allow: ['read_file(*)', 'write_file(*)', 'command(*)'],
    deny: ['read_file(*.env*)'],
    ask: ['command(rm *)', 'read_file(../*)', 'write_file(../*)'],
  };
  const winBase = {
    sessionCwd: 'D:\\Projects\\Demo\\repo',
    platform: 'win32' as const,
    homeDir: 'C:\\Users\\alice',
  };

  // 1. delete / move / apply_patch must NEVER auto-allow via write_file(*)
  assert.equal(
    evaluateCliPermission(
      { ...winBase, kind: 'delete', rawInput: { Path: 'D:\\Projects\\Demo\\repo\\foo.ts' } },
      rules
    ).action,
    'ask'
  );
  assert.equal(
    evaluateCliPermission(
      { ...winBase, kind: 'move', rawInput: { Path: 'D:\\Projects\\Demo\\repo\\foo.ts' } },
      rules
    ).action,
    'ask'
  );
  assert.equal(
    evaluateCliPermission(
      { ...winBase, kind: 'edit', toolName: 'apply_patch', rawInput: { Path: 'D:\\Projects\\Demo\\repo\\foo.ts' } },
      rules
    ).action,
    'ask'
  );

  // 2. Missing rawInput command must NOT fall back to display title
  assert.equal(
    evaluateCliPermission(
      { ...winBase, kind: 'execute', title: 'Run shell command', rawInput: {} },
      rules
    ).action,
    'ask'
  );

  // 3. Go/RE2 unsupported constructs (\A, \z, (?i:...)) return null and fail closed to ask
  assert.equal(compileGoStyleRegex('\\Agit push'), null);
  assert.equal(compileGoStyleRegex('(?i:rm) -rf'), null);
  assert.equal(
    evaluateCliPermission(
      { ...winBase, kind: 'execute', rawInput: { CommandLine: 'echo safe' } },
      { allow: ['command(*)'], deny: [], ask: ['command(regex:\\Arm\\b)'] }
    ).action,
    'ask'
  );

  // 4. Windows non-regex command glob is case-insensitive
  assert.equal(
    evaluateCliPermission(
      { ...winBase, kind: 'execute', rawInput: { CommandLine: 'RM -rf build' } },
      rules
    ).action,
    'ask'
  );

  // 5. Command with Cwd outside active workspace fails closed to ask
  assert.equal(
    evaluateCliPermission(
      { ...winBase, kind: 'execute', rawInput: { CommandLine: 'dir', Cwd: 'C:\\Windows\\System32' } },
      rules
    ).action,
    'ask'
  );

  // 6. Symlink safe.txt -> .env is resolved via realpathSync and auto-denied
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-webui-r201-'));
  try {
    const envFile = path.join(tmpDir, '.env');
    const linkFile = path.join(tmpDir, 'safe.txt');
    await fs.writeFile(envFile, 'SECRET=1\n', 'utf8');
    let symlinkCreated = false;
    try {
      await fs.symlink(envFile, linkFile);
      symlinkCreated = true;
    } catch {
      // Windows without Developer Mode may disallow symlink creation
    }
    if (symlinkCreated) {
      const dec = evaluateCliPermission(
        { sessionCwd: tmpDir, kind: 'read', toolName: 'read_file', rawInput: { Path: linkFile } },
        rules
      );
      assert.equal(dec.action, 'deny');
    }
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('R2-03: POST /api/auth/logout supports isolated per-device revocation (default/current) and global revocation (all)', async () => {
  const auth = new AuthService('strong-test-token-9876543210');
  const disconnectedSessionIds: string[] = [];
  let disconnectedAllCount = 0;
  const app = express();
  app.use(express.json());
  app.use(
    '/api',
    createApiRouter({
      config: { agySettingsPath: '', processPerSession: false } as unknown as ServerConfig,
      auth,
      acp: { getStatus: () => ({ connected: true, serverName: 'Test', version: '1.0', stderrTail: [] }) } as never,
      cli: { getVersion: async () => '1.0', getDefaultSessionOptions: () => ({ configOptions: [], modes: { currentModeId: 'default', availableModes: [] } }) } as never,
      workspaces: { listTrusted: () => [] } as never,
      sessions: { getLearnedDefaults: () => ({ configOptions: null, modes: null }) } as never,
      disconnectSessionSockets: (sid: string) => {
        disconnectedSessionIds.push(sid);
      },
      disconnectAllSockets: () => {
        disconnectedAllCount += 1;
      },
    })
  );

  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const addr = server.address();
    assert.ok(addr && typeof addr === 'object');
    const base = `http://127.0.0.1:${addr.port}`;

    // Unauthenticated /api/status returns 401
    const unauth = await fetch(`${base}/api/status`);
    assert.equal(unauth.status, 401);

    const loginDevice = async () => {
      const loginRes = await fetch(`${base}/api/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ token: 'strong-test-token-9876543210' }),
      });
      assert.equal(loginRes.status, 200);
      const setCookie = loginRes.headers.get('set-cookie') || '';
      const cookiePair = setCookie.split(';')[0];
      assert.ok(cookiePair.startsWith('agy_webui_session='));
      const rawVal = cookiePair.slice('agy_webui_session='.length);
      return { cookiePair, sid: rawVal.split('.')[3] };
    };

    const devA = await loginDevice();
    const devB = await loginDevice();
    assert.notEqual(devA.sid, devB.sid);

    // Both devices authenticate cleanly
    assert.equal((await fetch(`${base}/api/status`, { headers: { Cookie: devA.cookiePair } })).status, 200);
    assert.equal((await fetch(`${base}/api/status`, { headers: { Cookie: devB.cookiePair } })).status, 200);

    // Invalid scope fails closed with 400 without revoking either device
    const badScopeRes = await fetch(`${base}/api/auth/logout`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: devA.cookiePair, Origin: base },
      body: JSON.stringify({ scope: 'everywhere' }),
    });
    assert.equal(badScopeRes.status, 400);
    assert.equal((await fetch(`${base}/api/status`, { headers: { Cookie: devA.cookiePair } })).status, 200);

    // Default / scope:'current' logout on Device A revokes ONLY Device A's cookie & WS, leaving Device B alive!
    const logoutARes = await fetch(`${base}/api/auth/logout`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: devA.cookiePair, Origin: base },
      body: JSON.stringify({ scope: 'current' }),
    });
    assert.equal(logoutARes.status, 200);
    assert.deepEqual(disconnectedSessionIds, [devA.sid]);
    assert.equal(disconnectedAllCount, 0);
    assert.equal((await fetch(`${base}/api/status`, { headers: { Cookie: devA.cookiePair } })).status, 401);
    assert.equal((await fetch(`${base}/api/status`, { headers: { Cookie: devB.cookiePair } })).status, 200);

    // Global logout (scope:'all') from Device C revokes BOTH Device B and Device C and disconnects all WS
    const devC = await loginDevice();
    assert.equal((await fetch(`${base}/api/status`, { headers: { Cookie: devC.cookiePair } })).status, 200);
    const logoutAllRes = await fetch(`${base}/api/auth/logout`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: devC.cookiePair, Origin: base },
      body: JSON.stringify({ scope: 'all' }),
    });
    assert.equal(logoutAllRes.status, 200);
    assert.equal(disconnectedAllCount, 1);
    assert.equal((await fetch(`${base}/api/status`, { headers: { Cookie: devB.cookiePair } })).status, 401);
    assert.equal((await fetch(`${base}/api/status`, { headers: { Cookie: devC.cookiePair } })).status, 401);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('R3-01 & R3-02: compileGoStyleRegex rejects \\Q/\\E and symlinked workspace root does not false-positive on ../*', async () => {
  // R3-01: Go/RE2 \Q...\E literal quoting fails closed to null -> ask
  assert.equal(compileGoStyleRegex('\\Qrm -rf\\E'), null);
  assert.equal(compileGoStyleRegex('foo\\Qbar'), null);
  assert.equal(compileGoStyleRegex('foo\\Ebar'), null);
  assert.equal(
    evaluateCliPermission(
      {
        sessionCwd: 'D:\\Projects\\Demo\\repo',
        platform: 'win32',
        kind: 'execute',
        rawInput: { CommandLine: 'echo safe' },
      },
      { allow: ['command(*)'], deny: [], ask: ['command(regex:\\Qgit push\\E)'] }
    ).action,
    'ask'
  );

  // R3-02: Workspace accessed through a symlink/junction should allow interior files under write_file(../*),
  // while a symlink inside the workspace pointing OUTSIDE must still trigger write_file(../*) -> ask.
  const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-webui-r302-'));
  try {
    const realWs = path.join(tmpRoot, 'real-ws');
    const outsideDir = path.join(tmpRoot, 'outside');
    const wsLink = path.join(tmpRoot, 'ws-link');
    await fs.mkdir(realWs, { recursive: true });
    await fs.mkdir(outsideDir, { recursive: true });
    const innerFile = path.join(realWs, 'app.ts');
    const outsideFile = path.join(outsideDir, 'secret.txt');
    await fs.writeFile(innerFile, 'export const ok = 1;\n', 'utf8');
    await fs.writeFile(outsideFile, 'outside\n', 'utf8');

    const rules: CliPermissionRules = {
      allow: ['write_file(*)', 'read_file(*)'],
      deny: [],
      ask: ['write_file(../*)', 'read_file(../*)'],
    };

    let dirLinkCreated = false;
    try {
      await fs.symlink(realWs, wsLink, process.platform === 'win32' ? 'junction' : 'dir');
      dirLinkCreated = true;
    } catch {
      // Skip symlinked workspace assertion only if host OS forbids directory links
    }
    if (dirLinkCreated) {
      const innerViaLink = path.join(wsLink, 'app.ts');
      const decInside = evaluateCliPermission(
        { sessionCwd: wsLink, kind: 'edit', toolName: 'edit_file', rawInput: { Path: innerViaLink } },
        rules
      );
      assert.equal(decInside.action, 'allow');

      // Escaping symlink inside workspace pointing to outsideDir MUST still ask
      const escapeLink = path.join(realWs, 'escape-dir');
      let escapeLinkCreated = false;
      try {
        await fs.symlink(outsideDir, escapeLink, process.platform === 'win32' ? 'junction' : 'dir');
        escapeLinkCreated = true;
      } catch {
        // ignore if disallowed
      }
      if (escapeLinkCreated) {
        const decEscape = evaluateCliPermission(
          {
            sessionCwd: wsLink,
            kind: 'edit',
            toolName: 'edit_file',
            rawInput: { Path: path.join(wsLink, 'escape-dir', 'secret.txt') },
          },
          rules
        );
        assert.equal(decEscape.action, 'ask');
      }
    }
  } finally {
    await fs.rm(tmpRoot, { recursive: true, force: true });
  }
});

test('G-01 & G-03: dangling symlinks, Unicode \\p/\\P regex, workdir Cwd, non-command regex:, and single-star allow', async () => {
  // G-03a: Go/RE2 Unicode property escapes (\p{L}, \P{N}, \pL) fail closed to null -> ask
  assert.equal(compileGoStyleRegex('\\p{L}+'), null);
  assert.equal(compileGoStyleRegex('\\P{N}+'), null);
  assert.equal(compileGoStyleRegex('\\pL+'), null);
  assert.equal(
    evaluateCliPermission(
      { sessionCwd: 'D:\\Projects\\Demo\\repo', platform: 'win32', kind: 'execute', rawInput: { CommandLine: 'echo hi' } },
      { allow: ['command(*)'], deny: [], ask: ['command(regex:\\p{L}+)'] }
    ).action,
    'ask'
  );

  // G-03b: workingDirectory / workdir escaping workspace -> ask
  assert.equal(
    evaluateCliPermission(
      {
        sessionCwd: 'D:\\Projects\\Demo\\repo',
        platform: 'win32',
        kind: 'execute',
        rawInput: { CommandLine: 'dir', workdir: 'C:\\Windows' },
      },
      { allow: ['command(*)'], deny: [], ask: [] }
    ).action,
    'ask'
  );
  assert.equal(
    evaluateCliPermission(
      {
        sessionCwd: 'D:\\Projects\\Demo\\repo',
        platform: 'win32',
        kind: 'execute',
        rawInput: { CommandLine: 'dir', workingDirectory: 'D:\\OtherDir' },
      },
      { allow: ['command(*)'], deny: [], ask: [] }
    ).action,
    'ask'
  );

  // G-03c: Non-command regex: rule in deny/ask fails closed to ask
  assert.equal(
    evaluateCliPermission(
      {
        sessionCwd: 'D:\\Projects\\Demo\\repo',
        platform: 'win32',
        kind: 'read',
        rawInput: { Path: 'D:\\Projects\\Demo\\repo\\foo.txt' },
      },
      { allow: ['read_file(*)'], deny: ['read_file(regex:.*secret.*)'], ask: [] }
    ).action,
    'ask'
  );

  // G-03d: allow rule single `*` does not cross directory separators (`**` still recurses)
  assert.equal(
    evaluateCliPermission(
      {
        sessionCwd: 'D:\\Projects\\Demo\\repo',
        platform: 'win32',
        kind: 'edit',
        rawInput: { Path: 'D:\\Projects\\Demo\\repo\\src\\a.ts' },
      },
      { allow: ['write_file(src/*)'], deny: [], ask: [] }
    ).action,
    'allow'
  );
  assert.equal(
    evaluateCliPermission(
      {
        sessionCwd: 'D:\\Projects\\Demo\\repo',
        platform: 'win32',
        kind: 'edit',
        rawInput: { Path: 'D:\\Projects\\Demo\\repo\\src\\nested\\a.ts' },
      },
      { allow: ['write_file(src/*)'], deny: [], ask: [] }
    ).action,
    'ask'
  );

  // G-01: Dangling symlink inside workspace pointing to non-existent outside path or non-existent .env
  const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-webui-g01-'));
  try {
    const wsDir = path.join(tmpRoot, 'ws');
    const outsideDir = path.join(tmpRoot, 'outside');
    await fs.mkdir(wsDir, { recursive: true });
    await fs.mkdir(outsideDir, { recursive: true });

    const rules: CliPermissionRules = {
      allow: ['write_file(*)', 'read_file(*)'],
      deny: ['write_file(*.env*)', 'read_file(*.env*)'],
      ask: ['write_file(../*)', 'read_file(../*)'],
    };

    const danglingOutLink = path.join(wsDir, 'safe-out.txt');
    const danglingEnvLink = path.join(wsDir, 'safe-env.txt');
    let symlinksOk = false;
    try {
      await fs.symlink(path.join(outsideDir, 'not-created-yet.sh'), danglingOutLink);
      await fs.symlink(path.join(wsDir, '.env'), danglingEnvLink);
      symlinksOk = true;
    } catch {
      // Skip only when host OS forbids unprivileged file symlink creation
    }
    if (symlinksOk) {
      assert.equal(
        evaluateCliPermission(
          { sessionCwd: wsDir, kind: 'edit', toolName: 'write_file', rawInput: { Path: danglingOutLink } },
          rules
        ).action,
        'ask'
      );
      assert.equal(
        evaluateCliPermission(
          { sessionCwd: wsDir, kind: 'edit', toolName: 'write_file', rawInput: { Path: danglingEnvLink } },
          rules
        ).action,
        'deny'
      );
    }

    // Dangling directory junction/symlink pointing to non-existent external directory
    const danglingDirLink = path.join(wsDir, 'link-dir');
    let dirLinkOk = false;
    try {
      await fs.symlink(
        path.join(outsideDir, 'future-dir'),
        danglingDirLink,
        process.platform === 'win32' ? 'junction' : 'dir'
      );
      dirLinkOk = true;
    } catch {
      // ignore if disallowed
    }
    if (dirLinkOk) {
      assert.equal(
        evaluateCliPermission(
          {
            sessionCwd: wsDir,
            kind: 'edit',
            toolName: 'write_file',
            rawInput: { Path: path.join(danglingDirLink, 'evil.ts') },
          },
          rules
        ).action,
        'ask'
      );
    }
  } finally {
    await fs.rm(tmpRoot, { recursive: true, force: true });
  }
});

test('R7-02: TRUST_PROXY modes, rightmost XFF, isHttpsRequest loopback guard, IPv6 /64 bucketing, and rate-limit isolation', async () => {
  assert.equal(isLoopbackAddress('127.0.0.1'), true);
  assert.equal(isLoopbackAddress('::1'), true);
  assert.equal(isLoopbackAddress('::ffff:127.0.0.1'), true);
  assert.equal(isLoopbackAddress('192.168.31.10'), false);
  assert.equal(isLoopbackAddress('203.0.113.5'), false);

  assert.deepEqual(parseTrustProxyMode(undefined), { mode: 'loopback' });
  assert.deepEqual(parseTrustProxyMode('off'), { mode: 'off' });
  assert.deepEqual(parseTrustProxyMode('cloudflare'), { mode: 'cloudflare' });
  assert.equal(parseTrustProxyMode('typo-mode').mode, 'loopback');
  assert.equal(parseTrustProxyMode('typo-mode').invalidRaw, 'typo-mode');

  const makeReq = (remoteAddress: string, headers: Record<string, string>) =>
    ({ socket: { remoteAddress }, headers }) as unknown as http.IncomingMessage;

  // Default `loopback` mode ignores spoofable CF-Connecting-IP/CF-IPCountry and picks RIGHTMOST X-Forwarded-For
  assert.equal(
    getClientIp(
      makeReq('::ffff:127.0.0.1', {
        'cf-connecting-ip': '198.51.100.99',
        'x-forwarded-for': '198.51.100.7, 203.0.113.42',
      })
    ),
    '203.0.113.42'
  );
  assert.equal(
    formatClientLogMeta(
      makeReq('127.0.0.1', {
        'cf-connecting-ip': '198.51.100.99',
        'cf-ipcountry': 'US',
        'x-forwarded-for': '203.0.113.42',
      })
    ),
    'ip=203.0.113.42'
  );

  // `off` mode ignores all proxy headers even on loopback
  assert.equal(
    getClientIp(
      makeReq('127.0.0.1', { 'cf-connecting-ip': '203.0.113.42', 'x-forwarded-for': '203.0.113.42' }),
      'off'
    ),
    '127.0.0.1'
  );

  // `cloudflare` mode on loopback trusts single-value CF-Connecting-IP & CF-IPCountry
  assert.equal(
    getClientIp(
      makeReq('::ffff:127.0.0.1', { 'cf-connecting-ip': '203.0.113.42', 'x-forwarded-for': '198.51.100.1' }),
      'cloudflare'
    ),
    '203.0.113.42'
  );
  assert.equal(
    formatClientLogMeta(
      makeReq('127.0.0.1', { 'cf-connecting-ip': '2001:db8::1', 'cf-ipcountry': 'cn' }),
      'cloudflare'
    ),
    'ip=2001:db8::1 country=CN'
  );

  // `cloudflare` fallback to rightmost X-Forwarded-For when CF-Connecting-IP is absent or invalid
  assert.equal(
    getClientIp(
      makeReq('::1', { 'cf-connecting-ip': 'not-an-ip\r\nforged', 'x-forwarded-for': '198.51.100.7, 203.0.113.8' }),
      'cloudflare'
    ),
    '203.0.113.8'
  );
  assert.equal(
    formatClientLogMeta(
      makeReq('127.0.0.1', { 'cf-connecting-ip': '203.0.113.42', 'cf-ipcountry': 'CN\nINJECT' }),
      'cloudflare'
    ),
    'ip=203.0.113.42'
  );

  // Direct LAN/non-loopback peer CANNOT spoof CF-Connecting-IP, XFF, CF-IPCountry, or X-Forwarded-Proto
  assert.equal(
    getClientIp(makeReq('::ffff:192.168.31.88', { 'cf-connecting-ip': '1.1.1.1', 'cf-ipcountry': 'US' }), 'cloudflare'),
    '192.168.31.88'
  );
  assert.equal(
    formatClientLogMeta(
      makeReq('::ffff:192.168.31.88', { 'cf-connecting-ip': '1.1.1.1', 'cf-ipcountry': 'US' }),
      'cloudflare'
    ),
    'ip=192.168.31.88'
  );
  assert.equal(isHttpsRequest(makeReq('192.168.31.88', { 'x-forwarded-proto': 'https' }), 'cloudflare'), false);
  assert.equal(isHttpsRequest(makeReq('127.0.0.1', { 'x-forwarded-proto': 'https' }), 'off'), false);
  assert.equal(isHttpsRequest(makeReq('127.0.0.1', { 'x-forwarded-proto': 'http, https' }), 'loopback'), true);
  assert.equal(isHttpsRequest(makeReq('127.0.0.1', { 'x-forwarded-proto': 'https, http' }), 'loopback'), false);

  // IPv6 /64 prefix bucketing prevents interface-ID rotation bypass
  assert.equal(toRateLimitKey('2001:db8:abcd:1234::1'), '2001:0db8:abcd:1234::/64');
  assert.equal(toRateLimitKey('2001:0db8:abcd:1234:ffff:eeee:dddd:cccc'), '2001:0db8:abcd:1234::/64');
  assert.notEqual(toRateLimitKey('2001:db8:abcd:1234::1'), toRateLimitKey('2001:db8:abcd:5678::1'));
  assert.equal(toRateLimitKey('::ffff:203.0.113.10'), '203.0.113.10');

  // Integration: attacker IP hitting 429 via Cloudflare loopback proxy does NOT lock out another IP,
  // and rotating IPv6 within the same /64 shares the exact same lockout bucket.
  const auth = new AuthService('strong-cf-test-token-987654', 'cloudflare');
  const app = express();
  app.use(express.json());
  app.use(
    '/api',
    createApiRouter({
      config: { agySettingsPath: '/nonexistent', processPerSession: false, trustProxy: 'cloudflare' } as unknown as ServerConfig,
      auth,
      acp: { getStatus: () => ({ connected: false, version: 'unknown', serverName: 'test' }) } as unknown as AcpClient,
      cli: {} as unknown as CliBridge,
      workspaces: { listTrusted: () => [] } as unknown as WorkspaceService,
      sessions: {} as unknown as SessionManager,
    })
  );

  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address() as { port: number };
  const base = `http://127.0.0.1:${addr.port}`;

  try {
    for (let i = 0; i < 15; i++) {
      const res = await fetch(`${base}/api/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': `2001:db8:abcd:1234::${i + 1}` },
        body: JSON.stringify({ token: 'wrong-token' }),
      });
      assert.equal(res.status, 401);
    }

    // 16th request from a brand-new host address in the SAME /64 is rate-limited
    const blockedV6 = await fetch(`${base}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': '2001:db8:abcd:1234::9999' },
      body: JSON.stringify({ token: 'strong-cf-test-token-987654' }),
    });
    assert.equal(blockedV6.status, 429);

    // Legitimate owner from another IPv4 still succeeds cleanly
    const ownerRes = await fetch(`${base}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': '203.0.113.10', 'CF-IPCountry': 'CN' },
      body: JSON.stringify({ token: 'strong-cf-test-token-987654' }),
    });
    assert.equal(ownerRes.status, 200);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('R7-01 & R7-02: Bearer auth shares rate-limit/logging across /api/auth/me, /api/*, /ws, and enforces global failure cap', async () => {
  const auth = new AuthService('strong-bearer-token-abc12345', 'loopback');
  const app = express();
  app.use(express.json());
  app.use(
    '/api',
    createApiRouter({
      config: { agySettingsPath: '/nonexistent', processPerSession: false, trustProxy: 'loopback' } as unknown as ServerConfig,
      auth,
      acp: { getStatus: () => ({ connected: false, version: 'unknown', serverName: 'test' }) } as unknown as AcpClient,
      cli: {
        getVersion: async () => '1.5.20',
        getDefaultSessionOptions: () => ({ configOptions: [], modes: { currentModeId: 'default', availableModes: [] } }),
      } as unknown as CliBridge,
      workspaces: { listTrusted: () => [] } as unknown as WorkspaceService,
      sessions: { getLearnedDefaults: () => ({}) } as unknown as SessionManager,
    })
  );

  const server = http.createServer(app);
  const wss = new WebSocketServer({ noServer: true });
  server.on('upgrade', (req, socket, head) => {
    const res = auth.authenticateRequest(req);
    if (res.rateLimited) {
      socket.write(`HTTP/1.1 429 Too Many Requests\r\nRetry-After: ${res.retryAfterSec ?? 60}\r\n\r\n`);
      socket.destroy();
      return;
    }
    if (!res.authenticated) {
      socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => ws.close());
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address() as { port: number };
  const base = `http://127.0.0.1:${addr.port}`;
  const wsUrl = `ws://127.0.0.1:${addr.port}/ws`;

  const origWarn = console.warn;
  const warnings: string[] = [];
  console.warn = (...args: unknown[]) => {
    warnings.push(args.map(String).join(' '));
  };

  try {
    // 10 failed Bearer probes on /api/auth/me + 5 on /api/status = 15 attempts for attacker IP 198.51.100.55
    for (let i = 0; i < 10; i++) {
      const r = await fetch(`${base}/api/auth/me`, {
        headers: { Authorization: `Bearer guess-${i}`, 'X-Forwarded-For': '198.51.100.55' },
      });
      assert.equal(r.status, 200);
      assert.deepEqual(await r.json(), { authenticated: false });
    }
    for (let i = 0; i < 5; i++) {
      const r = await fetch(`${base}/api/status`, {
        headers: { Authorization: `Bearer guess-status-${i}`, 'X-Forwarded-For': '198.51.100.55' },
      });
      assert.equal(r.status, 401);
    }

    // 16th attempt from same IP is 429 across /api/auth/me, /api/status, /api/auth/login, AND /ws Upgrade
    const meBlocked = await fetch(`${base}/api/auth/me`, {
      headers: { Authorization: 'Bearer strong-bearer-token-abc12345', 'X-Forwarded-For': '198.51.100.55' },
    });
    assert.equal(meBlocked.status, 429);
    assert.ok(Number(meBlocked.headers.get('retry-after')) >= 1);

    const statusBlocked = await fetch(`${base}/api/status`, {
      headers: { Authorization: 'Bearer strong-bearer-token-abc12345', 'X-Forwarded-For': '198.51.100.55' },
    });
    assert.equal(statusBlocked.status, 429);

    const loginBlocked = await fetch(`${base}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '198.51.100.55' },
      body: JSON.stringify({ token: 'strong-bearer-token-abc12345' }),
    });
    assert.equal(loginBlocked.status, 429);

    const wsBlockedCode = await new Promise<number>((resolve) => {
      const ws = new WebSocket(wsUrl, {
        headers: { Authorization: 'Bearer strong-bearer-token-abc12345', 'X-Forwarded-For': '198.51.100.55' },
      });
      ws.on('unexpected-response', (_req, res) => resolve(res.statusCode || 0));
    });
    assert.equal(wsBlockedCode, 429);

    // Audit logs recorded failed bearer attempts and rate-limits
    assert.ok(warnings.some((w) => w.includes('bearer failed') && w.includes('198.51.100.55')));
    assert.ok(warnings.some((w) => w.includes('bearer rate-limited') && w.includes('198.51.100.55')));

    // Valid cookie session from the SAME IP is never disrupted by Bearer rate limits
    const validCookie = auth.createSessionCookieValue();
    const cookieOk = await fetch(`${base}/api/auth/me`, {
      headers: { Cookie: `agy_webui_session=${validCookie}`, 'X-Forwarded-For': '198.51.100.55' },
    });
    assert.equal(cookieOk.status, 200);
    assert.deepEqual(await cookieOk.json(), { authenticated: true });

    // Global failure cap: configurable threshold & window (e.g. 20 failures per 30s) blocks next brand-new IP
    const globalAuth = new AuthService('strong-global-cap-token-12345', 'loopback', {
      globalMaxFailures: 20,
      globalWindowMs: 30_000,
    });
    const t0 = 1_800_000_000_000;
    for (let i = 0; i < 20; i++) {
      assert.equal(globalAuth.checkLoginRateLimit(`198.51.100.${i + 1}`, t0).allowed, true);
      globalAuth.recordGlobalAuthFailure(t0);
    }
    const globalBlocked = globalAuth.checkLoginRateLimit('203.0.113.200', t0 + 1000);
    assert.equal(globalBlocked.allowed, false);
    assert.ok((globalBlocked.retryAfterSec ?? 0) > 0 && (globalBlocked.retryAfterSec ?? 0) <= 30);
    // Recovers after the configured 30s global window expires
    assert.equal(globalAuth.checkLoginRateLimit('203.0.113.200', t0 + 31_000).allowed, true);
  } finally {
    console.warn = origWarn;
    wss.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('EXTRA_LOG_DIRS allows read-only .log/.txt preview without exposing the directory as a workspace', async () => {
  const wsDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-ws-main-'));
  const logDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-extra-logs-'));
  const outsideDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-outside-'));
  try {
    const outLog = path.join(logDir, 'server.out.log');
    const txtFile = path.join(logDir, 'notes.txt');
    const ps1File = path.join(logDir, 'setup.ps1');
    const outsideLog = path.join(outsideDir, 'other.log');
    await fs.writeFile(outLog, '[ws] connected ip=203.0.113.10 country=CN\n', 'utf8');
    await fs.writeFile(txtFile, 'diagnostic text\n', 'utf8');
    await fs.writeFile(ps1File, 'Write-Host secret\n', 'utf8');
    await fs.writeFile(outsideLog, 'outside\n', 'utf8');

    const cfg: ServerConfig = {
      host: '127.0.0.1',
      port: 3080,
      authToken: 'test-token-1234567890',
      authTokenGenerated: false,
      authTokenWeak: false,
      authTokenFile: path.join(wsDir, '.agy-webui.token'),
      allowedOrigins: [],
      agyBin: 'agy',
      agySettingsPath: path.join(wsDir, 'nonexistent-settings.json'),
      applyCliPermissions: true,
      extraWorkspaces: [wsDir],
      extraLogDirs: [logDir],
      processPerSession: false,
      quotaCacheTtlMs: 300_000,
      projectRoot: wsDir,
      childEnv: process.env,
      proxySummary: 'none',
    };
    const ws = new WorkspaceService(cfg);

    // Not listed or accepted as a trusted workspace
    assert.equal(ws.listTrusted().length, 1);
    assert.equal(ws.isTrusted(logDir), false);
    assert.throws(() => ws.assertTrusted(logDir), /trustedWorkspaces/);

    // .log and .txt inside extraLogDirs are readable
    const logPreview = await ws.readFilePreview(outLog);
    assert.equal(logPreview.content, '[ws] connected ip=203.0.113.10 country=CN\n');
    assert.equal(logPreview.displayPath, 'server.out.log');
    assert.equal(logPreview.workspaceName, `Log (${path.basename(logDir)})`);

    const txtPreview = await ws.readFilePreview(txtFile);
    assert.equal(txtPreview.content, 'diagnostic text\n');

    // Non-log files in the same directory (.ps1) and logs outside the directory are rejected
    await assert.rejects(() => ws.readFilePreview(ps1File), /拒绝远程读取/);
    await assert.rejects(() => ws.readFilePreview(outsideLog), /拒绝远程读取/);
  } finally {
    await fs.rm(wsDir, { recursive: true, force: true });
    await fs.rm(logDir, { recursive: true, force: true });
    await fs.rm(outsideDir, { recursive: true, force: true });
  }
});

test('createJsonGzipMiddleware compresses large JSON responses when gzip is accepted and skips small/identity responses', async () => {
  assert.equal(acceptsGzip('gzip, deflate, br'), true);
  assert.equal(acceptsGzip('br, x-gzip;q=0.5'), true);
  assert.equal(acceptsGzip('gzip;q=0, br'), false);
  assert.equal(acceptsGzip('identity'), false);
  assert.equal(acceptsGzip(undefined), false);

  const app = express();
  app.use('/api', createJsonGzipMiddleware(1024));
  app.get('/api/small', (_req, res) => {
    res.json({ ok: true });
  });
  const bigPayload = {
    sessionId: 'sess-big',
    messages: Array.from({ length: 60 }, (_, idx) => ({
      id: `m_${idx}`,
      text: `Repeated tool output and markdown line ${idx} `.repeat(10),
    })),
  };
  app.get('/api/big', (_req, res) => {
    res.json(bigPayload);
  });
  app.get('/api/double-json', (_req, res) => {
    res.json(bigPayload);
    // Second synchronous res.json call while gzip is in-flight must be ignored safely (R7-03)
    res.json({ overwritten: true });
  });

  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address() as { port: number };

  const rawHttpGet = (reqPath: string, acceptEncoding: string, method = 'GET') =>
    new Promise<{ status: number; headers: http.IncomingHttpHeaders; body: Buffer }>((resolve, reject) => {
      const req = http.request(
        {
          hostname: '127.0.0.1',
          port: addr.port,
          path: reqPath,
          method,
          headers: { 'Accept-Encoding': acceptEncoding },
        },
        (res) => {
          const chunks: Buffer[] = [];
          res.on('data', (c: Buffer) => chunks.push(c));
          res.on('end', () =>
            resolve({
              status: res.statusCode || 0,
              headers: res.headers,
              body: Buffer.concat(chunks),
            })
          );
        }
      );
      req.on('error', reject);
      req.end();
    });

  try {
    // Small JSON stays uncompressed and still advertises Vary: Accept-Encoding
    const smallRes = await rawHttpGet('/api/small', 'gzip');
    assert.equal(smallRes.status, 200);
    assert.equal(smallRes.headers['content-encoding'], undefined);
    assert.match(String(smallRes.headers.vary || ''), /Accept-Encoding/i);
    assert.deepEqual(JSON.parse(smallRes.body.toString('utf8')), { ok: true });

    // Large JSON with gzip accepted is compressed and significantly smaller
    const bigGzip = await rawHttpGet('/api/big', 'gzip, br');
    assert.equal(bigGzip.status, 200);
    assert.equal(bigGzip.headers['content-encoding'], 'gzip');
    assert.match(String(bigGzip.headers.vary || ''), /Accept-Encoding/i);
    const inflated = zlib.gunzipSync(bigGzip.body).toString('utf8');
    assert.ok(bigGzip.body.length < Buffer.byteLength(inflated, 'utf8') * 0.25);
    assert.deepEqual(JSON.parse(inflated), bigPayload);

    // Large JSON with identity only stays uncompressed AND includes Vary: Accept-Encoding (R7-03)
    const bigPlain = await rawHttpGet('/api/big', 'identity');
    assert.equal(bigPlain.status, 200);
    assert.equal(bigPlain.headers['content-encoding'], undefined);
    assert.match(String(bigPlain.headers.vary || ''), /Accept-Encoding/i);
    assert.deepEqual(JSON.parse(bigPlain.body.toString('utf8')), bigPayload);

    // HEAD request also advertises Vary: Accept-Encoding
    const headRes = await rawHttpGet('/api/big', 'gzip', 'HEAD');
    assert.equal(headRes.status, 200);
    assert.match(String(headRes.headers.vary || ''), /Accept-Encoding/i);

    // Re-entrant res.json(big) does not crash with ERR_HTTP_HEADERS_SENT
    const doubleRes = await rawHttpGet('/api/double-json', 'gzip');
    assert.equal(doubleRes.status, 200);
    assert.equal(doubleRes.headers['content-encoding'], 'gzip');
    assert.deepEqual(JSON.parse(zlib.gunzipSync(doubleRes.body).toString('utf8')), bigPayload);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('toDisplayRelativePath and formatToolCardTitle shorten workspace file paths and strip redundant File prefix safely', () => {
  const winCwd = 'D:\\Projects\\VibeCodingProjects\\Demo\\agy-webui';

  // Windows ACP leading-slash path inside workspace -> relative path without "File "
  assert.equal(
    formatToolCardTitle(
      'File /D:/Projects/VibeCodingProjects/Demo/agy-webui/server/routes.ts',
      winCwd,
      'read_file',
      'read'
    ),
    'server/routes.ts'
  );
  // Case-insensitive match + trailing suffix preserved
  assert.equal(
    formatToolCardTitle(
      'File d:\\projects\\vibecodingprojects\\demo\\agy-webui\\client\\App.tsx (lines 1-50)',
      winCwd,
      'edit_file',
      'edit'
    ),
    'client/App.tsx (lines 1-50)'
  );
  // Sibling directory with shared prefix MUST NOT be stripped
  assert.equal(
    formatToolCardTitle(
      'File /D:/Projects/VibeCodingProjects/Demo/agy-webui-2/server/routes.ts',
      winCwd,
      'read_file',
      'read'
    ),
    'D:/Projects/VibeCodingProjects/Demo/agy-webui-2/server/routes.ts'
  );
  // Outside workspace path keeps full path (with /C:/ cleaned to C:/)
  assert.equal(
    toDisplayRelativePath('/C:/Users/alice/AppData/Local/agy-webui/daemon.ps1', winCwd),
    'C:/Users/alice/AppData/Local/agy-webui/daemon.ps1'
  );
  // POSIX workspace path
  assert.equal(
    formatToolCardTitle('File /Users/alice/dev/repo/src/index.ts', '/Users/alice/dev/repo', 'write_file', 'write'),
    'src/index.ts'
  );
  // Shell command tool title is untouched (including UNIX `file <path>`)
  const cmdTitle = 'npm run lint && echo /D:/Projects/VibeCodingProjects/Demo/agy-webui/server/routes.ts';
  assert.equal(formatToolCardTitle(cmdTitle, winCwd, 'run_command', 'execute'), cmdTitle);
  const unixFileCmd = 'file /Users/alice/dev/repo/dist/app.bin';
  assert.equal(formatToolCardTitle(unixFileCmd, '/Users/alice/dev/repo', 'run_command', 'execute'), unixFileCmd);
  assert.equal(formatToolCardTitle('file /etc/passwd', '/', 'bash', 'execute'), 'file /etc/passwd');

  // Regex escapes inside grep_search titles MUST NOT have their backslashes mangled
  assert.equal(
    formatToolCardTitle(
      'Search "\\d+\\.ts" in D:\\Projects\\VibeCodingProjects\\Demo\\agy-webui\\server\\routes.ts',
      winCwd,
      'grep_search',
      'search'
    ),
    'Search "\\d+\\.ts" in server/routes.ts'
  );

  // Root cwd (`D:\` and `/`) avoids double-slash prefix bug, and exact workspace root collapses to `.`
  assert.equal(toDisplayRelativePath('/D:/Projects/app.ts', 'D:\\'), 'Projects/app.ts');
  assert.equal(toDisplayRelativePath('/etc/hosts', '/'), 'etc/hosts');
  assert.equal(formatToolCardTitle('File /D:/Projects/app.ts', 'D:\\', 'read_file', 'read'), 'Projects/app.ts');
  assert.equal(formatToolCardTitle('File /etc/hosts', '/', 'read_file', 'read'), 'etc/hosts');
  assert.equal(
    formatToolCardTitle('D:\\Projects\\VibeCodingProjects\\Demo\\agy-webui', winCwd, 'list_dir', 'read'),
    '.'
  );
});

test('R01-01: WorkspaceService Git status & diff enforce subdir boundaries, sensitive/rename filtering, and literal pathspecs', async () => {
  const execFileAsync = promisify(execFile);
  const tmpRepo = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-webui-r0101-'));
  const git = (args: string[], cwd = tmpRepo) =>
    execFileAsync('git', args, { cwd, windowsHide: true, encoding: 'utf8' });

  try {
    await git(['init']);
    await git(['config', 'user.name', 'Test User']);
    await git(['config', 'user.email', 'test@example.com']);

    const subDir = path.join(tmpRepo, 'packages', 'app');
    await fs.mkdir(subDir, { recursive: true });
    await fs.writeFile(path.join(tmpRepo, 'outside.txt'), 'root-v1\n', 'utf8');
    await fs.writeFile(path.join(subDir, 'safe.txt'), 'sub-v1\n', 'utf8');
    await fs.writeFile(path.join(subDir, 'a.txt'), 'alpha-v1\n', 'utf8');
    await fs.writeFile(path.join(subDir, '.env'), 'API_SECRET=super_secret_v1\n', 'utf8');
    await git(['add', '-A']);
    await git(['commit', '-m', 'init']);

    // Mutate outside.txt (outside subdir), safe.txt, a.txt, and tracked .env (both unstaged & staged)
    await fs.writeFile(path.join(tmpRepo, 'outside.txt'), 'root-v2-leak\n', 'utf8');
    await fs.writeFile(path.join(subDir, 'safe.txt'), 'sub-v2-visible\n', 'utf8');
    await fs.writeFile(path.join(subDir, 'a.txt'), 'alpha-v2\n', 'utf8');
    await fs.writeFile(path.join(subDir, '.env'), 'API_SECRET=super_secret_v2\n', 'utf8');
    await git(['add', 'packages/app/.env', 'outside.txt']);
    await fs.writeFile(path.join(subDir, '.env'), 'API_SECRET=super_secret_v3\n', 'utf8');

    const wsService = new WorkspaceService({
      agySettingsPath: path.join(tmpRepo, 'no-settings.json'),
      extraWorkspaces: [subDir],
      projectRoot: subDir,
    } as unknown as ServerConfig);

    // 1. Status is scoped strictly to subDir and filters out .env and outside.txt
    const st = await wsService.getGitStatus(subDir);
    assert.equal(st.isRepo, true);
    const statusPaths = st.files.map((f) => f.path);
    assert.ok(statusPaths.includes('safe.txt'));
    assert.ok(statusPaths.includes('a.txt'));
    assert.ok(!statusPaths.some((p) => p.includes('outside.txt')));
    assert.ok(!statusPaths.some((p) => p.includes('.env')));

    // 2. Aggregate diff includes safe.txt/a.txt and NEVER leaks .env (staged or unstaged) or outside.txt
    const agg = await wsService.getGitDiff(subDir);
    assert.ok(agg.diff.includes('sub-v2-visible'));
    assert.ok(!agg.diff.includes('super_secret'));
    assert.ok(!agg.diff.includes('root-v2-leak'));
    assert.ok(!agg.stagedDiff.includes('super_secret'));
    assert.ok(!agg.stagedDiff.includes('root-v2-leak'));

    // 3. Literal pathspec: glob-like filename "[a-z].txt" must NOT match a.txt
    const globDiff = await wsService.getGitDiff(subDir, '[a-z].txt');
    assert.equal(globDiff.diff, '');
    assert.equal(globDiff.stagedDiff, '');

    // 4. Staged rename `.env -> renamed.txt` must NOT leak .env content in aggregate OR single-file diff
    await git(['checkout', 'HEAD', '--', 'packages/app/.env']);
    await git(['mv', 'packages/app/.env', 'packages/app/renamed.txt']);
    const afterRenameAgg = await wsService.getGitDiff(subDir);
    assert.ok(!afterRenameAgg.stagedDiff.includes('super_secret'));
    await assert.rejects(() => wsService.getGitDiff(subDir, 'renamed.txt'), /禁止查看敏感文件差异/);
  } finally {
    await fs.rm(tmpRepo, { recursive: true, force: true });
  }
});

test('R01-03 & R01-04: AuthService persists sessionEpoch across restarts and evaluateCliPermission scans all deny rules despite parse errors', async () => {
  // R01-03: Persisted epochFile keeps revoked cookies invalid across restarts
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-webui-r0103-'));
  try {
    const epochFile = path.join(tmpDir, '.agy-webui.epoch');
    const token = 'strong-persistent-token-123456';
    const auth1 = new AuthService(token, 'loopback', { epochFile });
    const cookie1 = auth1.createSessionCookieValue();
    assert.equal(auth1.verifySessionCookieValue(cookie1), true);

    auth1.revokeAllSessions();
    assert.equal(auth1.verifySessionCookieValue(cookie1), false);

    // Simulate server restart with same AUTH_TOKEN & epochFile
    const auth2 = new AuthService(token, 'loopback', { epochFile });
    assert.equal(auth2.verifySessionCookieValue(cookie1), false);
    const cookie2 = auth2.createSessionCookieValue();
    assert.equal(auth2.verifySessionCookieValue(cookie2), true);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }

  // R01-04: Unparseable deny rule BEFORE a valid matching deny rule MUST NOT downgrade deny -> ask
  const denyDecision = evaluateCliPermission(
    {
      sessionCwd: 'D:\\Projects\\Demo\\repo',
      platform: 'win32',
      kind: 'execute',
      rawInput: { CommandLine: 'rm -rf /tmp/x' },
    },
    {
      allow: ['command(*)'],
      deny: ['command(regex:\\p{L}+)', 'command(rm *)'],
      ask: [],
    }
  );
  assert.equal(denyDecision.action, 'deny');
  assert.equal(denyDecision.matchedRule, 'command(rm *)');

  // When NO valid deny rule matches, the unparseable deny rule still disables auto-allow (ask)
  const askFallback = evaluateCliPermission(
    {
      sessionCwd: 'D:\\Projects\\Demo\\repo',
      platform: 'win32',
      kind: 'execute',
      rawInput: { CommandLine: 'echo safe' },
    },
    {
      allow: ['command(*)'],
      deny: ['command(regex:\\p{L}+)', 'command(rm *)'],
      ask: [],
    }
  );
  assert.equal(askFallback.action, 'ask');
  assert.match(askFallback.reason, /Unparseable deny rule/);
});

test('R08-01: WorkspaceService.getGitDiff scopes directory pathspecs safely and blocks cross-subdir renames', async () => {
  const execFileAsync = promisify(execFile);
  const tmpRepo = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-webui-r0801-'));
  const subDir = path.join(tmpRepo, 'packages', 'app');
  const nestedDir = path.join(subDir, 'nested');
  const git = (args: string[]) => execFileAsync('git', ['-C', tmpRepo, ...args], { windowsHide: true });

  try {
    await fs.mkdir(nestedDir, { recursive: true });
    await git(['init']);
    await git(['config', 'user.email', 'test@example.com']);
    await git(['config', 'user.name', 'Test User']);

    await fs.writeFile(path.join(tmpRepo, 'outside.env'), 'OUTSIDE_SECRET=topsecret_outside\n', 'utf8');
    await fs.writeFile(path.join(tmpRepo, 'outside.txt'), 'outside-plain-v1\n', 'utf8');
    await fs.writeFile(path.join(nestedDir, '.env'), 'NESTED_SECRET=topsecret_nested\n', 'utf8');
    await fs.writeFile(path.join(nestedDir, 'safe.txt'), 'nested-safe-v1\n', 'utf8');
    await git(['add', '-A']);
    await git(['commit', '-m', 'init']);

    // Modify both nested/safe.txt and nested/.env (unstaged + staged)
    await fs.writeFile(path.join(nestedDir, 'safe.txt'), 'nested-safe-v2\n', 'utf8');
    await fs.writeFile(path.join(nestedDir, '.env'), 'NESTED_SECRET=leaked_via_dir_diff\n', 'utf8');

    const settingsPath = path.join(tmpRepo, 'settings.json');
    await fs.writeFile(settingsPath, JSON.stringify({ trustedWorkspaces: [subDir] }), 'utf8');
    const wsService = new WorkspaceService({
      agySettingsPath: settingsPath,
      extraWorkspaces: [],
      projectRoot: subDir,
    } as unknown as ServerConfig);

    // 1. Directory target (`nested` and `.`) MUST reuse per-file filtering and NEVER leak nested/.env
    const dirDiff = await wsService.getGitDiff(subDir, 'nested');
    assert.ok(dirDiff.diff.includes('nested-safe-v2'));
    assert.ok(!dirDiff.diff.includes('leaked_via_dir_diff'));
    const dotDiff = await wsService.getGitDiff(subDir, '.');
    assert.ok(dotDiff.diff.includes('nested-safe-v2'));
    assert.ok(!dotDiff.diff.includes('leaked_via_dir_diff'));

    // 2. Cross-subdirectory renames from outside trusted subdir into subdir MUST be blocked on both aggregate & single-file
    await git(['mv', 'outside.env', 'packages/app/from-outside-env.txt']);
    await git(['mv', 'outside.txt', 'packages/app/from-outside-plain.txt']);
    const agg = await wsService.getGitDiff(subDir);
    assert.ok(!agg.stagedDiff.includes('topsecret_outside'));
    assert.ok(!agg.stagedDiff.includes('outside-plain-v1'));
    await assert.rejects(() => wsService.getGitDiff(subDir, 'from-outside-env.txt'), /禁止查看敏感文件差异/);
    await assert.rejects(() => wsService.getGitDiff(subDir, 'from-outside-plain.txt'), /禁止查看越界来源文件差异/);
  } finally {
    await fs.rm(tmpRepo, { recursive: true, force: true });
  }
});

test('R11-01 & R11-04: Per-startup random signing key prevents post-restart cookie revival; Git diff overrides local diff.relative/diff.renames config', async () => {
  const execFileAsync = promisify(execFile);
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-webui-r1101-'));
  try {
    // R11-01: Even if disk still holds the old valid epoch file after a failed logout write,
    // restarting AuthService with the same AUTH_TOKEN + old epoch file MUST reject all pre-restart cookies!
    const token = 'r1101-strong-token-123456';
    const epochFile = path.join(tmpDir, '.agy-webui.epoch');
    await fs.writeFile(epochFile, '1\n', 'utf8');
    const authBeforeRestart = new AuthService(token, 'loopback', { epochFile });
    const oldCookie = authBeforeRestart.createSessionCookieValue();
    assert.equal(authBeforeRestart.verifySessionCookieValue(oldCookie), true);

    // Simulate logout write failing while disk remains unchanged at `1\n`, then process restarts
    const authAfterRestart = new AuthService(token, 'loopback', { epochFile });
    assert.equal(authAfterRestart.verifySessionCookieValue(oldCookie), false);

    // R11-04: Repo-local `diff.relative=true` & `diff.renames=false` MUST NOT break diff visibility or rename blocking
    const repoDir = path.join(tmpDir, 'repo');
    const subDir = path.join(repoDir, 'packages', 'app');
    const git = (args: string[]) => execFileAsync('git', ['-C', repoDir, ...args], { windowsHide: true });
    await fs.mkdir(subDir, { recursive: true });
    await git(['init']);
    await git(['config', 'user.email', 'test@example.com']);
    await git(['config', 'user.name', 'Test User']);
    await fs.writeFile(path.join(repoDir, 'outside.env'), 'SECRET_FROM_OUTSIDE=leaked_value\n', 'utf8');
    await fs.writeFile(path.join(subDir, 'visible.txt'), 'line-v1\n', 'utf8');
    await git(['add', '-A']);
    await git(['commit', '-m', 'init']);

    // Deliberately poison repo-local diff settings!
    await git(['config', 'diff.relative', 'true']);
    await git(['config', 'diff.renames', 'false']);

    await fs.writeFile(path.join(subDir, 'visible.txt'), 'line-v2-visible\n', 'utf8');
    await git(['mv', 'outside.env', 'packages/app/sneaky-rename.txt']);

    const settingsPath = path.join(tmpDir, 'settings.json');
    await fs.writeFile(settingsPath, JSON.stringify({ trustedWorkspaces: [subDir] }), 'utf8');
    const wsService = new WorkspaceService({
      agySettingsPath: settingsPath,
      extraWorkspaces: [],
      projectRoot: subDir,
    } as unknown as ServerConfig);

    const diffRes = await wsService.getGitDiff(subDir);
    assert.ok(diffRes.diff.includes('line-v2-visible'), 'diff.relative=true must not hide valid subdir changes');
    assert.ok(!diffRes.stagedDiff.includes('leaked_value'), 'diff.renames=false must not bypass rename source check');
    await assert.rejects(() => wsService.getGitDiff(subDir, 'sneaky-rename.txt'), /禁止查看敏感文件差异/);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('R22-02: WorkspaceService.readFilePreview slices by actual bytesRead on concurrent truncation and still rejects real NUL binaries', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-webui-r2202-'));
  const origOpen = fs.open;
  try {
    const wsDir = path.join(tmpDir, 'ws');
    await fs.mkdir(wsDir, { recursive: true });
    const logFile = path.join(wsDir, 'live.log');
    const binFile = path.join(wsDir, 'raw.bin');
    await fs.writeFile(logFile, 'abc', 'utf8');
    await fs.writeFile(binFile, Buffer.from([0x61, 0x00, 0x62]));

    const settingsPath = path.join(tmpDir, 'settings.json');
    await fs.writeFile(settingsPath, JSON.stringify({ trustedWorkspaces: [wsDir] }), 'utf8');
    const wsService = new WorkspaceService({
      agySettingsPath: settingsPath,
      extraWorkspaces: [],
      projectRoot: wsDir,
    } as unknown as ServerConfig);

    // Simulate file shrinking between handle.stat() (reported 600 KB) and handle.read() (actual 3 ASCII bytes)
    const mutableFs = fs as unknown as { open: typeof fs.open };
    mutableFs.open = (async (filePath: Parameters<typeof fs.open>[0], flags?: Parameters<typeof fs.open>[1], mode?: Parameters<typeof fs.open>[2]) => {
      const handle = await origOpen(filePath, flags, mode);
      if (String(filePath).endsWith('live.log')) {
        const origHandleStat = handle.stat.bind(handle);
        handle.stat = (async () => {
          const st = await origHandleStat();
          return Object.assign(Object.create(Object.getPrototypeOf(st)), st, { size: 600 * 1024 });
        }) as typeof handle.stat;
      }
      return handle;
    }) as typeof fs.open;

    const preview = await wsService.readFilePreview(logFile, wsDir);
    assert.equal(preview.content, 'abc');
    assert.equal(preview.truncated, false);
    assert.equal(preview.totalLines, 1);

    await assert.rejects(
      () => wsService.readFilePreview(binFile, wsDir),
      (err: unknown) => err instanceof WorkspaceError && err.statusCode === 415
    );
  } finally {
    (fs as unknown as { open: typeof fs.open }).open = origOpen;
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('Message timing formatters and TurnMetricsStore (zero-plaintext, LRU eviction, corrupt/unwritable degradation)', async () => {
  // 1. Duration formatting
  assert.equal(formatDuration(0), '<1s');
  assert.equal(formatDuration(999), '<1s');
  assert.equal(formatDuration(1000), '1s');
  assert.equal(formatDuration(45_400), '45s');
  assert.equal(formatDuration(125_000), '2m 05s');
  assert.equal(formatDuration(3_912_000), '1h 05m 12s');
  assert.equal(formatDuration(undefined), '');
  assert.equal(formatLiveDuration(0), '0s');
  assert.equal(formatLiveDuration(999), '0s');
  assert.equal(formatLiveDuration(12_300), '12s');
  assert.equal(formatTokens(1_048_576), '1M');
  assert.equal(formatTokens(2_097_152), '2M');
  assert.equal(formatTokens(1_000_000), '1M');
  assert.equal(formatTokens(1_500_000), '1.5M');
  assert.equal(formatTokens(432_700), '432.7K');

  // 2. Message timestamp formatting (same day, cross-day same year, cross-year)
  const refNow = new Date(2026, 11, 3, 19, 30, 0).getTime();
  const sameDay = new Date(2026, 11, 3, 12, 8, 9).toISOString();
  const prevDay = new Date(2026, 11, 2, 23, 55, 12).toISOString();
  const prevYear = new Date(2025, 11, 2, 8, 5, 4).toISOString();
  assert.equal(formatMessageTime(sameDay, refNow), '12:08:09');
  assert.equal(formatMessageTime(prevDay, refNow), '12-02 23:55:12');
  assert.equal(formatMessageTime(prevYear, refNow), '2025-12-02 08:05:04');
  assert.equal(formatFullLocalTime(prevYear), '2025-12-02 08:05:04');

  // 3. TurnMetricsStore persistence, zero plaintext, LRU eviction, & graceful degradation
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-webui-metrics-'));
  try {
    const metricsFile = path.join(tmpDir, TURN_METRICS_FILE_NAME);
    const secretPrompt = 'super-secret-user-prompt-never-written-to-disk';
    const store = new TurnMetricsStore({ filePath: metricsFile, maxEntries: 2 });
    store.recordTurn({
      sessionId: 'sess-a',
      userTurnIndex: 0,
      textHash: hashPromptText(secretPrompt),
      sentAt: '2026-12-03T10:00:00.000Z',
      completedAt: '2026-12-03T10:00:10.000Z',
      durationMs: 10_000,
      waitMs: 15_000, // Deliberately > durationMs -> must be clamped to durationMs
      status: 'completed',
      textBlocks: [{ timestamp: '2026-12-03T10:00:10.000Z', elapsedMs: 10_000, waitMs: 12_000, isTurnFinal: true }],
      tools: [{ toolCallId: 'tool-1', startedAt: '2026-12-03T10:00:01.000Z', completedAt: '2026-12-03T10:00:04.000Z', durationMs: 3000 }],
      updatedAt: 1000,
    });
    store.recordTurn({
      sessionId: 'sess-a',
      userTurnIndex: 1,
      textHash: hashPromptText('second prompt'),
      sentAt: '2026-12-03T10:01:00.000Z',
      completedAt: '2026-12-03T10:01:05.000Z',
      durationMs: 5000,
      waitMs: 1000,
      status: 'completed',
      textBlocks: [],
      updatedAt: 2000,
    });
    // 3rd entry evicts oldest (updatedAt=1000) under maxEntries=2
    store.recordTurn({
      sessionId: 'sess-b',
      userTurnIndex: 0,
      textHash: hashPromptText('third prompt'),
      sentAt: '2026-12-03T10:02:00.000Z',
      completedAt: '2026-12-03T10:02:08.000Z',
      durationMs: 8000,
      waitMs: 2000,
      status: 'cancelled',
      textBlocks: [],
      updatedAt: 3000,
    });

    const rawOnDisk = await fs.readFile(metricsFile, 'utf8');
    assert.ok(!rawOnDisk.includes(secretPrompt), 'Turn metrics cache must NEVER store plaintext prompts');

    const reloaded = new TurnMetricsStore({ filePath: metricsFile, maxEntries: 2 });
    assert.equal(reloaded.size(), 2);
    assert.equal(reloaded.getSessionMetrics('sess-a').length, 1);
    assert.equal(reloaded.getSessionMetrics('sess-a')[0].userTurnIndex, 1);
    assert.equal(reloaded.getSessionMetrics('sess-b')[0].status, 'cancelled');

    // Corrupt file degrades gracefully to empty store without throwing
    const corruptFile = path.join(tmpDir, 'corrupt-metrics.json');
    await fs.writeFile(corruptFile, '{not valid json', 'utf8');
    const fromCorrupt = new TurnMetricsStore({ filePath: corruptFile });
    assert.equal(fromCorrupt.size(), 0);

    // Unwritable file path (directory) degrades to in-memory without throwing
    const dirAsFile = path.join(tmpDir, 'metrics-is-dir');
    await fs.mkdir(dirAsFile, { recursive: true });
    const inMemOnly = new TurnMetricsStore({ filePath: dirAsFile });
    inMemOnly.recordTurn({
      sessionId: 'sess-mem',
      userTurnIndex: 0,
      textHash: hashPromptText('mem-only'),
      sentAt: '2026-12-03T10:03:00.000Z',
      completedAt: '2026-12-03T10:03:02.000Z',
      durationMs: 2000,
      waitMs: 500,
      status: 'completed',
      textBlocks: [],
    });
    assert.equal(inMemOnly.getSessionMetrics('sess-mem').length, 1);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('ChatArea scroll pinning never unpins on programmatic scroll + rapid streaming growth, and unpins immediately on user upward scroll', () => {
  // 1. Primary race bug: pinned user receives queued async scroll event after a +200px chunk commits
  //    (scrollTop did NOT decrease, dist=200 >= 90) -> must stay pinned!
  assert.equal(
    resolveNextChatPinnedState({
      wasPinned: true,
      prevScrollTop: 1320,
      scrollTop: 1320,
      scrollHeight: 2320,
      clientHeight: 800,
      isRunning: true,
    }),
    true
  );

  // Fractional DPI subpixel wobble (<= 1px) while streaming -> still stays pinned
  assert.equal(
    resolveNextChatPinnedState({
      wasPinned: true,
      prevScrollTop: 1320.6,
      scrollTop: 1320,
      scrollHeight: 2400,
      clientHeight: 800,
      isRunning: true,
    }),
    true
  );

  // 2. Content shrink / turn end / iOS rubber-band bounce-back decreases scrollTop but dist <= 0 -> stays pinned
  assert.equal(
    resolveNextChatPinnedState({
      wasPinned: true,
      prevScrollTop: 1200,
      scrollTop: 1176,
      scrollHeight: 1976,
      clientHeight: 800,
      isRunning: false,
    }),
    true
  );
  assert.equal(
    resolveNextChatPinnedState({
      wasPinned: true,
      prevScrollTop: 1240,
      scrollTop: 1200,
      scrollHeight: 2000,
      clientHeight: 800,
      isRunning: true,
    }),
    true
  );

  // 3. Genuine user upward scroll during streaming (even first ~18px smooth wheel frame) -> unpins immediately,
  //    and continuing to scroll upward while still inside the 32px bottom band MUST stay unpinned (R25-01)
  assert.equal(
    resolveNextChatPinnedState({
      wasPinned: true,
      prevScrollTop: 1200,
      scrollTop: 1182,
      scrollHeight: 2000,
      clientHeight: 800,
      isRunning: true,
    }),
    false
  );
  assert.equal(
    resolveNextChatPinnedState({
      wasPinned: false,
      prevScrollTop: 1182,
      scrollTop: 1174,
      scrollHeight: 2000,
      clientHeight: 800,
      isRunning: true,
    }),
    false
  );
  // Stationary duplicate scroll event inside the bottom band must also stay unpinned
  assert.equal(
    resolveNextChatPinnedState({
      wasPinned: false,
      prevScrollTop: 1174,
      scrollTop: 1174,
      scrollHeight: 2000,
      clientHeight: 800,
      isRunning: true,
    }),
    false
  );

  // 4. Idle reading: tiny 20px upward nudge stays pinned (no twitchy button), deliberate 60px scroll unpins
  assert.equal(
    resolveNextChatPinnedState({
      wasPinned: true,
      prevScrollTop: 1200,
      scrollTop: 1180,
      scrollHeight: 2000,
      clientHeight: 800,
      isRunning: false,
    }),
    true
  );
  assert.equal(
    resolveNextChatPinnedState({
      wasPinned: true,
      prevScrollTop: 1200,
      scrollTop: 1140,
      scrollHeight: 2000,
      clientHeight: 800,
      isRunning: false,
    }),
    false
  );

  // 5. Scrolling back down toward the bottom re-pins within 32px, and clamping to the exact bottom edge re-pins
  assert.equal(
    resolveNextChatPinnedState({
      wasPinned: false,
      prevScrollTop: 1100,
      scrollTop: 1150,
      scrollHeight: 2000,
      clientHeight: 800,
      isRunning: true,
    }),
    false
  );
  assert.equal(
    resolveNextChatPinnedState({
      wasPinned: false,
      prevScrollTop: 1150,
      scrollTop: 1175,
      scrollHeight: 2000,
      clientHeight: 800,
      isRunning: true,
    }),
    true
  );
  assert.equal(
    resolveNextChatPinnedState({
      wasPinned: false,
      prevScrollTop: 1174,
      scrollTop: 1100,
      scrollHeight: 1900,
      clientHeight: 800,
      isRunning: false,
    }),
    true
  );
});

test('R26-01: evicted and expired cookie sessions immediately close existing WebSockets and block inbound/outbound traffic', async () => {
  const { EventEmitter } = await import('node:events');
  const token = 'r2601-strong-secret-token-12345';
  let fakeNowMs = 1_700_000_000_000;
  const origDateNow = Date.now;
  Date.now = () => fakeNowMs;

  const auth = new AuthService(token, 'loopback', { maxActiveSessions: 2 });
  const server = http.createServer((_req, res) => {
    res.statusCode = 404;
    res.end();
  });
  const wss = new WebSocketServer({ noServer: true });
  const wsGuard = createWsSessionGuard(auth, wss);
  const acpEmitter = Object.assign(new EventEmitter(), {
    getStatus: () => ({ connected: true, serverName: 'ACP', version: '1.5.24', stderrTail: [] }),
  });
  const sessions = new SessionManager(
    acpEmitter as unknown as AcpClient,
    { listTrusted: () => [], isTrusted: () => true } as unknown as WorkspaceService,
    {
      isSocketAuthorized: (ws) => wsGuard.isSocketAuthorized(ws),
    }
  );

  let handledInboundPings = 0;
  server.on('upgrade', (req, socket, head) => {
    const res = auth.authenticateRequest(req);
    if (!res.authenticated) {
      socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      wsGuard.attachSocket(ws, res.sessionId);
      wss.emit('connection', ws, req);
    });
  });

  wss.on('connection', (ws) => {
    if (!wsGuard.ensureSocketAuthorized(ws)) return;
    sessions.registerSocket(ws);
    ws.on('message', (raw) => {
      if (!wsGuard.ensureSocketAuthorized(ws)) return;
      const parsed = parseClientWsMessage(raw.toString('utf8'));
      if (parsed.ok && parsed.msg.type === 'ping') {
        handledInboundPings += 1;
        ws.send(JSON.stringify({ type: 'pong' }));
      }
    });
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const { port } = server.address() as { port: number };
  const openWs = (cookieVal: string) =>
    new Promise<{ ws: WebSocket; closed: Promise<{ code: number; reason: string }>; messages: string[] }>((resolve, reject) => {
      const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, {
        headers: { Cookie: `agy_webui_session=${cookieVal}` },
      });
      const messages: string[] = [];
      ws.on('message', (d) => messages.push(d.toString('utf8')));
      const closed = new Promise<{ code: number; reason: string }>((resClose) => {
        ws.once('close', (code, reason) => resClose({ code, reason: reason.toString('utf8') }));
      });
      ws.once('open', () => resolve({ ws, closed, messages }));
      ws.once('error', reject);
    });

  try {
    // 1. Capacity eviction: minting a 3rd session evicts session #1 and immediately closes its active WS with 4001
    const c1 = auth.createSessionCookieValue(fakeNowMs);
    const c2 = auth.createSessionCookieValue(fakeNowMs);
    const dev1 = await openWs(c1);
    const dev2 = await openWs(c2);

    const c3 = auth.createSessionCookieValue(fakeNowMs);
    assert.equal(auth.verifySessionCookieValue(c1, fakeNowMs), false);
    const dev1Closed = await dev1.closed;
    assert.equal(dev1Closed.code, 4001);
    assert.equal(dev2.ws.readyState, WebSocket.OPEN);

    // 2. Outbound broadcast enforcement: advance clock past 30-day TTL WITHOUT triggering a new login/prune.
    //    Dev2 must receive ZERO broadcast frames and be closed with 4001 immediately!
    const dev3 = await openWs(c3);
    fakeNowMs += 31 * 86_400_000;
    sessions.broadcastGlobal({ type: 'acp_status', connected: true, version: '1.5.24' });
    const dev2Closed = await dev2.closed;
    assert.equal(dev2Closed.code, 4001);
    assert.equal(dev2.messages.length, 0, 'Expired WS must not receive outbound broadcasts');
    const dev3Closed = await dev3.closed;
    assert.equal(dev3Closed.code, 4001);
    assert.equal(dev3.messages.length, 0);

    // 3. Inbound message enforcement: open a fresh session, advance past TTL, send a ping -> MUST reject & close 4001
    const c4 = auth.createSessionCookieValue(fakeNowMs);
    const dev4 = await openWs(c4);
    dev4.ws.send(JSON.stringify({ type: 'ping' }));
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(handledInboundPings, 1);

    fakeNowMs += 31 * 86_400_000;
    dev4.ws.send(JSON.stringify({ type: 'ping' }));
    const dev4Closed = await dev4.closed;
    assert.equal(dev4Closed.code, 4001);
    assert.equal(handledInboundPings, 1, 'Expired WS must not execute inbound operations');
  } finally {
    Date.now = origDateNow;
    wsGuard.dispose();
    for (const client of wss.clients) {
      try {
        client.terminate();
      } catch {
        // ignore
      }
    }
    await new Promise<void>((resolve) => wss.close(() => resolve()));
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('R26-02: api.logout enforces timeout, respects external AbortSignal cancellation, and exposes persisted:false on 500', async () => {
  const g = globalThis as unknown as {
    window?: unknown;
    fetch?: typeof fetch;
  };
  const origWindow = g.window;
  const origFetch = g.fetch;
  g.window = globalThis;

  try {
    // 1. Hanging server triggers application-level timeout with clear revocation-unconfirmed message
    g.fetch = ((_url: unknown, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        const sig = init?.signal;
        if (sig?.aborted) {
          reject(new DOMException('Aborted', 'AbortError'));
          return;
        }
        sig?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), { once: true });
      })) as typeof fetch;

    await assert.rejects(
      () => api.logout('current', 35),
      /退出请求超时，未能确认服务端已撤销本次会话/
    );
    await assert.rejects(
      () => api.logout('all', 35),
      /退出所有设备请求超时，未能确认服务端已完成全局撤销/
    );

    // 2. External AbortSignal (user pressing Escape / Cancel) aborts immediately without waiting for timeout
    const ac = new AbortController();
    const startedAt = Date.now();
    setTimeout(() => ac.abort(), 15);
    await assert.rejects(
      () => api.logout('current', 5_000, ac.signal),
      (err: unknown) => err instanceof DOMException && err.name === 'AbortError'
    );
    assert.ok(Date.now() - startedAt < 1_000, 'Caller abort should cancel hanging logout promptly');

    // 3. Server 500 with persisted:false propagates typed ApiError.persisted === false
    g.fetch = (async () =>
      new Response(JSON.stringify({ ok: false, persisted: false, error: '已退出当前连接，但持久化失败' }), {
        status: 500,
        headers: { 'Content-Type': 'application/json' },
      })) as typeof fetch;

    await assert.rejects(
      () => api.logout('all', 1_000),
      (err: unknown) => err instanceof ApiError && err.status === 500 && err.persisted === false
    );
  } finally {
    if (origWindow === undefined) {
      delete g.window;
    } else {
      g.window = origWindow;
    }
    if (origFetch === undefined) {
      delete g.fetch;
    } else {
      g.fetch = origFetch;
    }
  }
});

test('Composer Ctrl+ArrowLeft crosses newline boundary at line start while leaving mid-line navigation native', () => {
  const sample = '第一行测试\n第二行测试\n\n第三行';
  const line2Start = sample.indexOf('第二行'); // immediately after first '\n'
  assert.equal(sample[line2Start - 1], '\n');

  // 1. Mid-line or start-of-text -> returns null so browser native word jump runs untouched
  assert.equal(
    computeCtrlLeftAcrossNewline({
      text: sample,
      selectionStart: 0,
      selectionEnd: 0,
      selectionDirection: 'none',
      shiftKey: false,
    }),
    null
  );
  assert.equal(
    computeCtrlLeftAcrossNewline({
      text: sample,
      selectionStart: line2Start + 2,
      selectionEnd: line2Start + 2,
      selectionDirection: 'none',
      shiftKey: false,
    }),
    null
  );

  // 2. Right after '\n' -> steps across '\n' onto end of previous line
  assert.deepEqual(
    computeCtrlLeftAcrossNewline({
      text: sample,
      selectionStart: line2Start,
      selectionEnd: line2Start,
      selectionDirection: 'none',
      shiftKey: false,
    }),
    { start: line2Start - 1, end: line2Start - 1, direction: 'none' }
  );

  // 3. Consecutive blank lines -> crosses each '\n' cleanly without stalling
  const line4Start = sample.indexOf('第三行');
  const step1 = computeCtrlLeftAcrossNewline({
    text: sample,
    selectionStart: line4Start,
    selectionEnd: line4Start,
    selectionDirection: 'none',
    shiftKey: false,
  });
  assert.deepEqual(step1, { start: line4Start - 1, end: line4Start - 1, direction: 'none' });
  const step2 = computeCtrlLeftAcrossNewline({
    text: sample,
    selectionStart: step1!.start,
    selectionEnd: step1!.end,
    selectionDirection: 'none',
    shiftKey: false,
  });
  assert.deepEqual(step2, { start: line4Start - 2, end: line4Start - 2, direction: 'none' });

  // 4. Ctrl+Shift+ArrowLeft extends backward selection across '\n' and shrinks forward selection across '\n'
  assert.deepEqual(
    computeCtrlLeftAcrossNewline({
      text: sample,
      selectionStart: line2Start,
      selectionEnd: line2Start + 3,
      selectionDirection: 'backward',
      shiftKey: true,
    }),
    { start: line2Start - 1, end: line2Start + 3, direction: 'backward' }
  );
  assert.deepEqual(
    computeCtrlLeftAcrossNewline({
      text: sample,
      selectionStart: 2,
      selectionEnd: line2Start,
      selectionDirection: 'forward',
      shiftKey: true,
    }),
    { start: 2, end: line2Start - 1, direction: 'forward' }
  );
});

test('R28-01: Cookie-authenticated write routes enforce trusted Origin/Sec-Fetch-Site while allowing same-origin, ALLOWED_ORIGINS, and Bearer clients', async () => {
  // 1. Unit matrix for validateCookieWriteOrigin
  assert.equal(
    validateCookieWriteOrigin({
      originHeader: 'http://127.0.0.1:3080',
      refererHeader: undefined,
      secFetchSiteHeader: 'same-origin',
      hostHeader: '127.0.0.1:3080',
    }),
    true
  );
  // Same-origin non-HTTPS LAN IP (browsers omit Sec-Fetch-Site on non-trustworthy origins)
  assert.equal(
    validateCookieWriteOrigin({
      originHeader: 'http://192.168.1.5:3080',
      refererHeader: undefined,
      secFetchSiteHeader: undefined,
      hostHeader: '192.168.1.5:3080',
    }),
    true
  );
  // Default HTTPS port normalization
  assert.equal(
    validateCookieWriteOrigin({
      originHeader: 'https://agy.example.com',
      refererHeader: undefined,
      secFetchSiteHeader: 'same-origin',
      hostHeader: 'agy.example.com:443',
      isHttps: true,
    }),
    true
  );
  // Same-site cross-origin (different port or sibling subdomain) MUST be rejected
  assert.equal(
    validateCookieWriteOrigin({
      originHeader: 'http://127.0.0.1:5173',
      refererHeader: undefined,
      secFetchSiteHeader: 'same-site',
      hostHeader: '127.0.0.1:3080',
    }),
    false
  );
  assert.equal(
    validateCookieWriteOrigin({
      originHeader: 'https://evil.example.com',
      refererHeader: undefined,
      secFetchSiteHeader: 'same-site',
      hostHeader: 'agy.example.com',
      isHttps: true,
    }),
    false
  );
  // Cross-scheme downgrade on same host MUST be rejected
  assert.equal(
    validateCookieWriteOrigin({
      originHeader: 'http://agy.example.com',
      refererHeader: undefined,
      secFetchSiteHeader: 'cross-site',
      hostHeader: 'agy.example.com',
      isHttps: true,
    }),
    false
  );
  // Null origin and missing source headers MUST fail closed
  assert.equal(
    validateCookieWriteOrigin({
      originHeader: 'null',
      refererHeader: undefined,
      secFetchSiteHeader: undefined,
      hostHeader: '127.0.0.1:3080',
    }),
    false
  );
  assert.equal(
    validateCookieWriteOrigin({
      originHeader: undefined,
      refererHeader: undefined,
      secFetchSiteHeader: undefined,
      hostHeader: '127.0.0.1:3080',
    }),
    false
  );
  // Referer fallback when Origin is absent
  assert.equal(
    validateCookieWriteOrigin({
      originHeader: undefined,
      refererHeader: 'http://127.0.0.1:3080/chat',
      secFetchSiteHeader: undefined,
      hostHeader: '127.0.0.1:3080',
    }),
    true
  );
  assert.equal(
    validateCookieWriteOrigin({
      originHeader: undefined,
      refererHeader: 'http://127.0.0.1:5173/evil',
      secFetchSiteHeader: undefined,
      hostHeader: '127.0.0.1:3080',
    }),
    false
  );
  // Explicit ALLOWED_ORIGINS behind reverse proxy
  assert.equal(
    validateCookieWriteOrigin({
      originHeader: 'https://agy.example.com',
      refererHeader: undefined,
      secFetchSiteHeader: 'same-origin',
      hostHeader: '127.0.0.1:3080',
      allowedOrigins: ['https://agy.example.com'],
    }),
    true
  );

  // 2. End-to-end route enforcement on /api/updates/*, /api/sessions/:id/cancel, and /api/auth/logout
  const token = 'r2801-strong-secret-token-123456';
  const auth = new AuthService(token);
  let cliUpdateCalls = 0;
  let webuiUpdateCalls = 0;
  let confirmPendingCalls = 0;
  let cancelCalls = 0;

  const app = express();
  app.use(express.json());
  app.use(
    '/api',
    createApiRouter({
      config: {
        agySettingsPath: '',
        processPerSession: false,
        allowedOrigins: ['https://trusted-proxy.example.com'],
        trustProxy: 'loopback',
      } as unknown as ServerConfig,
      auth,
      acp: { getStatus: () => ({ connected: true, serverName: 'Test', version: '1.0', stderrTail: [] }) } as never,
      cli: {
        getVersion: async () => '1.0',
        getDefaultSessionOptions: () => ({ configOptions: [], modes: { currentModeId: 'default', availableModes: [] } }),
      } as never,
      workspaces: { listTrusted: () => [] } as never,
      sessions: {
        getLearnedDefaults: () => ({ configOptions: null, modes: null }),
        cancelTurn: async () => {
          cancelCalls += 1;
        },
      } as never,
      updates: {
        isUpdating: () => false,
        isCliMaintenanceActive: () => false,
        startCliUpdate: async () => {
          cliUpdateCalls += 1;
          return { state: 'running', target: 'cli', jobId: 'job-cli' };
        },
        startWebuiUpdate: async () => {
          webuiUpdateCalls += 1;
          return { state: 'running', target: 'webui', jobId: 'job-webui' };
        },
        confirmPendingWebuiCleanup: async () => {
          confirmPendingCalls += 1;
          return { ok: true };
        },
      } as never,
    })
  );

  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const addr = server.address();
    assert.ok(addr && typeof addr === 'object');
    const base = `http://127.0.0.1:${addr.port}`;
    const cookieHeader = `agy_webui_session=${auth.createSessionCookieValue()}`;
    const crossPortOrigin = `http://127.0.0.1:${addr.port === 5173 ? 5174 : 5173}`;

    // Same-site cross-origin Cookie POSTs MUST be rejected with 403 and NEVER invoke handlers
    for (const endpoint of [
      '/api/updates/cli',
      '/api/updates/webui',
      '/api/updates/webui/confirm-pending',
      '/api/sessions/s1/cancel',
      '/api/auth/logout',
    ]) {
      const res = await fetch(`${base}${endpoint}`, {
        method: 'POST',
        headers: { Cookie: cookieHeader, Origin: crossPortOrigin, 'Sec-Fetch-Site': 'same-site' },
      });
      assert.equal(res.status, 403, `Expected 403 for cross-origin cookie POST ${endpoint}`);
    }
    // Missing Origin/Referer/Sec-Fetch-Site on Cookie POST also fails closed
    const missingOriginRes = await fetch(`${base}/api/updates/cli`, {
      method: 'POST',
      headers: { Cookie: cookieHeader },
    });
    assert.equal(missingOriginRes.status, 403);
    assert.equal(cliUpdateCalls, 0);
    assert.equal(webuiUpdateCalls, 0);
    assert.equal(confirmPendingCalls, 0);
    assert.equal(cancelCalls, 0);
    // Session cookie was NOT revoked by cross-origin /api/auth/logout attempt
    assert.equal((await fetch(`${base}/api/status`, { headers: { Cookie: cookieHeader } })).status, 200);

    // Same-origin Cookie POSTs succeed cleanly
    assert.equal(
      (await fetch(`${base}/api/updates/cli`, { method: 'POST', headers: { Cookie: cookieHeader, Origin: base } }))
        .status,
      202
    );
    assert.equal(
      (await fetch(`${base}/api/updates/webui`, { method: 'POST', headers: { Cookie: cookieHeader, Origin: base } }))
        .status,
      202
    );
    // Explicitly allowlisted proxy origin succeeds cleanly
    assert.equal(
      (
        await fetch(`${base}/api/updates/webui/confirm-pending`, {
          method: 'POST',
          headers: { Cookie: cookieHeader, Origin: 'https://trusted-proxy.example.com' },
        })
      ).status,
      200
    );
    assert.equal(cliUpdateCalls, 1);
    assert.equal(webuiUpdateCalls, 1);
    assert.equal(confirmPendingCalls, 1);

    // Bearer-authenticated clients succeed without Origin and even with an unrelated Origin
    assert.equal(
      (
        await fetch(`${base}/api/updates/cli`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${token}` },
        })
      ).status,
      202
    );
    assert.equal(
      (
        await fetch(`${base}/api/updates/webui`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${token}`, Origin: crossPortOrigin },
        })
      ).status,
      202
    );
    assert.equal(cliUpdateCalls, 2);
    assert.equal(webuiUpdateCalls, 2);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('R28-02: resolvePrependScrollAction honors live pin intent after sending a message and preserves reading position only while unpinned', () => {
  // 1. Delayed history arrives AFTER user sent a message (now pinned at bottom) and turn already ended -> MUST stay pinned at bottom
  assert.deepEqual(
    resolvePrependScrollAction({
      isCurrentlyPinned: true,
      hasNewUserMessage: false,
      currentScrollTop: 4200,
      currentScrollHeight: 6800,
      prevScrollHeight: 5000,
      prevAnchorOffset: 44,
      nextAnchorOffset: 1844,
    }),
    { kind: 'pin_bottom' }
  );

  // 2. History prepend and newly sent user message flush in the same render -> MUST pin to bottom
  assert.deepEqual(
    resolvePrependScrollAction({
      isCurrentlyPinned: false,
      hasNewUserMessage: true,
      currentScrollTop: 80,
      currentScrollHeight: 4500,
      prevScrollHeight: 2000,
      prevAnchorOffset: 44,
      nextAnchorOffset: 1844,
    }),
    { kind: 'pin_bottom' }
  );

  // 3. User stayed unpinned browsing history (even after scrolling from 80 -> 500 while streaming grew bottom) ->
  // shifts LIVE scrollTop by exact anchor DOM displacement, never jumping back to stale request-time scrollTop
  assert.deepEqual(
    resolvePrependScrollAction({
      isCurrentlyPinned: false,
      hasNewUserMessage: false,
      currentScrollTop: 500,
      currentScrollHeight: 4300, // +1800 prepended top + 500 streamed bottom
      prevScrollHeight: 2000,
      prevAnchorOffset: 44,
      nextAnchorOffset: 1844,
    }),
    { kind: 'preserve_position', nextScrollTop: 2300 }
  );

  // 4. Layout-less fallback (e.g. null anchor offsets) uses delta against live prevScrollHeight
  assert.deepEqual(
    resolvePrependScrollAction({
      isCurrentlyPinned: false,
      hasNewUserMessage: false,
      currentScrollTop: 120,
      currentScrollHeight: 3400,
      prevScrollHeight: 2000,
      prevAnchorOffset: null,
      nextAnchorOffset: null,
    }),
    { kind: 'preserve_position', nextScrollTop: 1520 }
  );

  // 5. detectNewTailUserMessage must NEVER mistake a top-prepended historical user message
  //    for a newly sent prompt when the previous slice contained zero user messages (e.g. [system, assistant])
  assert.deepEqual(
    detectNewTailUserMessage({
      messages: [
        { id: 'old_u_1', role: 'user' },
        { id: 'old_a_1', role: 'assistant' },
        { id: 'old_u_7675', role: 'user' },
        { id: 'msg_compact_7678', role: 'system' },
        { id: 'tail_a_7758', role: 'assistant' },
      ],
      prevTailUserId: null,
      isDetachedWindow: false,
      wasDetachedWindow: false,
      prependBoundaryMessageId: 'msg_compact_7678',
    }),
    { tailUserId: 'old_u_7675', hasNewUserMessage: false }
  );

  // 6. Still detects a genuine newly sent user message appended AFTER the prepend anchor in the same render
  assert.deepEqual(
    detectNewTailUserMessage({
      messages: [
        { id: 'old_u_7675', role: 'user' },
        { id: 'msg_compact_7678', role: 'system' },
        { id: 'tail_a_7758', role: 'assistant' },
        { id: 'live_u_new', role: 'user' },
      ],
      prevTailUserId: null,
      isDetachedWindow: false,
      wasDetachedWindow: false,
      prependBoundaryMessageId: 'msg_compact_7678',
    }),
    { tailUserId: 'live_u_new', hasNewUserMessage: true }
  );

  // 7. Normal live user send (first message unchanged at index 0) triggers hasNewUserMessage
  assert.deepEqual(
    detectNewTailUserMessage({
      messages: [
        { id: 'u1', role: 'user' },
        { id: 'a1', role: 'assistant' },
        { id: 'u2', role: 'user' },
      ],
      prevTailUserId: 'u1',
      isDetachedWindow: false,
      wasDetachedWindow: false,
      prependBoundaryMessageId: 'u1',
    }),
    { tailUserId: 'u2', hasNewUserMessage: true }
  );
});

test('R29-01: Default Vite dev proxy preserves Host header so same-origin Cookie writes succeed while cross-origin writes stay blocked', async () => {
  const projectRoot = resolveProjectRoot();
  const loaded = await loadConfigFromFile(
    { command: 'serve', mode: 'development' },
    path.join(projectRoot, 'vite.config.ts')
  );
  assert.ok(loaded?.config, 'Expected vite.config.ts to load cleanly');

  const apiProxy = loaded.config.server?.proxy?.['/api'];
  assert.ok(
    apiProxy && typeof apiProxy === 'object',
    'Vite /api proxy must use an object config (string shorthand forces changeOrigin: true)'
  );
  assert.equal(apiProxy.changeOrigin, false);

  const wsProxy = loaded.config.server?.proxy?.['/ws'];
  assert.ok(wsProxy && typeof wsProxy === 'object');
  assert.equal(wsProxy.changeOrigin, false);

  const token = 'r2901-strong-secret-token-123456';
  const auth = new AuthService(token);
  let cliUpdateCalls = 0;
  let cancelCalls = 0;

  const app = express();
  app.use(express.json());
  app.use(
    '/api',
    createApiRouter({
      config: {
        agySettingsPath: '',
        processPerSession: false,
        allowedOrigins: [],
        trustProxy: 'loopback',
      } as unknown as ServerConfig,
      auth,
      acp: { getStatus: () => ({ connected: true, serverName: 'Test', version: '1.0', stderrTail: [] }) } as never,
      cli: {
        getVersion: async () => '1.0',
        getDefaultSessionOptions: () => ({ configOptions: [], modes: { currentModeId: 'default', availableModes: [] } }),
      } as never,
      workspaces: { listTrusted: () => [] } as never,
      sessions: {
        getLearnedDefaults: () => ({ configOptions: null, modes: null }),
        cancelTurn: async () => {
          cancelCalls += 1;
        },
      } as never,
      updates: {
        isUpdating: () => false,
        isCliMaintenanceActive: () => false,
        startCliUpdate: async () => {
          cliUpdateCalls += 1;
          return { state: 'running', target: 'cli', jobId: 'job-cli' };
        },
      } as never,
    })
  );

  const backend = http.createServer(app);
  await new Promise<void>((resolve) => backend.listen(0, '127.0.0.1', resolve));
  const backendAddr = backend.address();
  assert.ok(backendAddr && typeof backendAddr === 'object');

  const viteServer = await createViteServer({
    configFile: false,
    root: path.join(projectRoot, 'client'),
    logLevel: 'silent',
    server: {
      host: '127.0.0.1',
      port: 0,
      hmr: false,
      proxy: {
        '/api': {
          ...apiProxy,
          target: `http://127.0.0.1:${backendAddr.port}`,
        },
      },
    },
  });

  try {
    await viteServer.listen();
    const viteAddr = viteServer.httpServer?.address();
    assert.ok(viteAddr && typeof viteAddr === 'object');
    const viteBase = `http://127.0.0.1:${viteAddr.port}`;

    // 1. Login via Vite dev proxy
    const loginRes = await fetch(`${viteBase}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: viteBase, 'Sec-Fetch-Site': 'same-origin' },
      body: JSON.stringify({ token }),
    });
    assert.equal(loginRes.status, 200);
    const cookiePair = (loginRes.headers.get('set-cookie') || '').split(';')[0];
    assert.ok(cookiePair.startsWith('agy_webui_session='));

    // 2. Auth probe succeeds
    const meRes = await fetch(`${viteBase}/api/auth/me`, { headers: { Cookie: cookiePair } });
    assert.equal(meRes.status, 200);
    assert.deepEqual(await meRes.json(), { authenticated: true });

    // 3. Same-origin Cookie writes through Vite dev proxy succeed (Host preserved)
    const updateRes = await fetch(`${viteBase}/api/updates/cli`, {
      method: 'POST',
      headers: { Cookie: cookiePair, Origin: viteBase, 'Sec-Fetch-Site': 'same-origin' },
    });
    assert.equal(updateRes.status, 202);
    const cancelRes = await fetch(`${viteBase}/api/sessions/s1/cancel`, {
      method: 'POST',
      headers: { Cookie: cookiePair, Origin: viteBase, 'Sec-Fetch-Site': 'same-origin' },
    });
    assert.equal(cancelRes.status, 200);
    assert.equal(cliUpdateCalls, 1);
    assert.equal(cancelCalls, 1);

    // 4. Cross-origin Cookie writes through Vite dev proxy are STILL rejected with 403
    const crossOrigin = `http://127.0.0.1:${viteAddr.port === 5999 ? 5998 : 5999}`;
    const evilRes = await fetch(`${viteBase}/api/updates/cli`, {
      method: 'POST',
      headers: { Cookie: cookiePair, Origin: crossOrigin, 'Sec-Fetch-Site': 'same-site' },
    });
    assert.equal(evilRes.status, 403);
    assert.equal(cliUpdateCalls, 1);

    // 5. Same-origin Cookie logout through Vite dev proxy succeeds
    const logoutRes = await fetch(`${viteBase}/api/auth/logout`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookiePair, Origin: viteBase, 'Sec-Fetch-Site': 'same-origin' },
      body: JSON.stringify({ scope: 'current' }),
    });
    assert.equal(logoutRes.status, 200);
    const meAfter = await fetch(`${viteBase}/api/auth/me`, { headers: { Cookie: cookiePair } });
    assert.deepEqual(await meAfter.json(), { authenticated: false });
  } finally {
    await viteServer.close();
    await new Promise<void>((resolve) => backend.close(() => resolve()));
  }
});

test('resolveDisplayUsage locally restores elapsed 5H/7D buckets to 100% without mutating cached usage or misclassifying 1970 sentinels', () => {
  const b5h = {
    id: 'g-5h',
    name: '5H',
    window: '5h',
    remainingFraction: 0.72,
    remainingPercent: 72,
    resetTime: '2026-12-06T11:25:30.000Z',
  };
  const b7d = {
    id: 'g-7d',
    name: '7D',
    window: 'weekly',
    remainingFraction: 0.62,
    remainingPercent: 62,
    resetTime: '2026-12-10T00:00:00.000Z',
  };
  const bUnconsumed = {
    id: 'tp-5h',
    name: 'ThirdParty 5H',
    window: '5h',
    remainingFraction: 1,
    remainingPercent: 100,
    resetTime: '1970-01-01T00:00:00Z',
  };
  const cached = {
    fetchedAt: '2026-12-06T08:57:37.000Z',
    groups: [
      { name: 'Gemini', buckets: [b5h, b7d] },
      { name: 'ThirdParty', buckets: [bUnconsumed] },
    ],
    gemini5h: b5h,
    geminiWeekly: b7d,
    thirdParty5h: bUnconsumed,
  };

  // 1. Before 5H resetTime -> original reference preserved, hasLocalReset is false, absolute nextResetAtMs returned
  const beforeMs = Date.parse('2026-12-06T10:25:30.000Z');
  const beforeRes = resolveDisplayUsage(cached, beforeMs);
  assert.equal(beforeRes.usage, cached);
  assert.equal(beforeRes.hasLocalReset, false);
  assert.equal(beforeRes.nextResetAtMs, Date.parse(b5h.resetTime));
  assert.equal(formatResetCountdown(b5h.resetTime, beforeMs), '1h 0m 后刷新');

  // R30-01: Delayed arrival after mount computes timer against real wall-clock nowMs, never accumulating elapsed wait
  const mountMs = Date.parse('2026-12-06T11:25:27.000Z'); // 3s before 5H reset
  const delayedReceiveMs = Date.parse('2026-12-06T11:25:29.200Z'); // arrives 2.2s later (0.8s before reset)
  const delayedRes = resolveDisplayUsage(cached, delayedReceiveMs);
  assert.equal(delayedRes.hasLocalReset, false);
  assert.equal(delayedRes.nextResetAtMs, Date.parse(b5h.resetTime));
  assert.equal(computeNextQuotaTimerDelayMs(delayedRes.nextResetAtMs, delayedReceiveMs), 800 + 250);
  // Even if computed against an earlier mount timestamp, once wall-clock passes resetTime delay is 0ms (immediate sync)
  const staleMountRes = resolveDisplayUsage(cached, mountMs);
  assert.equal(
    computeNextQuotaTimerDelayMs(staleMountRes.nextResetAtMs, Date.parse('2026-12-06T11:25:30.700Z')),
    0
  );
  assert.equal(computeNextQuotaTimerDelayMs(null, delayedReceiveMs), null);

  // 2. After 5H resetTime elapsed, before 7D resetTime -> ONLY 5H resets to 100% + empty resetTime; 7D stays intact
  const midMs = Date.parse('2026-12-07T08:25:00.000Z');
  const midRes = resolveDisplayUsage(cached, midMs);
  assert.equal(midRes.hasLocalReset, true);
  assert.equal(midRes.usage?.gemini5h?.remainingPercent, 100);
  assert.equal(midRes.usage?.gemini5h?.remainingFraction, 1);
  assert.equal(midRes.usage?.gemini5h?.resetTime, '');
  assert.equal(formatResetCountdown(midRes.usage?.gemini5h?.resetTime, midMs), '未消耗');
  assert.equal(midRes.usage?.groups[0].buckets[0].remainingPercent, 100);
  assert.equal(midRes.usage?.groups[0].buckets[0].resetTime, '');
  // 7D still unexpired
  assert.equal(midRes.usage?.geminiWeekly?.remainingPercent, 62);
  assert.equal(midRes.usage?.geminiWeekly?.resetTime, b7d.resetTime);
  assert.equal(midRes.nextResetAtMs, Date.parse(b7d.resetTime));
  // Original cached object is NOT mutated
  assert.equal(cached.gemini5h.remainingPercent, 72);
  assert.equal(cached.gemini5h.resetTime, '2026-12-06T11:25:30.000Z');

  // 3. After BOTH 5H and 7D elapsed -> both restore to 100% and no future timer needed
  const afterAllMs = Date.parse('2026-12-11T00:00:00.000Z');
  const afterAllRes = resolveDisplayUsage(cached, afterAllMs);
  assert.equal(afterAllRes.hasLocalReset, true);
  assert.equal(afterAllRes.usage?.gemini5h?.remainingPercent, 100);
  assert.equal(afterAllRes.usage?.geminiWeekly?.remainingPercent, 100);
  assert.equal(afterAllRes.usage?.geminiWeekly?.resetTime, '');
  assert.equal(afterAllRes.nextResetAtMs, null);

  // 4. Fresh cache with only 1970-01-01 sentinel does NOT trigger hasLocalReset
  const freshUnconsumed = {
    fetchedAt: '2026-12-07T08:30:00.000Z',
    groups: [{ name: 'ThirdParty', buckets: [bUnconsumed] }],
    thirdParty5h: bUnconsumed,
  };
  const freshRes = resolveDisplayUsage(freshUnconsumed, afterAllMs);
  assert.equal(freshRes.usage, freshUnconsumed);
  assert.equal(freshRes.hasLocalReset, false);
  assert.equal(freshRes.nextResetAtMs, null);
  assert.equal(formatResetCountdown(bUnconsumed.resetTime, afterAllMs), '未消耗');
});

test('Notification sound volume parsing, legacy storage migration, and gain tiers', () => {
  // 1. Direct tier parsing (case-insensitive & trimmed)
  assert.equal(parseNotificationVolume('mute'), 'mute');
  assert.equal(parseNotificationVolume(' LOW '), 'low');
  assert.equal(parseNotificationVolume('Medium'), 'medium');
  assert.equal(parseNotificationVolume('high'), 'high');
  assert.equal(parseNotificationVolume('invalid'), DEFAULT_NOTIFICATION_VOLUME);
  assert.equal(parseNotificationVolume(null), DEFAULT_NOTIFICATION_VOLUME);

  // 2. Legacy `agy_webui_sound` migration when new key is missing or invalid
  assert.equal(parseNotificationVolume(null, '0'), 'mute');
  assert.equal(parseNotificationVolume(null, '1'), 'medium');
  assert.equal(parseNotificationVolume('corrupt', '0'), 'mute');
  // Explicit new key takes precedence over legacy key
  assert.equal(parseNotificationVolume('high', '0'), 'high');
  assert.equal(parseNotificationVolume('mute', '1'), 'mute');

  // 3. Monotonic non-clipping gain mapping (louder than legacy 0.08 across all audible tiers)
  const gMute = notificationVolumeToGain('mute');
  const gLow = notificationVolumeToGain('low');
  const gMed = notificationVolumeToGain('medium');
  const gHigh = notificationVolumeToGain('high');
  assert.equal(gMute, 0);
  assert.ok(gLow > 0.08, `low gain (${gLow}) should exceed legacy 0.08`);
  assert.ok(gLow < gMed && gMed < gHigh && gHigh <= 1);

  // 4. Storage read/write & graceful fallback on throwing storage
  const map = new Map<string, string>([[LEGACY_SOUND_STORAGE_KEY, '0']]);
  const mockStorage = {
    getItem: (k: string) => map.get(k) ?? null,
    setItem: (k: string, v: string) => {
      map.set(k, v);
    },
  };
  assert.equal(readStoredNotificationVolume(mockStorage), 'mute');
  writeStoredNotificationVolume('high', mockStorage);
  assert.equal(map.get(NOTIFICATION_VOLUME_STORAGE_KEY), 'high');
  assert.equal(readStoredNotificationVolume(mockStorage), 'high');

  const brokenStorage = {
    getItem: () => {
      throw new Error('SecurityError');
    },
    setItem: () => {
      throw new Error('QuotaExceededError');
    },
  };
  assert.equal(readStoredNotificationVolume(brokenStorage), DEFAULT_NOTIFICATION_VOLUME);
  assert.doesNotThrow(() => writeStoredNotificationVolume('low', brokenStorage));

  // 5. Desktop notification app-level toggle parsing & storage fallback
  assert.equal(parseDesktopNotificationEnabled(null), true);
  assert.equal(parseDesktopNotificationEnabled('1'), true);
  assert.equal(parseDesktopNotificationEnabled('0'), false);
  assert.equal(parseDesktopNotificationEnabled('false'), false);
  assert.equal(readStoredDesktopNotificationEnabled(mockStorage), true);
  writeStoredDesktopNotificationEnabled(false, mockStorage);
  assert.equal(map.get(DESKTOP_NOTIFICATION_STORAGE_KEY), '0');
  assert.equal(readStoredDesktopNotificationEnabled(mockStorage), false);
  assert.equal(readStoredDesktopNotificationEnabled(brokenStorage), true);
  assert.doesNotThrow(() => writeStoredDesktopNotificationEnabled(false, brokenStorage));
});

test('P1-2: sessionActivity state machine tracks concurrent running sessions, background unread badges, reconnect reconciliation, and storage persistence', () => {
  // 1. Background completed & failed turns light up unread; cancelled & active session do not
  let state = createInitialSessionActivity(null);
  let res = applySessionRunState(state, { sessionId: 's-bg-ok', isRunning: true, bootId: 'b1' }, 's-active');
  state = res.next;
  assert.equal(state.runningIds['s-bg-ok'], true);
  assert.equal(res.newlyUnreadStatus, null);

  res = applySessionRunState(
    state,
    { sessionId: 's-bg-ok', isRunning: false, turnStatus: 'completed', bootId: 'b1' },
    's-active'
  );
  state = res.next;
  assert.equal(state.runningIds['s-bg-ok'], undefined);
  assert.equal(state.unreadBySession['s-bg-ok'], 'completed');
  assert.equal(res.newlyUnreadStatus, 'completed');

  res = applySessionRunState(
    state,
    { sessionId: 's-bg-err', isRunning: false, turnStatus: 'failed', bootId: 'b1' },
    's-active'
  );
  state = res.next;
  assert.equal(state.unreadBySession['s-bg-err'], 'failed');
  assert.equal(res.newlyUnreadStatus, 'failed');

  res = applySessionRunState(
    state,
    { sessionId: 's-bg-cancel', isRunning: false, turnStatus: 'cancelled', bootId: 'b1' },
    's-active'
  );
  state = res.next;
  assert.equal(state.unreadBySession['s-bg-cancel'], undefined);
  assert.equal(res.newlyUnreadStatus, null);

  res = applySessionRunState(
    state,
    { sessionId: 's-active', isRunning: false, turnStatus: 'completed', bootId: 'b1' },
    's-active'
  );
  state = res.next;
  assert.equal(state.unreadBySession['s-active'], undefined);
  assert.equal(res.newlyUnreadStatus, null);

  // 2. Starting a new run on a previously unread session clears stale unread
  res = applySessionRunState(state, { sessionId: 's-bg-ok', isRunning: true, bootId: 'b1' }, 's-active');
  state = res.next;
  assert.equal(state.runningIds['s-bg-ok'], true);
  assert.equal(state.unreadBySession['s-bg-ok'], undefined);

  // 3. Clearing unread on switching into session returns same ref when already clean
  const clearedErr = clearSessionUnread(state, 's-bg-err');
  assert.equal(clearedErr.unreadBySession['s-bg-err'], undefined);
  assert.equal(clearSessionUnread(clearedErr, 's-bg-err'), clearedErr);
  state = clearedErr;

  // 4. Reconnect reconciliation (same bootId): sessions running before disconnect that finished in recentFinishes light up unread
  state = markSessionLocallyRunning(state, 's-recon-fail');
  state = markSessionLocallyRunning(state, 's-recon-cancel');
  state = applySessionRunSync(
    state,
    {
      runningSessionIds: ['s-other-device'],
      recentFinishes: [
        { sessionId: 's-bg-ok', turnStatus: 'completed', finishedAt: '2026-12-07T10:00:00Z' },
        { sessionId: 's-recon-fail', turnStatus: 'failed', finishedAt: '2026-12-07T10:00:01Z' },
        { sessionId: 's-recon-cancel', turnStatus: 'cancelled', finishedAt: '2026-12-07T10:00:02Z' },
        { sessionId: 's-historical', turnStatus: 'completed', finishedAt: '2026-12-07T09:00:00Z' },
      ],
      bootId: 'b1',
    },
    's-active'
  );
  assert.deepEqual(state.runningIds, { 's-other-device': true });
  assert.equal(state.unreadBySession['s-bg-ok'], 'completed');
  assert.equal(state.unreadBySession['s-recon-fail'], 'failed');
  assert.equal(state.unreadBySession['s-recon-cancel'], undefined);
  assert.equal(state.unreadBySession['s-historical'], undefined, 'Unobserved historical finishes must not become unread');

  // 5. Cross-bootId server restart sync does NOT fabricate unread for stale runningIds
  state = applySessionRunSync(
    state,
    {
      runningSessionIds: [],
      recentFinishes: [{ sessionId: 's-other-device', turnStatus: 'completed', finishedAt: '2026-12-07T10:05:00Z' }],
      bootId: 'b2',
    },
    's-active'
  );
  assert.equal(state.bootId, 'b2');
  assert.equal(state.unreadBySession['s-other-device'], undefined);

  // 6. List refresh preserves unread & cross-workspace runningIds on single-workspace refresh, prunes orphans on all-workspaces refresh
  state = markSessionLocallyRunning(state, 's-other-ws');
  const singleWsRefreshed = applySessionListRefresh(
    state,
    [
      {
        sessionId: 's-bg-ok',
        cwd: '/ws1',
        normalizedCwd: '/ws1',
        workspaceName: 'ws1',
        title: 'OK',
        updatedAt: '',
        isTrustedWorkspace: true,
        isRunning: false,
      },
    ],
    { isAllWorkspaces: false, activeSessionId: 's-active' }
  );
  assert.equal(singleWsRefreshed.unreadBySession['s-bg-ok'], 'completed');
  assert.equal(singleWsRefreshed.runningIds['s-other-ws'], true);

  const allWsRefreshed = applySessionListRefresh(
    singleWsRefreshed,
    [
      {
        sessionId: 's-bg-ok',
        cwd: '/ws1',
        normalizedCwd: '/ws1',
        workspaceName: 'ws1',
        title: 'OK',
        updatedAt: '',
        isTrustedWorkspace: true,
        isRunning: false,
      },
    ],
    { isAllWorkspaces: true, activeSessionId: 's-active' }
  );
  assert.equal(allWsRefreshed.unreadBySession['s-bg-ok'], 'completed');
  assert.equal(allWsRefreshed.unreadBySession['s-recon-fail'], undefined);
  assert.equal(allWsRefreshed.runningIds['s-other-ws'], undefined);

  // 7. Storage persistence, max cap pruning, empty cleanup, and corrupt/throwing fallback
  const kv = new Map<string, string>();
  const mockStorage = {
    getItem: (k: string) => kv.get(k) ?? null,
    setItem: (k: string, v: string) => {
      kv.set(k, v);
    },
    removeItem: (k: string) => {
      kv.delete(k);
    },
  };
  const oversized: Record<string, 'completed' | 'failed'> = {};
  for (let i = 0; i < MAX_STORED_UNREAD_SESSIONS + 10; i++) {
    oversized[`s-${i}`] = i % 2 === 0 ? 'completed' : 'failed';
  }
  writeStoredUnreadSessions(oversized, mockStorage);
  const restored = readStoredUnreadSessions(mockStorage);
  assert.equal(Object.keys(restored).length, MAX_STORED_UNREAD_SESSIONS);
  assert.equal(restored['s-0'], undefined);
  assert.equal(restored[`s-${MAX_STORED_UNREAD_SESSIONS + 9}`], 'failed');

  writeStoredUnreadSessions({}, mockStorage);
  assert.equal(kv.has(UNREAD_SESSIONS_STORAGE_KEY), false);

  kv.set(UNREAD_SESSIONS_STORAGE_KEY, '{bad-json');
  assert.deepEqual(readStoredUnreadSessions(mockStorage), {});

  // 8. Cross-tab sync: visible active tab suppresses/clears unread written by sibling tab, and sibling tab clears on storage sync
  writeStoredUnreadSessions({ 's-a': 'completed', 's-other': 'failed' }, mockStorage);
  const tabAState = createInitialSessionActivity(null);
  const tabASynced = syncUnreadFromStorage(
    tabAState,
    readStoredUnreadSessions(mockStorage),
    { activeSessionId: 's-a', isDocumentVisible: true }
  );
  assert.equal(tabASynced.shouldClearActiveInStorage, true);
  assert.equal(tabASynced.next.unreadBySession['s-a'], undefined);
  assert.equal(tabASynced.next.unreadBySession['s-other'], 'failed');

  assert.equal(removeStoredSessionUnread('s-a', mockStorage), true);
  assert.equal(removeStoredSessionUnread('s-a', mockStorage), false);
  const tabBState = {
    runningIds: {},
    unreadBySession: { 's-a': 'completed' as const, 's-other': 'failed' as const },
    bootId: 'b1',
  };
  const tabBSynced = syncUnreadFromStorage(
    tabBState,
    readStoredUnreadSessions(mockStorage),
    { activeSessionId: 's-b', isDocumentVisible: true }
  );
  assert.equal(tabBSynced.next.unreadBySession['s-a'], undefined);
  assert.equal(tabBSynced.next.unreadBySession['s-other'], 'failed');

  // 9. Cross-device server `session_read` & `recentReads` sync clears unread only when readAt >= finishedAt
  let mobileState = createInitialSessionActivity(null);
  mobileState = applySessionRunState(
    mobileState,
    {
      sessionId: 's-x',
      isRunning: false,
      turnStatus: 'completed',
      updatedAt: '2026-12-07T15:00:00.000Z',
      bootId: 'b1',
    },
    's-mobile-other'
  ).next;
  assert.equal(mobileState.unreadBySession['s-x'], 'completed');
  // Stale read timestamp earlier than completion does NOT clear newer unread
  mobileState = applySessionRead(mobileState, { sessionId: 's-x', readAt: '2026-12-07T14:59:59.000Z' });
  assert.equal(mobileState.unreadBySession['s-x'], 'completed');
  // Newer read timestamp clears unread immediately
  mobileState = applySessionRead(mobileState, { sessionId: 's-x', readAt: '2026-12-07T15:00:05.000Z' });
  assert.equal(mobileState.unreadBySession['s-x'], undefined);

  // Offline mobile reconnect receives `recentReads` and clears sessions read on desktop while mobile slept
  mobileState = applySessionRunState(
    mobileState,
    {
      sessionId: 's-y',
      isRunning: false,
      turnStatus: 'completed',
      updatedAt: '2026-12-07T15:10:00.000Z',
      bootId: 'b1',
    },
    's-mobile-other'
  ).next;
  mobileState = applySessionRunSync(
    mobileState,
    {
      runningSessionIds: [],
      recentFinishes: [],
      recentReads: [{ sessionId: 's-y', readAt: '2026-12-07T15:10:12.000Z' }],
      bootId: 'b1',
    },
    's-mobile-other'
  );
  assert.equal(mobileState.unreadBySession['s-y'], undefined);
});

test('P1-3: extractTurnChangedFiles aggregates completed file mutations across tools, patches, dedup, and collapsed history', () => {
  const cwd = 'D:\\Projects\\Demo\\agy-webui';
  const toolBlock = (id: string, tool: Partial<ToolCallItem> & { name: string }): ChatBlock => ({
    id,
    kind: 'tool',
    tool: {
      toolCallId: id,
      title: tool.title ?? tool.name,
      status: 'completed',
      ...tool,
    },
  });

  // 1. Excludes read-only, shell, failed, cancelled, and in-progress tools
  assert.equal(
    isCompletedMutatingTool({ toolCallId: 'r1', name: 'read_file', title: 'Read', kind: 'read', status: 'completed' }),
    false
  );
  assert.equal(
    isCompletedMutatingTool({ toolCallId: 's1', name: 'run_command', title: 'git status', kind: 'execute', status: 'completed' }),
    false
  );
  assert.equal(
    isCompletedMutatingTool({ toolCallId: 'f1', name: 'edit_file', title: 'a.ts', kind: 'edit', status: 'failed' }),
    false
  );
  assert.equal(
    isCompletedMutatingTool({ toolCallId: 'c1', name: 'edit_file', title: 'a.ts', kind: 'edit', status: 'cancelled' }),
    false
  );
  assert.equal(
    isCompletedMutatingTool({ toolCallId: 'p1', name: 'write_file', title: 'a.ts', kind: 'write', status: 'in_progress' }),
    false
  );

  // 2. Live multi-tool turn: write_file, edit_file (with default_api: prefix), Windows case/slash/ACP `/D:/` dedup,
  //    editCount accumulation, net changeKind transitions, move_file, delete_file, and external path flagging
  const liveBlocks: ChatBlock[] = [
    toolBlock('t-read', { name: 'read_file', kind: 'read', rawInput: { Path: 'D:\\Projects\\Demo\\agy-webui\\README.md' } }),
    toolBlock('t-exec', { name: 'run_command', kind: 'execute', rawInput: { CommandLine: 'echo hi > ignored.txt' } }),
    toolBlock('t-fail', { name: 'edit_file', kind: 'edit', status: 'failed', rawInput: { Path: 'client/App.tsx' } }),
    toolBlock('t-prog', { name: 'write_file', kind: 'write', status: 'in_progress', rawInput: { Path: 'client/wip.ts' } }),
    // Create new file then edit it twice via different path representations -> created, editCount=3, startLine=42
    toolBlock('t-create', {
      name: 'default_api:write_file',
      kind: 'write',
      rawInput: { Path: 'D:\\Projects\\Demo\\agy-webui\\client\\lib\\turnChanges.ts', Content: 'export {}' },
    }),
    toolBlock('t-edit-1', {
      name: 'default_api:edit_file',
      kind: 'edit',
      rawInput: { Path: '/D:/Projects/Demo/agy-webui/client/lib/turnChanges.ts' },
      locations: [{ path: 'D:\\Projects\\Demo\\agy-webui\\client\\lib\\turnChanges.ts', line: 42 }],
    }),
    toolBlock('t-edit-2', {
      name: 'replace_file_content',
      kind: 'edit',
      content: [{ type: 'diff', path: 'client/lib/TURNCHANGES.ts', oldText: 'a', newText: 'b' }],
    }),
    // Existing file modified then deleted -> net deleted, editCount=2
    toolBlock('t-mod-del-1', {
      name: 'edit_file',
      kind: 'edit',
      rawInput: { Path: './client/legacy.ts' },
    }),
    toolBlock('t-mod-del-2', {
      name: 'delete_file',
      kind: 'delete',
      rawInput: { Path: 'D:\\Projects\\Demo\\agy-webui\\client\\legacy.ts' },
    }),
    // Deleted then recreated -> net modified, editCount=2
    toolBlock('t-del-recreate-1', {
      name: 'remove_file',
      kind: 'delete',
      rawInput: { Path: 'client/reborn.ts' },
    }),
    toolBlock('t-del-recreate-2', {
      name: 'create_file',
      kind: 'write',
      rawInput: { Path: 'client/reborn.ts' },
    }),
    // write_file with Overwrite: true -> modified (not created)
    toolBlock('t-overwrite', {
      name: 'write_file',
      kind: 'write',
      rawInput: { Path: 'client/App.tsx', Overwrite: true },
    }),
    // move_file -> source deleted, dest created
    toolBlock('t-move', {
      name: 'move_file',
      kind: 'move',
      rawInput: { SourcePath: 'client/oldName.ts', DestinationPath: 'client/newName.ts' },
    }),
    // File outside workspace -> inWorkspace=false
    toolBlock('t-ext', {
      name: 'edit_file',
      kind: 'edit',
      rawInput: { Path: 'D:\\OtherRepo\\secret.ts' },
    }),
  ];

  const liveResult = extractTurnChangedFiles(liveBlocks, cwd);
  assert.deepEqual(
    liveResult.map((f) => ({
      displayPath: f.displayPath,
      inWorkspace: f.inWorkspace,
      changeKind: f.changeKind,
      editCount: f.editCount,
      startLine: f.startLine,
    })),
    [
      { displayPath: 'client/lib/turnChanges.ts', inWorkspace: true, changeKind: 'created', editCount: 3, startLine: 42 },
      { displayPath: 'client/legacy.ts', inWorkspace: true, changeKind: 'deleted', editCount: 2, startLine: undefined },
      { displayPath: 'client/reborn.ts', inWorkspace: true, changeKind: 'modified', editCount: 2, startLine: undefined },
      { displayPath: 'client/App.tsx', inWorkspace: true, changeKind: 'modified', editCount: 1, startLine: undefined },
      { displayPath: 'client/oldName.ts', inWorkspace: true, changeKind: 'deleted', editCount: 1, startLine: undefined },
      { displayPath: 'client/newName.ts', inWorkspace: true, changeKind: 'created', editCount: 1, startLine: undefined },
      { displayPath: 'D:/OtherRepo/secret.ts', inWorkspace: false, changeKind: 'modified', editCount: 1, startLine: undefined },
    ]
  );

  // 3. apply_patch multi-file headers + unified diff fallback
  const patchBlocks: ChatBlock[] = [
    toolBlock('t-patch-1', {
      name: 'apply_patch',
      kind: 'edit',
      rawInput: {
        patch: [
          '*** Begin Patch',
          '*** Add File: client/new.ts',
          '+export const n = 1;',
          '*** Update File: client/App.tsx',
          '@@',
          '-old',
          '+new',
          '*** Update File: client/movedFrom.ts',
          '*** Move to: client/movedTo.ts',
          '*** Delete File: client/obsolete.ts',
          '*** End Patch',
        ].join('\n'),
      },
    }),
    toolBlock('t-patch-2', {
      name: 'patch_file',
      kind: 'edit',
      rawInput: [
        '--- /dev/null',
        '+++ b/docs/new-guide.md',
        '@@ -0,0 +1 @@',
        '+hello',
        '--- a/docs/old.md',
        '+++ /dev/null',
        '--- a/docs/keep.md',
        '+++ b/docs/keep.md',
      ].join('\n'),
    }),
  ];
  const patchResult = extractTurnChangedFiles(patchBlocks, cwd);
  assert.deepEqual(
    patchResult.map((f) => [f.displayPath, f.changeKind]),
    [
      ['client/new.ts', 'created'],
      ['client/App.tsx', 'modified'],
      ['client/movedFrom.ts', 'deleted'],
      ['client/movedTo.ts', 'modified'],
      ['client/obsolete.ts', 'deleted'],
      ['docs/new-guide.md', 'created'],
      ['docs/old.md', 'deleted'],
      ['docs/keep.md', 'modified'],
    ]
  );

  // 4. Historical collapsed state (detailOmitted: true): preserved locations + title fallback + prose rejection
  const historyBlocks: ChatBlock[] = [
    toolBlock('h-loc', {
      name: 'apply_patch',
      kind: 'edit',
      title: 'Apply multi-file patch',
      detailOmitted: true,
      locations: [
        { path: 'D:\\Projects\\Demo\\agy-webui\\server\\app.ts', line: 12 },
        { path: 'D:\\Projects\\Demo\\agy-webui\\shared\\protocol.ts' },
      ],
    }),
    toolBlock('h-title-abs', {
      name: 'edit_file',
      kind: 'edit',
      title: 'File D:\\Projects\\Demo\\agy-webui\\client\\components\\GitDrawer.tsx',
      detailOmitted: true,
    }),
    toolBlock('h-title-rel', {
      name: 'delete_file',
      kind: 'delete',
      title: 'Delete README.old.md',
      detailOmitted: true,
    }),
    // Non-path prose titles must be rejected cleanly
    toolBlock('h-prose-1', {
      name: 'edit_file',
      kind: 'edit',
      title: 'Edited 3 files in repository',
      detailOmitted: true,
    }),
    toolBlock('h-prose-2', {
      name: 'edit_file',
      kind: 'edit',
      title: 'Apply',
      detailOmitted: true,
    }),
  ];

  const historyResult = extractTurnChangedFiles(historyBlocks, cwd);
  assert.deepEqual(
    historyResult.map((f) => ({
      displayPath: f.displayPath,
      changeKind: f.changeKind,
      startLine: f.startLine,
    })),
    [
      { displayPath: 'server/app.ts', changeKind: 'modified', startLine: 12 },
      { displayPath: 'shared/protocol.ts', changeKind: 'modified', startLine: undefined },
      { displayPath: 'client/components/GitDrawer.tsx', changeKind: 'modified', startLine: undefined },
      { displayPath: 'README.old.md', changeKind: 'deleted', startLine: undefined },
    ]
  );

  // Split assistant segments bridged by mid-turn compaction dividers consolidate once onto the turn's final assistant
  const preBlocks = [
    toolBlock('sp-1', { name: 'write_file', kind: 'write', rawInput: { Path: `${cwd}\\src\\a.ts` } }),
    toolBlock('sp-2', { name: 'edit_file', kind: 'edit', rawInput: { Path: `${cwd}\\src\\shared.ts` } }),
  ];
  const midBlocks = [
    toolBlock('sp-3', { name: 'edit_file', kind: 'edit', rawInput: { Path: `${cwd}\\src\\shared.ts` } }),
  ];
  const postBlocks = [
    toolBlock('sp-4', { name: 'delete_file', kind: 'delete', rawInput: { Path: `${cwd}\\src\\b.ts` } }),
    { id: 'txt-final', kind: 'text' as const, text: 'Done' },
  ];
  const turnMessages: ChatMessage[] = [
    // Turn 1: 2-segment split where edits only happened BEFORE compaction
    { id: 'u1', role: 'user', blocks: [{ id: 'u1b', kind: 'text', text: 'turn 1' }] },
    { id: 'a1_pre', role: 'assistant', blocks: preBlocks },
    { id: 'sys1', role: 'system', blocks: [{ id: 'c1', kind: 'compaction', compaction: { trigger: 'auto' } }] },
    { id: 'a1_final', role: 'assistant', blocks: [{ id: 't1', kind: 'text', text: 'summary only' }] },
    // Turn 2: 3-segment split with overlapping edits before/mid/after compaction
    { id: 'u2', role: 'user', blocks: [{ id: 'u2b', kind: 'text', text: 'turn 2' }] },
    { id: 'a2_pre', role: 'assistant', blocks: preBlocks },
    { id: 'sys2a', role: 'system', blocks: [{ id: 'c2a', kind: 'compaction', compaction: { trigger: 'auto' } }] },
    { id: 'a2_mid', role: 'assistant', blocks: midBlocks },
    { id: 'sys2b', role: 'system', blocks: [{ id: 'c2b', kind: 'compaction', compaction: { trigger: 'auto' } }] },
    { id: 'a2_final', role: 'assistant', blocks: postBlocks },
  ];

  // 2-segment split reuses exact preBlocks reference to preserve React.memo stability
  const buckets = resolveAssistantTurnChangeBuckets(turnMessages);
  assert.equal(buckets.get('a1_pre')?.suppress, true);
  assert.equal(buckets.get('a1_final')?.suppress, false);
  assert.equal(buckets.get('a1_final')?.priorBlocks, preBlocks);
  assert.equal(buckets.get('a2_pre')?.suppress, true);
  assert.equal(buckets.get('a2_mid')?.suppress, true);
  assert.equal(buckets.get('a2_final')?.suppress, false);

  const byMsgId = collectTurnChangedFilesByMessageId(turnMessages, cwd);
  assert.equal(byMsgId.has('a1_pre'), false);
  assert.deepEqual(
    byMsgId.get('a1_final')?.map((f) => ({ displayPath: f.displayPath, changeKind: f.changeKind, editCount: f.editCount })),
    [
      { displayPath: 'src/a.ts', changeKind: 'created', editCount: 1 },
      { displayPath: 'src/shared.ts', changeKind: 'modified', editCount: 1 },
    ]
  );
  assert.equal(byMsgId.has('a2_pre'), false);
  assert.equal(byMsgId.has('a2_mid'), false);
  assert.deepEqual(
    byMsgId.get('a2_final')?.map((f) => ({ displayPath: f.displayPath, changeKind: f.changeKind, editCount: f.editCount })),
    [
      { displayPath: 'src/a.ts', changeKind: 'created', editCount: 1 },
      { displayPath: 'src/shared.ts', changeKind: 'modified', editCount: 2 },
      { displayPath: 'src/b.ts', changeKind: 'deleted', editCount: 1 },
    ]
  );
});

test('P1-4: Composer Up/Down per-session history extraction, boundary checks, draft restore, and paginated prepend stability', () => {
  // 1. extractSessionUserHistory: keeps user text only, skips attachment/blank messages, collapses adjacent duplicates
  const messages: ChatMessage[] = [
    { id: 'u1', role: 'user', blocks: [{ id: 'b1', kind: 'text', text: 'first prompt' }] },
    { id: 'a1', role: 'assistant', blocks: [{ id: 'b2', kind: 'text', text: 'assistant reply' }] },
    {
      id: 'u2-img-only',
      role: 'user',
      blocks: [{ id: 'b3', kind: 'image', mimeType: 'image/png', name: 'shot.png' }],
    },
    { id: 'u3-blank', role: 'user', blocks: [{ id: 'b4', kind: 'text', text: '   \n  ' }] },
    { id: 'u4-dup', role: 'user', blocks: [{ id: 'b5', kind: 'text', text: 'first prompt' }] },
    {
      id: 'u5-multi',
      role: 'user',
      blocks: [
        { id: 'b6', kind: 'text', text: 'line one' },
        { id: 'b7', kind: 'text', text: 'line two' },
      ],
    },
    { id: 'u6-repeat-non-adj', role: 'user', blocks: [{ id: 'b8', kind: 'text', text: 'first prompt' }] },
  ];
  assert.deepEqual(extractSessionUserHistory(messages), ['first prompt', 'line one\nline two', 'first prompt']);
  assert.deepEqual(extractSessionUserHistory(undefined), []);

  // 2. First-line / last-line boundary and selection guards
  assert.equal(isCaretOnFirstLine('', 0, 0), true);
  assert.equal(isCaretOnLastLine('', 0, 0), true);
  assert.equal(isCaretOnFirstLine('single', 3, 3), true);
  assert.equal(isCaretOnLastLine('single', 3, 3), true);
  assert.equal(isCaretOnFirstLine('single', 0, 3), false);
  assert.equal(isCaretOnLastLine('single', 0, 3), false);

  const multi = 'aaa\nbbb\nccc';
  assert.equal(isCaretOnFirstLine(multi, 0, 0), true);
  assert.equal(isCaretOnFirstLine(multi, 3, 3), true);
  assert.equal(isCaretOnFirstLine(multi, 4, 4), false);
  assert.equal(isCaretOnLastLine(multi, 4, 4), false);
  assert.equal(isCaretOnLastLine(multi, 7, 7), false);
  assert.equal(isCaretOnLastLine(multi, 8, 8), true);
  assert.equal(isCaretOnLastLine(multi, 11, 11), true);
  // Trailing newline creates an empty second line
  assert.equal(isCaretOnFirstLine('abc\n', 4, 4), false);
  assert.equal(isCaretOnLastLine('abc\n', 4, 4), true);

  // 3. State machine: Up/Down cycle, multi-line caret placement, draft restore, and no-op bounds
  const history = ['oldest', 'multi line\nsecond line', 'latest'];
  assert.equal(
    stepComposerHistory({
      direction: 'down',
      state: INITIAL_COMPOSER_HISTORY_STATE,
      history,
      currentText: 'draft',
      selectionStart: 5,
      selectionEnd: 5,
    }),
    null
  );
  assert.equal(
    stepComposerHistory({
      direction: 'up',
      state: INITIAL_COMPOSER_HISTORY_STATE,
      history: [],
      currentText: 'draft',
      selectionStart: 0,
      selectionEnd: 0,
    }),
    null
  );

  // Mid-multiline draft blocks ArrowUp until caret reaches line 1
  assert.equal(
    stepComposerHistory({
      direction: 'up',
      state: INITIAL_COMPOSER_HISTORY_STATE,
      history,
      currentText: 'draft 1\ndraft 2',
      selectionStart: 10,
      selectionEnd: 10,
    }),
    null
  );

  // Non-empty draft: ArrowUp away from offset 0 (including mid line-1 or soft-wrapped lines) must NOT hijack native cursor
  assert.equal(
    stepComposerHistory({
      direction: 'up',
      state: INITIAL_COMPOSER_HISTORY_STATE,
      history,
      currentText: 'my unsent draft',
      selectionStart: 4,
      selectionEnd: 4,
    }),
    null
  );
  assert.equal(
    stepComposerHistory({
      direction: 'up',
      state: INITIAL_COMPOSER_HISTORY_STATE,
      history,
      currentText: 'my unsent draft',
      selectionStart: 'my unsent draft'.length,
      selectionEnd: 'my unsent draft'.length,
    }),
    null
  );

  // Empty draft enters latest single-line entry immediately
  const fromEmpty = stepComposerHistory({
    direction: 'up',
    state: INITIAL_COMPOSER_HISTORY_STATE,
    history,
    currentText: '',
    selectionStart: 0,
    selectionEnd: 0,
  });
  assert.ok(fromEmpty);
  assert.equal(fromEmpty.nextText, 'latest');
  assert.equal(fromEmpty.caretPos, 'latest'.length);
  assert.deepEqual(fromEmpty.state, { offsetFromEnd: 0, draftSnapshot: '' });

  // Non-empty draft enters history ONLY when caret is at offset 0 (and saves draftSnapshot)
  const step1 = stepComposerHistory({
    direction: 'up',
    state: INITIAL_COMPOSER_HISTORY_STATE,
    history,
    currentText: 'my unsent draft',
    selectionStart: 0,
    selectionEnd: 0,
  });
  assert.ok(step1);
  assert.equal(step1.nextText, 'latest');
  assert.equal(step1.caretPos, 'latest'.length);
  assert.deepEqual(step1.state, { offsetFromEnd: 0, draftSnapshot: 'my unsent draft' });

  // ArrowUp again recalls multi-line entry with caret placed at 0 (line 1) so consecutive ArrowUp won't trap
  const step2 = stepComposerHistory({
    direction: 'up',
    state: step1.state,
    history,
    currentText: step1.nextText,
    selectionStart: step1.caretPos,
    selectionEnd: step1.caretPos,
  });
  assert.ok(step2);
  assert.equal(step2.nextText, 'multi line\nsecond line');
  assert.equal(step2.caretPos, 0);
  assert.equal(step2.state.offsetFromEnd, 1);

  // ArrowDown while caret is still on line 1 of recalled multi-line entry returns null (lets browser move to line 2)
  assert.equal(
    stepComposerHistory({
      direction: 'down',
      state: step2.state,
      history,
      currentText: step2.nextText,
      selectionStart: 0,
      selectionEnd: 0,
    }),
    null
  );

  // ArrowUp reaches oldest entry, then another ArrowUp returns null at top boundary
  const step3 = stepComposerHistory({
    direction: 'up',
    state: step2.state,
    history,
    currentText: step2.nextText,
    selectionStart: 0,
    selectionEnd: 0,
  });
  assert.ok(step3);
  assert.equal(step3.nextText, 'oldest');
  assert.equal(step3.state.offsetFromEnd, 2);
  assert.equal(
    stepComposerHistory({
      direction: 'up',
      state: step3.state,
      history,
      currentText: step3.nextText,
      selectionStart: 0,
      selectionEnd: 0,
    }),
    null
  );

  // Paginated prepend of older history preserves offsetFromEnd=2 (still pointing to 'oldest') and unlocks older items
  const expandedHistory = ['even older', 'older still', ...history];
  const stepOlder = stepComposerHistory({
    direction: 'up',
    state: step3.state,
    history: expandedHistory,
    currentText: step3.nextText,
    selectionStart: 0,
    selectionEnd: 0,
  });
  assert.ok(stepOlder);
  assert.equal(stepOlder.nextText, 'older still');
  assert.equal(stepOlder.state.offsetFromEnd, 3);

  // ArrowDown from oldest back through multi-line places caret at end (last line) so consecutive ArrowDown flows smoothly
  const backToMulti = stepComposerHistory({
    direction: 'down',
    state: step3.state,
    history,
    currentText: step3.nextText,
    selectionStart: step3.nextText.length,
    selectionEnd: step3.nextText.length,
  });
  assert.ok(backToMulti);
  assert.equal(backToMulti.nextText, 'multi line\nsecond line');
  assert.equal(backToMulti.caretPos, backToMulti.nextText.length);

  const backToLatest = stepComposerHistory({
    direction: 'down',
    state: backToMulti.state,
    history,
    currentText: backToMulti.nextText,
    selectionStart: backToMulti.caretPos,
    selectionEnd: backToMulti.caretPos,
  });
  assert.ok(backToLatest);
  assert.equal(backToLatest.nextText, 'latest');
  assert.equal(backToLatest.state.offsetFromEnd, 0);

  // ArrowDown past latest restores original draftSnapshot and exits browsing mode
  const backToDraft = stepComposerHistory({
    direction: 'down',
    state: backToLatest.state,
    history,
    currentText: backToLatest.nextText,
    selectionStart: backToLatest.caretPos,
    selectionEnd: backToLatest.caretPos,
  });
  assert.ok(backToDraft);
  assert.equal(backToDraft.nextText, 'my unsent draft');
  assert.equal(backToDraft.caretPos, 'my unsent draft'.length);
  assert.deepEqual(backToDraft.state, INITIAL_COMPOSER_HISTORY_STATE);

  // Soft-wrapped single-paragraph history entry respects visual line boundaries & places caret at 0 on ArrowUp
  const softWrapHistory = ['older', 'a very long single paragraph without newline that wraps visually'];
  const recallSoft = stepComposerHistory({
    direction: 'up',
    state: INITIAL_COMPOSER_HISTORY_STATE,
    history: softWrapHistory,
    currentText: '',
    selectionStart: 0,
    selectionEnd: 0,
    isTextVisuallyMultiline: (txt) => txt.length > 30,
  });
  assert.ok(recallSoft);
  assert.equal(recallSoft.caretPos, 0);
  // While caret is on visual line 2 (not first/last visual line), neither ArrowUp nor ArrowDown hijacks soft-wrap navigation
  assert.equal(
    stepComposerHistory({
      direction: 'up',
      state: recallSoft.state,
      history: softWrapHistory,
      currentText: recallSoft.nextText,
      selectionStart: 35,
      selectionEnd: 35,
      onFirstVisualLine: false,
      onLastVisualLine: false,
    }),
    null
  );
  assert.equal(
    stepComposerHistory({
      direction: 'down',
      state: recallSoft.state,
      history: softWrapHistory,
      currentText: recallSoft.nextText,
      selectionStart: 35,
      selectionEnd: 35,
      onFirstVisualLine: false,
      onLastVisualLine: false,
    }),
    null
  );
  // Once on visual first line, ArrowUp steps to older entry cleanly
  const stepPastSoft = stepComposerHistory({
    direction: 'up',
    state: recallSoft.state,
    history: softWrapHistory,
    currentText: recallSoft.nextText,
    selectionStart: 0,
    selectionEnd: 0,
    onFirstVisualLine: true,
    onLastVisualLine: false,
  });
  assert.ok(stepPastSoft);
  assert.equal(stepPastSoft.nextText, 'older');

  // 4. Manual edit exits history mode (reset to INITIAL_COMPOSER_HISTORY_STATE):
  //    ArrowDown preserves user edit; ArrowUp ignores caret away from 0 and snapshots edited draft only at offset 0.
  const editedText = 'latest + custom edit';
  assert.equal(
    stepComposerHistory({
      direction: 'down',
      state: INITIAL_COMPOSER_HISTORY_STATE,
      history,
      currentText: editedText,
      selectionStart: editedText.length,
      selectionEnd: editedText.length,
    }),
    null
  );
  assert.equal(
    stepComposerHistory({
      direction: 'up',
      state: INITIAL_COMPOSER_HISTORY_STATE,
      history,
      currentText: editedText,
      selectionStart: editedText.length,
      selectionEnd: editedText.length,
    }),
    null
  );
  const reenter = stepComposerHistory({
    direction: 'up',
    state: INITIAL_COMPOSER_HISTORY_STATE,
    history,
    currentText: editedText,
    selectionStart: 0,
    selectionEnd: 0,
  });
  assert.ok(reenter);
  assert.equal(reenter.nextText, 'latest');
  assert.equal(reenter.state.draftSnapshot, editedText);

  // 5. mergeSessionUserHistory aligns by stable message ID across tail messages, live sends, older pages, and >16KB prompts (R31-05)
  const uMsg = (id: string, text: string): ChatMessage => ({
    id,
    role: 'user',
    blocks: [{ id: `b_${id}`, kind: 'text', text }],
  });
  const snapEntries = [
    { id: 'm1', text: 'p1' },
    { id: 'm2', text: 'p2' },
    { id: 'm3', text: 'p3' },
    { id: 'm4', text: 'p4' },
    { id: 'm5', text: 'p5' },
  ];
  assert.deepEqual(
    mergeSessionUserHistory(snapEntries, [uMsg('m4', 'p4'), uMsg('m5', 'p5')]),
    ['p1', 'p2', 'p3', 'p4', 'p5']
  );
  // Live user sends p6 after snapshot -> appends p6 cleanly
  assert.deepEqual(
    mergeSessionUserHistory(snapEntries, [uMsg('m4', 'p4'), uMsg('m5', 'p5'), uMsg('m6', 'p6')]),
    ['p1', 'p2', 'p3', 'p4', 'p5', 'p6']
  );
  // User loads older pages predating snapshot (p0..p6) -> uses superset loaded history
  assert.deepEqual(
    mergeSessionUserHistory(
      snapEntries,
      ['p0', 'p1', 'p2', 'p3', 'p4', 'p5', 'p6'].map((p, idx) => uMsg(`m${idx}`, p))
    ),
    ['p0', 'p1', 'p2', 'p3', 'p4', 'p5', 'p6']
  );
  // R31-05 exact repro: server snapshot skips >16KB prompt between B and C; loaded window includes it -> no duplicates or reordering
  const longPrompt = 'L'.repeat(17_000);
  const snapSkippingLong = [
    { id: 'id-a', text: 'A' },
    { id: 'id-b', text: 'B' },
    { id: 'id-c', text: 'C' },
    { id: 'id-d', text: 'D' },
  ];
  assert.deepEqual(
    mergeSessionUserHistory(snapSkippingLong, [
      uMsg('id-b', 'B'),
      uMsg('id-long', longPrompt),
      uMsg('id-c', 'C'),
      uMsg('id-d', 'D'),
    ]),
    ['A', 'B', longPrompt, 'C', 'D']
  );
  // Even when loaded window starts right on the skipped >16KB prompt, first matching ID `id-c` preserves `[A, B]` prefix
  assert.deepEqual(
    mergeSessionUserHistory(snapSkippingLong, [
      uMsg('id-long', longPrompt),
      uMsg('id-c', 'C'),
      uMsg('id-d', 'D'),
    ]),
    ['A', 'B', longPrompt, 'C', 'D']
  );
  // Legacy plain string[] fallback and undefined fallback
  assert.deepEqual(mergeSessionUserHistory(['p1', 'p2', 'p3'], [uMsg('m2', 'p2'), uMsg('m3', 'p3')]), [
    'p1',
    'p2',
    'p3',
  ]);
  assert.deepEqual(mergeSessionUserHistory(undefined, [uMsg('m4', 'p4'), uMsg('m5', 'p5')]), ['p4', 'p5']);

  // 6. R31-02: switching sessions withdraws recalled history and restores original draft (while leaving normal drafts intact)
  assert.deepEqual(
    resolveComposerSessionSwitch({ offsetFromEnd: 0, draftSnapshot: 'unsent draft' }, 'recalled from session A'),
    { state: INITIAL_COMPOSER_HISTORY_STATE, nextText: 'unsent draft', restoredDraft: true }
  );
  assert.deepEqual(
    resolveComposerSessionSwitch({ offsetFromEnd: 1, draftSnapshot: '' }, 'recalled from session A'),
    { state: INITIAL_COMPOSER_HISTORY_STATE, nextText: '', restoredDraft: true }
  );
  assert.deepEqual(
    resolveComposerSessionSwitch(INITIAL_COMPOSER_HISTORY_STATE, 'normal user draft'),
    { state: INITIAL_COMPOSER_HISTORY_STATE, nextText: 'normal user draft', restoredDraft: false }
  );
});

test('R31-01 & R31-04: stale session list refresh respects protected WS updates, and GitDrawer path matching respects POSIX case sensitivity', () => {
  // R31-01: background session finished via WS while /api/sessions was in flight; stale HTTP list still has isRunning=true
  let state = createInitialSessionActivity(null);
  state = applySessionRunState(
    state,
    { sessionId: 's-bg', isRunning: true, updatedAt: '2026-12-10T01:00:00.000Z', bootId: 'b1' },
    's-active'
  ).next;
  state = applySessionRunState(
    state,
    { sessionId: 's-bg', isRunning: false, turnStatus: 'completed', updatedAt: '2026-12-10T01:00:05.000Z', bootId: 'b1' },
    's-active'
  ).next;
  assert.equal(state.runningIds['s-bg'], undefined);
  assert.equal(state.unreadBySession['s-bg'], 'completed');

  const staleSummary = {
    sessionId: 's-bg',
    cwd: '/ws',
    normalizedCwd: '/ws',
    workspaceName: 'ws',
    title: 'BG',
    updatedAt: '',
    isTrustedWorkspace: true,
    isRunning: true,
  };
  const mergedProtected = applySessionListRefresh(state, [staleSummary], {
    isAllWorkspaces: true,
    activeSessionId: 's-active',
    protectedSessionIds: new Set(['s-bg']),
  });
  assert.equal(mergedProtected.runningIds['s-bg'], undefined, 'protected finished session must not revert to running');
  assert.equal(mergedProtected.unreadBySession['s-bg'], 'completed', 'protected unread badge must survive stale list');

  // skipRunStateMerge (after mid-flight session_run_sync) leaves newer WS running/unread state untouched
  const mergedSkipped = applySessionListRefresh(state, [staleSummary], {
    isAllWorkspaces: true,
    activeSessionId: 's-active',
    skipRunStateMerge: true,
  });
  assert.equal(mergedSkipped.runningIds['s-bg'], undefined);
  assert.equal(mergedSkipped.unreadBySession['s-bg'], 'completed');

  // R31-04: POSIX workspace keeps exact case so clean `Foo.ts` never opens dirty `foo.ts`
  assert.equal(isCaseInsensitiveWorkspace('/home/dev/repo'), false);
  assert.equal(isCaseInsensitiveWorkspace('D:\\Projects\\repo'), true);
  assert.equal(isCaseInsensitiveWorkspace('/D:/Projects/repo'), true);

  const dirtyFiles = [{ status: 'M', path: 'foo.ts' }];
  assert.equal(resolveMatchingGitFilePath('Foo.ts', dirtyFiles, '/home/dev/repo'), 'Foo.ts');
  assert.equal(resolveMatchingGitFilePath('foo.ts', dirtyFiles, '/home/dev/repo'), 'foo.ts');
  assert.equal(resolveMatchingGitFilePath('Foo.ts', dirtyFiles, 'D:\\Projects\\repo'), 'foo.ts');
});

test('P2-1: syntax highlighting language mapping, multi-line token parser, degradation limits, and Mermaid SVG sanitizer', () => {
  // 1. Language alias normalization and file path inference
  assert.equal(normalizeHighlightLanguage('tsx'), 'typescript');
  assert.equal(normalizeHighlightLanguage('language-ps1'), 'powershell');
  assert.equal(normalizeHighlightLanguage('yml'), 'yaml');
  assert.equal(normalizeHighlightLanguage('unknown_lang_xyz'), null);
  assert.equal(isMermaidLanguage('mermaid'), true);
  assert.equal(isMermaidLanguage('language-MERMAID'), true);
  assert.equal(isMermaidLanguage('typescript'), false);

  assert.equal(inferHighlightLanguageFromPath('D:\\repo\\client\\App.tsx'), 'typescript');
  assert.equal(inferHighlightLanguageFromPath('/home/dev/Dockerfile.prod'), 'dockerfile');
  assert.equal(inferHighlightLanguageFromPath('Makefile'), 'makefile');
  assert.equal(inferHighlightLanguageFromPath('.gitignore'), 'ini');
  assert.equal(inferHighlightLanguageFromPath('scripts/deploy.ps1'), 'powershell');
  assert.equal(inferHighlightLanguageFromPath('README'), null);

  // 2. Performance degradation thresholds
  assert.equal(shouldHighlightCode('const x = 1;', 'codeblock'), true);
  assert.equal(shouldHighlightCode('a'.repeat(CODE_BLOCK_MAX_CHARS + 1), 'codeblock'), false);
  assert.equal(shouldHighlightCode('a\n'.repeat(FILE_VIEWER_MAX_LINES + 2), 'fileviewer'), false);
  assert.equal(shouldRenderMermaid('graph TD\nA-->B'), true);
  assert.equal(shouldRenderMermaid('a'.repeat(MERMAID_MAX_CHARS + 1)), false);

  // 3. Safe hljs HTML -> per-line React tokens (carries open span across newlines, decodes entities, refuses unknown tags)
  const parsed = parseHljsHtmlToLines(
    '<span class="hljs-comment">/* line 1\nline 2 &amp; &lt;tag&gt; */</span>\n<span class="hljs-keyword evil-class">const</span> x = <img onerror=alert(1)>'
  );
  assert.equal(parsed.length, 3);
  assert.deepEqual(parsed[0], [{ text: '/* line 1', className: 'agy-hl-comment' }]);
  assert.deepEqual(parsed[1], [{ text: 'line 2 & <tag> */', className: 'agy-hl-comment' }]);
  // Only valid `hljs-*` class survives (`evil-class` stripped), and unexpected `<img ...>` stays literal text
  assert.deepEqual(parsed[2], [
    { text: 'const', className: 'agy-hl-keyword' },
    { text: ' x = <img onerror=alert(1)>' },
  ]);

  // Real highlight.js integration across multi-line TypeScript comments and HTML characters
  const tsLines = highlightCodeToLines('/* a\nb */\nconst html = "<script>1</script>";', 'tsx');
  assert.ok(tsLines);
  assert.equal(tsLines.length, 3);
  assert.equal(tsLines[0][0].className, 'agy-hl-comment');
  assert.equal(tsLines[1][0].className, 'agy-hl-comment');
  assert.equal(
    tsLines[2].map((t) => t.text).join(''),
    'const html = "<script>1</script>";'
  );

  // 4. Mermaid SVG sanitizer defense-in-depth
  assert.equal(sanitizeMermaidSvg('<div>not svg</div>'), null);
  const hostileSvg = [
    '<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)">',
    '<style>@import url("https://evil.example/x.css"); .node { fill: red; }</style>',
    '<script>alert(1)</script>',
    '<a xlink:href="javascript:alert(2)" onclick="alert(3)"><text>Node</text></a>',
    '<iframe src="https://evil.example"></iframe>',
    '</svg>',
  ].join('');
  const cleanSvg = sanitizeMermaidSvg(hostileSvg);
  assert.ok(cleanSvg);
  assert.equal(/<script/i.test(cleanSvg), false);
  assert.equal(/<iframe/i.test(cleanSvg), false);
  assert.equal(/onload|onclick/i.test(cleanSvg), false);
  assert.equal(/javascript:/i.test(cleanSvg), false);
  assert.equal(/@import/i.test(cleanSvg), false);
  assert.ok(cleanSvg.includes('<text>Node</text>'));
});

test('P2-3: InfoModal structured parsers handle data, text/TSV fallbacks, empty states, malformed fallbacks, and search filtering', () => {
  // 1. Permissions: structured data, TSV fallback, empty, and malformed
  const permData = parsePermissionsResult({
    command: 'permissions',
    status: 'SUCCESS',
    response: '',
    data: {
      settingsPath: 'C:\\Users\\demo\\.gemini\\antigravity-cli\\settings.json',
      approvalMode: 'auto-edit',
      permissions: [{ scope: 'global', allow: ['read_file(*)'], deny: ['read_file(*.env*)'], ask: ['command(git push*)'] }],
    },
  });
  assert.equal(permData.ok, true);
  assert.equal(permData.approvalMode, 'auto-edit');
  assert.equal(permData.deny.length, 1);
  assert.equal(permData.ask.length, 1);
  assert.equal(permData.allow.length, 1);
  assert.equal(permData.totalCount, 3);

  const permTsv = parsePermissionsResult({
    command: 'permissions',
    status: 'SUCCESS',
    response: 'global\tallow\twrite_file(*)\nglobal\tdeny\tread_file(*.pem)\n',
  });
  assert.equal(permTsv.ok, true);
  assert.equal(permTsv.allow[0].rule, 'write_file(*)');
  assert.equal(permTsv.deny[0].rule, 'read_file(*.pem)');

  assert.equal(parsePermissionsResult({ command: 'permissions', status: 'SUCCESS', response: '' }).totalCount, 0);
  assert.equal(
    parsePermissionsResult({ command: 'permissions', status: 'SUCCESS', response: 'unstructured error text' }).ok,
    false
  );

  // 2. Skills: structured data (builtin / plugin / manual-only), TSV fallback, empty, and malformed
  const skillsData = parseSkillsResult({
    command: 'skills',
    status: 'SUCCESS',
    response: '',
    data: {
      skills: [
        {
          name: 'polyglot-dev-kit:polyglot-verify',
          description: 'Minimal targeted tests',
          path: 'C:\\Users\\demo\\.gemini\\config\\plugins\\polyglot-dev-kit\\skills\\polyglot-verify\\SKILL.md',
          plugin: 'polyglot-dev-kit',
          builtin: false,
          model_invocable: true,
        },
        {
          name: 'swarm',
          description: 'Run a swarm',
          builtin: true,
          model_invocable: false,
        },
      ],
    },
  });
  assert.equal(skillsData.ok, true);
  assert.equal(skillsData.items.length, 2);
  assert.equal(skillsData.items[0].sourceKind, 'plugin');
  assert.equal(skillsData.items[0].sourceLabel, '插件: polyglot-dev-kit');
  assert.equal(skillsData.items[1].sourceKind, 'builtin');
  assert.equal(skillsData.items[1].modelInvocable, false);

  const skillsTsv = parseSkillsResult({
    command: 'skills',
    status: 'SUCCESS',
    response: 'polyglot-dev-kit:polyglot-verify\tVerify code\n',
  });
  assert.equal(skillsTsv.ok, true);
  assert.equal(skillsTsv.items[0].plugin, 'polyglot-dev-kit');

  assert.deepEqual(parseSkillsResult({ command: 'skills', status: 'SUCCESS', response: '(无内容)' }), {
    ok: true,
    items: [],
  });
  assert.equal(parseSkillsResult({ command: 'skills', status: 'SUCCESS', response: 'not-tab-separated' }).ok, false);

  // 3. Hooks: structured data, 6-column TSV fallback (grouping multiple rows), empty, and malformed
  const hooksData = parseHooksResult({
    command: 'hooks',
    status: 'SUCCESS',
    response: '',
    data: {
      hooks: [
        {
          name: 'workspace-stack-detector',
          enabled: true,
          source: 'C:\\Users\\demo\\.gemini\\config\\plugins\\polyglot-dev-kit\\hooks.json',
          actions: [{ event: 'SessionStart', type: 'command', command: 'node ./scripts/detect-stack.mjs', timeout_seconds: 5 }],
        },
      ],
    },
  });
  assert.equal(hooksData.ok, true);
  assert.equal(hooksData.items[0].actions[0].timeoutSeconds, 5);

  const hooksTsv = parseHooksResult({
    command: 'hooks',
    status: 'SUCCESS',
    response: [
      'guard\tenabled\tPreToolUse\trun_command\tcommand\tnode check.mjs',
      'guard\tenabled\tPostToolUse\t-\tcommand\tnode audit.mjs',
    ].join('\n'),
  });
  assert.equal(hooksTsv.ok, true);
  assert.equal(hooksTsv.items.length, 1);
  assert.equal(hooksTsv.items[0].actions.length, 2);
  assert.equal(hooksTsv.items[0].actions[0].matcher, 'run_command');
  assert.equal(hooksTsv.items[0].actions[1].matcher, undefined);

  assert.equal(parseHooksResult({ command: 'hooks', status: 'SUCCESS', response: 'bad hook output' }).ok, false);

  // 4. Plugins: structured JSON data, plain-text fallback, empty, and malformed
  const pluginsData = parsePluginsResult({
    command: 'plugin',
    status: 'SUCCESS',
    response: '',
    data: {
      plugins: [
        {
          name: 'polyglot-dev-kit',
          enabled: true,
          version: '1.0.0',
          source: 'antigravity',
          skills: ['polyglot-verify'],
          agents: ['polyglot-code-reviewer'],
          hooks: ['workspace-stack-detector'],
        },
      ],
    },
  });
  assert.equal(pluginsData.ok, true);
  assert.equal(pluginsData.canToggle, true);
  assert.equal(pluginsData.items[0].name, 'polyglot-dev-kit');

  const pluginsText = parsePluginsResult({
    command: 'plugin',
    status: 'SUCCESS',
    response: 'Installed plugins:\n- demo-kit (disabled, 2.1.0)\n    Source:     local\n    Components: 1 skill\n',
  });
  assert.equal(pluginsText.ok, true);
  assert.equal(pluginsText.items[0].enabled, false);
  assert.equal(pluginsText.items[0].version, '2.1.0');
  assert.equal(pluginsText.items[0].source, 'local');

  assert.deepEqual(parsePluginsResult({ command: 'plugin', status: 'SUCCESS', response: 'No plugins installed.' }), {
    ok: true,
    items: [],
    canToggle: true,
  });
  assert.equal(parsePluginsResult({ command: 'plugin', status: 'SUCCESS', response: 'Unexpected error banner' }).ok, false);

  // 5. Agents: structured data, plain-text fallback, empty, and malformed
  const agentsData = parseAgentsResult({
    command: 'agents',
    status: 'SUCCESS',
    response: '',
    data: {
      agents: [
        {
          name: 'polyglot-code-reviewer',
          description: 'Java/Python/Go/TS reviewer',
          source: 'plugin',
          plugin: 'polyglot-dev-kit',
          tools: ['read_file'],
        },
      ],
    },
  });
  assert.equal(agentsData.ok, true);
  assert.equal(agentsData.items[0].plugin, 'polyglot-dev-kit');

  const agentsText = parseAgentsResult({
    command: 'agents',
    status: 'SUCCESS',
    response: 'polyglot-code-reviewer\nsecurity-auditor\n',
  });
  assert.equal(agentsText.ok, true);
  assert.equal(agentsText.items.length, 2);
  assert.equal(parseAgentsResult({ command: 'agents', status: 'SUCCESS', response: 'Error: failed to load agents' }).ok, false);

  // 6. Multi-token search helper
  assert.equal(matchesSearchQuery('java reviewer', ['polyglot-code-reviewer', 'Java/Python/Go/TS']), true);
  assert.equal(matchesSearchQuery('rust reviewer', ['polyglot-code-reviewer', 'Java/Python/Go/TS']), false);
  assert.equal(matchesSearchQuery('  ', ['anything']), true);

  // 7. Changelog parser + inline code splitter
  const changelogParsed = parseChangelogResult({
    command: 'changelog',
    status: 'SUCCESS',
    response: [
      '1.5.28:',
      '· Added `agy login` subcommand',
      '· Improved CPU usage on multi-core hosts',
      '· Fixed `/diff` handling of `--` lines',
      '· Removed `/codesearch` command',
      '',
      '1.5.26:',
      '· Changed default timeout',
      '... [已截断，完整内容超过 60000 字符]',
    ].join('\n'),
  });
  assert.equal(changelogParsed.ok, true);
  assert.equal(changelogParsed.truncated, true);
  assert.equal(changelogParsed.sections.length, 2);
  assert.equal(changelogParsed.sections[0].version, '1.5.28');
  assert.deepEqual(
    changelogParsed.sections[0].entries.map((e) => e.kind),
    ['added', 'improved', 'fixed', 'removed']
  );
  assert.equal(changelogParsed.sections[1].entries[0].kind, 'changed');
  assert.equal(
    parseChangelogResult({ command: 'changelog', status: 'SUCCESS', response: 'Unformatted prose without versions' }).ok,
    false
  );
  assert.deepEqual(splitInlineCodeSegments('Added `agy login` and `/config`'), [
    { code: false, text: 'Added ' },
    { code: true, text: 'agy login' },
    { code: false, text: ' and ' },
    { code: true, text: '/config' },
  ]);

  // 8. Help parser (structured JSON data, TSV fallback with aliases, empty, malformed)
  const helpJson = parseHelpResult({
    command: 'help',
    status: 'SUCCESS',
    response: '',
    data: {
      commands: [
        { name: 'config', aliases: ['settings'], description: 'Open settings panel' },
        { name: '/usage', aliases: ['/quota'], description: 'View model quota usage' },
      ],
    },
  });
  assert.equal(helpJson.ok, true);
  assert.equal(helpJson.commands.length, 2);
  assert.deepEqual(helpJson.commands[0], {
    name: 'config',
    aliases: ['settings'],
    description: 'Open settings panel',
  });
  assert.deepEqual(helpJson.commands[1], {
    name: 'usage',
    aliases: ['quota'],
    description: 'View model quota usage',
  });

  const helpTsv = parseHelpResult({
    command: 'help',
    status: 'SUCCESS',
    response: '/config (settings)\tOpen settings panel\n/agents\tList agents\n',
  });
  assert.equal(helpTsv.ok, true);
  assert.deepEqual(helpTsv.commands[0].aliases, ['settings']);
  assert.deepEqual(helpTsv.commands[1].aliases, []);
  assert.equal(parseHelpResult({ command: 'help', status: 'SUCCESS', response: 'Not a TSV help output' }).ok, false);

  // 9. R32-03: toggle impact matrix isolates unrelated tabs and triggers dependent refreshes
  assert.deepEqual(getInfoToggleImpact('mcp', 'skills'), {
    invalidateTabs: ['mcp'],
    clearCliCacheTabs: [],
    clearLoadingOnActiveTab: false,
    refreshActiveTab: null,
  });
  assert.deepEqual(getInfoToggleImpact('mcp', 'mcp'), {
    invalidateTabs: ['mcp'],
    clearCliCacheTabs: [],
    clearLoadingOnActiveTab: true,
    refreshActiveTab: null,
  });
  assert.deepEqual(getInfoToggleImpact('plugin', 'config'), {
    invalidateTabs: ['plugin', 'agents', 'skills', 'hooks'],
    clearCliCacheTabs: ['agents', 'skills', 'hooks'],
    clearLoadingOnActiveTab: false,
    refreshActiveTab: null,
  });
  assert.deepEqual(getInfoToggleImpact('plugin', 'skills'), {
    invalidateTabs: ['plugin', 'agents', 'skills', 'hooks'],
    clearCliCacheTabs: ['agents', 'skills', 'hooks'],
    clearLoadingOnActiveTab: false,
    refreshActiveTab: 'skills',
  });
  assert.deepEqual(getInfoToggleImpact('plugin', 'plugin'), {
    invalidateTabs: ['plugin', 'agents', 'skills', 'hooks'],
    clearCliCacheTabs: ['agents', 'skills', 'hooks'],
    clearLoadingOnActiveTab: true,
    refreshActiveTab: null,
  });
});

test('P2-4: computeMessageJumpScrollTop positions target comfortably inside viewport and clamps bounds', () => {
  // Standard desktop viewport (800px): 18% margin = 144 -> capped at 120px
  assert.equal(
    computeMessageJumpScrollTop({
      targetOffsetTop: 1500,
      containerClientHeight: 800,
      containerScrollHeight: 4000,
    }),
    1380
  );

  // Mid mobile viewport (500px): 18% margin = 90px
  assert.equal(
    computeMessageJumpScrollTop({
      targetOffsetTop: 600,
      containerClientHeight: 500,
      containerScrollHeight: 2000,
    }),
    510
  );

  // Short viewport (60px): 18% = 11px -> floored at 16px
  assert.equal(
    computeMessageJumpScrollTop({
      targetOffsetTop: 100,
      containerClientHeight: 60,
      containerScrollHeight: 500,
    }),
    84
  );

  // Near top clamps cleanly to 0
  assert.equal(
    computeMessageJumpScrollTop({
      targetOffsetTop: 40,
      containerClientHeight: 600,
      containerScrollHeight: 2000,
    }),
    0
  );

  // Near bottom clamps cleanly to max scrollable offset
  assert.equal(
    computeMessageJumpScrollTop({
      targetOffsetTop: 1950,
      containerClientHeight: 600,
      containerScrollHeight: 2000,
    }),
    1400
  );

  // Content shorter than viewport clamps to 0
  assert.equal(
    computeMessageJumpScrollTop({
      targetOffsetTop: 120,
      containerClientHeight: 800,
      containerScrollHeight: 400,
    }),
    0
  );
});

test('Config panel: parseConfigSettings structures known settings and preserves unknown or non-standard fields', () => {
  const empty = parseConfigSettings({});
  assert.equal(empty.isEmpty, true);
  assert.equal(empty.extraKeyCount, 0);
  assert.equal(parseConfigSettings(null).isEmpty, true);

  const standard = parseConfigSettings({
    approvalMode: 'auto-edit',
    model: 'Gemini 4 Neon (XHigh)',
    notifications: true,
    permissions: {
      allow: ['read_file(*)', 'write_file(*)'],
      deny: ['read_file(*.env*)'],
      ask: ['command(git push*)', 'read_file(../*)', 'write_file(../*)'],
    },
    statusLine: { type: 'command', command: 'pwsh -File statusline.ps1', enabled: true },
    title: { type: 'command', command: 'title.exe --no-prefix', enabled: false },
    trustedWorkspaces: ['D:\\Projects\\Demo\\agy-webui', 'D:\\Projects\\Other'],
  });
  assert.equal(standard.isEmpty, false);
  assert.equal(standard.model, 'Gemini 4 Neon (XHigh)');
  assert.equal(standard.approvalMode, 'auto-edit');
  assert.deepEqual(standard.notifications, { kind: 'boolean', enabled: true });
  assert.deepEqual(standard.permissions, {
    denyCount: 1,
    askCount: 3,
    allowCount: 2,
    totalCount: 6,
  });
  assert.equal(standard.commandHooks.length, 2);
  assert.equal(standard.commandHooks[0].key, 'statusLine');
  assert.equal(standard.commandHooks[0].enabled, true);
  assert.equal(standard.commandHooks[1].key, 'title');
  assert.equal(standard.commandHooks[1].enabled, false);
  assert.deepEqual(standard.trustedWorkspaces, ['D:\\Projects\\Demo\\agy-webui', 'D:\\Projects\\Other']);
  assert.equal(standard.extraKeyCount, 0);

  // Unknown keys and non-standard shapes must never be silently dropped
  const mixed = parseConfigSettings({
    notifications: { sound: true },
    permissions: {
      allow: ['read_file(*)'],
      futurePolicy: 'strict',
    },
    statusLine: { type: 'command', command: 'echo hi', customInterval: 5 },
    trustedWorkspaces: ['D:\\Valid', 123],
    theme: 'solarized',
  });
  assert.equal(mixed.isEmpty, false);
  assert.equal(mixed.notifications, null);
  assert.deepEqual(mixed.permissions, {
    denyCount: 0,
    askCount: 0,
    allowCount: 1,
    totalCount: 1,
  });
  assert.equal(mixed.commandHooks.length, 0);
  assert.equal(mixed.trustedWorkspaces, null);
  assert.deepEqual(mixed.extra, {
    notifications: { sound: true },
    permissions: { futurePolicy: 'strict' },
    statusLine: { type: 'command', command: 'echo hi', customInterval: 5 },
    trustedWorkspaces: ['D:\\Valid', 123],
    theme: 'solarized',
  });
  assert.equal(mixed.extraKeyCount, 5);
});

test('R38-01: detached historical pagination detects in-flight WS tail pushes across newer, around, and return-to-latest merges', () => {
  const mkMsg = (id: string, text: string): ChatMessage => ({
    id,
    role: 'assistant',
    blocks: [{ id: `blk_${id}`, kind: 'text', text }],
    timestamp: '2026-12-11T08:00:00.000Z',
  });
  const baseSnap: ClientSessionSnapshot = {
    sessionId: 'sess-r38-01',
    cwd: 'D:\\Projects\\Demo\\agy-webui',
    title: 'Detached tail test',
    bootId: 'boot-1',
    stateVersion: 1,
    isRunning: false,
    messages: [mkMsg('m58', 'msg 58'), mkMsg('m59', 'msg 59'), mkMsg('m60', 'msg 60')],
    totalMessages: 65,
    hasMoreMessages: true,
    hasNewerMessages: true,
    configOptions: [],
    modes: null,
    availableCommands: [],
    usage: null,
    pendingPermissions: [],
    pendingElicitations: [],
  };

  // 1) WS pushes m66 while detached (duplicate delivery is deduped)
  const reqBaseSeq0 = baseSnap.tailObservationSeq ?? 0;
  const afterWs1 = applySessionDelta(baseSnap, { kind: 'message_append', message: mkMsg('m66', 'msg 66') });
  const afterWs2 = applySessionDelta(afterWs1, { kind: 'message_append', message: mkMsg('m66', 'msg 66') });
  assert.equal(afterWs2.totalMessages, 66);
  assert.equal(afterWs2.messages.length, 3);
  assert.deepEqual(
    afterWs2.detachedTailEntries?.map((e) => e.id),
    ['m66']
  );

  // 2) Stale last-page HTTP response (up to m65, total=65, hasNewerMessages=false) must NOT clear hasNewerMessages
  const staleLastPage: SessionMessagesPage = {
    bootId: 'boot-1',
    messages: [mkMsg('m61', 'msg 61'), mkMsg('m65', 'msg 65')],
    totalMessages: 65,
    hasMoreMessages: true,
    hasNewerMessages: false,
    direction: 'after',
  };
  const mergedWithGap = mergeNewerMessagesPage(afterWs2, staleLastPage, reqBaseSeq0);
  assert.equal(mergedWithGap.hasNewerMessages, true);
  assert.equal(mergedWithGap.totalMessages, 66);
  assert.deepEqual(
    mergedWithGap.detachedTailEntries?.map((e) => e.id),
    ['m66']
  );
  assert.equal(mergedWithGap.messages[mergedWithGap.messages.length - 1].id, 'm65');

  // 3) Follow-up catch-up page delivers m66 and cleanly rejoins live tail
  const catchupPage: SessionMessagesPage = {
    bootId: 'boot-1',
    messages: [mkMsg('m66', 'msg 66')],
    totalMessages: 66,
    hasMoreMessages: true,
    hasNewerMessages: false,
    direction: 'after',
  };
  const rejoined = mergeNewerMessagesPage(mergedWithGap, catchupPage, mergedWithGap.tailObservationSeq ?? 0);
  assert.equal(rejoined.hasNewerMessages, false);
  assert.equal(rejoined.totalMessages, 66);
  assert.equal(rejoined.detachedTailEntries, undefined);
  assert.equal(rejoined.messages[rejoined.messages.length - 1].id, 'm66');

  // 4) Reverse order: HTTP page already includes m66 that WS also pushed -> cleanly clears detached state
  const upToDatePage: SessionMessagesPage = {
    bootId: 'boot-1',
    messages: [mkMsg('m61', 'msg 61'), mkMsg('m65', 'msg 65'), mkMsg('m66', 'msg 66')],
    totalMessages: 66,
    hasMoreMessages: true,
    hasNewerMessages: false,
    direction: 'after',
  };
  const reverseMerged = mergeNewerMessagesPage(afterWs2, upToDatePage, reqBaseSeq0);
  assert.equal(reverseMerged.hasNewerMessages, false);
  assert.equal(reverseMerged.detachedTailEntries, undefined);

  // 5) Live-tail around jump racing with an in-flight WS push preserves tail gap instead of dropping m66
  const liveTailBeforeJump: ClientSessionSnapshot = {
    ...baseSnap,
    messages: [mkMsg('m64', 'msg 64'), mkMsg('m65', 'msg 65')],
    totalMessages: 65,
    hasNewerMessages: false,
    tailObservationSeq: 0,
  };
  const aroundReqBaseSeq = liveTailBeforeJump.tailObservationSeq ?? 0;
  const liveTailAfterWs = applySessionDelta(liveTailBeforeJump, {
    kind: 'message_append',
    message: mkMsg('m66', 'msg 66'),
  });
  const staleAroundPage: SessionMessagesPage = {
    bootId: 'boot-1',
    messages: [mkMsg('m56', 'msg 56'), mkMsg('m65', 'msg 65')],
    totalMessages: 65,
    hasMoreMessages: true,
    hasNewerMessages: false,
    windowMode: 'around',
    reachedTarget: true,
  };
  const aroundWithGap = mergeAroundMessagesPage(liveTailAfterWs, staleAroundPage, aroundReqBaseSeq);
  assert.equal(aroundWithGap.hasNewerMessages, true);
  assert.equal(aroundWithGap.totalMessages, 66);
  assert.deepEqual(
    aroundWithGap.detachedTailEntries?.map((e) => e.id),
    ['m66']
  );

  // 6) Incoming WS session_snapshot while detached records the server tail ID without discarding detached slice
  const afterSnap = mergeIncomingSessionSnapshot(baseSnap, {
    ...baseSnap,
    hasNewerMessages: false,
    totalMessages: 67,
    messages: [mkMsg('m66', 'msg 66'), mkMsg('m67', 'msg 67')],
  });
  assert.equal(afterSnap.hasNewerMessages, true);
  assert.equal(afterSnap.totalMessages, 67);
  assert.deepEqual(
    afterSnap.detachedTailEntries?.map((e) => e.id),
    ['m67']
  );

  // 7) Return-to-latest snapshot that predates an in-flight m67 keeps hasNewerMessages=true so catch-up runs
  const staleReturn = mergeReturnToLatestSnapshot(
    afterSnap,
    {
      ...baseSnap,
      hasNewerMessages: false,
      totalMessages: 66,
      messages: [mkMsg('m65', 'msg 65'), mkMsg('m66', 'msg 66')],
    },
    reqBaseSeq0
  );
  assert.equal(staleReturn.hasNewerMessages, true);
  assert.equal(staleReturn.totalMessages, 67);
  assert.deepEqual(
    staleReturn.detachedTailEntries?.map((e) => e.id),
    ['m67']
  );

  // 8) Older page merge never regresses totalMessages below prior WS-updated count
  const afterOlder = mergeOlderMessagesPage(afterWs2, {
    bootId: 'boot-1',
    messages: [mkMsg('m57', 'msg 57')],
    totalMessages: 65,
    hasMoreMessages: true,
  });
  assert.equal(afterOlder.totalMessages, 66);
  assert.equal(afterOlder.messages[0].id, 'm57');
});

test('R39-01: returnToLatest and around tail merges prune earlier detached IDs and never stick in detached mode', () => {
  const mkMsg = (n: number): ChatMessage => ({
    id: `m${n}`,
    role: n % 2 === 1 ? 'user' : 'assistant',
    blocks: [{ id: `blk_m${n}`, kind: 'text', text: `msg ${n}` }],
    timestamp: '2026-12-11T08:00:00.000Z',
  });
  let detached: ClientSessionSnapshot = {
    sessionId: 'sess-r39-01',
    cwd: 'D:\\Projects\\Demo\\agy-webui',
    title: 'R39-01 test',
    bootId: 'boot-1',
    stateVersion: 1,
    isRunning: false,
    messages: [mkMsg(10), mkMsg(11), mkMsg(12)],
    totalMessages: 66,
    hasMoreMessages: true,
    hasNewerMessages: true,
    configOptions: [],
    modes: null,
    availableCommands: [],
    usage: null,
    pendingPermissions: [],
    pendingElicitations: [],
  };

  // Receive m67..m86 via WS while browsing the early detached window (20 messages)
  for (let n = 67; n <= 86; n += 1) {
    detached = applySessionDelta(detached, { kind: 'message_append', message: mkMsg(n) });
  }
  assert.equal(detached.totalMessages, 86);
  assert.equal(detached.detachedTailEntries?.length, 20);
  const seqBeforeReturn = detached.tailObservationSeq ?? 0;

  // 1) Exact R39-01 repro: returnToLatest adaptive snapshot returns m75..m86 (m67..m74 are older than m75)
  const adaptiveTail = Array.from({ length: 12 }, (_, idx) => mkMsg(75 + idx));
  const returned = mergeReturnToLatestSnapshot(
    detached,
    {
      ...detached,
      messages: adaptiveTail,
      totalMessages: 86,
      hasMoreMessages: true,
      hasNewerMessages: false,
    },
    seqBeforeReturn
  );
  assert.equal(returned.hasNewerMessages, false);
  assert.equal(returned.detachedTailEntries, undefined);
  assert.equal(returned.totalMessages, 86);

  // Subsequent WS m87 renders immediately in live mode
  const afterM87 = applySessionDelta(returned, { kind: 'message_append', message: mkMsg(87) });
  assert.equal(afterM87.messages[afterM87.messages.length - 1].id, 'm87');
  assert.equal(afterM87.totalMessages, 87);

  // 2) R39-01 + in-flight m87 arriving DURING returnToLatest: m67..m74 are pruned, ONLY m87 stays pending
  const detachedPlusInFlight87 = applySessionDelta(detached, { kind: 'message_append', message: mkMsg(87) });
  const returnedWith87Gap = mergeReturnToLatestSnapshot(
    detachedPlusInFlight87,
    {
      ...detached,
      messages: adaptiveTail,
      totalMessages: 86,
      hasMoreMessages: true,
      hasNewerMessages: false,
    },
    seqBeforeReturn
  );
  assert.equal(returnedWith87Gap.hasNewerMessages, true);
  assert.deepEqual(
    returnedWith87Gap.detachedTailEntries?.map((e) => e.id),
    ['m87']
  );
  const caughtUp87 = mergeNewerMessagesPage(
    returnedWith87Gap,
    {
      bootId: 'boot-1',
      messages: [mkMsg(87)],
      totalMessages: 87,
      hasMoreMessages: true,
      hasNewerMessages: false,
      direction: 'after',
    },
    returnedWith87Gap.tailObservationSeq ?? 0
  );
  assert.equal(caughtUp87.hasNewerMessages, false);
  assert.equal(caughtUp87.detachedTailEntries, undefined);
  assert.equal(caughtUp87.messages[caughtUp87.messages.length - 1].id, 'm87');

  // 3) Causality pruning when WS missed m68..m90 before clicking returnToLatest (zero overlap with m79..m90)
  let shortDetached: ClientSessionSnapshot = {
    ...detached,
    totalMessages: 67,
    detachedTailEntries: [
      { id: 'm66', seq: 1 },
      { id: 'm67', seq: 2 },
    ],
    tailObservationSeq: 2,
  };
  const disjointTail = Array.from({ length: 12 }, (_, idx) => mkMsg(79 + idx));
  const returnedDisjoint = mergeReturnToLatestSnapshot(
    shortDetached,
    {
      ...shortDetached,
      messages: disjointTail,
      totalMessages: 90,
      hasMoreMessages: true,
      hasNewerMessages: false,
    },
    shortDetached.tailObservationSeq ?? 0
  );
  assert.equal(returnedDisjoint.hasNewerMessages, false);
  assert.equal(returnedDisjoint.detachedTailEntries, undefined);
  assert.equal(returnedDisjoint.totalMessages, 90);

  // 4) Out-of-order delayed WS flush of older m66..m68 while returnToLatest returned m79..m90:
  // follow-up empty catch-up at tail m90 proves no newer messages exist and clears detached mode
  shortDetached = applySessionDelta(
    { ...detached, detachedTailEntries: undefined, tailObservationSeq: 0, totalMessages: 65 },
    { kind: 'message_append', message: mkMsg(66) }
  );
  const delayedReturn = mergeReturnToLatestSnapshot(
    shortDetached,
    {
      ...shortDetached,
      messages: disjointTail,
      totalMessages: 90,
      hasMoreMessages: true,
      hasNewerMessages: false,
    },
    0
  );
  assert.equal(delayedReturn.hasNewerMessages, true);
  const emptyCatchup = mergeNewerMessagesPage(
    delayedReturn,
    {
      bootId: 'boot-1',
      messages: [],
      totalMessages: 90,
      hasMoreMessages: true,
      hasNewerMessages: false,
      direction: 'after',
    },
    delayedReturn.tailObservationSeq ?? 0
  );
  assert.equal(emptyCatchup.hasNewerMessages, false);
  assert.equal(emptyCatchup.detachedTailEntries, undefined);

  // 5) Sibling path: around jump near live tail [m78..m86] after receiving m67..m86 also prunes m67..m77 cleanly
  const aroundNearTail = mergeAroundMessagesPage(
    detached,
    {
      bootId: 'boot-1',
      messages: Array.from({ length: 9 }, (_, idx) => mkMsg(78 + idx)),
      totalMessages: 86,
      hasMoreMessages: true,
      hasNewerMessages: false,
      windowMode: 'around',
      reachedTarget: true,
    },
    seqBeforeReturn
  );
  assert.equal(aroundNearTail.hasNewerMessages, false);
  assert.equal(aroundNearTail.detachedTailEntries, undefined);
});

test('R38-04: mergeSessionUserHistory preserves chronological order in detached historical windows', () => {
  const mkUser = (id: string, text: string): ChatMessage => ({
    id,
    role: 'user',
    blocks: [{ id: `blk_${id}`, kind: 'text', text }],
    timestamp: '2026-12-11T08:00:00.000Z',
  });
  const recentTail = [
    { id: 'u61', text: 'prompt 61' },
    { id: 'u63', text: 'prompt 63' },
    { id: 'u65', text: 'prompt 65' },
  ];

  // 1) Disjoint early detached window: older prompts come BEFORE recent tail prompts so ArrowUp recalls u65
  const disjointDetached = mergeSessionUserHistory(
    recentTail,
    [mkUser('u9', 'prompt 9'), mkUser('u11', 'prompt 11')],
    { hasNewerMessages: true }
  );
  assert.deepEqual(disjointDetached, ['prompt 9', 'prompt 11', 'prompt 61', 'prompt 63', 'prompt 65']);

  // 2) Partially overlapping detached window: preserves earlier prompts, in-window oversized prompt, and newer tail
  const partialOverlapDetached = mergeSessionUserHistory(
    recentTail,
    [mkUser('u59', 'prompt 59'), mkUser('u61', 'prompt 61'), mkUser('u62', 'oversized 62')],
    { hasNewerMessages: true }
  );
  assert.deepEqual(partialOverlapDetached, [
    'prompt 59',
    'prompt 61',
    'oversized 62',
    'prompt 63',
    'prompt 65',
  ]);

  // 3) Detached window strictly inside recentTail: keeps both earlier prefix and newer suffix
  const innerWindowDetached = mergeSessionUserHistory(
    [
      { id: 'u59', text: 'prompt 59' },
      { id: 'u61', text: 'prompt 61' },
      { id: 'u63', text: 'prompt 63' },
      { id: 'u65', text: 'prompt 65' },
    ],
    [mkUser('u61', 'prompt 61'), mkUser('u63', 'prompt 63')],
    { hasNewerMessages: true }
  );
  assert.deepEqual(innerWindowDetached, ['prompt 59', 'prompt 61', 'prompt 63', 'prompt 65']);

  // 4) Legacy plain string[] fallback in detached window places older loaded prompts before recent tail
  assert.deepEqual(
    mergeSessionUserHistory(
      ['prompt 61', 'prompt 63', 'prompt 65'],
      [mkUser('u9', 'prompt 9'), mkUser('u11', 'prompt 11')],
      { hasNewerMessages: true }
    ),
    ['prompt 9', 'prompt 11', 'prompt 61', 'prompt 63', 'prompt 65']
  );
  assert.deepEqual(
    mergeSessionUserHistory(
      ['prompt 61', 'prompt 63', 'prompt 65'],
      [mkUser('u59', 'prompt 59'), mkUser('u61', 'prompt 61')],
      { hasNewerMessages: true }
    ),
    ['prompt 59', 'prompt 61', 'prompt 63', 'prompt 65']
  );

  // 5) Live tail (hasNewerMessages=false) still appends newer disjoint prompts after snapshot
  assert.deepEqual(
    mergeSessionUserHistory(
      recentTail,
      [mkUser('u90', 'prompt 90'), mkUser('u91', 'prompt 91')],
      { hasNewerMessages: false }
    ),
    ['prompt 61', 'prompt 63', 'prompt 65', 'prompt 90', 'prompt 91']
  );
});

test('P2-6: mapApprovalModeToAcpModeId maps native auto mode alongside existing modes', () => {
  assert.equal(mapApprovalModeToAcpModeId('auto'), 'auto');
  assert.equal(mapApprovalModeToAcpModeId('AUTO'), 'auto');
  assert.equal(mapApprovalModeToAcpModeId('auto-edit'), 'accept-edits');
  assert.equal(mapApprovalModeToAcpModeId('accept-edits'), 'accept-edits');
  assert.equal(mapApprovalModeToAcpModeId('plan'), 'plan');
  assert.equal(mapApprovalModeToAcpModeId('default'), null);
  assert.equal(mapApprovalModeToAcpModeId('unknown'), null);
  assert.equal(mapApprovalModeToAcpModeId(undefined), null);
});

test('P2-6: promptSnippets helpers cover cache, JSON import/export, merge/replace, cursor insert, safe send, and quick slash selection', () => {
  // 1. Storage cache round-trip, corrupt fallback, and explicit empty array preservation
  const backing = new Map<string, string>();
  const mockStorage: Pick<Storage, 'getItem' | 'setItem'> = {
    getItem: (k) => backing.get(k) ?? null,
    setItem: (k, v) => {
      backing.set(k, v);
    },
  };
  assert.deepEqual(readCachedPromptSnippets(mockStorage), cloneDefaultPromptSnippets());

  backing.set(PROMPT_SNIPPETS_STORAGE_KEY, '{corrupt json');
  assert.deepEqual(readCachedPromptSnippets(mockStorage), cloneDefaultPromptSnippets());

  writeCachedPromptSnippets([], mockStorage);
  assert.deepEqual(readCachedPromptSnippets(mockStorage), []);

  const custom: PromptSnippet[] = [
    { id: 'custom_1', title: '跑单测', content: '请运行最小单测并汇报结果。', mode: 'send' },
    { id: 'custom_2', title: '查根因', content: '先定位根因再修代码：\n', mode: 'insert' },
  ];
  writeCachedPromptSnippets(custom, mockStorage);
  assert.deepEqual(readCachedPromptSnippets(mockStorage), custom);

  // 2. JSON export & import (both envelope and bare array, validation, skipping, truncation, >64KB rejection)
  const exported = serializeSnippetsExport(custom);
  const parsedEnvelope = parseSnippetsImportJson(exported);
  assert.equal(parsedEnvelope.ok, true);
  if (parsedEnvelope.ok) {
    assert.deepEqual(parsedEnvelope.snippets, custom);
    assert.equal(parsedEnvelope.skippedCount, 0);
    assert.equal(parsedEnvelope.truncatedCount, 0);
  }

  const parsedMixed = parseSnippetsImportJson(
    JSON.stringify([
      { title: '无 mode 默认 insert', content: 'hello' },
      { title: '', content: 'invalid empty title', mode: 'insert' },
      { title: 'bad\0nul', content: 'nope', mode: 'send' },
      { title: '坏 mode', content: 'hello', mode: 'exec' },
      { id: 's_ok', title: '正常直发', content: '继续', mode: 'send' },
    ])
  );
  assert.equal(parsedMixed.ok, true);
  if (parsedMixed.ok) {
    assert.equal(parsedMixed.snippets.length, 2);
    assert.equal(parsedMixed.snippets[0].mode, 'insert');
    assert.equal(parsedMixed.snippets[1].id, 's_ok');
    assert.equal(parsedMixed.skippedCount, 3);
  }

  assert.equal(parseSnippetsImportJson('   ').ok, false);
  assert.equal(parseSnippetsImportJson('{not json').ok, false);
  assert.equal(parseSnippetsImportJson(JSON.stringify([{ title: '', content: '' }])).ok, false);
  assert.equal(
    parseSnippetsImportJson(JSON.stringify([{ title: 'big', content: 'x'.repeat(MAX_PROMPT_SNIPPETS_IMPORT_BYTES + 10) }])).ok,
    false
  );

  const overCap = Array.from({ length: MAX_PROMPT_SNIPPETS + 5 }, (_, i) => ({
    id: `imp_${i}`,
    title: `T${i}`,
    content: `C${i}`,
    mode: 'insert' as const,
  }));
  const parsedOverCap = parseSnippetsImportJson(JSON.stringify(overCap));
  assert.equal(parsedOverCap.ok, true);
  if (parsedOverCap.ok) {
    assert.equal(parsedOverCap.snippets.length, MAX_PROMPT_SNIPPETS);
    assert.equal(parsedOverCap.truncatedCount, 5);
  }

  // 3. Merge vs replace strategies
  const merged = mergeImportedSnippets(
    custom,
    [
      { id: 'dup_new_id', title: '跑单测', content: '请运行最小单测并汇报结果。', mode: 'send' },
      { id: 'custom_1', title: '不同内容同 ID', content: '重新分配 ID', mode: 'insert' },
    ],
    'merge'
  );
  assert.equal(merged.addedCount, 1);
  assert.equal(merged.skippedDuplicates, 1);
  assert.equal(merged.snippets.length, 3);
  assert.notEqual(merged.snippets[2].id, 'custom_1');

  const replaced = mergeImportedSnippets(custom, overCap, 'replace');
  assert.equal(replaced.snippets.length, MAX_PROMPT_SNIPPETS);
  assert.equal(replaced.truncatedCount, 5);

  // 4. Cursor insertion & selection replacement
  assert.deepEqual(insertSnippetAtCursor('hello world', 5, 5, ' AGY'), {
    nextText: 'hello AGY world',
    caretPos: 9,
  });
  assert.deepEqual(insertSnippetAtCursor('hello world', 6, 11, 'WebUI'), {
    nextText: 'hello WebUI',
    caretPos: 11,
  });
  assert.deepEqual(insertSnippetAtCursor('abc', -5, 99, 'XYZ'), {
    nextText: 'XYZ',
    caretPos: 3,
  });

  // 5. Safe send downgrade when draft text, attachments, or forceInsert are present
  assert.equal(resolveSnippetClickBehavior({ mode: 'insert' }, '', 0, false), 'insert');
  assert.equal(resolveSnippetClickBehavior({ mode: 'send' }, '', 0, false), 'send');
  assert.equal(resolveSnippetClickBehavior({ mode: 'send' }, '   ', 0, false), 'send');
  assert.equal(resolveSnippetClickBehavior({ mode: 'send' }, '草稿', 0, false), 'insert');
  assert.equal(resolveSnippetClickBehavior({ mode: 'send' }, '', 1, false), 'insert');
  assert.equal(resolveSnippetClickBehavior({ mode: 'send' }, '', 0, true), 'insert');

  // 6. Quick slash command priority selection
  const quick = selectQuickSlashCommands(
    [
      { name: 'help', description: 'Help', source: 'webui' },
      { name: 'unknown_extra', description: 'Other', source: 'acp' },
      { name: 'plan', description: 'Plan', source: 'acp' },
      { name: 'compact', description: 'Compact', source: 'acp' },
      { name: 'usage', description: 'Usage', source: 'webui' },
    ],
    3
  );
  assert.deepEqual(
    quick.map((c) => c.name),
    ['compact', 'plan', 'usage']
  );
});

test('P2-6: SnippetStore atomic persistence & GET/PUT /api/snippets validation + Cookie CSRF enforcement', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-webui-snippets-'));
  try {
    const filePath = path.join(tmpDir, SNIPPETS_FILE_NAME);
    const store = new SnippetStore({ filePath });

    // 1. Default state before first save
    const initial = store.getSnippets();
    assert.equal(initial.isDefault, true);
    assert.equal(initial.updatedAt, null);
    assert.equal(initial.snippets.length, DEFAULT_PROMPT_SNIPPETS.length);

    // 2. Atomic save & reload across new SnippetStore instance
    const saved = store.saveSnippets([
      { id: 'team_review', title: '代码审查', content: '请检查安全与边界条件。', mode: 'insert' },
    ]);
    assert.equal(saved.isDefault, false);
    assert.ok(saved.updatedAt);
    const reloaded = new SnippetStore({ filePath });
    assert.equal(reloaded.getSnippets().isDefault, false);
    assert.deepEqual(reloaded.getSnippets().snippets, saved.snippets);

    // 3. Explicit empty list persists distinctly from defaults
    reloaded.saveSnippets([]);
    const reloadedEmpty = new SnippetStore({ filePath });
    assert.equal(reloadedEmpty.getSnippets().isDefault, false);
    assert.deepEqual(reloadedEmpty.getSnippets().snippets, []);

    // 4. Corrupt file degrades gracefully to defaults
    const corruptPath = path.join(tmpDir, 'corrupt.json');
    await fs.writeFile(corruptPath, '{bad json', 'utf8');
    const corruptStore = new SnippetStore({ filePath: corruptPath });
    assert.equal(corruptStore.getSnippets().isDefault, true);

    // 5. Disk write failure throws 500 SnippetStoreError without mutating in-memory state
    const dirTarget = path.join(tmpDir, 'dir-as-file');
    await fs.mkdir(dirTarget, { recursive: true });
    const failingStore = new SnippetStore({ filePath: dirTarget });
    assert.throws(
      () => failingStore.saveSnippets([{ id: 's1', title: 'T', content: 'C', mode: 'insert' }]),
      (err: unknown) => err instanceof SnippetStoreError && err.statusCode === 500
    );
    assert.equal(failingStore.getSnippets().isDefault, true);

    // 6. Strict input validation errors (400 & 413)
    assert.throws(
      () => validatePromptSnippetsInput('not-an-array'),
      (err: unknown) => err instanceof SnippetStoreError && err.statusCode === 400
    );
    assert.throws(
      () => validatePromptSnippetsInput([{ title: 'ok', content: 'ok', mode: 'bad' }]),
      (err: unknown) => err instanceof SnippetStoreError && err.statusCode === 400
    );
    const oversizedPayload = Array.from({ length: 40 }, (_, i) => ({
      id: `big_${i}`,
      title: `Big ${i}`,
      content: 'a'.repeat(1900),
      mode: 'insert' as const,
    }));
    assert.throws(
      () => validatePromptSnippetsInput(oversizedPayload),
      (err: unknown) => err instanceof SnippetStoreError && err.statusCode === 413
    );

    // 7. End-to-end HTTP routes: Auth + GET + PUT + Cookie CSRF enforcement
    const routeFilePath = path.join(tmpDir, 'route-snippets.json');
    const routeStore = new SnippetStore({ filePath: routeFilePath });
    const token = 'p26-strong-secret-token-123456';
    const auth = new AuthService(token);
    const app = express();
    app.use(express.json());
    app.use(
      '/api',
      createApiRouter({
        config: {
          agySettingsPath: '',
          processPerSession: false,
          allowedOrigins: [],
          trustProxy: 'loopback',
        } as unknown as ServerConfig,
        auth,
        acp: { getStatus: () => ({ connected: true, serverName: 'Test', version: '1.0', stderrTail: [] }) } as never,
        cli: {
          getVersion: async () => '1.0',
          getDefaultSessionOptions: () => ({ configOptions: [], modes: { currentModeId: 'default', availableModes: [] } }),
        } as never,
        workspaces: { listTrusted: () => [] } as never,
        sessions: { getLearnedDefaults: () => ({ configOptions: null, modes: null }) } as never,
        snippets: routeStore,
      })
    );

    const server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      const addr = server.address();
      assert.ok(addr && typeof addr === 'object');
      const base = `http://127.0.0.1:${addr.port}`;
      const cookieHeader = `agy_webui_session=${auth.createSessionCookieValue()}`;

      // Unauthenticated -> 401
      const unauth = await fetch(`${base}/api/snippets`);
      assert.equal(unauth.status, 401);

      // Authenticated GET -> defaults
      const getInit = await fetch(`${base}/api/snippets`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      assert.equal(getInit.status, 200);
      const initBody = (await getInit.json()) as { isDefault: boolean; snippets: PromptSnippet[] };
      assert.equal(initBody.isDefault, true);
      assert.equal(initBody.snippets.length, DEFAULT_PROMPT_SNIPPETS.length);

      // Cross-origin Cookie PUT -> 403 CSRF rejection
      const csrfRes = await fetch(`${base}/api/snippets`, {
        method: 'PUT',
        headers: {
          Cookie: cookieHeader,
          Origin: 'https://evil.example.com',
          'Sec-Fetch-Site': 'cross-site',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          snippets: [{ id: 'evil', title: 'Evil', content: 'bad', mode: 'send' }],
        }),
      });
      assert.equal(csrfRes.status, 403);
      assert.equal(routeStore.getSnippets().isDefault, true);

      // Same-origin Cookie PUT -> 200 persisted
      const okPut = await fetch(`${base}/api/snippets`, {
        method: 'PUT',
        headers: {
          Cookie: cookieHeader,
          Origin: base,
          'Sec-Fetch-Site': 'same-origin',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          snippets: [{ id: 's_mobile', title: '手机确认', content: '继续执行并跑完验证。', mode: 'send' }],
        }),
      });
      assert.equal(okPut.status, 200);
      const putBody = (await okPut.json()) as { isDefault: boolean; snippets: PromptSnippet[] };
      assert.equal(putBody.isDefault, false);
      assert.equal(putBody.snippets[0].id, 's_mobile');

      // Invalid PUT payload -> 400
      const badPut = await fetch(`${base}/api/snippets`, {
        method: 'PUT',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ snippets: [{ title: '', content: 'x', mode: 'insert' }] }),
      });
      assert.equal(badPut.status, 400);

      // Oversized PUT payload -> 413
      const bigPut = await fetch(`${base}/api/snippets`, {
        method: 'PUT',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ snippets: oversizedPayload }),
      });
      assert.equal(bigPut.status, 413);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('Mobile thought-timer fixes & InfoModal active-tab horizontal centering', () => {
  // 1. mergeIncomingSessionSnapshot discards stale preservedOlder prefix when pre-disconnect unclosed thought/tool exists
  const mkSnap = (messages: ChatMessage[], hasMoreMessages = true): ClientSessionSnapshot => ({
    sessionId: 'sess-mobile',
    cwd: 'D:/repo',
    title: 'Mobile',
    isRunning: false,
    usage: null,
    configOptions: [],
    modes: null,
    availableCommands: [],
    messages,
    totalMessages: 20,
    hasMoreMessages,
    hasNewerMessages: false,
    pendingPermissions: [],
    pendingElicitations: [],
    lastError: null,
    bootId: 'boot-1',
  });
  const staleThoughtAssistant: ChatMessage = {
    id: 'm17',
    role: 'assistant',
    blocks: [
      { id: 't1', kind: 'thought', text: 'thinking...', startedAt: '2026-12-12T03:00:00.000Z' },
    ],
  };
  const cleanOlderAssistant: ChatMessage = {
    id: 'm17',
    role: 'assistant',
    blocks: [
      {
        id: 't1',
        kind: 'thought',
        text: 'done thinking',
        startedAt: '2026-12-12T03:00:00.000Z',
        completedAt: '2026-12-12T03:00:05.000Z',
        durationMs: 5000,
      },
    ],
  };
  const m18: ChatMessage = { id: 'm18', role: 'user', blocks: [{ id: 'u18', kind: 'text', text: 'next' }] };
  const m19: ChatMessage = { id: 'm19', role: 'assistant', blocks: [{ id: 'a19', kind: 'text', text: 'reply' }] };

  const staleMerged = mergeIncomingSessionSnapshot(
    mkSnap([staleThoughtAssistant, m18, m19]),
    mkSnap([m18, m19], true)
  );
  assert.deepEqual(
    staleMerged.messages.map((m) => m.id),
    ['m18', 'm19'],
    'Pre-disconnect prefix with unclosed thought timer must not be preserved across reconnect'
  );

  const cleanMerged = mergeIncomingSessionSnapshot(
    mkSnap([cleanOlderAssistant, m18, m19]),
    mkSnap([m18, m19], true)
  );
  assert.deepEqual(
    cleanMerged.messages.map((m) => m.id),
    ['m17', 'm18', 'm19'],
    'Finalized older history prefix should still be preserved seamlessly'
  );

  // 2. applyAcpSessionUpdate never attaches orphan thought startedAt when activeTurn is null
  const idleState = {
    sessionId: 'sess-orphan',
    cwd: 'D:/repo',
    title: 'Test',
    isRunning: false,
    isReplaying: false,
    silentRehydrate: false,
    stateVersion: 1,
    lastActiveAt: Date.now(),
    activePromptCount: 0,
    activeTurn: null,
    turnStartedAt: null,
    usage: null,
    configOptions: [],
    modes: null,
    acpCommands: [],
    messages: [] as ChatMessage[],
    pendingLocalPromptTexts: [],
    pendingPermissions: new Map(),
    pendingElicitations: new Map(),
    subscribers: new Set(),
    lastError: null,
  };
  applyAcpSessionUpdate(idleState as never, {
    sessionUpdate: 'agent_thought_chunk',
    content: { type: 'text', text: 'late chunk without activeTurn' },
  });
  const orphanBlk = idleState.messages[0]?.blocks[0];
  assert.ok(orphanBlk && orphanBlk.kind === 'thought');
  assert.equal(orphanBlk.startedAt, undefined);

  // 3. computeCenteredScrollLeft centers active InfoModal tab and clamps to valid scroll bounds
  assert.equal(
    computeCenteredScrollLeft({
      itemOffsetLeft: 0,
      itemOffsetWidth: 96,
      containerClientWidth: 320,
      containerScrollWidth: 900,
    }),
    0
  );
  assert.equal(
    computeCenteredScrollLeft({
      itemOffsetLeft: 500,
      itemOffsetWidth: 80,
      containerClientWidth: 320,
      containerScrollWidth: 900,
    }),
    380
  );
  assert.equal(
    computeCenteredScrollLeft({
      itemOffsetLeft: 840,
      itemOffsetWidth: 60,
      containerClientWidth: 320,
      containerScrollWidth: 900,
    }),
    580
  );
  assert.equal(
    computeCenteredScrollLeft({
      itemOffsetLeft: 200,
      itemOffsetWidth: 60,
      containerClientWidth: 1000,
      containerScrollWidth: 900,
    }),
    0
  );

  // 4. computeComposerPopoverMaxHeight clamps upward popovers to visible height above Composer
  assert.equal(computeComposerPopoverMaxHeight(600, 240), 240);
  assert.equal(computeComposerPopoverMaxHeight(165.8, 240), 165);
  assert.equal(computeComposerPopoverMaxHeight(40, 240), 64);
  assert.equal(computeComposerPopoverMaxHeight(Number.NaN, 256), 256);
});

test('api.sendPrompt distinguishes external WS-confirmation abort from internal timeout', async () => {
  const g = globalThis as unknown as {
    window?: unknown;
    fetch?: typeof fetch;
  };
  const origWindow = g.window;
  const origFetch = g.fetch;
  g.window = globalThis;

  try {
    g.fetch = ((_url: unknown, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        const sig = init?.signal;
        if (sig?.aborted) {
          reject(new DOMException('Aborted', 'AbortError'));
          return;
        }
        sig?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), { once: true });
      })) as typeof fetch;

    // 1. Internal timeout -> surfaces user-facing timeout message
    await assert.rejects(
      () => api.sendPrompt('sess-1', { text: 'hello', clientMessageId: 'cm_timeout_test' }, 30),
      /发送超时，服务器未响应/
    );

    // 2. External AbortSignal (e.g. WS already confirmed clientMessageId) -> aborts immediately as AbortError
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 15);
    await assert.rejects(
      () => api.sendPrompt('sess-1', { text: 'hello', clientMessageId: 'cm_ws_confirmed' }, 5_000, ac.signal),
      (err: unknown) => err instanceof DOMException && err.name === 'AbortError'
    );
  } finally {
    if (origWindow === undefined) {
      delete g.window;
    } else {
      g.window = origWindow;
    }
    if (origFetch === undefined) {
      delete g.fetch;
    } else {
      g.fetch = origFetch;
    }
  }
});

test('R41-01, R41-02, R41-03 & R41-04: pendingSync migration, snippet read/write coordination, completed-snapshot WS ACK guard, and 64 KiB / empty round-trip import', () => {
  // R41-01: local fallback edits saved during backend 404 preserve pendingSync and migrate instead of getting wiped
  const backing = new Map<string, string>();
  const storage: Pick<Storage, 'getItem' | 'setItem'> = {
    getItem: (k) => backing.get(k) ?? null,
    setItem: (k, v) => {
      backing.set(k, v);
    },
  };
  const localEdited: PromptSnippet[] = [
    { id: 'loc_1', title: '离线新增', content: '升级前本地保存的短语', mode: 'insert' },
  ];
  writeCachedPromptSnippets(localEdited, storage, { pendingSync: true });
  const loadedState = readCachedPromptSnippetsState(storage);
  assert.equal(loadedState.pendingSync, true);
  assert.deepEqual(loadedState.snippets, localEdited);

  // Server recovers with default list -> must push local edits (and also supports explicit empty [])
  const migrateDefault = resolveSnippetsServerReconcile(
    { snippets: cloneDefaultPromptSnippets(), isDefault: true },
    loadedState
  );
  assert.equal(migrateDefault.action, 'push_local');
  assert.deepEqual(migrateDefault.snippets, localEdited);

  const migrateEmpty = resolveSnippetsServerReconcile(
    { snippets: cloneDefaultPromptSnippets(), isDefault: true },
    { snippets: [], pendingSync: true }
  );
  assert.equal(migrateEmpty.action, 'push_local');
  assert.deepEqual(migrateEmpty.snippets, []);

  // Server already has custom snippets from another device -> merges both without dropping either side
  const serverCustom: PromptSnippet[] = [
    { id: 'srv_1', title: '桌面新增', content: '另一台设备保存的短语', mode: 'send' },
  ];
  const migrateMerge = resolveSnippetsServerReconcile(
    { snippets: serverCustom, isDefault: false },
    loadedState
  );
  assert.equal(migrateMerge.action, 'push_local');
  assert.deepEqual(
    migrateMerge.snippets.map((s) => s.title),
    ['桌面新增', '离线新增']
  );

  // Non-pending local cache accepts authoritative server state
  writeCachedPromptSnippets(localEdited, storage, { pendingSync: false });
  assert.equal(readCachedPromptSnippetsState(storage).pendingSync, false);
  const useServer = resolveSnippetsServerReconcile(
    { snippets: serverCustom, isDefault: false },
    readCachedPromptSnippetsState(storage)
  );
  assert.equal(useServer.action, 'use_server');
  assert.deepEqual(useServer.snippets, serverCustom);

  // R41-02: visibilitychange GET cannot overlap or invalidate an in-flight PUT, and stale GET cannot overwrite newer PUT
  const coord = new SnippetsSyncCoordinator();
  const readBeforeSave = coord.beginRefresh();
  assert.ok(readBeforeSave);
  const save1 = coord.beginSave();
  assert.ok(save1);
  // Overlapping visibilitychange refresh during in-flight PUT is skipped
  assert.equal(coord.beginRefresh(), null);
  // Overlapping second PUT during in-flight PUT is also rejected (single-writer lock, R42-02)
  assert.equal(coord.beginSave('save'), null);
  // Earlier GET is invalidated even after save finishes
  assert.equal(coord.canCommitRefresh(readBeforeSave), false);
  assert.equal(coord.canCommitSave(save1), true);
  coord.finishSave(save1);
  assert.equal(coord.canCommitRefresh(readBeforeSave), false);
  // Fresh GET after save completes is allowed
  const readAfterSave = coord.beginRefresh();
  assert.ok(readAfterSave);
  assert.equal(coord.canCommitRefresh(readAfterSave), true);

  // R41-03: WS-confirmed prompt (completed snapshot or live delta) never re-marks session as running
  const tracker = new SessionStateVersionTracker();
  assert.equal(tracker.shouldApplySnapshot('sess-done', 3, 'boot-1'), true);
  assert.equal(
    shouldApplyRunningFromPromptAck(tracker, 'sess-done', {
      fromWs: true,
      stateVersion: 3,
      bootId: 'boot-1',
    }),
    false
  );
  assert.equal(
    shouldApplyRunningFromPromptAck(tracker, 'sess-done', {
      fromWs: true,
      stateVersion: undefined,
      bootId: 'boot-1',
    }),
    false
  );
  // Stale HTTP ACK is rejected while strictly newer HTTP ACK still succeeds
  assert.equal(
    shouldApplyRunningFromPromptAck(tracker, 'sess-done', {
      fromWs: false,
      stateVersion: 2,
      bootId: 'boot-1',
    }),
    false
  );
  assert.equal(
    shouldApplyRunningFromPromptAck(tracker, 'sess-done', {
      fromWs: false,
      stateVersion: 4,
      bootId: 'boot-1',
    }),
    true
  );

  // R41-04: near-64 KiB server-valid exported JSON (pretty-printed > 64 KiB) and explicit empty [] both re-import cleanly
  const nearCapList: PromptSnippet[] = Array.from({ length: 34 }, (_, i) => ({
    id: `near_${i}`,
    title: `T${i}`,
    content: 'a'.repeat(1865),
    mode: 'insert',
  }));
  const compactBytes = measureCanonicalSnippetsBytes(nearCapList);
  assert.ok(compactBytes <= MAX_PROMPT_SNIPPETS_IMPORT_BYTES, `expected compact ${compactBytes} <= 65536`);
  assert.doesNotThrow(() => validatePromptSnippetsInput(nearCapList));
  const prettyExport = serializeSnippetsExport(nearCapList);
  assert.ok(
    new TextEncoder().encode(prettyExport).length > MAX_PROMPT_SNIPPETS_IMPORT_BYTES,
    'pretty export with metadata/indentation should exceed 64 KiB raw bytes'
  );
  const reimportedNearCap = parseSnippetsImportJson(prettyExport);
  assert.equal(reimportedNearCap.ok, true);
  if (reimportedNearCap.ok) {
    assert.deepEqual(reimportedNearCap.snippets, nearCapList);
  }

  // Canonical payload genuinely exceeding 64 KiB is still rejected
  const overCanonicalBytesList: PromptSnippet[] = Array.from({ length: 36 }, (_, i) => ({
    id: `over_${i}`,
    title: `O${i}`,
    content: 'b'.repeat(1900),
    mode: 'insert',
  }));
  assert.ok(measureCanonicalSnippetsBytes(overCanonicalBytesList) > MAX_PROMPT_SNIPPETS_IMPORT_BYTES);
  assert.equal(parseSnippetsImportJson(serializeSnippetsExport(overCanonicalBytesList)).ok, false);

  // Explicit empty list export & bare [] are accepted for replace-mode restore
  const emptyExportParsed = parseSnippetsImportJson(serializeSnippetsExport([]));
  assert.equal(emptyExportParsed.ok, true);
  if (emptyExportParsed.ok) {
    assert.deepEqual(emptyExportParsed.snippets, []);
    assert.deepEqual(mergeImportedSnippets(localEdited, emptyExportParsed.snippets, 'replace').snippets, []);
  }
  const bareEmptyParsed = parseSnippetsImportJson('[]');
  assert.equal(bareEmptyParsed.ok, true);
});

test('R42-01, R42-02 & R43-01: auto-migration preserves pending local snippets on overflow, serializes writes, and reconciles incremental edits during pendingSync/conflict', async () => {
  const mkItem = (id: string, title: string, content = `content-${id}`): PromptSnippet => ({
    id,
    title,
    content,
    mode: 'insert',
  });

  const makeHarness = (
    initialLocal: PromptSnippet[],
    initialPending: boolean,
    initialServer: PromptSnippet[],
    serverIsDefault = false
  ) => {
    const backing = new Map<string, string>();
    const storage: Pick<Storage, 'getItem' | 'setItem'> = {
      getItem: (k) => backing.get(k) ?? null,
      setItem: (k, v) => {
        backing.set(k, v);
      },
    };
    writeCachedPromptSnippets(initialLocal, storage, { pendingSync: initialPending });

    const coordinator = new SnippetsSyncCoordinator();
    const state = {
      snippets: initialLocal.map((s) => ({ ...s })),
      pendingSync: initialPending,
      synced: !initialPending,
      syncing: false,
      syncError: null as string | null,
      unauthorized: false,
    };
    let serverSnippets = initialServer.map((s) => ({ ...s }));
    let isDefault = serverIsDefault;
    const putCalls: PromptSnippet[][] = [];

    let getImpl: () => Promise<{ snippets: PromptSnippet[]; updatedAt: string | null; isDefault: boolean }> =
      async () => ({
        snippets: serverSnippets.map((s) => ({ ...s })),
        updatedAt: isDefault ? null : '2026-12-12T12:00:00.000Z',
        isDefault,
      });

    let putImpl: (
      next: PromptSnippet[]
    ) => Promise<{ snippets: PromptSnippet[]; updatedAt: string | null; isDefault: boolean }> = async (
      next
    ) => {
      putCalls.push(next.map((s) => ({ ...s })));
      serverSnippets = next.map((s) => ({ ...s }));
      isDefault = false;
      return {
        snippets: serverSnippets.map((s) => ({ ...s })),
        updatedAt: '2026-12-12T12:00:01.000Z',
        isDefault: false,
      };
    };

    const host: SnippetsSyncHost = {
      coordinator,
      getSnippets: () => getImpl(),
      saveSnippets: (next) => putImpl(next),
      readLocalState: () => readCachedPromptSnippetsState(storage),
      getCurrentState: () => ({ snippets: state.snippets, pendingSync: state.pendingSync }),
      commitSynced: (next) => {
        state.snippets = next.map((s) => ({ ...s }));
        state.pendingSync = false;
        state.synced = true;
        state.syncError = null;
        writeCachedPromptSnippets(next, storage, { pendingSync: false });
      },
      commitLocalFallback: (next) => {
        state.snippets = next.map((s) => ({ ...s }));
        state.pendingSync = true;
        state.synced = false;
        state.syncError = null;
        writeCachedPromptSnippets(next, storage, { pendingSync: true });
      },
      commitConflict: (localSnippets, errorMessage) => {
        state.snippets = localSnippets.map((s) => ({ ...s }));
        state.pendingSync = true;
        state.synced = false;
        state.syncError = errorMessage;
        writeCachedPromptSnippets(localSnippets, storage, { pendingSync: true });
      },
      markUnsynced: (preservePending = false) => {
        if (preservePending) state.pendingSync = true;
        state.synced = false;
      },
      setSyncing: (syncing) => {
        state.syncing = syncing;
      },
      onUnauthorized: () => {
        state.unauthorized = true;
      },
      getErrorStatus: (err) => (err instanceof ApiError ? err.status : null),
    };

    return {
      host,
      state,
      storage,
      putCalls,
      getServerSnippets: () => serverSnippets,
      setServerSnippets: (next: PromptSnippet[], def = false) => {
        serverSnippets = next.map((s) => ({ ...s }));
        isDefault = def;
      },
      setGetImpl: (fn: typeof getImpl) => {
        getImpl = fn;
      },
      setPutImpl: (fn: typeof putImpl) => {
        putImpl = fn;
      },
    };
  };

  // --- R42-01 (1): 50 custom server + 1 distinct pending local -> conflict, no PUT, local & pendingSync preserved ---
  const srv50 = Array.from({ length: MAX_PROMPT_SNIPPETS }, (_, i) => mkItem(`srv_${i}`, `Srv ${i}`));
  const loc1 = [mkItem('loc_only', 'Local Only')];
  const h50 = makeHarness(loc1, true, srv50, false);
  await executeSnippetsRefresh(h50.host);
  assert.equal(h50.putCalls.length, 0, '50+1 overflow must not send a PUT');
  assert.deepEqual(h50.state.snippets, loc1);
  assert.equal(h50.state.pendingSync, true);
  assert.equal(h50.state.synced, false);
  assert.equal(h50.state.syncing, false);
  assert.ok(h50.state.syncError && h50.state.syncError.includes('50'));
  const cached50 = readCachedPromptSnippetsState(h50.storage);
  assert.equal(cached50.pendingSync, true);
  assert.deepEqual(cached50.snippets, loc1);

  // --- R42-01 (2): 49 custom server + 2 distinct pending local -> conflict, no partial PUT, BOTH local items preserved ---
  const srv49 = Array.from({ length: MAX_PROMPT_SNIPPETS - 1 }, (_, i) => mkItem(`srv49_${i}`, `Srv49 ${i}`));
  const loc2 = [mkItem('loc_a', 'Local A'), mkItem('loc_b', 'Local B')];
  const h49 = makeHarness(loc2, true, srv49, false);
  await executeSnippetsRefresh(h49.host);
  assert.equal(h49.putCalls.length, 0, '49+2 overflow must not push a truncated 1-of-2 merge');
  assert.deepEqual(h49.state.snippets, loc2);
  assert.equal(h49.state.pendingSync, true);
  assert.equal(h49.state.synced, false);
  assert.ok(h49.state.syncError && h49.state.syncError.includes('多出 1 条'));
  const cached49 = readCachedPromptSnippetsState(h49.storage);
  assert.equal(cached49.pendingSync, true);
  assert.deepEqual(cached49.snippets, loc2);

  // --- R42-01 (3): Byte-size overflow (>64 KiB compact JSON with <=50 items) -> conflict, no PUT ---
  const bigSrv = Array.from({ length: 20 }, (_, i) => mkItem(`bs_${i}`, `BigS ${i}`, 's'.repeat(1900)));
  const bigLoc = Array.from({ length: 20 }, (_, i) => mkItem(`bl_${i}`, `BigL ${i}`, 'l'.repeat(1900)));
  const hBytes = makeHarness(bigLoc, true, bigSrv, false);
  await executeSnippetsRefresh(hBytes.host);
  assert.equal(hBytes.putCalls.length, 0);
  assert.deepEqual(hBytes.state.snippets, bigLoc);
  assert.equal(hBytes.state.pendingSync, true);
  assert.equal(hBytes.state.synced, false);
  assert.ok(hBytes.state.syncError && hBytes.state.syncError.includes('64 KB'));

  // --- R42-01 (4): Control — 50 custom server + 1 exact duplicate local -> zero loss, converges to synced ---
  const dupLoc = [mkItem('loc_dup', 'Srv 0', 'content-srv_0')];
  const hDup = makeHarness(dupLoc, true, srv50, false);
  await executeSnippetsRefresh(hDup.host);
  assert.equal(hDup.putCalls.length, 0);
  assert.equal(hDup.state.pendingSync, false);
  assert.equal(hDup.state.synced, true);
  assert.equal(hDup.state.syncError, null);
  assert.equal(hDup.state.snippets.length, MAX_PROMPT_SNIPPETS);

  // --- R42-02 Scenario 1: Migration PUT executes on server first with delayed response; concurrent user save [A,B] is blocked so S is never deleted ---
  const itemS = mkItem('srv_s', 'Server S');
  const itemA = mkItem('loc_a', 'Local A');
  const itemB = mkItem('loc_b', 'Local B');
  const hRace1 = makeHarness([itemA], true, [itemS], false);
  let releaseMigrateResponse1: (() => void) | null = null;
  let migrateEntered1: (() => void) | null = null;
  const migrateStarted1 = new Promise<void>((resolve) => {
    migrateEntered1 = resolve;
  });
  let serverExecCount1 = 0;
  hRace1.setPutImpl(async (next) => {
    serverExecCount1 += 1;
    hRace1.putCalls.push(next.map((s) => ({ ...s })));
    hRace1.setServerSnippets(next, false);
    if (serverExecCount1 === 1) {
      migrateEntered1?.();
      await new Promise<void>((resolve) => {
        releaseMigrateResponse1 = resolve;
      });
    }
    return {
      snippets: next.map((s) => ({ ...s })),
      updatedAt: '2026-12-12T12:00:02.000Z',
      isDefault: false,
    };
  });

  const migratePromise1 = executeSnippetsRefresh(hRace1.host);
  await migrateStarted1;
  assert.equal(hRace1.state.syncing, true);
  // Server already applied migration [S, A], response still delayed
  assert.deepEqual(
    hRace1.getServerSnippets().map((s) => s.title),
    ['Server S', 'Local A']
  );

  // User attempts to save [A, B] built from stale pre-migration UI list -> blocked immediately, no second PUT
  const blockedSave1 = await executeSnippetsSave(hRace1.host, [itemA, itemB]);
  assert.equal(blockedSave1.ok, false);
  assert.ok(blockedSave1.error && blockedSave1.error.includes('同步'));
  assert.equal(hRace1.putCalls.length, 1, 'No concurrent PUT may execute during in-flight migration');
  assert.deepEqual(
    hRace1.getServerSnippets().map((s) => s.title),
    ['Server S', 'Local A'],
    'Server S must never be deleted by stale user save'
  );

  // Finish migration -> UI updates to [S, A], then user saves B on top of updated baseline [S, A]
  releaseMigrateResponse1!();
  await migratePromise1;
  assert.equal(hRace1.state.syncing, false);
  assert.equal(hRace1.state.pendingSync, false);
  assert.equal(hRace1.state.synced, true);
  assert.deepEqual(
    hRace1.state.snippets.map((s) => s.title),
    ['Server S', 'Local A']
  );

  const followUpSave1 = await executeSnippetsSave(hRace1.host, [...hRace1.state.snippets, itemB]);
  assert.equal(followUpSave1.ok, true);
  assert.deepEqual(
    hRace1.getServerSnippets().map((s) => s.title),
    ['Server S', 'Local A', 'Local B']
  );
  assert.deepEqual(
    hRace1.state.snippets.map((s) => s.title),
    ['Server S', 'Local A', 'Local B']
  );

  // --- R42-02 Scenario 2: Migration PUT suspended BEFORE server execution; user save cannot overtake & cause reverse-order server overwrite ---
  const hRace2 = makeHarness([itemA], true, [itemS], false);
  let releaseMigrateExec2: (() => void) | null = null;
  let migrateWaiting2: (() => void) | null = null;
  const migrateHeld2 = new Promise<void>((resolve) => {
    migrateWaiting2 = resolve;
  });
  let putAttempt2 = 0;
  hRace2.setPutImpl(async (next) => {
    putAttempt2 += 1;
    if (putAttempt2 === 1) {
      migrateWaiting2?.();
      await new Promise<void>((resolve) => {
        releaseMigrateExec2 = resolve;
      });
    }
    hRace2.putCalls.push(next.map((s) => ({ ...s })));
    hRace2.setServerSnippets(next, false);
    return {
      snippets: next.map((s) => ({ ...s })),
      updatedAt: '2026-12-12T12:00:03.000Z',
      isDefault: false,
    };
  });

  const migratePromise2 = executeSnippetsRefresh(hRace2.host);
  await migrateHeld2;
  assert.equal(hRace2.state.syncing, true);
  // Server still holds [S] because migration PUT has not executed yet
  assert.deepEqual(
    hRace2.getServerSnippets().map((s) => s.title),
    ['Server S']
  );

  // Concurrent user save [A, B] is rejected so it can never overtake migration PUT
  const blockedSave2 = await executeSnippetsSave(hRace2.host, [itemA, itemB]);
  assert.equal(blockedSave2.ok, false);
  assert.equal(putAttempt2, 1, 'User PUT must not be dispatched while migration PUT is pending');

  // Let migration PUT execute & commit, then save [S, A, B], then refresh to prove B is permanently kept
  releaseMigrateExec2!();
  await migratePromise2;
  assert.equal(hRace2.state.pendingSync, false);
  const saveAfterMigrate2 = await executeSnippetsSave(hRace2.host, [...hRace2.state.snippets, itemB]);
  assert.equal(saveAfterMigrate2.ok, true);
  await executeSnippetsRefresh(hRace2.host);
  assert.deepEqual(
    hRace2.state.snippets.map((s) => s.title),
    ['Server S', 'Local A', 'Local B']
  );
  assert.deepEqual(
    hRace2.getServerSnippets().map((s) => s.title),
    ['Server S', 'Local A', 'Local B']
  );

  // --- R42-02 bonus: pendingSync reconcile GET in flight also blocks blind overwrite, whereas non-pending GET still yields to user save ---
  const hGetPending = makeHarness([itemA], true, [itemS], false);
  let releasePendingGet: (() => void) | null = null;
  let pendingGetEntered: (() => void) | null = null;
  const pendingGetStarted = new Promise<void>((resolve) => {
    pendingGetEntered = resolve;
  });
  hGetPending.setGetImpl(async () => {
    pendingGetEntered?.();
    await new Promise<void>((resolve) => {
      releasePendingGet = resolve;
    });
    return { snippets: [itemS], updatedAt: '2026-12-12T12:00:04.000Z', isDefault: false };
  });
  const pendingRefresh = executeSnippetsRefresh(hGetPending.host);
  await pendingGetStarted;
  assert.equal(hGetPending.state.syncing, true);
  const blockedDuringReconcileGet = await executeSnippetsSave(hGetPending.host, [itemA, itemB]);
  assert.equal(blockedDuringReconcileGet.ok, false);
  releasePendingGet!();
  await pendingRefresh;
  assert.deepEqual(
    hGetPending.getServerSnippets().map((s) => s.title),
    ['Server S', 'Local A']
  );

  const hGetNormal = makeHarness([itemS], false, [itemS], false);
  let releaseNormalGet: (() => void) | null = null;
  let normalGetEntered: (() => void) | null = null;
  const normalGetStarted = new Promise<void>((resolve) => {
    normalGetEntered = resolve;
  });
  hGetNormal.setGetImpl(async () => {
    normalGetEntered?.();
    await new Promise<void>((resolve) => {
      releaseNormalGet = resolve;
    });
    return { snippets: [itemS], updatedAt: '2026-12-12T12:00:04.000Z', isDefault: false };
  });
  const normalRefresh = executeSnippetsRefresh(hGetNormal.host);
  await normalGetStarted;
  // Non-pending background GET must NOT block normal user saves and must be invalidated by the save
  const normalSave = await executeSnippetsSave(hGetNormal.host, [itemS, itemB]);
  assert.equal(normalSave.ok, true);
  releaseNormalGet!();
  await normalRefresh;
  assert.deepEqual(
    hGetNormal.state.snippets.map((s) => s.title),
    ['Server S', 'Local B']
  );

  // --- R43-01 (1): 49+2 conflict -> deleting local B reconciles & merges [49 server + A] instead of overwriting server with [A] ---
  const hConflictDelete = makeHarness(loc2, true, srv49, false);
  await executeSnippetsRefresh(hConflictDelete.host);
  assert.equal(hConflictDelete.putCalls.length, 0);
  assert.equal(hConflictDelete.state.pendingSync, true);
  assert.ok(hConflictDelete.state.syncError);

  const deleteBRes = await executeSnippetsSave(hConflictDelete.host, [loc2[0]]);
  assert.equal(deleteBRes.ok, true);
  assert.equal(deleteBRes.mergedWithServer, true);
  assert.equal(deleteBRes.conflict, undefined);
  assert.equal(hConflictDelete.putCalls.length, 1);
  assert.equal(hConflictDelete.putCalls[0].length, MAX_PROMPT_SNIPPETS);
  assert.equal(hConflictDelete.getServerSnippets().length, MAX_PROMPT_SNIPPETS);
  assert.equal(hConflictDelete.getServerSnippets()[0].id, 'srv49_0');
  assert.equal(hConflictDelete.getServerSnippets()[MAX_PROMPT_SNIPPETS - 1].title, 'Local A');
  assert.equal(hConflictDelete.state.snippets.length, MAX_PROMPT_SNIPPETS);
  assert.equal(hConflictDelete.state.pendingSync, false);
  assert.equal(hConflictDelete.state.synced, true);
  assert.equal(hConflictDelete.state.syncError, null);
  const cachedAfterDeleteB = readCachedPromptSnippetsState(hConflictDelete.storage);
  assert.equal(cachedAfterDeleteB.pendingSync, false);
  assert.equal(cachedAfterDeleteB.snippets.length, MAX_PROMPT_SNIPPETS);

  // --- R43-01 (2): 50+2 conflict -> reorder & delete B keep pendingSync with 0 PUTs; deleting last conflicting local item restores 50 server items ---
  const h50Two = makeHarness(loc2, true, srv50, false);
  await executeSnippetsRefresh(h50Two.host);
  assert.equal(h50Two.putCalls.length, 0);
  assert.ok(h50Two.state.syncError && h50Two.state.syncError.includes('多出 2 条'));

  // Reorder [B, A] still conflicts -> updates local list only, never overwrites 50 server items
  const reorderRes = await executeSnippetsSave(h50Two.host, [loc2[1], loc2[0]]);
  assert.equal(reorderRes.ok, true);
  assert.ok(reorderRes.conflict && reorderRes.conflict.includes('多出 2 条'));
  assert.equal(h50Two.putCalls.length, 0);
  assert.equal(h50Two.getServerSnippets().length, MAX_PROMPT_SNIPPETS);
  assert.deepEqual(
    h50Two.state.snippets.map((s) => s.title),
    ['Local B', 'Local A']
  );
  assert.equal(h50Two.state.pendingSync, true);

  // Delete B -> [A] still conflicts (50+1) -> updates local to [A], 0 PUTs, conflict count drops to 1
  const delOneRes = await executeSnippetsSave(h50Two.host, [loc2[0]]);
  assert.equal(delOneRes.ok, true);
  assert.ok(delOneRes.conflict && delOneRes.conflict.includes('多出 1 条'));
  assert.equal(h50Two.putCalls.length, 0);
  assert.equal(h50Two.getServerSnippets().length, MAX_PROMPT_SNIPPETS);
  assert.deepEqual(
    h50Two.state.snippets.map((s) => s.title),
    ['Local A']
  );
  assert.equal(h50Two.state.pendingSync, true);

  // Delete A -> [] fits (0 overflow) -> restores all 50 server items cleanly with 0 PUTs
  const delLastRes = await executeSnippetsSave(h50Two.host, []);
  assert.equal(delLastRes.ok, true);
  assert.equal(delLastRes.mergedWithServer, true);
  assert.equal(h50Two.putCalls.length, 0);
  assert.equal(h50Two.state.snippets.length, MAX_PROMPT_SNIPPETS);
  assert.equal(h50Two.state.pendingSync, false);
  assert.equal(h50Two.state.synced, true);
  assert.equal(h50Two.state.syncError, null);

  // --- R43-01 (3): Explicit overwriteServer (replace-import / reset-to-default) intentionally replaces server and clears conflict ---
  const hOverwrite = makeHarness(loc2, true, srv49, false);
  await executeSnippetsRefresh(hOverwrite.host);
  assert.ok(hOverwrite.state.syncError);
  const replaced = [mkItem('rep_1', 'Replaced')];
  const overwriteRes = await executeSnippetsSave(hOverwrite.host, replaced, { overwriteServer: true });
  assert.equal(overwriteRes.ok, true);
  assert.equal(hOverwrite.putCalls.length, 1);
  assert.deepEqual(hOverwrite.getServerSnippets(), replaced);
  assert.equal(hOverwrite.state.pendingSync, false);
  assert.equal(hOverwrite.state.synced, true);
  assert.equal(hOverwrite.state.syncError, null);

  // --- R43-01 (4): Offline 404 backend with pendingSync=true still falls back locally on subsequent incremental edits ---
  const hOffline404 = makeHarness([itemA], true, [], true);
  hOffline404.setGetImpl(async () => {
    throw new ApiError('Not Found', 404);
  });
  const offlineEdit2 = await executeSnippetsSave(hOffline404.host, [itemA, itemB]);
  assert.equal(offlineEdit2.ok, true);
  assert.equal(offlineEdit2.localOnly, true);
  assert.equal(hOffline404.state.pendingSync, true);
  assert.deepEqual(
    hOffline404.state.snippets.map((s) => s.title),
    ['Local A', 'Local B']
  );
});

test('P2-5: appearance validation, CSS security sanitizer, token compiler, theme pack JSON, safe mode & sync coordinator', async () => {
  // 1. Custom CSS security sanitizer allows legitimate CSS & blocks all exfil / obfuscated bypass attempts
  const safeCss = `
    /* theme tweak (comment mentioning url(https://ignored.example) is harmless) */
    html[data-agent-running="true"] .agy-topbar {
      border-bottom-color: var(--agy-accent);
      background-image: url("data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=");
      clip-path: url(#safe-clip-1);
    }
    .agy-topbar::after {
      content: "/* safe literal string */";
    }
  `;
  const okCss = validateCustomCssSecurity(safeCss);
  assert.equal(okCss.ok, true);

  const blockedCssCases = [
    '@import url("https://evil.example/a.css");',
    '@\\69 mport "https://evil.example/a.css";',
    '@im/*split*/port "https://evil.example/a.css";',
    // R44-01: string-aware lexical bypass vectors (fake comment opener in quotes, /*...*/ inside url())
    '@charset "/*"; @import "/theme.css?bypass";',
    '.a { content: "/*"; } @import "/evil.css";',
    '.agy-app-shell { background-image: url("/*/../api/config?bypass=*/#x"); }',
    '.agy-app-shell { background-image: url(/*/../api/config?bypass=*/#x); }',
    '\\/\\* @import "/evil.css"; \\*\\/',
    'body { content: "unclosed; } @import "/evil.css";',
    'body { content: "line1\nline2"; }',
    'body { background: url("#x)https://evil.example/a.png"); }',
    'body { background: url(#x\\29 https://evil.example/a.png); }',
    'body { background: src("https://evil.example/a.png"); }',
    'body { background: url(https://evil.example/track.png); }',
    'body { background: u\\72 l("https://evil.example/track.png"); }',
    'body { background: u/*x*/rl(//evil.example/track.png); }',
    'body { background: url(/api/status); }',
    'body { background: url(data:text/html;base64,PHNjcmlwdD4=); }',
    'body { background: url(data:image/svg+xml;base64,PHN2Zz4=); }',
    'body { background: image-set("https://evil.example/x.png" 1x); }',
    'body { width: expression(alert(1)); }',
    'body { behavior: url(x.htc); }',
    'body { color: red; } </style><script>alert(1)</script>',
    'body { color: red; } <\\/st\\79 le>',
    'body { background: url(unclosed; }',
    'body { color: red;\0 }',
  ];
  for (const sample of blockedCssCases) {
    const res = validateCustomCssSecurity(sample);
    assert.equal(res.ok, false, `Expected CSS sanitizer to reject: ${sample}`);
  }

  // > 64 KiB CSS rejected with 413
  const hugeCss = `.x { color: red; } /* ${'a'.repeat(MAX_CUSTOM_CSS_BYTES)} */`;
  const hugeRes = validateCustomCssSecurity(hugeCss);
  assert.equal(hugeRes.ok, false);
  if (!hugeRes.ok) assert.equal(hugeRes.status, 413);

  // 2. Strict AppearanceConfig validation & CustomThemeTokens compiler
  const validConfig = validateAppearanceConfigInput({
    preset: 'paper',
    accent: 'emerald',
    chatLayout: 'stream',
    ambientGlow: true,
    viewTransition: false,
    workspaceAccents: { 'agy-webui': 'amber' },
    customTokens: {
      light: { bg: '#fbf1c7', surface: '#f2e5bc', accent: '#b57614' },
      dark: { bg: '#1d2021', surface: '#282828', surfaceAlt: '#3c3836', border: '#504945', accent: '#d79921' },
      radius: '10px',
      fontSans: '"Inter", sans-serif',
    },
    customCss: '.agy-topbar { letter-spacing: 0.01em; }',
    customCssEnabled: true,
  });
  assert.equal(validConfig.ok, true);
  if (validConfig.ok) {
    const compiled = buildCustomTokensCss(validConfig.config.customTokens);
    // R44-05: selectors must outrank html.dark[data-theme-preset="..."] (0,2,1) & aura .agy-topbar (0,3,1)
    assert.ok(compiled.includes('html[data-theme-preset][data-accent] {'));
    assert.ok(compiled.includes('--radius-2xl: 10px;'));
    assert.ok(compiled.includes('--radius-lg: 10px;'));
    assert.ok(compiled.includes('html:not(.dark)[data-theme-preset][data-accent] {'));
    assert.ok(compiled.includes('html.dark[data-theme-preset][data-accent] {'));
    assert.ok(compiled.includes('--color-slate-50: #fbf1c7;'));
    assert.ok(compiled.includes('--color-slate-950: #1d2021;'));
    assert.ok(compiled.includes('--color-slate-800: #3c3836;'));
    assert.ok(compiled.includes('--color-slate-700: #504945;'));
    assert.ok(compiled.includes('--color-indigo-400: #d79921;'));
    assert.ok(compiled.includes('--color-indigo-700: #d79921;'));
    assert.equal(compiled.includes('--color-slate-800: #504945;'), false);
    assert.ok(compiled.includes('html.dark[data-theme-preset][data-accent] .agy-topbar'));

    // R44-06: compact/large font-size must directly override .agy-md (beating parent Tailwind text-sm)
    const indexCss = await fs.readFile(path.resolve('client/index.css'), 'utf8');
    assert.match(indexCss, /html\[data-font-size="compact"\]\s+\.agy-md\s*\{[^}]*font-size:\s*0\.84rem;/);
    assert.match(indexCss, /html\[data-font-size="large"\]\s+\.agy-md\s*\{[^}]*font-size:\s*1rem;/);

    // JSON Theme Pack round-trip
    const exported = serializeAppearanceThemePack(validConfig.config, 'My Gruvbox');
    const reimported = parseAppearanceThemePack(exported);
    assert.equal(reimported.ok, true);
    if (reimported.ok) {
      assert.equal(reimported.name, 'My Gruvbox');
      assert.deepEqual(reimported.config, validConfig.config);
    }
  }

  assert.equal(validateAppearanceConfigInput({ preset: 'unknown' }).ok, false);
  assert.equal(validateAppearanceConfigInput({ customTokens: { dark: { bg: 'url(https://evil)' } } }).ok, false);
  assert.equal(validateAppearanceConfigInput({ customTokens: { dark: { bg: '#fff; color: red' } } }).ok, false);
  assert.equal(validateAppearanceConfigInput({ customTokens: { radius: '10px; background: red' } }).ok, false);
  assert.equal(validateAppearanceConfigInput({ customTokens: { fontSans: 'Arial; }' } }).ok, false);

  // 3. Local appearance legacy migration, workspace accent resolution & safe mode URL detection
  assert.deepEqual(parseLocalAppearancePrefs(null, 'light'), {
    colorMode: 'light',
    fontSize: 'normal',
    contentWidth: 'standard',
    workspaceTransitionStyle: 'zoom',
    workspaceTransitionDurationMs: DEFAULT_WORKSPACE_TRANSITION_MS,
  });
  assert.deepEqual(
    parseLocalAppearancePrefs(
      JSON.stringify({
        colorMode: 'system',
        fontSize: 'large',
        contentWidth: 'wide',
        workspaceTransitionStyle: 'curtain',
        workspaceTransitionDurationMs: 550,
      })
    ),
    {
      colorMode: 'system',
      fontSize: 'large',
      contentWidth: 'wide',
      workspaceTransitionStyle: 'curtain',
      workspaceTransitionDurationMs: 550,
    }
  );
  // Invalid style falls back to 'zoom' and out-of-range duration clamps cleanly to [150, 2000]
  assert.equal(
    parseLocalAppearancePrefs(JSON.stringify({ workspaceTransitionStyle: 'bogus', workspaceTransitionDurationMs: 50 }))
      .workspaceTransitionStyle,
    'zoom'
  );
  assert.equal(clampWorkspaceTransitionDurationMs(40), MIN_WORKSPACE_TRANSITION_MS);
  assert.equal(clampWorkspaceTransitionDurationMs(1800), 1800);
  assert.equal(clampWorkspaceTransitionDurationMs(3500), MAX_WORKSPACE_TRANSITION_MS);
  assert.equal(MAX_WORKSPACE_TRANSITION_MS, 2000);
  assert.equal(DEFAULT_WORKSPACE_TRANSITION_MS, 650);
  assert.deepEqual(
    WORKSPACE_TRANSITION_DURATION_PRESETS.map((p) => [p.label, p.ms]),
    [
      ['敏捷', 350],
      ['舒适', 650],
      ['舒缓', 1250],
    ]
  );
  assert.equal(clampWorkspaceTransitionDurationMs('invalid'), DEFAULT_WORKSPACE_TRANSITION_MS);
  assert.equal(WORKSPACE_TRANSITION_PRESETS.length, 6);
  assert.equal(resolveEffectiveDark('system', true), true);
  assert.equal(resolveEffectiveDark('system', false), false);
  assert.equal(
    resolveEffectiveAccent({ accent: 'indigo', workspaceAccents: { 'agy-webui': 'emerald' } }, 'agy-webui'),
    'emerald'
  );
  assert.equal(
    resolveEffectiveAccent({ accent: 'indigo', workspaceAccents: { 'agy-webui': 'emerald' } }, 'other-repo'),
    'indigo'
  );

  // R49-04: Same-name workspaces (D:/A/web & D:/B/web) MUST bind/switch/unbind independently by stable ID,
  // and legacy basename bindings only resolve/auto-migrate when uniquely matched
  const wsA = { id: 'ws-a11111111111', name: 'web', path: 'D:/A/web' };
  const wsB = { id: 'ws-b22222222222', name: 'web', path: 'D:/B/web' };
  const wsUnique = { id: 'ws-u33333333333', name: 'agy-webui', path: 'D:/Demo/agy-webui' };
  const multiWs = [wsA, wsB, wsUnique];

  let wsMap = applyWorkspaceAccentBinding({}, wsA, 'rose', multiWs);
  assert.deepEqual(wsMap, { [wsA.id]: 'rose' });
  assert.equal(resolveEffectiveAccent({ accent: 'indigo', workspaceAccents: wsMap }, wsA, multiWs), 'rose');
  assert.equal(resolveEffectiveAccent({ accent: 'indigo', workspaceAccents: wsMap }, wsB, multiWs), 'indigo');

  wsMap = applyWorkspaceAccentBinding(wsMap, wsB, 'amber', multiWs);
  assert.deepEqual(wsMap, { [wsA.id]: 'rose', [wsB.id]: 'amber' });
  assert.equal(resolveEffectiveAccent({ accent: 'indigo', workspaceAccents: wsMap }, wsA, multiWs), 'rose');
  assert.equal(resolveEffectiveAccent({ accent: 'indigo', workspaceAccents: wsMap }, wsB, multiWs), 'amber');

  // Unbinding wsA preserves wsB's independent binding
  wsMap = applyWorkspaceAccentBinding(wsMap, wsA, 'default', multiWs);
  assert.deepEqual(wsMap, { [wsB.id]: 'amber' });
  assert.equal(resolveEffectiveAccent({ accent: 'indigo', workspaceAccents: wsMap }, wsA, multiWs), 'indigo');
  assert.equal(resolveEffectiveAccent({ accent: 'indigo', workspaceAccents: wsMap }, wsB, multiWs), 'amber');

  // Display helper disambiguates same-name workspaces via parent segment
  assert.deepEqual(formatWorkspaceAccentDisplay(wsA.id, multiWs), { label: 'A/web', title: 'D:/A/web' });
  assert.deepEqual(formatWorkspaceAccentDisplay(wsB.id, multiWs), { label: 'B/web', title: 'D:/B/web' });
  assert.deepEqual(formatWorkspaceAccentDisplay(wsUnique.id, multiWs), {
    label: 'agy-webui',
    title: 'D:/Demo/agy-webui',
  });

  // Legacy basename fallback & migration: unique "agy-webui" matches & migrates; ambiguous "web" does NOT
  const legacyMap = { 'agy-webui': 'emerald' as const, web: 'cyan' as const };
  assert.equal(resolveWorkspaceAccentBindingKey(legacyMap, wsUnique, multiWs), 'agy-webui');
  assert.equal(resolveEffectiveAccent({ accent: 'indigo', workspaceAccents: legacyMap }, wsUnique, multiWs), 'emerald');
  assert.equal(resolveWorkspaceAccentBindingKey(legacyMap, wsA, multiWs), null);
  assert.equal(resolveEffectiveAccent({ accent: 'indigo', workspaceAccents: legacyMap }, wsA, multiWs), 'indigo');
  assert.equal(resolveEffectiveAccent({ accent: 'indigo', workspaceAccents: legacyMap }, wsB, multiWs), 'indigo');
  const migrated = migrateLegacyWorkspaceAccents(legacyMap, multiWs);
  assert.equal(migrated.changed, true);
  assert.deepEqual(migrated.workspaceAccents, { [wsUnique.id]: 'emerald', web: 'cyan' });
  // Second migration pass is a clean no-op
  assert.equal(migrateLegacyWorkspaceAccents(migrated.workspaceAccents, multiWs).changed, false);

  assert.equal(isSafeThemeMode('?safe-theme=1'), true);
  assert.equal(isSafeThemeMode('?foo=bar&reset-theme=1'), true);
  assert.equal(isSafeThemeMode('?foo=bar'), false);

  // 4. AppearanceSyncCoordinator single-writer lock & 404 pendingSync migration
  const backing = new Map<string, string>();
  const storage: Pick<Storage, 'getItem' | 'setItem'> = {
    getItem: (k) => backing.get(k) ?? null,
    setItem: (k, v) => {
      backing.set(k, v);
    },
  };
  const coord = new AppearanceSyncCoordinator();
  const state = {
    config: cloneAppearanceConfig(DEFAULT_APPEARANCE_CONFIG),
    pendingSync: false,
    synced: false,
  };
  let serverCfg = cloneAppearanceConfig(DEFAULT_APPEARANCE_CONFIG);
  let serverIsDefault = true;
  let serverOffline = true;
  const host: AppearanceSyncHost = {
    coordinator: coord,
    getAppearance: async () => {
      if (serverOffline) throw new ApiError('Not Found', 404);
      return { config: cloneAppearanceConfig(serverCfg), updatedAt: serverIsDefault ? null : '2026-12-12T14:00:00Z', isDefault: serverIsDefault };
    },
    saveAppearance: async (next) => {
      if (serverOffline) throw new ApiError('Not Found', 404);
      serverCfg = cloneAppearanceConfig(next);
      serverIsDefault = false;
      return { config: cloneAppearanceConfig(serverCfg), updatedAt: '2026-12-12T14:00:01Z', isDefault: false };
    },
    readLocalState: () => readCachedAppearanceState(storage),
    getCurrentState: () => ({ config: state.config, pendingSync: state.pendingSync }),
    commitSynced: (next) => {
      state.config = next;
      state.pendingSync = false;
      state.synced = true;
      writeCachedAppearanceConfig(next, storage, { pendingSync: false });
    },
    commitLocalFallback: (next) => {
      state.config = next;
      state.pendingSync = true;
      state.synced = false;
      writeCachedAppearanceConfig(next, storage, { pendingSync: true });
    },
    markUnsynced: (preservePending = false) => {
      if (preservePending) state.pendingSync = true;
      state.synced = false;
    },
    onUnauthorized: () => {},
    getErrorStatus: (err) => (err instanceof ApiError ? err.status : null),
  };

  // Offline 404 save stores locally with pendingSync: true
  const customOffline = cloneAppearanceConfig(DEFAULT_APPEARANCE_CONFIG);
  customOffline.preset = 'oled';
  customOffline.accent = 'rose';
  const offlineRes = await executeAppearanceSave(host, customOffline);
  assert.equal(offlineRes.ok, true);
  assert.equal(offlineRes.localOnly, true);
  assert.equal(state.pendingSync, true);
  assert.equal(readCachedAppearanceState(storage).pendingSync, true);

  // Server upgrades with default config -> refresh auto-migrates local oled/rose config to server
  serverOffline = false;
  await executeAppearanceRefresh(host);
  assert.equal(state.synced, true);
  assert.equal(state.pendingSync, false);
  assert.equal(serverCfg.preset, 'oled');
  assert.equal(serverCfg.accent, 'rose');

  // R44-04: pendingSync local changes MUST still push on refresh even when server already holds non-default config
  serverOffline = true;
  const offlineOverride = cloneAppearanceConfig(DEFAULT_APPEARANCE_CONFIG);
  offlineOverride.preset = 'oled';
  offlineOverride.accent = 'cyan';
  const offlineRes2 = await executeAppearanceSave(host, offlineOverride);
  assert.equal(offlineRes2.ok, true);
  assert.equal(offlineRes2.localOnly, true);
  assert.equal(state.pendingSync, true);

  serverOffline = false;
  serverCfg = { ...cloneAppearanceConfig(DEFAULT_APPEARANCE_CONFIG), preset: 'paper', accent: 'amber' };
  serverIsDefault = false;

  // Transient 500 during push must keep local oled/cyan and pendingSync=true instead of discarding to server paper
  let failPushStatus: number | null = 500;
  const guardedPushHost: AppearanceSyncHost = {
    ...host,
    saveAppearance: async (next) => {
      if (failPushStatus !== null) throw new ApiError(`err ${failPushStatus}`, failPushStatus);
      return host.saveAppearance(next);
    },
  };
  await executeAppearanceRefresh(guardedPushHost);
  assert.equal(state.config.preset, 'oled');
  assert.equal(state.pendingSync, true);
  assert.equal(state.synced, false);
  assert.equal(serverCfg.preset, 'paper');

  // When server accepts PUT, refresh pushes local oled/cyan over non-default server paper
  failPushStatus = null;
  await executeAppearanceRefresh(guardedPushHost);
  assert.equal(state.config.preset, 'oled');
  assert.equal(state.config.accent, 'cyan');
  assert.equal(state.pendingSync, false);
  assert.equal(state.synced, true);
  assert.equal(serverCfg.preset, 'oled');
  assert.equal(serverCfg.accent, 'cyan');

  // Permanent 400 validation error during push adopts server config so client does not wedge forever
  state.config = { ...cloneAppearanceConfig(DEFAULT_APPEARANCE_CONFIG), preset: 'terminal' };
  state.pendingSync = true;
  writeCachedAppearanceConfig(state.config, storage, { pendingSync: true });
  serverCfg = { ...cloneAppearanceConfig(DEFAULT_APPEARANCE_CONFIG), preset: 'paper', accent: 'emerald' };
  serverIsDefault = false;
  failPushStatus = 400;
  await executeAppearanceRefresh(guardedPushHost);
  assert.equal(state.config.preset, 'paper');
  assert.equal(state.pendingSync, false);
  assert.equal(state.synced, true);

  // R44-02: Non-optimistic save (Custom CSS preview confirm) must NOT mutate formal state/cache on PUT 500
  let optimisticCalled = false;
  let markUnsyncedCalled = false;
  const previewBaseConfig = cloneAppearanceConfig(state.config);
  const failedPreviewConfig = cloneAppearanceConfig(state.config);
  failedPreviewConfig.customCss = '.agy-topbar { opacity: 0.5; }';
  failedPreviewConfig.customCssEnabled = true;
  const nonOptimisticHost: AppearanceSyncHost = {
    ...host,
    coordinator: new AppearanceSyncCoordinator(),
    commitOptimistic: (next) => {
      optimisticCalled = true;
      state.config = next;
      state.pendingSync = true;
      writeCachedAppearanceConfig(next, storage, { pendingSync: true });
    },
    markUnsynced: (preservePending = false) => {
      markUnsyncedCalled = true;
      if (preservePending) state.pendingSync = true;
      state.synced = false;
    },
    saveAppearance: async () => {
      throw new ApiError('Internal Server Error', 500);
    },
  };
  const failedPreviewRes = await executeAppearanceSave(nonOptimisticHost, failedPreviewConfig, { optimistic: false });
  assert.equal(failedPreviewRes.ok, false);
  assert.equal(optimisticCalled, false);
  assert.equal(markUnsyncedCalled, false);
  assert.deepEqual(state.config, previewBaseConfig);
  assert.equal(state.pendingSync, false);
  assert.deepEqual(readCachedAppearanceState(storage).config, previewBaseConfig);
  assert.equal(readCachedAppearanceState(storage).pendingSync, false);

  // When PUT succeeds in non-optimistic mode, formal state & storage commit cleanly
  const okPreviewRes = await executeAppearanceSave(
    { ...nonOptimisticHost, saveAppearance: host.saveAppearance },
    failedPreviewConfig,
    { optimistic: false }
  );
  assert.equal(okPreviewRes.ok, true);
  assert.equal(optimisticCalled, false);
  assert.equal(state.config.customCssEnabled, true);
  assert.equal(state.config.customCss, '.agy-topbar { opacity: 0.5; }');
  assert.equal(state.pendingSync, false);

  // R44-02 & R44-03: App.tsx confirms preview non-optimistically and restores safeThemeMode on rollback
  const appSource = await fs.readFile(path.resolve('client/App.tsx'), 'utf8');
  assert.ok(appSource.includes('saveUiAppearance(saveInput, { optimistic: false })'));
  assert.ok(appSource.includes('restoreSafeMode'));
  assert.ok(appSource.includes('if (target?.restoreSafeMode)'));
  // R45-01: TopBar quick preset/accent handlers must use functional updaters instead of cloning stale ui.appearanceConfig
  assert.ok(appSource.includes('handleSaveAppearanceConfig((base) => ({ ...base, preset }), origin)'));
  assert.ok(appSource.includes('handleSaveAppearanceConfig((base) => ({ ...base, accent }), origin)'));
  // R46-02: 10s rollback timer must be anchored to fixed deadlineMs & id (not re-armed on partial config edits)
  assert.ok(appSource.includes('createNextCssPreviewState('));
  assert.ok(appSource.includes('pendingPreviewDeadlineMs'));
  assert.equal(
    /useEffect\(\(\) => \{\s*if \(!pendingCssPreview \|\| confirmingCssPreview\)/.test(appSource),
    false,
    'Rollback timer effect must not depend on whole pendingCssPreview object'
  );
  // R46-03: Full replace / Pause CSS / Clear CSS must terminate unconfirmed preview & restore safeThemeMode
  assert.ok(appSource.includes('shouldEndPreview'));
  assert.ok(appSource.includes('revertPendingCssPreview(pendingCssPreview)'));
  // R47-02: App.tsx passes cssConfirming to AppearanceModal and refuses overlapping previews while confirming
  assert.ok(appSource.includes('cssConfirming={confirmingCssPreview}'));
  assert.ok(appSource.includes('confirmingCssPreviewRef.current'));
  const modalSource = await fs.readFile(path.resolve('client/components/AppearanceModal.tsx'), 'utf8');
  assert.ok(modalSource.includes('{ endCssPreview: true }'));
  assert.ok(modalSource.includes('{ replaceAll: true }'));
  assert.ok(modalSource.includes('disabled={saving || cssConfirming || !cssDraftCheck.ok}'));
  assert.ok(modalSource.includes('disabled={saving || cssConfirming || !packText.trim()}'));

  // R45-01: Interleaving CSS preview confirm (optimistic: false) with concurrent partial edits (accent/preset)
  // Path A: PUT #1 succeeds -> queued accent + preset updaters rebase onto confirmed CSS (neither CSS nor accent/preset lost)
  const r45Initial = cloneAppearanceConfig(DEFAULT_APPEARANCE_CONFIG);
  const r45Css = '.agy-composer { outline: 7px solid red; }';
  const r45State = {
    config: cloneAppearanceConfig(r45Initial),
    pendingSync: false,
    synced: true,
  };
  let r45Server = cloneAppearanceConfig(r45Initial);
  const r45Backing = new Map<string, string>();
  const r45Storage: Pick<Storage, 'getItem' | 'setItem'> = {
    getItem: (k) => r45Backing.get(k) ?? null,
    setItem: (k, v) => {
      r45Backing.set(k, v);
    },
  };
  writeCachedAppearanceConfig(r45Initial, r45Storage, { pendingSync: false });

  const r45Payloads: AppearanceConfig[] = [];
  let r45ActivePuts = 0;
  let r45MaxConcurrentPuts = 0;
  let r45Put1Entered: (() => void) | null = null;
  let r45ReleasePut1: (() => void) | null = null;
  let r45Put1ShouldFailStatus: number | null = null;
  let r45PutCallCount = 0;
  const makeR45Put1Started = () =>
    new Promise<void>((resolve) => {
      r45Put1Entered = resolve;
    });

  const r45Host: AppearanceSyncHost = {
    coordinator: new AppearanceSyncCoordinator(),
    getAppearance: async () => ({
      config: cloneAppearanceConfig(r45Server),
      updatedAt: '2026-12-13T06:00:00Z',
      isDefault: false,
    }),
    saveAppearance: async (next) => {
      r45PutCallCount += 1;
      const callIdx = r45PutCallCount;
      r45ActivePuts += 1;
      r45MaxConcurrentPuts = Math.max(r45MaxConcurrentPuts, r45ActivePuts);
      r45Payloads.push(cloneAppearanceConfig(next));
      try {
        if (callIdx === 1) {
          r45Put1Entered?.();
          await new Promise<void>((resolve) => {
            r45ReleasePut1 = resolve;
          });
          if (r45Put1ShouldFailStatus !== null) {
            throw new ApiError(`err ${r45Put1ShouldFailStatus}`, r45Put1ShouldFailStatus);
          }
        }
        r45Server = cloneAppearanceConfig(next);
        return { config: cloneAppearanceConfig(r45Server), updatedAt: '2026-12-13T06:00:01Z', isDefault: false };
      } finally {
        r45ActivePuts -= 1;
      }
    },
    readLocalState: () => readCachedAppearanceState(r45Storage),
    getCurrentState: () => ({ config: r45State.config, pendingSync: r45State.pendingSync }),
    commitOptimistic: (next) => {
      r45State.config = cloneAppearanceConfig(next);
      r45State.pendingSync = true;
      writeCachedAppearanceConfig(next, r45Storage, { pendingSync: true });
    },
    commitSynced: (next) => {
      r45State.config = cloneAppearanceConfig(next);
      r45State.pendingSync = false;
      r45State.synced = true;
      writeCachedAppearanceConfig(next, r45Storage, { pendingSync: false });
    },
    commitLocalFallback: (next) => {
      r45State.config = cloneAppearanceConfig(next);
      r45State.pendingSync = true;
      r45State.synced = false;
      writeCachedAppearanceConfig(next, r45Storage, { pendingSync: true });
    },
    markUnsynced: (preservePending = false) => {
      if (preservePending) r45State.pendingSync = true;
      r45State.synced = false;
    },
    onUnauthorized: () => {},
    getErrorStatus: (err) => (err instanceof ApiError ? err.status : null),
  };

  const r45CssConfirmCfg = cloneAppearanceConfig(r45Initial);
  r45CssConfirmCfg.customCss = r45Css;
  r45CssConfirmCfg.customCssEnabled = true;

  let put1Started = makeR45Put1Started();
  const confirmP1 = executeAppearanceSave(r45Host, r45CssConfirmCfg, { optimistic: false });
  await put1Started;
  // Unconfirmed CSS must not leak into formal cache while PUT #1 is in flight
  assert.equal(r45State.config.customCssEnabled, false);
  assert.equal(readCachedAppearanceState(r45Storage).config.customCssEnabled, false);

  // User clicks TopBar accent ('rose') and preset ('paper') while CSS confirm PUT #1 is pending
  const accentP2 = executeAppearanceSave(r45Host, (base) => ({ ...base, accent: 'rose' }));
  const presetP3 = executeAppearanceSave(r45Host, (base) => ({ ...base, preset: 'paper' }));
  // Optimistic local state reflects accent/preset without leaking unconfirmed CSS yet
  assert.equal(r45State.config.accent, 'rose');
  assert.equal(r45State.config.preset, 'paper');
  assert.equal(r45State.config.customCssEnabled, false);

  r45ReleasePut1!();
  const [resConfirm1, resAccent2, resPreset3] = await Promise.all([confirmP1, accentP2, presetP3]);
  assert.equal(resConfirm1.ok, true);
  assert.equal(resAccent2.ok, true);
  assert.equal(resPreset3.ok, true);
  assert.equal(r45MaxConcurrentPuts, 1);
  assert.equal(r45Payloads.length, 2);
  assert.equal(r45Payloads[0].customCss, r45Css);
  assert.equal(r45Payloads[0].customCssEnabled, true);
  // PUT #2 MUST preserve the newly confirmed CSS alongside rose + paper
  assert.equal(r45Payloads[1].accent, 'rose');
  assert.equal(r45Payloads[1].preset, 'paper');
  assert.equal(r45Payloads[1].customCss, r45Css);
  assert.equal(r45Payloads[1].customCssEnabled, true);
  assert.equal(r45Server.accent, 'rose');
  assert.equal(r45Server.preset, 'paper');
  assert.equal(r45Server.customCss, r45Css);
  assert.equal(r45Server.customCssEnabled, true);
  assert.equal(r45State.config.customCss, r45Css);
  assert.equal(r45State.config.accent, 'rose');
  assert.equal(r45State.pendingSync, false);
  assert.equal(r45State.synced, true);
  assert.equal(readCachedAppearanceState(r45Storage).config.customCss, r45Css);
  assert.equal(readCachedAppearanceState(r45Storage).config.accent, 'rose');
  assert.equal(readCachedAppearanceState(r45Storage).pendingSync, false);

  // Path B: CSS confirm PUT #1 FAILS (500) while accent ('emerald') is queued ->
  // failed CSS MUST NOT be applied, while emerald still saves cleanly onto pre-preview base
  r45State.config = cloneAppearanceConfig(r45Initial);
  r45State.pendingSync = false;
  r45State.synced = true;
  r45Server = cloneAppearanceConfig(r45Initial);
  writeCachedAppearanceConfig(r45Initial, r45Storage, { pendingSync: false });
  r45Payloads.length = 0;
  r45PutCallCount = 0;
  r45Put1ShouldFailStatus = 500;
  put1Started = makeR45Put1Started();

  const failConfirmP1 = executeAppearanceSave(r45Host, r45CssConfirmCfg, { optimistic: false });
  await put1Started;
  const followAccentP2 = executeAppearanceSave(r45Host, (base) => ({ ...base, accent: 'emerald' }));
  r45ReleasePut1!();
  const [failRes1, followRes2] = await Promise.all([failConfirmP1, followAccentP2]);
  assert.equal(failRes1.ok, false);
  assert.equal(followRes2.ok, true);
  assert.equal(r45Payloads.length, 2);
  assert.equal(r45Payloads[1].accent, 'emerald');
  assert.equal(r45Payloads[1].customCss, '');
  assert.equal(r45Payloads[1].customCssEnabled, false);
  assert.equal(r45Server.accent, 'emerald');
  assert.equal(r45Server.customCss, '');
  assert.equal(r45Server.customCssEnabled, false);
  assert.equal(r45State.config.accent, 'emerald');
  assert.equal(r45State.config.customCss, '');
  assert.equal(r45State.config.customCssEnabled, false);
  assert.equal(readCachedAppearanceState(r45Storage).config.customCssEnabled, false);
  assert.equal(readCachedAppearanceState(r45Storage).pendingSync, false);

  // Path C: CSS confirm PUT #1 hits legacy 404 while accent ('cyan') is queued ->
  // local fallback preserves BOTH confirmed CSS and cyan with pendingSync=true
  r45State.config = cloneAppearanceConfig(r45Initial);
  r45State.pendingSync = false;
  r45State.synced = true;
  writeCachedAppearanceConfig(r45Initial, r45Storage, { pendingSync: false });
  r45Payloads.length = 0;
  r45PutCallCount = 0;
  r45Put1ShouldFailStatus = 404;
  put1Started = makeR45Put1Started();

  const legacyConfirmP1 = executeAppearanceSave(r45Host, r45CssConfirmCfg, { optimistic: false });
  await put1Started;
  const legacyAccentP2 = executeAppearanceSave(r45Host, (base) => ({ ...base, accent: 'cyan' }));
  r45ReleasePut1!();
  const [legacyRes1, legacyRes2] = await Promise.all([legacyConfirmP1, legacyAccentP2]);
  assert.equal(legacyRes1.ok, true);
  assert.equal(legacyRes1.localOnly, true);
  assert.equal(legacyRes2.ok, true);
  assert.equal(legacyRes2.localOnly, true);
  assert.equal(r45State.config.accent, 'cyan');
  assert.equal(r45State.config.customCss, r45Css);
  assert.equal(r45State.config.customCssEnabled, true);
  assert.equal(r45State.pendingSync, true);
  assert.equal(readCachedAppearanceState(r45Storage).config.customCss, r45Css);
  assert.equal(readCachedAppearanceState(r45Storage).config.accent, 'cyan');

  // R46-01: FIFO queue preserves both optimistic partial edits and non-optimistic saves behind an in-flight PUT
  const runR46Scenario = async (
    initialCfg: AppearanceConfig,
    failStatusesByCall: Record<number, number>,
    enqueueWhilePut1InFlight: (h: AppearanceSyncHost) => Promise<Array<{ ok: boolean; localOnly?: boolean; error?: string }>>
  ) => {
    const scState = { config: cloneAppearanceConfig(initialCfg), pendingSync: false, synced: true };
    let scServer = cloneAppearanceConfig(initialCfg);
    const scBacking = new Map<string, string>();
    const scStorage: Pick<Storage, 'getItem' | 'setItem'> = {
      getItem: (k) => scBacking.get(k) ?? null,
      setItem: (k, v) => {
        scBacking.set(k, v);
      },
    };
    writeCachedAppearanceConfig(initialCfg, scStorage, { pendingSync: false });
    const scPayloads: AppearanceConfig[] = [];
    let scCallIdx = 0;
    let scActive = 0;
    let scMaxConcurrent = 0;
    let scEnteredPut1: (() => void) | null = null;
    let scReleasePut1: (() => void) | null = null;
    const scPut1Started = new Promise<void>((resolve) => {
      scEnteredPut1 = resolve;
    });
    const scHost: AppearanceSyncHost = {
      coordinator: new AppearanceSyncCoordinator(),
      getAppearance: async () => ({
        config: cloneAppearanceConfig(scServer),
        updatedAt: '2026-12-13T09:00:00Z',
        isDefault: false,
      }),
      saveAppearance: async (next) => {
        scCallIdx += 1;
        const idx = scCallIdx;
        scActive += 1;
        scMaxConcurrent = Math.max(scMaxConcurrent, scActive);
        scPayloads.push(cloneAppearanceConfig(next));
        try {
          if (idx === 1) {
            scEnteredPut1?.();
            await new Promise<void>((resolve) => {
              scReleasePut1 = resolve;
            });
          }
          const failStatus = failStatusesByCall[idx];
          if (failStatus !== undefined) {
            throw new ApiError(`err ${failStatus}`, failStatus);
          }
          scServer = cloneAppearanceConfig(next);
          return { config: cloneAppearanceConfig(scServer), updatedAt: '2026-12-13T09:00:01Z', isDefault: false };
        } finally {
          scActive -= 1;
        }
      },
      readLocalState: () => readCachedAppearanceState(scStorage),
      getCurrentState: () => ({ config: scState.config, pendingSync: scState.pendingSync }),
      commitOptimistic: (next) => {
        scState.config = cloneAppearanceConfig(next);
        scState.pendingSync = true;
        writeCachedAppearanceConfig(next, scStorage, { pendingSync: true });
      },
      commitSynced: (next) => {
        scState.config = cloneAppearanceConfig(next);
        scState.pendingSync = false;
        scState.synced = true;
        writeCachedAppearanceConfig(next, scStorage, { pendingSync: false });
      },
      commitLocalFallback: (next) => {
        scState.config = cloneAppearanceConfig(next);
        scState.pendingSync = true;
        scState.synced = false;
        writeCachedAppearanceConfig(next, scStorage, { pendingSync: true });
      },
      markUnsynced: (preservePending = false) => {
        if (preservePending) scState.pendingSync = true;
        scState.synced = false;
      },
      onUnauthorized: () => {},
      getErrorStatus: (err) => (err instanceof ApiError ? err.status : null),
    };

    const p1 = executeAppearanceSave(scHost, (base) => ({ ...base, preset: 'paper' }));
    await scPut1Started;
    const followPromise = enqueueWhilePut1InFlight(scHost);
    scReleasePut1!();
    const [res1, followResults] = await Promise.all([p1, followPromise]);
    return {
      res1,
      followResults,
      payloads: scPayloads,
      server: scServer,
      state: scState,
      cached: readCachedAppearanceState(scStorage),
      maxConcurrent: scMaxConcurrent,
    };
  };

  // R46-01 Case 1: safe-mode pause paper -> select rose -> click "disable custom CSS" (optimistic: false)
  // All 3 edits MUST execute in FIFO order and converge to paper + rose + disabled CSS
  const safeInitCfg = {
    ...cloneAppearanceConfig(DEFAULT_APPEARANCE_CONFIG),
    customCss: '.broken { opacity: 0; }',
    customCssEnabled: true,
    customTokens: { radius: '20px' },
  };
  const r46Case1 = await runR46Scenario(safeInitCfg, {}, (h) => {
    const pRose = executeAppearanceSave(h, (base) => ({ ...base, accent: 'rose' }));
    const pDisable = executeAppearanceSave(
      h,
      (base) => ({ ...base, customCssEnabled: false, customTokens: {} }),
      { optimistic: false }
    );
    return Promise.all([pRose, pDisable]);
  });
  assert.equal(r46Case1.maxConcurrent, 1);
  assert.equal(r46Case1.res1.ok, true);
  assert.equal(r46Case1.followResults[0].ok, true);
  assert.equal(r46Case1.followResults[1].ok, true);
  assert.equal(r46Case1.payloads.length, 3);
  assert.equal(r46Case1.server.preset, 'paper');
  assert.equal(r46Case1.server.accent, 'rose');
  assert.equal(r46Case1.server.customCssEnabled, false);
  assert.deepEqual(r46Case1.server.customTokens, {});
  assert.equal(r46Case1.state.config.accent, 'rose');
  assert.equal(r46Case1.state.pendingSync, false);
  assert.equal(r46Case1.cached.config.accent, 'rose');
  assert.equal(r46Case1.cached.config.customCssEnabled, false);

  // R46-01 Case 2a: pause paper -> select rose -> confirm CSS (500) ->
  // confirm fails & rolls back CSS, while paper + rose stays synced on server & cache
  const r46Case2a = await runR46Scenario(DEFAULT_APPEARANCE_CONFIG, { 3: 500 }, (h) => {
    const pRose = executeAppearanceSave(h, (base) => ({ ...base, accent: 'rose' }));
    const pConfirm = executeAppearanceSave(
      h,
      (base) => ({ ...base, customCss: r45Css, customCssEnabled: true }),
      { optimistic: false }
    );
    return Promise.all([pRose, pConfirm]);
  });
  assert.equal(r46Case2a.res1.ok, true);
  assert.equal(r46Case2a.followResults[0].ok, true);
  assert.equal(r46Case2a.followResults[1].ok, false);
  assert.equal(r46Case2a.server.preset, 'paper');
  assert.equal(r46Case2a.server.accent, 'rose');
  assert.equal(r46Case2a.server.customCssEnabled, false);
  assert.equal(r46Case2a.state.config.accent, 'rose');
  assert.equal(r46Case2a.state.config.customCssEnabled, false);
  assert.equal(r46Case2a.cached.config.accent, 'rose');
  assert.equal(r46Case2a.cached.pendingSync, false);

  // R46-01 Case 2b: pause paper -> select rose (500) -> confirm CSS (500) ->
  // failed CSS is NOT persisted, while rose remains locally staged with pendingSync=true
  const r46Case2b = await runR46Scenario(DEFAULT_APPEARANCE_CONFIG, { 2: 500, 3: 500 }, (h) => {
    const pRose = executeAppearanceSave(h, (base) => ({ ...base, accent: 'rose' }));
    const pConfirm = executeAppearanceSave(
      h,
      (base) => ({ ...base, customCss: r45Css, customCssEnabled: true }),
      { optimistic: false }
    );
    return Promise.all([pRose, pConfirm]);
  });
  assert.equal(r46Case2b.followResults[0].ok, false);
  assert.equal(r46Case2b.followResults[1].ok, false);
  assert.equal(r46Case2b.state.config.preset, 'paper');
  assert.equal(r46Case2b.state.config.accent, 'rose');
  assert.equal(r46Case2b.state.config.customCssEnabled, false);
  assert.equal(r46Case2b.state.pendingSync, true);
  assert.equal(r46Case2b.state.synced, false);
  assert.equal(r46Case2b.cached.config.accent, 'rose');
  assert.equal(r46Case2b.cached.config.customCssEnabled, false);
  assert.equal(r46Case2b.cached.pendingSync, true);

  // R46-01 Case 3a: pause paper -> confirm CSS (non-opt) -> THEN select rose (opt) (all 200) ->
  // confirm CSS MUST NOT be cancelled; final state has paper + rose + new CSS
  const r46Case3a = await runR46Scenario(DEFAULT_APPEARANCE_CONFIG, {}, (h) => {
    const pConfirm = executeAppearanceSave(
      h,
      (base) => ({ ...base, customCss: r45Css, customCssEnabled: true }),
      { optimistic: false }
    );
    const pRose = executeAppearanceSave(h, (base) => ({ ...base, accent: 'rose' }));
    return Promise.all([pConfirm, pRose]);
  });
  assert.equal(r46Case3a.res1.ok, true);
  assert.equal(r46Case3a.followResults[0].ok, true);
  assert.equal(r46Case3a.followResults[1].ok, true);
  assert.equal(r46Case3a.payloads.length, 3);
  assert.equal(r46Case3a.payloads[1].customCss, r45Css);
  assert.equal(r46Case3a.payloads[2].customCss, r45Css);
  assert.equal(r46Case3a.payloads[2].accent, 'rose');
  assert.equal(r46Case3a.server.preset, 'paper');
  assert.equal(r46Case3a.server.accent, 'rose');
  assert.equal(r46Case3a.server.customCss, r45Css);
  assert.equal(r46Case3a.server.customCssEnabled, true);
  assert.equal(r46Case3a.cached.pendingSync, false);

  // R46-01 Case 3b: pause paper (200) -> confirm CSS (500) -> THEN select rose (200) ->
  // confirm CSS reports failure and rolls back CSS, while rose still saves onto paper without failed CSS
  const r46Case3b = await runR46Scenario(DEFAULT_APPEARANCE_CONFIG, { 2: 500 }, (h) => {
    const pConfirm = executeAppearanceSave(
      h,
      (base) => ({ ...base, customCss: r45Css, customCssEnabled: true }),
      { optimistic: false }
    );
    const pRose = executeAppearanceSave(h, (base) => ({ ...base, accent: 'rose' }));
    return Promise.all([pConfirm, pRose]);
  });
  assert.equal(r46Case3b.res1.ok, true);
  assert.equal(r46Case3b.followResults[0].ok, false);
  assert.equal(r46Case3b.followResults[1].ok, true);
  assert.equal(r46Case3b.server.preset, 'paper');
  assert.equal(r46Case3b.server.accent, 'rose');
  assert.equal(r46Case3b.server.customCss, '');
  assert.equal(r46Case3b.server.customCssEnabled, false);
  assert.equal(r46Case3b.cached.config.accent, 'rose');
  assert.equal(r46Case3b.cached.config.customCssEnabled, false);
  assert.equal(r46Case3b.cached.pendingSync, false);

  // R47-01: Editing CSS during an unconfirmed Theme Pack preview MUST preserve replaceAll=true
  // so confirming saves paper + rose + 23px radius + updated 7px CSS instead of dropping pack fields
  const r47PackCfg: AppearanceConfig = {
    ...cloneAppearanceConfig(DEFAULT_APPEARANCE_CONFIG),
    preset: 'paper',
    accent: 'rose',
    customTokens: { radius: '23px' },
    customCss: '.agy-composer { outline: 2px solid red; }',
    customCssEnabled: true,
  };
  const r47Preview1 = createNextCssPreviewState({
    id: 1,
    current: null,
    confirming: false,
    safeThemeMode: false,
    nextConfig: r47PackCfg,
    successLabel: '已导入并应用主题包',
    replaceAll: true,
    nowMs: 1_000,
  });
  assert.ok(r47Preview1);
  assert.equal(r47Preview1.replaceAll, true);
  assert.equal(r47Preview1.deadlineMs, 11_000);

  // Reopen workbench (reads activeAppearanceConfig = r47Preview1.config), edit only CSS 2px -> 7px
  const r47EditedCfg = cloneAppearanceConfig(r47Preview1.config);
  r47EditedCfg.customCss = '.agy-composer { outline: 7px solid red; }';
  r47EditedCfg.customCssEnabled = true;
  const r47Preview2 = createNextCssPreviewState({
    id: 2,
    current: r47Preview1,
    confirming: false,
    safeThemeMode: false,
    nextConfig: r47EditedCfg,
    successLabel: '已保存并启用自定义 CSS',
    replaceAll: false,
    nowMs: 3_000,
  });
  assert.ok(r47Preview2);
  assert.equal(r47Preview2.replaceAll, true);
  assert.equal(r47Preview2.deadlineMs, 13_000);

  const r47ConfirmInput = buildCssPreviewConfirmSaveInput(r47Preview2);
  assert.equal(typeof r47ConfirmInput, 'object');
  const r47Resolved = resolveAppearanceSaveInput(r47ConfirmInput, DEFAULT_APPEARANCE_CONFIG);
  assert.equal(r47Resolved.preset, 'paper');
  assert.equal(r47Resolved.accent, 'rose');
  assert.equal(r47Resolved.customTokens.radius, '23px');
  assert.equal(r47Resolved.customCss, '.agy-composer { outline: 7px solid red; }');
  assert.equal(r47Resolved.customCssEnabled, true);

  // Persist through executeAppearanceSave and verify server/state/cache all keep full Theme Pack + updated CSS
  const r47PersistState = {
    config: cloneAppearanceConfig(DEFAULT_APPEARANCE_CONFIG),
    pendingSync: false,
    synced: true,
  };
  let r47ServerCfg = cloneAppearanceConfig(DEFAULT_APPEARANCE_CONFIG);
  const r47Backing = new Map<string, string>();
  const r47Storage: Pick<Storage, 'getItem' | 'setItem'> = {
    getItem: (k) => r47Backing.get(k) ?? null,
    setItem: (k, v) => {
      r47Backing.set(k, v);
    },
  };
  const r47SaveRes = await executeAppearanceSave(
    {
      ...r45Host,
      coordinator: new AppearanceSyncCoordinator(),
      saveAppearance: async (next) => {
        r47ServerCfg = cloneAppearanceConfig(next);
        return { config: cloneAppearanceConfig(r47ServerCfg), updatedAt: '2026-12-13T12:00:00Z', isDefault: false };
      },
      readLocalState: () => readCachedAppearanceState(r47Storage),
      getCurrentState: () => ({ config: r47PersistState.config, pendingSync: r47PersistState.pendingSync }),
      commitSynced: (next) => {
        r47PersistState.config = cloneAppearanceConfig(next);
        r47PersistState.pendingSync = false;
        r47PersistState.synced = true;
        writeCachedAppearanceConfig(next, r47Storage, { pendingSync: false });
      },
    },
    r47ConfirmInput,
    { optimistic: false }
  );
  assert.equal(r47SaveRes.ok, true);
  assert.equal(r47ServerCfg.preset, 'paper');
  assert.equal(r47ServerCfg.accent, 'rose');
  assert.equal(r47ServerCfg.customTokens.radius, '23px');
  assert.equal(r47ServerCfg.customCss, '.agy-composer { outline: 7px solid red; }');
  assert.equal(readCachedAppearanceState(r47Storage).config.customTokens.radius, '23px');

  // Normal CSS edit (without active Theme Pack preview) still emits field-level updater preserving base preset/accent
  const r47NormalCssPreview = createNextCssPreviewState({
    id: 3,
    current: null,
    confirming: false,
    safeThemeMode: false,
    nextConfig: { ...cloneAppearanceConfig(DEFAULT_APPEARANCE_CONFIG), customCss: r45Css, customCssEnabled: true },
    successLabel: '已保存并启用自定义 CSS',
    replaceAll: false,
  });
  assert.ok(r47NormalCssPreview);
  assert.equal(r47NormalCssPreview.replaceAll, false);
  const r47NormalInput = buildCssPreviewConfirmSaveInput(r47NormalCssPreview);
  assert.equal(typeof r47NormalInput, 'function');
  const r47Merged = resolveAppearanceSaveInput(r47NormalInput, {
    ...cloneAppearanceConfig(DEFAULT_APPEARANCE_CONFIG),
    preset: 'terminal',
    accent: 'emerald',
  });
  assert.equal(r47Merged.preset, 'terminal');
  assert.equal(r47Merged.accent, 'emerald');
  assert.equal(r47Merged.customCss, r45Css);

  // R47-02: Starting a second preview while a confirm PUT is in flight MUST be rejected (returns null),
  // and once confirm settles (success exits safe mode, failure restores safe mode) a new preview starts cleanly
  const r47SafePreview = createNextCssPreviewState({
    id: 10,
    current: null,
    confirming: false,
    safeThemeMode: true,
    nextConfig: { ...cloneAppearanceConfig(DEFAULT_APPEARANCE_CONFIG), customCss: r45Css, customCssEnabled: true },
    successLabel: '已保存并启用自定义 CSS',
    replaceAll: false,
    nowMs: 5_000,
  });
  assert.ok(r47SafePreview);
  assert.equal(r47SafePreview.restoreSafeMode, true);
  // While confirm PUT is in flight (confirming=true), overlapping preview #2 is refused
  const blockedOverlap = createNextCssPreviewState({
    id: 11,
    current: r47SafePreview,
    confirming: true,
    safeThemeMode: false,
    nextConfig: { ...cloneAppearanceConfig(DEFAULT_APPEARANCE_CONFIG), customCss: '.agy-composer { outline: 9px solid red; }', customCssEnabled: true },
    successLabel: '已保存并启用自定义 CSS',
    replaceAll: false,
    nowMs: 6_000,
  });
  assert.equal(blockedOverlap, null);
  // After confirm PUT succeeds (safeThemeMode exited & current cleared), next preview has restoreSafeMode=false
  const afterConfirmSuccess = createNextCssPreviewState({
    id: 12,
    current: null,
    confirming: false,
    safeThemeMode: false,
    nextConfig: { ...cloneAppearanceConfig(DEFAULT_APPEARANCE_CONFIG), customCss: '.agy-composer { outline: 9px solid red; }', customCssEnabled: true },
    successLabel: '已保存并启用自定义 CSS',
    replaceAll: false,
    nowMs: 7_000,
  });
  assert.ok(afterConfirmSuccess);
  assert.equal(afterConfirmSuccess.restoreSafeMode, false);
  // After confirm PUT fails (safeThemeMode restored & current cleared), next preview has restoreSafeMode=true
  const afterConfirmFailure = createNextCssPreviewState({
    id: 13,
    current: null,
    confirming: false,
    safeThemeMode: true,
    nextConfig: { ...cloneAppearanceConfig(DEFAULT_APPEARANCE_CONFIG), customCss: '.agy-composer { outline: 9px solid red; }', customCssEnabled: true },
    successLabel: '已保存并启用自定义 CSS',
    replaceAll: false,
    nowMs: 8_000,
  });
  assert.ok(afterConfirmFailure);
  assert.equal(afterConfirmFailure.restoreSafeMode, true);

  // 5. Optimistic 0ms state update + coalescing rapid clicks (only 1 PUT in flight at a time, latest wins)
  const optimisticLog: string[] = [];
  const putLog: string[] = [];
  let releaseFirstPut: (() => void) | null = null;
  let firstPutEntered: (() => void) | null = null;
  const firstPutStarted = new Promise<void>((resolve) => {
    firstPutEntered = resolve;
  });
  let putIdx = 0;
  const rapidHost: AppearanceSyncHost = {
    ...host,
    coordinator: new AppearanceSyncCoordinator(),
    commitOptimistic: (next) => {
      state.config = next;
      state.pendingSync = true;
      optimisticLog.push(`${next.preset}:${next.accent}`);
    },
    saveAppearance: async (next) => {
      putIdx += 1;
      putLog.push(`${next.preset}:${next.accent}`);
      if (putIdx === 1) {
        firstPutEntered?.();
        await new Promise<void>((resolve) => {
          releaseFirstPut = resolve;
        });
      }
      serverCfg = cloneAppearanceConfig(next);
      return { config: cloneAppearanceConfig(next), updatedAt: '2026-12-12T15:00:00Z', isDefault: false };
    },
  };
  const cfg1 = { ...cloneAppearanceConfig(DEFAULT_APPEARANCE_CONFIG), preset: 'paper' as const, accent: 'indigo' as const };
  const cfg2 = { ...cloneAppearanceConfig(DEFAULT_APPEARANCE_CONFIG), preset: 'terminal' as const, accent: 'amber' as const };
  const cfg3 = { ...cloneAppearanceConfig(DEFAULT_APPEARANCE_CONFIG), preset: 'aura' as const, accent: 'emerald' as const };

  const p1 = executeAppearanceSave(rapidHost, cfg1);
  await firstPutStarted;
  // Immediate optimistic update before first PUT resolves
  assert.equal(state.config.preset, 'paper');
  const p2 = executeAppearanceSave(rapidHost, cfg2);
  const p3 = executeAppearanceSave(rapidHost, cfg3);
  // Rapid clicks reflect immediately in UI without waiting for PUT 1, and only 1 PUT is in flight
  assert.equal(state.config.preset, 'aura');
  assert.equal(state.config.accent, 'emerald');
  assert.deepEqual(optimisticLog, ['paper:indigo', 'terminal:amber', 'aura:emerald']);
  assert.deepEqual(putLog, ['paper:indigo']);
  // Overlap GET skipped during in-flight write
  assert.equal(rapidHost.coordinator.beginRefresh(), null);

  releaseFirstPut!();
  const [r1, r2, r3] = await Promise.all([p1, p2, p3]);
  assert.equal(r1.ok, true);
  assert.equal(r2.ok, true);
  assert.equal(r3.ok, true);
  // Intermediate cfg2 was coalesced; server converged directly to latest cfg3 in 2 sequential PUTs
  assert.deepEqual(putLog, ['paper:indigo', 'aura:emerald']);
  assert.equal(serverCfg.preset, 'aura');
  assert.equal(serverCfg.accent, 'emerald');
  assert.equal(state.config.preset, 'aura');
  assert.equal(state.pendingSync, false);

  // R50-01: Legacy workspace-name auto-migration MUST wait until current login's GET /api/appearance sync succeeds
  // so stale localStorage cache never overwrites newer server appearance settings on disk.
  const r50TmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-webui-r5001-'));
  try {
    const r50FilePath = path.join(r50TmpDir, APPEARANCE_FILE_NAME);
    const repoWs = { id: 'ws-repo-111111111111', name: 'repo', path: 'D:/Projects/repo' };
    const r50Workspaces = [repoWs];
    const r50Css = '.agy-topbar { letter-spacing: 1px; }';

    const createR50Harness = (
      initialLocal: AppearanceConfig,
      options: {
        holdGet?: boolean;
        holdFirstPut?: boolean;
        failGetStatus?: number | null;
        failPutStatus?: number | null;
        existingStorage?: Pick<Storage, 'getItem' | 'setItem'>;
      } = {}
    ) => {
      const backingMap = new Map<string, string>();
      const localStore: Pick<Storage, 'getItem' | 'setItem'> = options.existingStorage ?? {
        getItem: (k) => backingMap.get(k) ?? null,
        setItem: (k, v) => {
          backingMap.set(k, v);
        },
      };
      if (!options.existingStorage) {
        writeCachedAppearanceConfig(initialLocal, localStore, { pendingSync: false });
      }
      const initialCached = readCachedAppearanceState(localStore);
      const hState = {
        config: cloneAppearanceConfig(initialCached.config),
        pendingSync: initialCached.pendingSync,
        synced: false,
        syncSeq: 0,
      };
      let putCount = 0;
      const putPayloads: AppearanceConfig[] = [];
      let failPutStatus: number | null = options.failPutStatus ?? null;
      let lastMigratedSig = '';
      let releaseGet: (() => void) | null = null;
      let markGetStarted: (() => void) | null = null;
      const getStarted = new Promise<void>((resolve) => {
        markGetStarted = resolve;
      });
      const getGate = options.holdGet
        ? new Promise<void>((resolve) => {
            releaseGet = resolve;
          })
        : Promise.resolve();
      let releaseFirstPut: (() => void) | null = null;
      let markFirstPutStarted: (() => void) | null = null;
      const firstPutStarted = new Promise<void>((resolve) => {
        markFirstPutStarted = resolve;
      });
      const firstPutGate = options.holdFirstPut
        ? new Promise<void>((resolve) => {
            releaseFirstPut = resolve;
          })
        : Promise.resolve();

      const syncHost: AppearanceSyncHost = {
        coordinator: new AppearanceSyncCoordinator(),
        getAppearance: async () => {
          markGetStarted?.();
          await getGate;
          if (options.failGetStatus) {
            throw new ApiError(`err ${options.failGetStatus}`, options.failGetStatus);
          }
          const latest = new AppearanceStore({ filePath: r50FilePath }).getAppearance();
          return {
            config: cloneAppearanceConfig(latest.config),
            updatedAt: latest.updatedAt,
            isDefault: latest.isDefault,
          };
        },
        saveAppearance: async (next) => {
          putCount += 1;
          putPayloads.push(cloneAppearanceConfig(next));
          if (putCount === 1) {
            markFirstPutStarted?.();
            await firstPutGate;
          }
          if (failPutStatus !== null) {
            throw new ApiError(`err ${failPutStatus}`, failPutStatus);
          }
          const saved = await new AppearanceStore({ filePath: r50FilePath }).saveAppearance(next);
          return {
            config: cloneAppearanceConfig(saved.config),
            updatedAt: saved.updatedAt,
            isDefault: saved.isDefault,
          };
        },
        readLocalState: () => readCachedAppearanceState(localStore),
        getCurrentState: () => ({ config: hState.config, pendingSync: hState.pendingSync }),
        commitOptimistic: (next) => {
          hState.config = cloneAppearanceConfig(next);
          hState.pendingSync = true;
          writeCachedAppearanceConfig(next, localStore, { pendingSync: true });
        },
        commitSynced: (next) => {
          hState.config = cloneAppearanceConfig(next);
          hState.pendingSync = false;
          hState.synced = true;
          hState.syncSeq += 1;
          writeCachedAppearanceConfig(next, localStore, { pendingSync: false });
        },
        commitLocalFallback: (next) => {
          hState.config = cloneAppearanceConfig(next);
          hState.pendingSync = true;
          hState.synced = false;
          writeCachedAppearanceConfig(next, localStore, { pendingSync: true });
        },
        markUnsynced: (preservePending = false) => {
          if (preservePending) hState.pendingSync = true;
          hState.synced = false;
        },
        onUnauthorized: () => {},
        getErrorStatus: (err) => (err instanceof ApiError ? err.status : null),
      };

      const maybeAutoMigrate = async () => {
        if (
          !shouldAutoMigrateLegacyWorkspaceAccents({
            authenticated: true,
            appearanceSynced: hState.synced,
            workspaces: r50Workspaces,
            workspaceAccents: hState.config.workspaceAccents,
            hasPendingCssPreview: false,
            confirmingCssPreview: false,
          })
        ) {
          return false;
        }
        const sig = `${hState.syncSeq}:${JSON.stringify(Object.keys(hState.config.workspaceAccents).sort())}`;
        if (lastMigratedSig === sig) return false;
        lastMigratedSig = sig;
        await executeAppearanceSave(
          syncHost,
          (base) => {
            const nextMig = migrateLegacyWorkspaceAccents(base.workspaceAccents, r50Workspaces);
            return nextMig.changed ? { ...base, workspaceAccents: nextMig.workspaceAccents } : base;
          },
          { optimistic: false, allowLocalFallback: false }
        );
        return true;
      };

      return {
        hState,
        localStore,
        syncHost,
        getStarted,
        releaseGet: () => releaseGet?.(),
        firstPutStarted,
        releaseFirstPut: () => releaseFirstPut?.(),
        setFailPutStatus: (status: number | null) => {
          failPutStatus = status;
        },
        getPutCount: () => putCount,
        getPutPayloads: () => putPayloads,
        maybeAutoMigrate,
      };
    };

    const staleLocalCfg: AppearanceConfig = {
      ...cloneAppearanceConfig(DEFAULT_APPEARANCE_CONFIG),
      preset: 'classic',
      accent: 'indigo',
      customCss: '',
      customCssEnabled: false,
      workspaceAccents: { repo: 'rose' },
    };

    // Case 1: Workspaces arrive BEFORE delayed GET /api/appearance -> zero PUT, server paper/emerald + CSS + ID binding intact
    const serverStore1 = new AppearanceStore({ filePath: r50FilePath });
    await serverStore1.saveAppearance({
      ...cloneAppearanceConfig(DEFAULT_APPEARANCE_CONFIG),
      preset: 'paper',
      accent: 'emerald',
      customCss: r50Css,
      customCssEnabled: true,
      workspaceAccents: { [repoWs.id]: 'amber' },
    });
    const h1 = createR50Harness(staleLocalCfg, { holdGet: true });
    const refreshP1 = executeAppearanceRefresh(h1.syncHost);
    await h1.getStarted;
    assert.equal(h1.hState.synced, false);
    assert.equal(await h1.maybeAutoMigrate(), false, 'Must not migrate before GET /api/appearance completes');
    assert.equal(h1.getPutCount(), 0);
    h1.releaseGet();
    await refreshP1;
    assert.equal(h1.hState.synced, true);
    assert.equal(await h1.maybeAutoMigrate(), false, 'Already ID-keyed server config requires no migration PUT');
    assert.equal(h1.getPutCount(), 0);
    const reloaded1 = new AppearanceStore({ filePath: r50FilePath }).getAppearance().config;
    assert.equal(reloaded1.preset, 'paper');
    assert.equal(reloaded1.accent, 'emerald');
    assert.equal(reloaded1.customCss, r50Css);
    assert.equal(reloaded1.customCssEnabled, true);
    assert.deepEqual(reloaded1.workspaceAccents, { [repoWs.id]: 'amber' });

    // Case 2a: GET /api/appearance returns BEFORE workspaces with server-side legacy basename -> migrates onto latest server config
    const serverStore2a = new AppearanceStore({ filePath: r50FilePath });
    await serverStore2a.saveAppearance({
      ...cloneAppearanceConfig(DEFAULT_APPEARANCE_CONFIG),
      preset: 'paper',
      accent: 'emerald',
      customCss: r50Css,
      customCssEnabled: true,
      workspaceAccents: { repo: 'rose' },
    });
    const h2a = createR50Harness(staleLocalCfg);
    await executeAppearanceRefresh(h2a.syncHost);
    assert.equal(h2a.hState.synced, true);
    assert.equal(await h2a.maybeAutoMigrate(), true);
    assert.equal(h2a.getPutCount(), 1);
    const reloaded2a = new AppearanceStore({ filePath: r50FilePath }).getAppearance().config;
    assert.equal(reloaded2a.preset, 'paper');
    assert.equal(reloaded2a.accent, 'emerald');
    assert.equal(reloaded2a.customCss, r50Css);
    assert.equal(reloaded2a.customCssEnabled, true);
    assert.deepEqual(reloaded2a.workspaceAccents, { [repoWs.id]: 'rose' });

    // Case 2b: Server holds BOTH explicit ID binding and stale legacy key -> migration removes legacy key without clobbering ID binding
    const serverStore2b = new AppearanceStore({ filePath: r50FilePath });
    await serverStore2b.saveAppearance({
      ...cloneAppearanceConfig(DEFAULT_APPEARANCE_CONFIG),
      preset: 'paper',
      accent: 'emerald',
      customCss: r50Css,
      customCssEnabled: true,
      workspaceAccents: { repo: 'rose', [repoWs.id]: 'amber' },
    });
    const h2b = createR50Harness(staleLocalCfg);
    await executeAppearanceRefresh(h2b.syncHost);
    assert.equal(await h2b.maybeAutoMigrate(), true);
    assert.equal(h2b.getPutCount(), 1);
    const reloaded2b = new AppearanceStore({ filePath: r50FilePath }).getAppearance().config;
    assert.equal(reloaded2b.preset, 'paper');
    assert.equal(reloaded2b.accent, 'emerald');
    assert.equal(reloaded2b.customCss, r50Css);
    assert.equal(reloaded2b.customCssEnabled, true);
    assert.deepEqual(reloaded2b.workspaceAccents, { [repoWs.id]: 'amber' });

    // Case 3: GET /api/appearance fails (500 / 404) -> defers auto-migration (0 PUTs), preserves compatible display & server disk state
    for (const errStatus of [500, 404]) {
      const hErr = createR50Harness(staleLocalCfg, { failGetStatus: errStatus });
      await executeAppearanceRefresh(hErr.syncHost);
      assert.equal(hErr.hState.synced, false);
      assert.equal(await hErr.maybeAutoMigrate(), false);
      assert.equal(hErr.getPutCount(), 0);
      assert.equal(resolveEffectiveAccent(hErr.hState.config, repoWs, r50Workspaces), 'rose');
    }
    const reloadedAfterErr = new AppearanceStore({ filePath: r50FilePath }).getAppearance().config;
    assert.equal(reloadedAfterErr.preset, 'paper');
    assert.equal(reloadedAfterErr.accent, 'emerald');
    assert.equal(reloadedAfterErr.customCss, r50Css);
    assert.equal(reloadedAfterErr.customCssEnabled, true);
    assert.deepEqual(reloadedAfterErr.workspaceAccents, { [repoWs.id]: 'amber' });

    // P2-01 (20261214_03): Failed auto-migration PUT (500 / 404) MUST NOT mark localStorage pendingSync=true
    // or overwrite newer appearance settings saved on another device after page reload or visibilitychange foreground sync.
    const legacyServerCfg: AppearanceConfig = {
      ...cloneAppearanceConfig(DEFAULT_APPEARANCE_CONFIG),
      preset: 'classic',
      accent: 'indigo',
      customCss: '',
      customCssEnabled: false,
      workspaceAccents: { repo: 'rose' },
    };
    const otherDeviceCfg: AppearanceConfig = {
      ...cloneAppearanceConfig(DEFAULT_APPEARANCE_CONFIG),
      preset: 'paper',
      accent: 'emerald',
      customCss: r50Css,
      customCssEnabled: true,
      workspaceAccents: { [repoWs.id]: 'amber' },
    };

    // Case 4a: Auto-migration PUT fails 500 -> other device updates server -> page reload MUST NOT overwrite server
    await new AppearanceStore({ filePath: r50FilePath }).saveAppearance(legacyServerCfg);
    const hFailReload = createR50Harness(legacyServerCfg, { failPutStatus: 500 });
    await executeAppearanceRefresh(hFailReload.syncHost);
    assert.equal(await hFailReload.maybeAutoMigrate(), true);
    assert.equal(hFailReload.getPutCount(), 1);
    assert.equal(hFailReload.hState.pendingSync, false);
    assert.equal(readCachedAppearanceState(hFailReload.localStore).pendingSync, false);
    assert.deepEqual(readCachedAppearanceState(hFailReload.localStore).config.workspaceAccents, { repo: 'rose' });
    assert.equal(resolveEffectiveAccent(hFailReload.hState.config, repoWs, r50Workspaces), 'rose');

    // Another device saves newer paper/emerald + CSS + ID-keyed amber
    await new AppearanceStore({ filePath: r50FilePath }).saveAppearance(otherDeviceCfg);

    // Reload original page (reads persisted localStore from failed migration tab)
    const hReloadedTab = createR50Harness(legacyServerCfg, { existingStorage: hFailReload.localStore });
    assert.equal(hReloadedTab.hState.pendingSync, false);
    await executeAppearanceRefresh(hReloadedTab.syncHost);
    assert.equal(await hReloadedTab.maybeAutoMigrate(), false);
    assert.equal(hReloadedTab.getPutCount(), 0, 'Reload after failed migration must not push stale classic config');
    const diskAfterReload = new AppearanceStore({ filePath: r50FilePath }).getAppearance().config;
    assert.equal(diskAfterReload.preset, 'paper');
    assert.equal(diskAfterReload.accent, 'emerald');
    assert.equal(diskAfterReload.customCss, r50Css);
    assert.equal(diskAfterReload.customCssEnabled, true);
    assert.deepEqual(diskAfterReload.workspaceAccents, { [repoWs.id]: 'amber' });

    // Case 4b: Auto-migration PUT fails 500 -> other device updates server -> same-tab foreground sync (visibilitychange)
    await new AppearanceStore({ filePath: r50FilePath }).saveAppearance(legacyServerCfg);
    const hFailFg = createR50Harness(legacyServerCfg, { failPutStatus: 500 });
    await executeAppearanceRefresh(hFailFg.syncHost);
    assert.equal(await hFailFg.maybeAutoMigrate(), true);
    assert.equal(hFailFg.getPutCount(), 1);
    assert.equal(hFailFg.hState.pendingSync, false);

    // Another device updates server; original tab returns to foreground
    await new AppearanceStore({ filePath: r50FilePath }).saveAppearance(otherDeviceCfg);
    hFailFg.setFailPutStatus(null);
    await executeAppearanceRefresh(hFailFg.syncHost);
    assert.equal(await hFailFg.maybeAutoMigrate(), false);
    assert.equal(hFailFg.getPutCount(), 1, 'Foreground refresh must adopt other-device config with zero overwrite PUT');
    assert.equal(hFailFg.hState.config.preset, 'paper');
    assert.equal(hFailFg.hState.config.accent, 'emerald');
    assert.equal(hFailFg.hState.config.customCss, r50Css);
    assert.equal(hFailFg.hState.config.customCssEnabled, true);
    assert.deepEqual(hFailFg.hState.config.workspaceAccents, { [repoWs.id]: 'amber' });
    const diskAfterFg = new AppearanceStore({ filePath: r50FilePath }).getAppearance().config;
    assert.equal(diskAfterFg.preset, 'paper');
    assert.equal(diskAfterFg.accent, 'emerald');
    assert.equal(diskAfterFg.customCss, r50Css);
    assert.equal(diskAfterFg.customCssEnabled, true);
    assert.deepEqual(diskAfterFg.workspaceAccents, { [repoWs.id]: 'amber' });

    // Case 4c: Auto-migration PUT fails 500 -> server recovers with legacy key still present -> next server sync re-evaluates & migrates
    await new AppearanceStore({ filePath: r50FilePath }).saveAppearance(legacyServerCfg);
    const hRetryNextSync = createR50Harness(legacyServerCfg, { failPutStatus: 500 });
    await executeAppearanceRefresh(hRetryNextSync.syncHost);
    assert.equal(await hRetryNextSync.maybeAutoMigrate(), true);
    assert.equal(hRetryNextSync.getPutCount(), 1);
    // Without a new server sync, repeated effect runs do NOT spam retries
    assert.equal(await hRetryNextSync.maybeAutoMigrate(), false);
    assert.equal(hRetryNextSync.getPutCount(), 1);
    // Server recovers and foreground refresh pulls fresh config (bumping syncSeq) -> migration succeeds once
    hRetryNextSync.setFailPutStatus(null);
    await executeAppearanceRefresh(hRetryNextSync.syncHost);
    assert.equal(await hRetryNextSync.maybeAutoMigrate(), true);
    assert.equal(hRetryNextSync.getPutCount(), 2);
    const diskAfterRetry = new AppearanceStore({ filePath: r50FilePath }).getAppearance().config;
    assert.deepEqual(diskAfterRetry.workspaceAccents, { [repoWs.id]: 'rose' });

    // Case 4d: Auto-migration PUT 404 never stages pendingSync=true, while a real user edit failing 500 still retries on refresh
    await new AppearanceStore({ filePath: r50FilePath }).saveAppearance(legacyServerCfg);
    const h404AndUserRetry = createR50Harness(legacyServerCfg, { failPutStatus: 404 });
    await executeAppearanceRefresh(h404AndUserRetry.syncHost);
    assert.equal(await h404AndUserRetry.maybeAutoMigrate(), true);
    assert.equal(h404AndUserRetry.hState.pendingSync, false);
    assert.equal(readCachedAppearanceState(h404AndUserRetry.localStore).pendingSync, false);

    // Real user edit fails 500 -> keeps pendingSync=true and pushes cleanly on next refresh
    h404AndUserRetry.setFailPutStatus(500);
    const realEditFail = await executeAppearanceSave(h404AndUserRetry.syncHost, (base) => ({
      ...base,
      preset: 'oled',
      accent: 'cyan',
    }));
    assert.equal(realEditFail.ok, false);
    assert.equal(h404AndUserRetry.hState.pendingSync, true);
    assert.equal(readCachedAppearanceState(h404AndUserRetry.localStore).pendingSync, true);
    h404AndUserRetry.setFailPutStatus(null);
    await executeAppearanceRefresh(h404AndUserRetry.syncHost);
    assert.equal(h404AndUserRetry.hState.pendingSync, false);
    const diskAfterUserRetry = new AppearanceStore({ filePath: r50FilePath }).getAppearance().config;
    assert.equal(diskAfterUserRetry.preset, 'oled');
    assert.equal(diskAfterUserRetry.accent, 'cyan');

    // P3-01 (20261214_04): Clicking chip remove ("×") on a unique legacy workspace name while auto-migration
    // PUT #1 is in flight MUST still remove the migrated workspace.id binding upon FIFO rebase (no resurrection).
    await new AppearanceStore({ filePath: r50FilePath }).saveAppearance(legacyServerCfg);
    const hInFlightRemove = createR50Harness(legacyServerCfg, { holdFirstPut: true });
    await executeAppearanceRefresh(hInFlightRemove.syncHost);
    const migPromise = hInFlightRemove.maybeAutoMigrate();
    await hInFlightRemove.firstPutStarted;

    // While migration PUT #1 (repo -> repoWs.id) is paused, user clicks "×" on legacy chip 'repo'
    assert.deepEqual(hInFlightRemove.hState.config.workspaceAccents, { repo: 'rose' });
    const removeRepoUpdater = buildRemoveWorkspaceAccentUpdater(
      'repo',
      hInFlightRemove.hState.config.workspaceAccents,
      r50Workspaces
    );
    const removePromise = executeAppearanceSave(hInFlightRemove.syncHost, (base) => ({
      ...base,
      workspaceAccents: removeRepoUpdater(base.workspaceAccents),
    }));
    // Optimistic state immediately clears chip and falls back to global accent
    assert.deepEqual(hInFlightRemove.hState.config.workspaceAccents, {});
    assert.equal(resolveEffectiveAccent(hInFlightRemove.hState.config, repoWs, r50Workspaces), 'indigo');

    // Release migration PUT #1 -> both PUT #1 (migration) and PUT #2 (rebased removal) complete
    hInFlightRemove.releaseFirstPut();
    const [migDidRun, removeRes] = await Promise.all([migPromise, removePromise]);
    assert.equal(migDidRun, true);
    assert.equal(removeRes.ok, true);
    const payloads = hInFlightRemove.getPutPayloads();
    assert.equal(payloads.length, 2);
    assert.deepEqual(payloads[0].workspaceAccents, { [repoWs.id]: 'rose' });
    assert.deepEqual(payloads[1].workspaceAccents, {}, 'Second PUT must remove migrated workspace.id binding');
    assert.deepEqual(hInFlightRemove.hState.config.workspaceAccents, {});
    assert.equal(resolveEffectiveAccent(hInFlightRemove.hState.config, repoWs, r50Workspaces), 'indigo');
    assert.deepEqual(readCachedAppearanceState(hInFlightRemove.localStore).config.workspaceAccents, {});
    assert.equal(readCachedAppearanceState(hInFlightRemove.localStore).pendingSync, false);
    const diskAfterInFlightRemove = new AppearanceStore({ filePath: r50FilePath }).getAppearance().config;
    assert.deepEqual(diskAfterInFlightRemove.workspaceAccents, {});

    // Ambiguous duplicate names and shadowed legacy keys alongside explicit ID bindings keep safe literal removal
    const ambigAccents = { web: 'cyan' as const, [wsA.id]: 'rose' as const, [wsB.id]: 'amber' as const };
    assert.equal(resolveWorkspaceAccentRemovalTarget('web', ambigAccents, multiWs), null);
    assert.deepEqual(
      buildRemoveWorkspaceAccentUpdater('web', ambigAccents, multiWs)(ambigAccents),
      { [wsA.id]: 'rose', [wsB.id]: 'amber' }
    );
    assert.equal(resolveWorkspaceAccentRemovalTarget(wsA.id, ambigAccents, multiWs)?.id, wsA.id);
    assert.deepEqual(
      buildRemoveWorkspaceAccentUpdater(wsA.id, ambigAccents, multiWs)(ambigAccents),
      { web: 'cyan', [wsB.id]: 'amber' }
    );
    const shadowedAccents = { repo: 'rose' as const, [repoWs.id]: 'amber' as const };
    assert.equal(resolveWorkspaceAccentRemovalTarget('repo', shadowedAccents, r50Workspaces), null);
    assert.deepEqual(
      buildRemoveWorkspaceAccentUpdater('repo', shadowedAccents, r50Workspaces)(shadowedAccents),
      { [repoWs.id]: 'amber' }
    );
    assert.equal(resolveWorkspaceAccentRemovalTarget(repoWs.id, shadowedAccents, r50Workspaces)?.id, repoWs.id);
    assert.deepEqual(
      buildRemoveWorkspaceAccentUpdater(repoWs.id, shadowedAccents, r50Workspaces)(shadowedAccents),
      {}
    );
  } finally {
    await fs.rm(r50TmpDir, { recursive: true, force: true });
  }

  // 6. Composer 3-state hysteresis layout state machine
  let layout = INITIAL_COMPOSER_LAYOUT_STATE;
  // State 1 -> State 2 (short single line stays compact single-row pill)
  layout = resolveComposerLayoutState(layout, { text: '字数较少', attachmentCount: 0, visuallyWrapped: false });
  assert.deepEqual(layout, { expanded: false, tall: false });
  // Trigger State 3 via visual wrap
  layout = resolveComposerLayoutState(layout, { text: '一段很长的单行文本触发折行', attachmentCount: 0, visuallyWrapped: true });
  assert.deepEqual(layout, { expanded: true, tall: false });
  // Hysteresis lock: deleting characters (even down to 1 char, no wrap) MUST stay in State 3
  const tallState = { ...layout, tall: true };
  const afterTrim = resolveComposerLayoutState(tallState, { text: '字', attachmentCount: 0, visuallyWrapped: false });
  assert.deepEqual(afterTrim, { expanded: true, tall: true });
  // Only completely clearing text + attachments resets to State 1 (including clearing tall mode)
  const afterClear = resolveComposerLayoutState(afterTrim, { text: '', attachmentCount: 0, visuallyWrapped: false });
  assert.deepEqual(afterClear, { expanded: false, tall: false });
  // Trigger State 3 via explicit newline or attachments
  assert.deepEqual(
    resolveComposerLayoutState(INITIAL_COMPOSER_LAYOUT_STATE, { text: 'a\nb', attachmentCount: 0, visuallyWrapped: false }),
    { expanded: true, tall: false }
  );
  assert.deepEqual(
    resolveComposerLayoutState(INITIAL_COMPOSER_LAYOUT_STATE, { text: '', attachmentCount: 1, visuallyWrapped: false }),
    { expanded: true, tall: false }
  );
});

test('P2-5: AppearanceStore atomic persistence & GET/PUT /api/appearance validation + Cookie CSRF enforcement', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-webui-appearance-'));
  const filePath = path.join(tmpDir, APPEARANCE_FILE_NAME);
  try {
    const store = new AppearanceStore({ filePath });
    const init = store.getAppearance();
    assert.equal(init.isDefault, true);
    assert.equal(init.config.preset, 'classic');

    // Save valid custom appearance and verify reload persistence
    const saved = store.saveAppearance({
      preset: 'terminal',
      accent: 'emerald',
      chatLayout: 'stream',
      ambientGlow: false,
      viewTransition: true,
      workspaceAccents: { demo: 'cyan' },
      customTokens: { dark: { bg: '#050807' } },
      customCss: '.agy-topbar { opacity: 0.98; }',
      customCssEnabled: true,
    });
    assert.equal(saved.isDefault, false);
    assert.equal(saved.config.preset, 'terminal');

    const reloaded = new AppearanceStore({ filePath });
    assert.equal(reloaded.getAppearance().isDefault, false);
    assert.equal(reloaded.getAppearance().config.accent, 'emerald');
    assert.equal(reloaded.getAppearance().config.customCssEnabled, true);

    // Reject unsafe CSS & preserve in-memory state
    assert.throws(
      () => store.saveAppearance({ customCss: '@import "https://evil.example/x.css";', customCssEnabled: true }),
      (err: unknown) => err instanceof AppearanceStoreError && err.statusCode === 400
    );
    assert.equal(store.getAppearance().config.preset, 'terminal');

    // Corrupt file falls back gracefully
    const corruptPath = path.join(tmpDir, 'corrupt.json');
    await fs.writeFile(corruptPath, '{bad json', 'utf8');
    const corruptStore = new AppearanceStore({ filePath: corruptPath });
    assert.equal(corruptStore.getAppearance().isDefault, true);

    // HTTP routes + Cookie CSRF protection
    const token = 'appearance-route-token-1234567890';
    const auth = new AuthService(token, 'off');
    const routeStore = new AppearanceStore({ filePath: path.join(tmpDir, 'route-appearance.json') });
    const app = express();
    app.use(express.json({ limit: '2mb' }));
    app.use(
      '/api',
      createApiRouter({
        config: {
          host: '127.0.0.1',
          port: 0,
          authToken: token,
          authTokenFile: path.join(tmpDir, '.token'),
          agyBin: 'agy',
          agySettingsPath: path.join(tmpDir, 'settings.json'),
          applyCliPermissions: false,
          processPerSession: false,
          projectRoot: tmpDir,
          childEnv: {},
          trustProxy: 'off',
          allowedOrigins: [],
          authGlobalMaxFailures: 20,
          authGlobalWindowMs: 60_000,
          extraLogDirs: [],
          enableSelfUpdate: false,
          updateCheckCacheTtlSec: 1800,
        } as unknown as ServerConfig,
        auth,
        acp: { getStatus: () => ({ connected: true, version: '1.5.29', serverName: 'agy' }) } as unknown as AcpClient,
        cli: {} as unknown as CliBridge,
        workspaces: { listTrusted: () => [] } as unknown as WorkspaceService,
        sessions: {} as unknown as SessionManager,
        appearance: routeStore,
      })
    );

    const server = await new Promise<http.Server>((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });
    try {
      const addr = server.address();
      assert.ok(addr && typeof addr === 'object');
      const base = `http://127.0.0.1:${addr.port}`;

      const loginRes = await fetch(`${base}/api/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ token }),
      });
      assert.equal(loginRes.status, 200);
      const setCookie = loginRes.headers.get('set-cookie') || '';
      const cookieHeader = setCookie.split(';')[0];

      // GET /api/appearance -> 200 default
      const getInit = await fetch(`${base}/api/appearance`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      assert.equal(getInit.status, 200);
      const initBody = (await getInit.json()) as { isDefault: boolean; config: AppearanceConfig };
      assert.equal(initBody.isDefault, true);

      // Cross-origin Cookie PUT -> 403 CSRF rejection
      const csrfRes = await fetch(`${base}/api/appearance`, {
        method: 'PUT',
        headers: {
          Cookie: cookieHeader,
          Origin: 'https://evil.example.com',
          'Sec-Fetch-Site': 'cross-site',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ config: { preset: 'oled' } }),
      });
      assert.equal(csrfRes.status, 403);
      assert.equal(routeStore.getAppearance().isDefault, true);

      // Same-origin Cookie PUT -> 200 persisted
      const okPut = await fetch(`${base}/api/appearance`, {
        method: 'PUT',
        headers: {
          Cookie: cookieHeader,
          Origin: base,
          'Sec-Fetch-Site': 'same-origin',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ config: { preset: 'aura', accent: 'cyan', chatLayout: 'stream' } }),
      });
      assert.equal(okPut.status, 200);
      const putBody = (await okPut.json()) as { isDefault: boolean; config: AppearanceConfig };
      assert.equal(putBody.isDefault, false);
      assert.equal(putBody.config.preset, 'aura');
      assert.equal(putBody.config.accent, 'cyan');

      // Unsafe CSS PUT -> 400
      const badCssPut = await fetch(`${base}/api/appearance`, {
        method: 'PUT',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          config: { customCss: 'body { background: url(https://evil.example/a.png); }', customCssEnabled: true },
        }),
      });
      assert.equal(badCssPut.status, 400);

      // Oversized CSS PUT -> 413
      const bigCssPut = await fetch(`${base}/api/appearance`, {
        method: 'PUT',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          config: { customCss: `/* ${'x'.repeat(MAX_CUSTOM_CSS_BYTES + 10)} */`, customCssEnabled: true },
        }),
      });
      assert.equal(bigCssPut.status, 413);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('Markdown safe HTML whitelist transformer, Shields badge parser, and workspace image route security', async () => {
  // 1. Shields.io badge parsing (offline rendering without relaxing CSP)
  const nodeBadge = parseShieldsBadge(
    'https://img.shields.io/badge/Node.js-20.19%2B%20%7C%2022.13%2B%20%7C%2024%2B-339933?style=flat-square&logo=node.js&logoColor=white',
    'Node.js 20.19+'
  );
  assert.deepEqual(nodeBadge, {
    label: 'Node.js',
    message: '20.19+ | 22.13+ | 24+',
    colorHex: '#339933',
  });
  const protoBadge = parseShieldsBadge(
    'https://img.shields.io/badge/Protocol-Official%20ACP-4f46e5?style=flat-square'
  );
  assert.deepEqual(protoBadge, {
    label: 'Protocol',
    message: 'Official ACP',
    colorHex: '#4f46e5',
  });
  const hyphenBadge = parseShieldsBadge('https://img.shields.io/badge/build--status-passing_ok-brightgreen');
  assert.deepEqual(hyphenBadge, {
    label: 'build-status',
    message: 'passing ok',
    colorHex: '#4c1',
  });
  assert.equal(parseShieldsBadge('https://example.com/image.png', 'pic'), null);

  // 2. Safe HTML URL & attribute sanitization
  assert.equal(sanitizeSafeHtmlUrl('./README.md'), './README.md');
  assert.equal(sanitizeSafeHtmlUrl('docs/assets/desktop-light.png'), 'docs/assets/desktop-light.png');
  assert.equal(sanitizeSafeHtmlUrl('https://github.com/kjqg-cn/agy-webui'), 'https://github.com/kjqg-cn/agy-webui');
  assert.equal(sanitizeSafeHtmlUrl('javascript:alert(1)'), null);
  assert.equal(sanitizeSafeHtmlUrl('java\nscript:alert(1)'), null);
  assert.equal(sanitizeSafeHtmlUrl('data:text/html,<script>alert(1)</script>'), null);
  assert.equal(sanitizeSafeHtmlUrl('//evil.example/a.png'), null);

  const tdProps = sanitizeHtmlElementProperties('td', {
    align: 'CENTER',
    width: '36%',
    colspan: '2',
    onclick: 'alert(1)',
    style: 'color:red',
  });
  assert.deepEqual(tdProps, { dataAlign: 'center', colSpan: 2, width: '36%' });

  const sourceProps = sanitizeHtmlElementProperties('source', {
    media: '(prefers-color-scheme: dark)',
    srcset: 'docs/assets/desktop-dark.png 2x',
    onerror: 'alert(1)',
  });
  assert.deepEqual(sourceProps, {
    dataMedia: '(prefers-color-scheme: dark)',
    dataSrcset: 'docs/assets/desktop-dark.png',
  });

  // 3. Tree transformer: paired open/close tags, comments, dangerous block stripping, and non-HTML placeholder preservation
  const fakeBlockParser = (): SimpleDomNodeLike[] => [
    {
      nodeType: 1,
      nodeName: 'DIV',
      attributes: [
        { name: 'align', value: 'center' },
        { name: 'onclick', value: 'alert(1)' },
      ],
      childNodes: [
        {
          nodeType: 1,
          nodeName: 'SCRIPT',
          childNodes: [{ nodeType: 3, nodeName: '#text', textContent: 'alert(1)' }],
        },
        {
          nodeType: 1,
          nodeName: 'IMG',
          attributes: [
            { name: 'src', value: 'public/icon.svg' },
            { name: 'width', value: '64' },
            { name: 'onerror', value: 'alert(1)' },
          ],
        },
        {
          nodeType: 1,
          nodeName: 'A',
          attributes: [{ name: 'href', value: 'javascript:alert(1)' }],
          childNodes: [{ nodeType: 3, nodeName: '#text', textContent: 'bad-link' }],
        },
      ],
    },
  ];

  const tree: HastRootNode = {
    type: 'root',
    children: [
      { type: 'raw', value: '<!-- internal comment -->' },
      { type: 'raw', value: '<div align="center"><script>alert(1)</script><img src="public/icon.svg" width="64" onerror="alert(1)" /></div>' },
      { type: 'raw', value: '<details open>' },
      { type: 'raw', value: '<summary>' },
      { type: 'text', value: 'More' },
      { type: 'raw', value: '</summary>' },
      { type: 'element', tagName: 'p', properties: {}, children: [{ type: 'text', value: 'Body' }] },
      { type: 'raw', value: '</details>' },
      { type: 'raw', value: '<br />' },
      // Technical placeholder tag MUST remain raw/text (never swallowed)
      { type: 'raw', value: '<Tailscale-IP>' },
    ],
  };

  transformSafeHtmlTree(tree, fakeBlockParser);
  // Comment removed, 4 remaining top-level nodes: div, details, br, raw(<Tailscale-IP>)
  assert.equal(tree.children.length, 4);

  const divNode = tree.children[0] as HastElementNode;
  assert.equal(divNode.type, 'element');
  assert.equal(divNode.tagName, 'div');
  assert.deepEqual(divNode.properties, { dataAlign: 'center' });
  // Script subtree stripped; img + a retained without dangerous attrs/href
  assert.equal(divNode.children.length, 2);
  const imgNode = divNode.children[0] as HastElementNode;
  assert.equal(imgNode.tagName, 'img');
  assert.deepEqual(imgNode.properties, { src: 'public/icon.svg', width: '64' });
  const aNode = divNode.children[1] as HastElementNode;
  assert.equal(aNode.tagName, 'a');
  assert.equal('href' in aNode.properties, false);

  const detailsNode = tree.children[1] as HastElementNode;
  assert.equal(detailsNode.tagName, 'details');
  assert.equal(detailsNode.properties.open, true);
  assert.equal((detailsNode.children[0] as HastElementNode).tagName, 'summary');

  const brNode = tree.children[2] as HastElementNode;
  assert.equal(brNode.tagName, 'br');

  const placeholderNode = tree.children[3];
  assert.equal(placeholderNode.type, 'raw');
  assert.equal(placeholderNode.value, '<Tailscale-IP>');

  // 3b. R44-07: Real ReactMarkdown + remark-gfm + rehypeSafeHtml end-to-end rendering for
  // multi-tag unbalanced raw HTML blocks (standard GitHub <details> with blank lines & nesting)
  const renderSafeMd = (md: string) =>
    renderToStaticMarkup(
      React.createElement(
        ReactMarkdown,
        { remarkPlugins: [remarkGfm], rehypePlugins: [rehypeSafeHtml] },
        md
      )
    );

  const detailsHtml = renderSafeMd('<details>\n<summary>More</summary>\n\n**hidden body**\n\n</details>');
  assert.match(detailsHtml, /<details>[\s\S]*<summary>More<\/summary>[\s\S]*<p><strong>hidden body<\/strong><\/p>[\s\S]*<\/details>/);
  assert.equal(detailsHtml.includes('&lt;/details&gt;'), false);

  const nestedDetailsHtml = renderSafeMd(
    '<details open>\n<summary>Outer</summary>\n\n<details>\n<summary>Inner</summary>\n\n**inner text**\n\n</details>\n\n</details>'
  );
  assert.match(
    nestedDetailsHtml,
    /<details open="">[\s\S]*<summary>Outer<\/summary>[\s\S]*<details>[\s\S]*<summary>Inner<\/summary>[\s\S]*<strong>inner text<\/strong>[\s\S]*<\/details>[\s\S]*<\/details>/
  );
  assert.equal(nestedDetailsHtml.includes('&lt;/details&gt;'), false);

  // Dangerous <script> inside unbalanced <details> raw block MUST be stripped cleanly
  const xssDetailsHtml = renderSafeMd(
    '<details>\n<summary>Safe<script>alert(1)</script></summary>\n\n**clean body**\n\n</details>'
  );
  assert.match(xssDetailsHtml, /<details>[\s\S]*<summary>Safe<\/summary>[\s\S]*<strong>clean body<\/strong>[\s\S]*<\/details>/);
  assert.equal(xssDetailsHtml.includes('<script'), false);
  assert.equal(xssDetailsHtml.includes('alert(1)'), false);

  // Combined closing raw node (`</summary>\n</details>`) pairs cleanly with outer opens
  const combinedCloseTree: HastRootNode = {
    type: 'root',
    children: [
      { type: 'raw', value: '<details>\n<summary>Head' },
      { type: 'raw', value: '</summary>\n</details>' },
    ],
  };
  transformSafeHtmlTree(combinedCloseTree, fakeBlockParser);
  assert.equal(combinedCloseTree.children.length, 1);
  const combinedDetails = combinedCloseTree.children[0] as HastElementNode;
  assert.equal(combinedDetails.tagName, 'details');
  assert.equal((combinedDetails.children.find((n) => n.type === 'element') as HastElementNode)?.tagName, 'summary');

  // 4. GET /api/workspaces/image security: trusted PNG/SVG (with sandbox CSP), reject non-images / escape / log dirs
  const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-webui-ws-img-'));
  const trustedWs = path.join(tmpRoot, 'repo');
  const outsideDir = path.join(tmpRoot, 'outside');
  const logDir = path.join(tmpRoot, 'logs');
  const settingsPath = path.join(tmpRoot, 'settings.json');
  try {
    await fs.mkdir(path.join(trustedWs, 'docs', 'assets'), { recursive: true });
    await fs.mkdir(outsideDir, { recursive: true });
    await fs.mkdir(logDir, { recursive: true });
    await fs.writeFile(settingsPath, JSON.stringify({ trustedWorkspaces: [trustedWs] }), 'utf8');

    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const svgBytes = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><circle r="4"/></svg>', 'utf8');
    await fs.writeFile(path.join(trustedWs, 'docs', 'assets', 'shot.png'), pngBytes);
    await fs.writeFile(path.join(trustedWs, 'icon.svg'), svgBytes);
    await fs.writeFile(path.join(trustedWs, 'notes.md'), '# hello', 'utf8');
    await fs.writeFile(path.join(outsideDir, 'secret.png'), pngBytes);
    await fs.writeFile(path.join(logDir, 'diag.png'), pngBytes);

    const token = 'image-route-test-token-1234567890';
    const auth = new AuthService(token, 'off');
    const cfg = {
      projectRoot: tmpRoot,
      agySettingsPath: settingsPath,
      extraWorkspaces: [],
      extraLogDirs: [logDir],
      allowedOrigins: [],
      trustProxy: 'off' as const,
      applyCliPermissions: true,
      processPerSession: false,
      quotaCacheTtlSec: 300,
      updateCheckCacheTtlSec: 1800,
    } as unknown as ServerConfig;
    const wsSvc = new WorkspaceService(cfg);
    const app = express();
    app.use(express.json());
    app.use(
      '/api',
      createApiRouter({
        config: cfg,
        auth,
        acp: {} as never,
        cli: {} as never,
        workspaces: wsSvc,
        sessions: {} as never,
        attachments: {} as never,
        snippets: new SnippetStore({ filePath: path.join(tmpRoot, 'snippets.json') }),
        appearance: new AppearanceStore({ filePath: path.join(tmpRoot, 'appearance.json') }),
        bootId: 'boot-img-1',
        webuiVersion: '0.2.1',
      })
    );
    const server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const addr = server.address();
    assert.ok(addr && typeof addr !== 'string');
    const base = `http://127.0.0.1:${addr.port}`;

    try {
      // Trusted PNG
      const pngRes = await fetch(
        `${base}/api/workspaces/image?cwd=${encodeURIComponent(trustedWs)}&path=${encodeURIComponent('docs/assets/shot.png')}`,
        { headers: { Authorization: `Bearer ${token}` } }
      );
      assert.equal(pngRes.status, 200);
      assert.equal(pngRes.headers.get('content-type'), 'image/png');
      assert.equal(pngRes.headers.get('x-content-type-options'), 'nosniff');
      assert.equal(pngRes.headers.get('x-frame-options'), 'DENY');
      assert.equal(pngRes.headers.get('cache-control'), 'private, no-store');
      assert.equal(
        pngRes.headers.get('content-security-policy'),
        "default-src 'none'; img-src 'self'; style-src 'unsafe-inline'; frame-ancestors 'none'"
      );
      assert.deepEqual(Buffer.from(await pngRes.arrayBuffer()), pngBytes);

      // Trusted SVG MUST include sandbox CSP
      const svgRes = await fetch(
        `${base}/api/workspaces/image?cwd=${encodeURIComponent(trustedWs)}&path=${encodeURIComponent('icon.svg')}`,
        { headers: { Authorization: `Bearer ${token}` } }
      );
      assert.equal(svgRes.status, 200);
      assert.equal(svgRes.headers.get('content-type'), 'image/svg+xml');
      assert.equal(svgRes.headers.get('content-security-policy'), 'sandbox');

      // Non-image text file -> 415
      const mdRes = await fetch(
        `${base}/api/workspaces/image?cwd=${encodeURIComponent(trustedWs)}&path=${encodeURIComponent('notes.md')}`,
        { headers: { Authorization: `Bearer ${token}` } }
      );
      assert.equal(mdRes.status, 415);

      // Path traversal outside trusted workspace -> 403
      const escapeRes = await fetch(
        `${base}/api/workspaces/image?cwd=${encodeURIComponent(trustedWs)}&path=${encodeURIComponent('../outside/secret.png')}`,
        { headers: { Authorization: `Bearer ${token}` } }
      );
      assert.equal(escapeRes.status, 403);

      // EXTRA_LOG_DIRS image MUST be rejected -> 403
      const logImgRes = await fetch(
        `${base}/api/workspaces/image?path=${encodeURIComponent(path.join(logDir, 'diag.png'))}`,
        { headers: { Authorization: `Bearer ${token}` } }
      );
      assert.equal(logImgRes.status, 403);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  } finally {
    await fs.rm(tmpRoot, { recursive: true, force: true });
  }
});

test('useAgyWebUI keeps activeSessionRef / workspace refs strictly synchronous (no passive useEffect ref-rewind dropping streaming deltas)', async () => {
  const hookSource = await fs.readFile(path.resolve('client/hooks/useAgyWebUI.ts'), 'utf8');

  // Guard against React passive useEffect rewinding refs backwards between commit and effect flush
  // when WebSocket streaming `block_text_delta` chunks arrive faster than paint+effect execution.
  assert.equal(
    /useEffect\(\s*\(\)\s*=>\s*\{[\s\S]{0,160}activeSessionRef\.current\s*=\s*activeSession\b/.test(hookSource),
    false,
    'activeSessionRef must never be overwritten from a passive useEffect([activeSession])'
  );
  assert.equal(
    /useEffect\(\s*\(\)\s*=>\s*\{[\s\S]{0,160}activeSessionIdRef\.current\s*=\s*activeSession/.test(hookSource),
    false,
    'activeSessionIdRef must be synced synchronously inside updateActiveSession / setActiveSessionSync only'
  );
  assert.equal(
    /useEffect\(\s*\(\)\s*=>\s*\{[\s\S]{0,160}selectedWorkspaceRef\.current\s*=\s*selectedWorkspace\b/.test(hookSource),
    false,
    'selectedWorkspaceRef must be synced synchronously inside setSelectedWorkspaceSync only'
  );

  // Verify rapid sequential block_text_delta patches accumulate lossless text when applied synchronously
  const baseSnap: ClientSessionSnapshot = {
    sessionId: 'sess-stream-lossless',
    cwd: 'D:/Projects/demo',
    title: 'Stream test',
    isRunning: true,
    usage: null,
    configOptions: [],
    modes: null,
    availableCommands: [],
    messages: [
      {
        id: 'msg_a1',
        role: 'assistant',
        blocks: [{ id: 'blk_1', kind: 'text', text: '' }],
      },
    ],
    pendingPermissions: [],
    pendingElicitations: [],
    lastError: null,
  };

  const chunks = [
    '与第 ',
    '5 节模块表保持完全一致。\n\n其余文档与元信息（[README.md](file:///D:/Projects/VibeCoding',
    'Projects/Demo/agy-webui/README.md)、[SECURITY',
    '.md](file:///D:/Projects/VibeCodingProjects/Demo/agy-webui/SECURITY.md)、',
    '[manifest.webmanifest](file:///D:/Projects',
    '/VibeCodingProjects/Demo/agy-webui/public/manifest.webmanifest)）均已核对无',
    '遗漏。',
  ];

  let refCurrent: ClientSessionSnapshot = baseSnap;
  for (const delta of chunks) {
    refCurrent = applySessionDelta(refCurrent, {
      kind: 'block_text_delta',
      messageId: 'msg_a1',
      blockId: 'blk_1',
      blockKind: 'text',
      delta,
    });
  }
  const finalBlock = refCurrent.messages[0].blocks[0];
  assert.equal(finalBlock.kind, 'text');
  assert.equal(finalBlock.text, chunks.join(''));

  // R49-01, R49-02 & R49-03: session-loading guards, draft unlock, and post-HTTP subscribe snapshots
  assert.ok(hookSource.includes('const sessionLoadingRef = useRef(false);'));
  assert.ok(hookSource.includes('if (sessionLoadingRef.current) {'));
  // R49-03: startDraftSession MUST clear sessionLoadingSync(false) immediately when cancelling a slow history load
  assert.match(
    hookSource,
    /const startDraftSession = useCallback\(\(\) => \{[\s\S]{0,220}setSessionLoadingSync\(false\);/
  );
  // R49-02: openSession & refreshBootstrap hash restore must NOT pass skipSnapshot: true on initial subscribe
  const refreshBootSlice = hookSource.slice(
    hookSource.indexOf('const refreshBootstrap = useCallback'),
    hookSource.indexOf('// Initial auth check')
  );
  assert.equal(refreshBootSlice.includes('skipSnapshot: true'), false);
  const openSessionSlice = hookSource.slice(
    hookSource.indexOf('const openSession = useCallback'),
    hookSource.indexOf('const syncActiveSession = useCallback')
  );
  assert.equal(openSessionSlice.includes('skipSnapshot: true'), false);

  // R50-01, R50-02 & P2-01 (20261214_03): appearance auto-migration gated on appearanceSynced & non-optimistic; new-session first subscribe requests snapshot
  const unauthSlice = hookSource.slice(
    hookSource.indexOf('if (!authenticated) {'),
    hookSource.indexOf('wsRef.current?.disconnect();', hookSource.indexOf('if (!authenticated) {'))
  );
  assert.ok(unauthSlice.includes('setAppearanceSynced(false);'));
  assert.ok(unauthSlice.includes('setAppearanceSyncSeq(0);'));
  assert.ok(unauthSlice.includes('setSessionsScope(null);'));
  const createSessionSubSlice = hookSource.slice(
    hookSource.indexOf('const snap = await api.createSession('),
    hookSource.indexOf('if (showAllWorkspacesRef.current)', hookSource.indexOf('const snap = await api.createSession('))
  );
  assert.ok(createSessionSubSlice.includes("type: 'subscribe'"));
  assert.equal(createSessionSubSlice.includes('skipSnapshot: true'), false);

  // R49-01, R50-01 & P2-01: App wires submitDisabled={ui.sessionLoading} & non-optimistic appearance auto-migration keyed by appearanceSyncSeq
  const appSource = await fs.readFile(path.resolve('client/App.tsx'), 'utf8');
  assert.ok(appSource.includes('submitDisabled={ui.sessionLoading}'));
  assert.ok(appSource.includes('shouldAutoMigrateLegacyWorkspaceAccents({'));
  assert.ok(appSource.includes('appearanceSynced: ui.appearanceSynced'));
  assert.ok(appSource.includes('ui.appearanceSyncSeq'));
  assert.ok(appSource.includes('{ optimistic: false, allowLocalFallback: false }'));
  const modalSource = await fs.readFile(path.resolve('client/components/AppearanceModal.tsx'), 'utf8');
  assert.ok(modalSource.includes('buildRemoveWorkspaceAccentUpdater('));
  // Workspace switch enters draft session and Sidebar renders per-workspace accent badges
  const selectWsSlice = hookSource.slice(
    hookSource.indexOf('const selectWorkspace = useCallback('),
    hookSource.indexOf('const openSession = useCallback')
  );
  assert.ok(selectWsSlice.includes('setSelectedWorkspaceSync(nextPath)'));
  assert.ok(selectWsSlice.includes('startDraftSession()'));
  assert.ok(appSource.includes('workspaceAccents={activeAppearanceConfig.workspaceAccents}'));
  assert.ok(appSource.includes('onSelectWorkspace={handleSelectWorkspace}'));
  assert.ok(appSource.includes('onOpenSession={handleOpenSession}'));
  assert.ok(appSource.includes('wrapWorkspaceCommit:'));
  assert.ok(appSource.includes('wrapSessionCommit:'));
  assert.ok(appSource.includes('onCreateSession={handleCreateSession}'));
  assert.ok(appSource.includes('sessionBlockingLoad={ui.sessionBlockingLoad}'));
  assert.ok(appSource.includes('pendingSessionId={ui.pendingSessionId}'));
  assert.ok(appSource.includes('runWithWorkspaceTransition('));
  // runWithWorkspaceTransition executes cleanly across all 6 presets in non-DOM fallback environments
  let wsTransitionCalls = 0;
  for (const preset of WORKSPACE_TRANSITION_PRESETS) {
    runWithWorkspaceTransition(
      () => {
        wsTransitionCalls += 1;
      },
      { style: preset.id, durationMs: 400, direction: 'backward', origin: { x: 100, y: 120 } }
    );
  }
  assert.equal(wsTransitionCalls, WORKSPACE_TRANSITION_PRESETS.length);

  // REVIEW_20261214_08 & REVIEW_20261214_09:
  // 1) Controlled DOM View Transition tests covering:
  //    - workspace-ripple maps click origin into .agy-chat-stage local coords (--agy-ripple-x/y/end)
  //    - invalidated deferred commit returning false calls skipTransition() & cleans up immediately
  //    - cancelActiveWorkspaceTransition() dismisses top-layer snapshots (mobile sidebar / overlay reopen)
  //    - runWithThemeTransition interrupting runWithWorkspaceTransition clears wsMorph without leak
  const prevGlobalDoc = (globalThis as { document?: unknown }).document;
  const prevGlobalWin = (globalThis as { window?: unknown }).window;
  try {
    const dataset: Record<string, string> = {};
    const props = new Map<string, string>();
    const animateCalls: Array<{ keyframes: unknown; options: { pseudoElement?: string; duration?: number } }> = [];
    const vtQueue: Array<{
      cb: () => void;
      resolveReady: () => void;
      resolveFinished: () => void;
      skipped: boolean;
    }> = [];

    const fakeDoc = {
      documentElement: {
        dataset,
        style: {
          setProperty: (k: string, v: string) => props.set(k, v),
          getPropertyValue: (k: string) => props.get(k) || '',
        },
        animate: (keyframes: unknown, options: { pseudoElement?: string; duration?: number }) => {
          animateCalls.push({ keyframes, options });
        },
      },
      querySelector: (selector: string) =>
        selector === '.agy-chat-stage'
          ? { getBoundingClientRect: () => ({ left: 260, top: 48, width: 1000, height: 800 }) }
          : null,
      startViewTransition: (cb: () => void) => {
        const entry = {
          cb,
          resolveReady: () => {},
          resolveFinished: () => {},
          skipped: false,
        };
        const ready = new Promise<void>((r) => {
          entry.resolveReady = r;
        });
        const finished = new Promise<void>((r) => {
          entry.resolveFinished = r;
        });
        vtQueue.push(entry);
        return {
          ready,
          finished,
          skipTransition: () => {
            entry.skipped = true;
          },
        };
      },
    };
    const fakeWin = {
      innerWidth: 1440,
      innerHeight: 900,
      matchMedia: () => ({ matches: false }),
      setTimeout: globalThis.setTimeout.bind(globalThis),
    };
    (globalThis as { document?: unknown }).document = fakeDoc;
    (globalThis as { window?: unknown }).window = fakeWin;

    // P2-01 (R08 & R09): ripple uses workspace-ripple + local coords (-160px, 152px) + --agy-ripple-end
    let finishedCount = 0;
    runWithWorkspaceTransition(() => true, {
      style: 'ripple',
      durationMs: 650,
      origin: { x: 100, y: 200 },
      onFinished: () => {
        finishedCount += 1;
      },
    });
    assert.equal(dataset.vtKind, 'workspace-ripple');
    assert.equal(dataset.wsMorph, '1');
    assert.equal(props.get('--agy-ws-duration'), '650ms');
    assert.equal(props.get('--agy-ripple-x'), '-160px');
    assert.equal(props.get('--agy-ripple-y'), '152px');
    assert.ok(Number.parseInt(props.get('--agy-ripple-end') || '0', 10) >= 1500);
    const rippleVt = vtQueue.pop()!;
    rippleVt.cb();
    rippleVt.resolveReady();
    rippleVt.resolveFinished();
    await Promise.resolve();
    assert.equal(finishedCount, 1);
    assert.equal(dataset.vtKind, undefined);
    assert.equal(dataset.wsMorph, undefined);

    // P2-02 (R08): invalidated deferred commit returns false -> skips transition & cleans up immediately
    let abortedFinishedCount = 0;
    runWithWorkspaceTransition(() => false, {
      style: 'ripple',
      durationMs: 650,
      origin: { x: 100, y: 200 },
      onFinished: () => {
        abortedFinishedCount += 1;
      },
    });
    const abortedVt = vtQueue.pop()!;
    abortedVt.cb();
    abortedVt.resolveReady();
    await Promise.resolve();
    assert.equal(abortedVt.skipped, true);
    assert.equal(abortedFinishedCount, 1);
    assert.equal(dataset.vtKind, undefined);
    assert.equal(dataset.wsMorph, undefined);

    // P2-02 (R09): cancelActiveWorkspaceTransition() skips active snapshot & clears attributes immediately
    let canceledFinishedCount = 0;
    runWithWorkspaceTransition(() => true, {
      style: 'zoom',
      durationMs: 2000,
      onFinished: () => {
        canceledFinishedCount += 1;
      },
    });
    const activeZoomVt = vtQueue.pop()!;
    activeZoomVt.cb();
    assert.equal(dataset.vtKind, 'workspace');
    assert.equal(dataset.wsMorph, '1');
    cancelActiveWorkspaceTransition();
    assert.equal(activeZoomVt.skipped, true);
    assert.equal(canceledFinishedCount, 1);
    assert.equal(dataset.vtKind, undefined);
    assert.equal(dataset.wsMorph, undefined);

    // P2-01 (20261215_01): unified overlay lock handles both orders:
    // Order A: overlay already open when delayed session commits -> commit runs directly, VT skipped
    assert.equal(hasActiveChatOverlay(), false);
    const releaseOverlayA = acquireChatOverlayLock();
    const releaseOverlayB = acquireChatOverlayLock();
    assert.equal(hasActiveChatOverlay(), true);
    const vtCountBeforeOverlay = vtQueue.length;
    let directOverlayCommitCalls = 0;
    runWithWorkspaceTransition(
      () => {
        directOverlayCommitCalls += 1;
        return true;
      },
      { style: 'zoom', durationMs: 650 }
    );
    assert.equal(directOverlayCommitCalls, 1);
    assert.equal(vtQueue.length, vtCountBeforeOverlay);
    assert.equal(dataset.vtKind, undefined);
    assert.equal(dataset.wsMorph, undefined);
    // Releasing one lock (or calling it twice) keeps guard active until all overlays close
    releaseOverlayA();
    releaseOverlayA();
    assert.equal(hasActiveChatOverlay(), true);
    releaseOverlayB();
    assert.equal(hasActiveChatOverlay(), false);

    // Order B: overlay (e.g. TopBar theme popover) opens mid-transition -> cancels active VT immediately
    let popoverCanceledCleanups = 0;
    runWithWorkspaceTransition(() => true, {
      style: 'zoom',
      durationMs: 2000,
      onFinished: () => {
        popoverCanceledCleanups += 1;
      },
    });
    const midZoomVt = vtQueue.pop()!;
    midZoomVt.cb();
    assert.equal(dataset.vtKind, 'workspace');
    const releasePopover = acquireChatOverlayLock();
    assert.equal(midZoomVt.skipped, true);
    assert.equal(popoverCanceledCleanups, 1);
    assert.equal(dataset.vtKind, undefined);
    assert.equal(dataset.wsMorph, undefined);
    releasePopover();
    assert.equal(hasActiveChatOverlay(), false);

    // P3-01 (R09): theme transition interrupting workspace transition MUST clear wsMorph cleanly
    let wsInterruptedCleanups = 0;
    runWithWorkspaceTransition(() => true, {
      style: 'zoom',
      durationMs: 2000,
      onFinished: () => {
        wsInterruptedCleanups += 1;
      },
    });
    const wsVt = vtQueue.pop()!;
    wsVt.cb();
    assert.equal(dataset.vtKind, 'workspace');
    assert.equal(dataset.wsMorph, '1');

    animateCalls.length = 0;
    let themeFinished = 0;
    runWithThemeTransition(
      () => {},
      { x: 1300, y: 24 },
      true,
      380,
      () => {
        themeFinished += 1;
      }
    );
    assert.equal(wsInterruptedCleanups, 1);
    assert.equal(dataset.vtKind, 'ripple');
    assert.equal(dataset.wsMorph, undefined);
    const themeVt = vtQueue.pop()!;
    // Previous workspace VT finishing late must NOT clobber active theme VT
    wsVt.resolveFinished();
    await Promise.resolve();
    assert.equal(dataset.vtKind, 'ripple');
    themeVt.cb();
    themeVt.resolveReady();
    themeVt.resolveFinished();
    await Promise.resolve();
    assert.equal(themeFinished, 1);
    assert.equal(animateCalls.length, 1);
    assert.equal(animateCalls[0].options.pseudoElement, '::view-transition-new(root)');
    assert.equal(dataset.vtKind, undefined);
    assert.equal(dataset.vtStyle, undefined);
    assert.equal(dataset.wsMorph, undefined);

    // Reverse interruption: workspace transition interrupting theme transition cleans up cleanly when done
    runWithThemeTransition(() => {}, { x: 1300, y: 24 }, true, 380);
    const themeVt2 = vtQueue.pop()!;
    runWithWorkspaceTransition(() => true, { style: 'zoom', durationMs: 650 });
    const wsVt2 = vtQueue.pop()!;
    themeVt2.resolveFinished();
    await Promise.resolve();
    assert.equal(dataset.vtKind, 'workspace');
    assert.equal(dataset.wsMorph, '1');
    wsVt2.cb();
    wsVt2.resolveFinished();
    await Promise.resolve();
    assert.equal(dataset.vtKind, undefined);
    assert.equal(dataset.wsMorph, undefined);

    // P3-01 (20261215_05 & 20261215_06): mount-locked entrance style/duration + animationend retirement
    const makeFakeEl = () => {
      const elProps = new Map<string, string>();
      const listeners = new Map<string, Set<(e: Event) => void>>();
      const el = {
        dataset: {} as Record<string, string>,
        style: {
          setProperty: (k: string, v: string) => elProps.set(k, v),
          getPropertyValue: (k: string) => elProps.get(k) || '',
        },
        addEventListener: (ev: string, fn: (e: Event) => void) => {
          if (!listeners.has(ev)) listeners.set(ev, new Set());
          listeners.get(ev)!.add(fn);
        },
        removeEventListener: (ev: string, fn: (e: Event) => void) => {
          listeners.get(ev)?.delete(fn);
        },
        emit: (ev: string, target?: unknown) => {
          const eventTarget = target === undefined ? el : target;
          for (const fn of [...(listeners.get(ev) || [])]) {
            fn({ target: eventTarget } as unknown as Event);
          }
        },
        _props: elProps,
        _listeners: listeners,
      };
      return el;
    };
    dataset.wsTransition = 'zoom';
    const quickNode = makeFakeEl();
    lockChromeEnterPace(quickNode as unknown as HTMLElement);
    assert.equal(quickNode.dataset.chromePace, 'quick');
    assert.equal(quickNode.dataset.motionAnim, 'slide');
    assert.equal(quickNode._props.get('--agy-chrome-dur'), undefined);
    // Child bubbling animationend must not prematurely retire parent node
    quickNode.emit('animationend', {});
    assert.equal(quickNode.dataset.motionDone, undefined);
    quickNode.emit('animationend');
    assert.equal(quickNode.dataset.motionDone, '1');
    // Later switch turns on wsMorph=1 with 2000ms -> existing quickNode stays frozen
    dataset.wsMorph = '1';
    props.set('--agy-ws-duration', '2000ms');
    lockChromeEnterPace(quickNode as unknown as HTMLElement);
    assert.equal(quickNode.dataset.chromePace, 'quick');
    assert.equal(quickNode._props.get('--agy-chrome-dur'), undefined);
    // Brand-new node mounted during active switch freezes 90% of 2000ms = 1800ms & slide mode
    const switchNode = makeFakeEl();
    lockChromeEnterPace(switchNode as unknown as HTMLElement);
    assert.equal(switchNode.dataset.chromePace, 'switch');
    assert.equal(switchNode.dataset.motionAnim, 'slide');
    assert.equal(switchNode._props.get('--agy-chrome-dur'), '1800ms');
    // Changing preset to fade and duration to 350ms later must not mutate switchNode
    dataset.wsTransition = 'fade';
    props.set('--agy-ws-duration', '350ms');
    lockChromeEnterPace(switchNode as unknown as HTMLElement);
    assert.equal(switchNode.dataset.motionAnim, 'slide');
    assert.equal(switchNode._props.get('--agy-chrome-dur'), '1800ms');
    // New node mounted under fade + 350ms freezes fade mode & 315ms
    const fadeSwitchNode = makeFakeEl();
    lockChromeEnterPace(fadeSwitchNode as unknown as HTMLElement);
    assert.equal(fadeSwitchNode.dataset.motionAnim, 'fade');
    assert.equal(fadeSwitchNode._props.get('--agy-chrome-dur'), '315ms');
    // Control, item, and icon-pop helpers also lock per-mount fade/none semantics
    const fadeControl = makeFakeEl();
    lockControlEnterPace(fadeControl as unknown as HTMLElement);
    assert.equal(fadeControl.dataset.motionAnim, 'fade');
    const fadeItem = makeFakeEl();
    lockItemEnterPace(fadeItem as unknown as HTMLElement);
    assert.equal(fadeItem.dataset.motionAnim, 'fade');
    assert.equal(fadeItem._props.get('--agy-item-dur'), '298ms');
    const fadeIcon = makeFakeEl();
    lockIconPopPace(fadeIcon as unknown as SVGElement);
    assert.equal(fadeIcon.dataset.motionAnim, 'none');
    dataset.wsTransition = 'none';
    const noneChrome = makeFakeEl();
    lockChromeEnterPace(noneChrome as unknown as HTMLElement);
    assert.equal(noneChrome.dataset.chromePace, 'none');
    assert.equal(noneChrome.dataset.motionAnim, 'none');
    delete dataset.wsMorph;
    delete dataset.wsTransition;
  } finally {
    if (prevGlobalDoc === undefined) delete (globalThis as { document?: unknown }).document;
    else (globalThis as { document?: unknown }).document = prevGlobalDoc;
    if (prevGlobalWin === undefined) delete (globalThis as { window?: unknown }).window;
    else (globalThis as { window?: unknown }).window = prevGlobalWin;
  }

  // 2) CSS & component guards for R08 & R09
  const cssSource = (await fs.readFile(path.resolve('client/index.css'), 'utf8')).replace(/\r\n/g, '\n');
  const normModalSource = modalSource.replace(/\r\n/g, '\n');
  assert.ok(cssSource.includes('pointer-events: none;'));
  assert.ok(cssSource.includes('@property --agy-ripple-r'));
  assert.ok(cssSource.includes('@keyframes agy-ripple-reveal-r'));
  assert.ok(cssSource.includes('transparent calc(var(--agy-ripple-r) - 0.5px)'));
  assert.ok(cssSource.includes('clip-path: circle(var(--agy-ripple-r) at var(--agy-ripple-x, 50%) var(--agy-ripple-y, 50%));'));
  assert.ok(cssSource.includes('html[data-vt-kind="workspace"],\nhtml[data-vt-kind="workspace-ripple"] {\n  view-transition-name: none;\n}'));
  assert.ok(cssSource.includes('html[data-ws-transition="fade"] .agy-stage-enter'));
  assert.ok(cssSource.includes('.agy-ws-preview-stage *'));
  assert.ok(appSource.includes("const vtEnabled = style !== 'none' && !overlayBlocking;"));
  assert.ok(appSource.includes('useChatOverlayGuard(hasBlockingOverlayOpen);'));
  assert.ok(appSource.includes('hasActiveChatOverlay()'));
  const overlayTopBarSource = await fs.readFile(path.resolve('client/components/TopBar.tsx'), 'utf8');
  assert.ok(overlayTopBarSource.includes('const hasContextUsage = Boolean(contextUsage && contextUsage.size > 0);'));
  assert.ok(overlayTopBarSource.includes('const ctxPopoverVisible = ctxPopoverOpen && hasContextUsage;'));
  assert.ok(overlayTopBarSource.includes('infoPopoverOpen || soundPopoverOpen || ctxPopoverVisible || themePopoverOpen || logoutModalOpen'));
  assert.ok(overlayTopBarSource.includes('{ctxPopoverVisible &&'));
  assert.ok(overlayTopBarSource.includes('setCtxPopoverOpen(false);\n    setCtxPopoverPos(null);\n  }, [sessionId]);') || overlayTopBarSource.replace(/\r\n/g, '\n').includes('setCtxPopoverOpen(false);\n    setCtxPopoverPos(null);\n  }, [sessionId]);'));
  const overlayComposerSource = await fs.readFile(path.resolve('client/components/Composer.tsx'), 'utf8');
  assert.ok(overlayComposerSource.includes('useChatOverlayGuard('));
  const overlayCustomSelectSource = await fs.readFile(path.resolve('client/components/CustomSelect.tsx'), 'utf8');
  assert.ok(overlayCustomSelectSource.includes('useChatOverlayGuard(open)'));
  const overlayMermaidSource = await fs.readFile(path.resolve('client/components/MermaidBlock.tsx'), 'utf8');
  assert.ok(overlayMermaidSource.includes('const fullscreenVisible = fullscreenOpen && Boolean(svg);'));
  assert.ok(overlayMermaidSource.includes('useChatOverlayGuard(fullscreenVisible)'));
  assert.ok(appSource.includes('if (commitState() === false) {'));
  assert.ok(appSource.includes('if (!committed) return false;'));
  assert.ok(hookSource.includes('if (openRequestIdRef.current !== reqId) return false;'));
  assert.ok(normModalSource.includes('const animatePreview = wsPreview.playing && !prefersReducedMotion'));
  assert.ok(normModalSource.includes('data-vt-captured="false"\n                          className="agy-ws-curtain-sweep"'));

  const sidebarSource = await fs.readFile(path.resolve('client/components/Sidebar.tsx'), 'utf8');
  assert.ok(sidebarSource.includes('const effectiveActiveId = pendingSessionId ?? activeSessionId;'));
  assert.ok(sidebarSource.includes('resolveWorkspaceAccentBindingKey(workspaceAccents, ws, workspaces)'));
  // Restored smooth live-DOM chrome transitions (TopBar / Composer / Sidebar) while html stays opted out of root VT
  assert.ok(cssSource.includes('.agy-chrome-in {\n  animation: agy-chrome-in var(--agy-chrome-dur, 180ms) ease-out both;\n}'));
  assert.ok(cssSource.includes('.agy-chrome-in[data-motion-anim="fade"] {\n  animation-name: agy-fade-in;\n}'));
  assert.ok(!cssSource.includes('html[data-ws-morph="1"] .agy-chrome-in'));
  assert.ok(!cssSource.includes('html[data-ws-transition="fade"] .agy-chrome-in'));
  assert.ok(!cssSource.includes('html[data-ws-transition="fade"] .agy-item-in'));
  assert.ok(cssSource.includes('[data-motion-anim="none"],\n[data-motion-done="1"] {\n  animation: none !important;\n}'));
  assert.ok(cssSource.includes('.agy-control-in {\n  animation: agy-control-in 150ms cubic-bezier(0.22, 1, 0.36, 1) both;\n}'));
  assert.ok(cssSource.includes('.agy-control-in[data-motion-anim="fade"] {'));
  assert.ok(cssSource.includes('html[data-ws-transition="none"] .agy-chrome-in,'));
  assert.ok(cssSource.includes('html[data-ws-transition="none"] .agy-control-in,'));
  assert.ok(cssSource.includes('html[data-ws-morph="1"] .agy-sidebar svg,'));
  assert.ok(cssSource.includes('html[data-ws-morph="1"] .agy-sidebar .agy-ws-accent-swatch,'));
  assert.ok(cssSource.includes('html[data-ws-morph="1"] .agy-composer button,'));
  assert.ok(cssSource.includes('transition-property: color, background-color, border-color, box-shadow, opacity, transform, border-radius !important;'));
  assert.ok(cssSource.includes('150ms,\n    160ms,\n    160ms !important;'));
  assert.ok(cssSource.includes('::view-transition-old(agy-ws-curtain) {\n  display: none;'));
  assert.ok(cssSource.includes('::view-transition-old(agy-ws-ripple) {\n  display: none;'));
  assert.ok(!overlayTopBarSource.includes('supportsViewTransition'));
  assert.ok(overlayTopBarSource.includes('ref={lockChromeEnterPace}'));
  assert.ok(overlayTopBarSource.includes('className="agy-chrome-in block truncate"'));
  assert.ok(!sidebarSource.includes('supportsViewTransition'));
  assert.ok(sidebarSource.includes('ref={lockChromeEnterPace}'));
  assert.ok(sidebarSource.includes('agy-ws-accent-swatch'));
  assert.ok(sidebarSource.includes('className="agy-icon-pop h-4 w-4"'));
  assert.ok(overlayCustomSelectSource.includes('ref={lockChromeEnterPace}'));
  assert.ok(overlayCustomSelectSource.includes('className="agy-chrome-in min-w-0 truncate"'));
  assert.ok(overlayComposerSource.includes('className="agy-control-in flex h-8 items-center gap-1 rounded-full bg-rose-600'));
  assert.ok(appSource.includes('setDraftEnteredViaVt(willUseVt);'));
  const chatAreaSource = await fs.readFile(path.resolve('client/components/ChatArea.tsx'), 'utf8');
  assert.ok(chatAreaSource.includes('const animateDraftRecentCards = !draftEnteredViaVt || nextAnimateCards;'));
  assert.ok(sidebarSource.includes('专属色标：'));

  // P2-01 (20261214_06): Workspace switch in「当前项目」MUST clear stale sessions & guard visibleSessions
  // across delayed loads, HTTP 500 failures, and rapid sequential switches while preserving「全部项目」.
  assert.equal(isSameWorkspacePath('D:/A/web', 'd:\\a\\web\\'), true);
  assert.equal(isSameWorkspacePath('/D:/A/web', 'D:/A/web'), true);
  assert.equal(isSameWorkspacePath('D:/A/web', 'D:/B/web'), false);
  assert.equal(isSameWorkspacePath('/work/App', '/work/app'), false);

  const makeSummary = (sessionId: string, cwd: string, workspaceName: string): SessionSummary => ({
    sessionId,
    cwd,
    normalizedCwd: cwd.replace(/\\/g, '/').toLowerCase(),
    workspaceName,
    title: `Session ${sessionId}`,
    updatedAt: '2026-12-14T04:00:00.000Z',
    isTrustedWorkspace: true,
    isRunning: false,
    pendingPermissionCount: 0,
    pendingElicitationCount: 0,
  });

  const sessA = makeSummary('sess-a', 'D:/A/web', 'web');
  const sessB = makeSummary('sess-b', 'D:/B/web', 'web');
  const sessC = makeSummary('sess-c', 'D:/C/docs', 'docs');

  // Scope guard blocks stale A list immediately when switching to same-name B or different-name C
  assert.deepEqual(
    resolveVisibleSessions([sessA], { all: false, workspace: 'D:/A/web' }, { selectedWorkspace: 'D:/B/web', showAllWorkspaces: false }),
    []
  );
  assert.deepEqual(
    resolveVisibleSessions([sessA], null, { selectedWorkspace: 'D:/C/docs', showAllWorkspaces: false }),
    []
  );
  assert.deepEqual(
    resolveVisibleSessions([sessA], { all: false, workspace: 'D:/A/web' }, { selectedWorkspace: 'd:\\a\\web', showAllWorkspaces: false }),
    [sessA]
  );
  // 「全部项目」preserves cross-workspace list even as selectedWorkspace changes
  assert.deepEqual(
    resolveVisibleSessions([sessA, sessB, sessC], { all: true, workspace: '' }, { selectedWorkspace: 'D:/B/web', showAllWorkspaces: true }),
    [sessA, sessB, sessC]
  );
  // Switching「全部项目」->「当前项目」immediately keeps only target workspace sessions
  assert.deepEqual(
    resolveVisibleSessions([sessA, sessB, sessC], { all: true, workspace: '' }, { selectedWorkspace: 'D:/B/web', showAllWorkspaces: false }),
    [sessB]
  );
  assert.deepEqual(
    filterSessionsForWorkspaceScope([sessA, sessB, sessC], { selectedWorkspace: 'D:/C/docs', showAllWorkspaces: false }),
    [sessC]
  );

  // Full delayed / failed / rapid-switch state machine matching useAgyWebUI.ts
  let simSelectedWs = 'D:/A/web';
  let simShowAll = false;
  let simSessions: SessionSummary[] = [sessA];
  let simScope: SessionsListScope | null = { all: false, workspace: 'D:/A/web' };
  let simLoading = false;
  let simReqId = 0;

  const getSimVisible = () =>
    resolveVisibleSessions(simSessions, simScope, {
      selectedWorkspace: simSelectedWs,
      showAllWorkspaces: simShowAll,
    });

  const simSwitchWorkspace = (nextWs: string) => {
    const prev = simSelectedWs;
    simSelectedWs = nextWs;
    if (nextWs !== prev) {
      simReqId += 1;
      if (!simShowAll && (!nextWs || !prev || !isSameWorkspacePath(nextWs, prev))) {
        simSessions = [];
        simScope = null;
        simLoading = Boolean(nextWs);
      }
    }
  };

  const simToggleShowAll = (nextAll: boolean) => {
    if (nextAll !== simShowAll) {
      simShowAll = nextAll;
      simReqId += 1;
      if (!nextAll) {
        simSessions = filterSessionsForWorkspaceScope(simSessions, {
          selectedWorkspace: simSelectedWs,
          showAllWorkspaces: false,
        });
        simScope = simSelectedWs ? { all: false, workspace: simSelectedWs } : null;
        if (simSessions.length === 0) simLoading = Boolean(simSelectedWs);
      }
    }
  };

  const simRefresh = async (
    workspace: string,
    all: boolean,
    fetcher: () => Promise<SessionSummary[]>
  ) => {
    if (simShowAll !== all) return;
    if (!all && simSelectedWs && workspace !== simSelectedWs) return;
    const reqId = ++simReqId;
    simLoading = true;
    try {
      const list = await fetcher();
      if (simReqId !== reqId) return;
      if (simShowAll !== all) return;
      if (!all && simSelectedWs && workspace !== simSelectedWs) return;
      simSessions = list;
      simScope = { all, workspace: all ? '' : workspace };
    } catch {
      if (simReqId !== reqId) return;
    } finally {
      if (simReqId === reqId) simLoading = false;
    }
  };

  // 1) Delayed + HTTP 500 on D:/A/web -> D:/B/web: neither Sidebar nor draft Recent Sessions shows A
  let rejectB!: (err: Error) => void;
  simSwitchWorkspace('D:/B/web');
  assert.deepEqual(getSimVisible(), [], 'Stale A sessions must clear immediately on switch to B');
  assert.equal(simLoading, true);
  const loadB500 = simRefresh(
    'D:/B/web',
    false,
    () =>
      new Promise<SessionSummary[]>((_resolve, reject) => {
        rejectB = reject;
      })
  );
  assert.deepEqual(getSimVisible(), [], 'Pending B list must never expose A sessions');
  rejectB(new ApiError('Internal Server Error', 500));
  await loadB500;
  assert.equal(simLoading, false);
  assert.deepEqual(getSimVisible(), [], 'HTTP 500 on B list must leave empty list instead of A sessions');

  // 2) Rapid sequential switches D:/A/web -> D:/B/web -> D:/C/docs with out-of-order delayed responses
  simSwitchWorkspace('D:/A/web');
  await simRefresh('D:/A/web', false, async () => [sessA]);
  assert.deepEqual(getSimVisible(), [sessA]);

  let resolveSlowB!: (list: SessionSummary[]) => void;
  let resolveSlowC!: (list: SessionSummary[]) => void;
  simSwitchWorkspace('D:/B/web');
  const slowB = simRefresh(
    'D:/B/web',
    false,
    () =>
      new Promise<SessionSummary[]>((resolve) => {
        resolveSlowB = resolve;
      })
  );
  assert.deepEqual(getSimVisible(), []);

  simSwitchWorkspace('D:/C/docs');
  const slowC = simRefresh(
    'D:/C/docs',
    false,
    () =>
      new Promise<SessionSummary[]>((resolve) => {
        resolveSlowC = resolve;
      })
  );
  assert.deepEqual(getSimVisible(), []);

  // Out-of-order late B response MUST be dropped and never surface under C
  resolveSlowB([sessB]);
  await slowB;
  assert.deepEqual(getSimVisible(), []);
  assert.equal(simLoading, true);

  resolveSlowC([sessC]);
  await slowC;
  assert.equal(simLoading, false);
  assert.deepEqual(getSimVisible(), [sessC]);

  // 3) 「全部项目」preserves cross-workspace list across switches, and toggling back to「当前项目」strips other workspaces even on 500
  simToggleShowAll(true);
  await simRefresh('D:/C/docs', true, async () => [sessA, sessB, sessC]);
  assert.deepEqual(getSimVisible(), [sessA, sessB, sessC]);
  simSwitchWorkspace('D:/B/web');
  assert.deepEqual(getSimVisible(), [sessA, sessB, sessC]);
  simToggleShowAll(false);
  assert.deepEqual(getSimVisible(), [sessB]);
  await simRefresh('D:/B/web', false, async () => {
    throw new ApiError('Internal Server Error', 500);
  });
  assert.deepEqual(getSimVisible(), [sessB]);

  // Source contract checks for useAgyWebUI.ts scope handling
  assert.ok(hookSource.includes('const [sessionsScope, setSessionsScope] = useState<SessionsListScope | null>(null);'));
  assert.ok(hookSource.includes('resolveVisibleSessions(sessions, sessionsScope, {'));
  assert.ok(hookSource.includes('sessions: visibleSessions,'));
  const setWsSlice = hookSource.slice(
    hookSource.indexOf('const setSelectedWorkspaceSync = useCallback('),
    hookSource.indexOf('const setShowAllWorkspacesSessionsSync = useCallback(')
  );
  assert.ok(setWsSlice.includes('setSessions([]);'));
  assert.ok(setWsSlice.includes('setSessionsScope(null);'));

  const composerSource = await fs.readFile(path.resolve('client/components/Composer.tsx'), 'utf8');
  assert.ok(composerSource.includes('if (disabled || submitDisabled || sending) return;'));
  assert.ok(composerSource.includes('disabled={disabled || submitDisabled || sending || (!text.trim() && attachments.length === 0)}'));
  assert.ok(composerSource.includes("disabled={disabled || sending || (submitDisabled && effectiveMode === 'send')}"));
});

test('P3-1: WorkspaceService.listWorkspaceTree & /api/workspaces/tree enforce trust, sensitive filtering, symlink isolation, and limit truncation', async () => {
  const baseTmp = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-webui-p31-tree-'));
  const wsDir = path.join(baseTmp, 'repo-demo');
  const outsideDir = path.join(baseTmp, 'outside-secret');
  const settingsPath = path.join(baseTmp, 'settings.json');
  await fs.mkdir(path.join(wsDir, 'src', 'components'), { recursive: true });
  await fs.mkdir(path.join(wsDir, 'dist'), { recursive: true });
  await fs.mkdir(path.join(wsDir, 'node_modules', 'pkg'), { recursive: true });
  await fs.mkdir(path.join(wsDir, '.git'), { recursive: true });
  await fs.mkdir(path.join(wsDir, '.ssh'), { recursive: true });
  await fs.mkdir(path.join(wsDir, '.agy-build-stage-1'), { recursive: true });
  await fs.mkdir(outsideDir, { recursive: true });

  await fs.writeFile(path.join(wsDir, 'README.md'), '# Demo\n', 'utf8');
  await fs.writeFile(path.join(wsDir, 'logo.png'), Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
  await fs.writeFile(path.join(wsDir, '.env'), 'SECRET=123\n', 'utf8');
  await fs.writeFile(path.join(wsDir, '.env.local'), 'TOKEN=456\n', 'utf8');
  await fs.writeFile(path.join(wsDir, '.env.example'), 'PORT=3080\n', 'utf8');
  await fs.writeFile(path.join(wsDir, 'service-account.json'), '{"private_key":"x"}', 'utf8');
  await fs.writeFile(path.join(wsDir, 'id_rsa'), 'PRIVATE KEY', 'utf8');
  await fs.writeFile(path.join(wsDir, '.ssh', 'config'), 'Host demo', 'utf8');
  await fs.writeFile(path.join(wsDir, 'src', 'index.ts'), 'export const ok = true;\n', 'utf8');
  await fs.writeFile(path.join(wsDir, 'src', 'components', 'App.tsx'), 'export const App = () => null;\n', 'utf8');
  await fs.writeFile(path.join(wsDir, 'src', 'secrets.json'), '{"a":1}', 'utf8');
  await fs.writeFile(path.join(outsideDir, 'leak.txt'), 'OUTSIDE', 'utf8');
  await fs.writeFile(settingsPath, JSON.stringify({ trustedWorkspaces: [wsDir] }), 'utf8');

  // Directory junction / symlink cycle tests (Windows junctions work without elevation!)
  let dirJunctionsCreated = false;
  await fs.mkdir(path.join(wsDir, 'cycle-a'), { recursive: true });
  await fs.mkdir(path.join(wsDir, 'cycle-b'), { recursive: true });
  await fs.writeFile(path.join(wsDir, 'cycle-b', 'leaf.txt'), 'ok', 'utf8');
  try {
    const dirLinkType = process.platform === 'win32' ? 'junction' : 'dir';
    await fs.symlink(outsideDir, path.join(wsDir, 'escape-dir'), dirLinkType);
    await fs.symlink(wsDir, path.join(wsDir, 'loop-root'), dirLinkType);
    await fs.symlink(path.join(wsDir, 'src'), path.join(wsDir, 'src', 'loop-self'), dirLinkType);
    await fs.symlink(path.join(wsDir, 'src'), path.join(wsDir, 'src', 'components', 'loop-parent'), dirLinkType);
    await fs.symlink(path.join(wsDir, 'node_modules'), path.join(wsDir, 'linked-nm'), dirLinkType);
    await fs.symlink(path.join(wsDir, 'cycle-b'), path.join(wsDir, 'cycle-a', 'to-b'), dirLinkType);
    await fs.symlink(path.join(wsDir, 'cycle-a'), path.join(wsDir, 'cycle-b', 'to-a'), dirLinkType);
    dirJunctionsCreated = true;
  } catch {
    // skip directory link assertions if OS denies junction/symlink creation
  }

  let fileSymlinksCreated = false;
  try {
    await fs.symlink(path.join(outsideDir, 'leak.txt'), path.join(wsDir, 'escape-file.txt'));
    await fs.symlink(path.join(wsDir, '.env'), path.join(wsDir, 'innocent.txt'));
    await fs.symlink(path.join(wsDir, 'logo.png'), path.join(wsDir, 'logo-alias'));
    fileSymlinksCreated = true;
  } catch {
    // skip file symlink assertions if OS denies symlink creation without privilege
  }

  const cfg = {
    host: '127.0.0.1',
    port: 0,
    authToken: 'test-token-p31-tree-0001',
    allowedOrigins: [],
    trustProxy: 'loopback',
    authGlobalMaxFailures: 60,
    authGlobalWindowSec: 60,
    sessionSizeWaitMs: 0,
    sessionSizeRefreshWaitMs: 0,
    agyBin: 'agy',
    agySettingsPath: settingsPath,
    applyCliPermissions: true,
    extraWorkspaces: [],
    extraLogDirs: [],
    processPerSession: false,
    quotaCacheTtlSec: 300,
    updateCheckCacheTtlSec: 1800,
    agyProxy: 'direct',
    enableSelfUpdate: false,
    selfUpdateRestartMode: 'exit',
    projectRoot: wsDir,
    runtimeRoot: wsDir,
    clientDistDir: wsDir,
  } as unknown as ServerConfig;
  const wsService = new WorkspaceService(cfg);

  try {
    // 1) Root listing: dirs before files, dimmed dist, hidden .git/node_modules/.ssh/.agy-build-*, sensitive files excluded
    const rootTree = await wsService.listWorkspaceTree(wsDir, '');
    assert.equal(rootTree.dir, '');
    assert.equal(rootTree.workspaceName, 'repo-demo');
    assert.equal(rootTree.truncated, false);
    const names = rootTree.entries.map((e) => e.name);
    const expectedRootNames = ['cycle-a', 'cycle-b', 'dist', 'src', '.env.example'];
    if (fileSymlinksCreated) expectedRootNames.push('logo-alias');
    expectedRootNames.push('logo.png', 'README.md');
    assert.deepEqual(names, expectedRootNames);
    const distEntry = rootTree.entries.find((e) => e.name === 'dist');
    const srcEntry = rootTree.entries.find((e) => e.name === 'src');
    assert.equal(distEntry?.kind, 'dir');
    assert.equal(distEntry?.ignored, true);
    assert.equal(srcEntry?.kind, 'dir');
    assert.equal(srcEntry?.ignored, undefined);
    const logoEntry = rootTree.entries.find((e) => e.name === 'logo.png');
    assert.equal(logoEntry?.isImage, true);
    assert.equal(logoEntry?.size, 8);

    if (dirJunctionsCreated) {
      assert.equal(names.includes('escape-dir'), false);
      assert.equal(names.includes('loop-root'), false);
      assert.equal(names.includes('linked-nm'), false, 'symlink/junction to hidden node_modules must be filtered');
      await assert.rejects(
        () => wsService.listWorkspaceTree(wsDir, 'escape-dir'),
        (err: unknown) => err instanceof WorkspaceError && err.statusCode === 403
      );
      // P1-01: self-loop & ancestor-loop junctions inside subdirs must be excluded
      const srcWithLoops = await wsService.listWorkspaceTree(wsDir, 'src');
      assert.equal(srcWithLoops.entries.some((e) => e.name === 'loop-self'), false);
      const compWithLoops = await wsService.listWorkspaceTree(wsDir, 'src/components');
      assert.equal(compWithLoops.entries.some((e) => e.name === 'loop-parent'), false);
      // P1-01: multi-hop mutual cycle (cycle-a/to-b -> cycle-b, cycle-b/to-a -> cycle-a)
      const cycleATree = await wsService.listWorkspaceTree(wsDir, 'cycle-a');
      assert.deepEqual(
        cycleATree.entries.map((e) => e.path),
        ['cycle-a/to-b']
      );
      const cycleABTree = await wsService.listWorkspaceTree(wsDir, 'cycle-a/to-b');
      assert.equal(cycleABTree.dir, 'cycle-a/to-b');
      assert.deepEqual(
        cycleABTree.entries.map((e) => e.path),
        ['cycle-a/to-b/leaf.txt'],
        'mutual back-edge to-a must be filtered while preserving logical path prefix'
      );
    }

    if (fileSymlinksCreated) {
      assert.equal(names.includes('escape-file.txt'), false);
      assert.equal(names.includes('innocent.txt'), false);
      const logoAlias = rootTree.entries.find((e) => e.name === 'logo-alias');
      assert.equal(logoAlias?.isImage, true, 'file symlink isImage must follow resolved target extension');
    }

    // 2) Subdirectory lazy listing & sensitive file exclusion inside subdir
    const srcTree = await wsService.listWorkspaceTree(wsDir, 'src');
    assert.equal(srcTree.dir, 'src');
    assert.deepEqual(
      srcTree.entries.map((e) => e.path),
      ['src/components', 'src/index.ts']
    );

    // 3) Truncation with explicit limit
    const limited = await wsService.listWorkspaceTree(wsDir, '', 2);
    assert.equal(limited.entries.length, 2);
    assert.equal(limited.totalEntries, expectedRootNames.length);
    assert.equal(limited.truncated, true);

    // 4) Fail-closed rejections: traversal, absolute path, blocked internal/sensitive dirs, non-dir file, untrusted ws
    await assert.rejects(
      () => wsService.listWorkspaceTree(wsDir, '../outside-secret'),
      (err: unknown) => err instanceof WorkspaceError && err.statusCode === 403
    );
    await assert.rejects(
      () => wsService.listWorkspaceTree(wsDir, outsideDir),
      (err: unknown) => err instanceof WorkspaceError && err.statusCode === 400
    );
    await assert.rejects(
      () => wsService.listWorkspaceTree(wsDir, '.git'),
      (err: unknown) => err instanceof WorkspaceError && err.statusCode === 403
    );
    await assert.rejects(
      () => wsService.listWorkspaceTree(wsDir, '.ssh'),
      (err: unknown) => err instanceof WorkspaceError && err.statusCode === 403
    );
    await assert.rejects(
      () => wsService.listWorkspaceTree(wsDir, 'README.md'),
      (err: unknown) => err instanceof WorkspaceError && err.statusCode === 400
    );
    await assert.rejects(
      () => wsService.listWorkspaceTree(outsideDir, ''),
      (err: unknown) => err instanceof WorkspaceError && err.statusCode === 403
    );

    // 5) searchFiles also excludes sensitive files
    const searched = await wsService.searchFiles(wsDir, 'secret');
    assert.equal(searched.some((p) => p.includes('secrets.json')), false);

    // 6) Express HTTP route GET /api/workspaces/tree
    const auth = new AuthService(cfg.authToken);
    const fakeAcp = { getStatus: () => ({ connected: false, version: 'unknown', serverName: 'test' }) } as unknown as AcpClient;
    const fakeSessions = {} as unknown as SessionManager;
    const fakeCli = {} as unknown as CliBridge;
    const app = express();
    app.use(express.json());
    app.use(
      '/api',
      createApiRouter({ config: cfg, auth, acp: fakeAcp, workspaces: wsService, sessions: fakeSessions, cli: fakeCli })
    );
    const srv = await new Promise<http.Server>((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });
    try {
      const addr = srv.address();
      assert.ok(addr && typeof addr === 'object');
      const headers = { Authorization: `Bearer ${cfg.authToken}` };

      const okRes = await fetch(
        `http://127.0.0.1:${addr.port}/api/workspaces/tree?cwd=${encodeURIComponent(wsDir)}&dir=src`,
        { headers }
      );
      assert.equal(okRes.status, 200);
      const okJson = (await okRes.json()) as { dir: string; entries: Array<{ path: string }> };
      assert.equal(okJson.dir, 'src');
      assert.deepEqual(
        okJson.entries.map((e) => e.path),
        ['src/components', 'src/index.ts']
      );

      const badRes = await fetch(
        `http://127.0.0.1:${addr.port}/api/workspaces/tree?cwd=${encodeURIComponent(wsDir)}&dir=.git`,
        { headers }
      );
      assert.equal(badRes.status, 403);

      // Empty `?limit=` must fall back to default limit instead of coercing to Number('') === 0 -> 1
      const emptyLimitRes = await fetch(
        `http://127.0.0.1:${addr.port}/api/workspaces/tree?cwd=${encodeURIComponent(wsDir)}&limit=`,
        { headers }
      );
      assert.equal(emptyLimitRes.status, 200);
      const emptyLimitJson = (await emptyLimitRes.json()) as { entries: unknown[]; truncated: boolean };
      assert.equal(emptyLimitJson.entries.length, expectedRootNames.length);
      assert.equal(emptyLimitJson.truncated, false);
    } finally {
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    }
  } finally {
    await fs.rm(baseTmp, { recursive: true, force: true });
  }
});

test('P3-1: RightWorkspacePanel helpers, Git dirty-dir bubbling, and overlay/z-index invariants', async () => {
  // Tab parsing & formatting helpers
  assert.equal(parseStoredWorkspacePanelTab('files'), 'files');
  assert.equal(parseStoredWorkspacePanelTab('outline'), 'outline');
  assert.equal(parseStoredWorkspacePanelTab('git'), 'git');
  assert.equal(parseStoredWorkspacePanelTab('unknown'), 'files');
  assert.equal(parseStoredWorkspacePanelTab(null), 'files');

  assert.equal(formatTreeFileSize(0), '0 B');
  assert.equal(formatTreeFileSize(512), '512 B');
  assert.equal(formatTreeFileSize(1536), '1.5 KB');
  assert.equal(formatTreeFileSize(2 * 1024 * 1024), '2 MB');
  assert.equal(formatTreeFileSize(undefined), '');

  assert.equal(isWorkspaceImagePath('docs/assets/demo.PNG'), true);
  assert.equal(isWorkspaceImagePath('public/icon.svg'), true);
  assert.equal(isWorkspaceImagePath('src/index.ts'), false);

  // Git dirty directory bubbling (Windows case-insensitive vs POSIX case-sensitive)
  const winBadges = buildTreeGitBadges(
    {
      isRepo: true,
      branch: 'main',
      dirty: true,
      ahead: 0,
      behind: 0,
      changedCount: 2,
      files: [
        { status: 'M', path: 'client/components/App.tsx' },
        { status: '??', path: 'README.md' },
      ],
    },
    'D:\\Projects\\agy-webui'
  );
  assert.equal(lookupTreeGitStatus(winBadges, 'client/components/app.tsx'), 'M');
  assert.equal(lookupTreeGitStatus(winBadges, 'readme.md'), '??');
  assert.equal(isTreeDirDirty(winBadges, 'client'), true);
  assert.equal(isTreeDirDirty(winBadges, 'client/components'), true);
  assert.equal(isTreeDirDirty(winBadges, 'server'), false);

  const posixBadges = buildTreeGitBadges(
    {
      isRepo: true,
      branch: 'main',
      dirty: true,
      ahead: 0,
      behind: 0,
      changedCount: 1,
      files: [{ status: 'A', path: 'src/Main.ts' }],
    },
    '/workspace/demo'
  );
  assert.equal(lookupTreeGitStatus(posixBadges, 'src/Main.ts'), 'A');
  assert.equal(lookupTreeGitStatus(posixBadges, 'src/main.ts'), undefined);
  assert.equal(isTreeDirDirty(posixBadges, 'src'), true);

  // P1-01 frontend cycle & depth guard
  const ancestors = new Set<string>(['src', 'src/sub']);
  assert.equal(shouldAllowTreeDirectoryRecursion('src', 2, ancestors, false).allowed, false);
  assert.equal(shouldAllowTreeDirectoryRecursion('SRC/SUB', 2, ancestors, true).allowed, false);
  assert.equal(shouldAllowTreeDirectoryRecursion('src/other', 2, ancestors, false).allowed, true);
  assert.equal(
    shouldAllowTreeDirectoryRecursion('src/deep', MAX_RENDER_TREE_DEPTH, new Set(), false).allowed,
    false
  );

  // P2-02: mergeFileTreeSearchMatches filters stale server results & respects POSIX vs Windows casing
  const staleFiltered = mergeFileTreeSearchMatches(
    'DeepTargetZZZZ',
    ['src/DeepTarget.tsx'],
    [{ name: 'DeepTarget.tsx', path: 'src/DeepTarget.tsx', kind: 'file' }],
    false
  );
  assert.deepEqual(staleFiltered, [], 'stale server results must be filtered against the active query');
  const posixCaseMatches = mergeFileTreeSearchMatches(
    'readme',
    ['README.md', 'readme.md'],
    [{ name: 'README.md', path: 'README.md', kind: 'file' }],
    false
  );
  assert.deepEqual(posixCaseMatches, ['README.md', 'readme.md']);
  const winCaseMatches = mergeFileTreeSearchMatches(
    'readme',
    ['README.md', 'readme.md'],
    [{ name: 'README.md', path: 'README.md', kind: 'file' }],
    true
  );
  assert.deepEqual(winCaseMatches, ['README.md']);

  // P2-03: parseLocalPanelSlashCommand intercepts first-token panel commands with arguments
  assert.deepEqual(parseLocalPanelSlashCommand('/resume'), { kind: 'resume' });
  assert.deepEqual(parseLocalPanelSlashCommand('/resume recent'), { kind: 'resume' });
  assert.deepEqual(parseLocalPanelSlashCommand('/files'), { kind: 'panel', tab: 'files', query: undefined });
  assert.deepEqual(parseLocalPanelSlashCommand('/files App.tsx'), {
    kind: 'panel',
    tab: 'files',
    query: 'App.tsx',
  });
  assert.deepEqual(parseLocalPanelSlashCommand('/outline rate limiter'), {
    kind: 'panel',
    tab: 'outline',
    outlineMode: 'outline',
    query: 'rate limiter',
  });
  assert.deepEqual(parseLocalPanelSlashCommand('  /SEARCH  hello world  '), {
    kind: 'panel',
    tab: 'outline',
    outlineMode: 'search',
    query: 'hello world',
  });
  assert.equal(parseLocalPanelSlashCommand('/usage'), null);
  assert.equal(parseLocalPanelSlashCommand('hello /search world'), null);

  // P2-04: custom light/dark surface tokens cover .agy-workspace-panel
  const surfaceCss = buildCustomTokensCss({
    light: { surface: '#fff7ed' },
    dark: { surface: '#111827' },
  });
  assert.ok(
    surfaceCss.includes('html:not(.dark)[data-theme-preset][data-accent] .agy-workspace-panel { background-color: #fff7ed; }'),
    'light custom surface token must style .agy-workspace-panel'
  );
  assert.ok(
    surfaceCss.includes('html.dark[data-theme-preset][data-accent] .agy-workspace-panel { background-color: #111827; }'),
    'dark custom surface token must style .agy-workspace-panel'
  );
  assert.ok(APPEARANCE_CSS_HOOKS_REFERENCE.includes('.agy-workspace-panel'));

  // P2-01: overlay lock count accurately tracks stacked overlays for Escape deferral
  const baseLockCount = getActiveChatOverlayCount();
  const rel1 = acquireChatOverlayLock();
  assert.equal(getActiveChatOverlayCount(), baseLockCount + 1);
  const rel2 = acquireChatOverlayLock();
  assert.equal(getActiveChatOverlayCount(), baseLockCount + 2);
  rel2();
  assert.equal(getActiveChatOverlayCount(), baseLockCount + 1);
  rel1();
  assert.equal(getActiveChatOverlayCount(), baseLockCount);

  // Architecture invariants: FileViewerDrawer preserves RightWorkspacePanel state and stays layered above mobile panel
  const [appSource, fileDrawerSource, panelSource, sidebarSource, chatAreaSource] = await Promise.all([
    fs.readFile(path.resolve('client/App.tsx'), 'utf8'),
    fs.readFile(path.resolve('client/components/FileViewerDrawer.tsx'), 'utf8'),
    fs.readFile(path.resolve('client/components/RightWorkspacePanel.tsx'), 'utf8'),
    fs.readFile(path.resolve('client/components/Sidebar.tsx'), 'utf8'),
    fs.readFile(path.resolve('client/components/ChatArea.tsx'), 'utf8'),
  ]);
  const openFileSlice = appSource.slice(
    appSource.indexOf('const openFilePreview = React.useCallback('),
    appSource.indexOf('const refreshGitStatus = ui.refreshGitStatus;')
  );
  assert.equal(
    openFileSlice.includes('setWorkspacePanelSync(false)') || openFileSlice.includes('setWorkspacePanelOpen(false)'),
    false,
    'Opening FileViewerDrawer must NOT close RightWorkspacePanel'
  );
  assert.ok(fileDrawerSource.includes('z-[55]'), 'FileViewerDrawer must layer above mobile RightWorkspacePanel (z-50)');
  assert.ok(
    panelSource.includes("window.addEventListener('keydown', onKeyDownCapture, true)") &&
      panelSource.includes('getActiveChatOverlayCount() > ownLockCountRef.current') &&
      panelSource.includes('if (!escapeBlockedByEvent.has(e)) return;'),
    'RightWorkspacePanel Escape must snapshot overlay/top-overlay state in window capture phase and never cascade'
  );
  assert.ok(sidebarSource.includes('useChatOverlayGuard(wsDropdownVisible)'));
  assert.ok(chatAreaSource.includes('useChatOverlayGuard(pinnedVisible)'));
  assert.ok(appSource.includes('(workspacePanelOpen && isMobileViewport)'), 'Desktop docked panel must not hold chat overlay lock');
});

test('P3-2: /fork & /btw slash parsing, SideChat binding lifecycle, extractSideChatMessages, and acpMessageId delta sync', () => {
  // Tab parsing accepts sidechat
  assert.equal(parseStoredWorkspacePanelTab('sidechat'), 'sidechat');

  // Slash parser handles /fork & /btw with optional arguments
  assert.deepEqual(parseLocalPanelSlashCommand('/fork'), { kind: 'fork', prompt: undefined });
  assert.deepEqual(parseLocalPanelSlashCommand('/fork try approach B'), {
    kind: 'fork',
    prompt: 'try approach B',
  });
  assert.deepEqual(parseLocalPanelSlashCommand('  /FORK  check edge case '), {
    kind: 'fork',
    prompt: 'check edge case',
  });
  assert.deepEqual(parseLocalPanelSlashCommand('/btw'), {
    kind: 'panel',
    tab: 'sidechat',
    query: undefined,
  });
  assert.deepEqual(parseLocalPanelSlashCommand('/btw explain this regex'), {
    kind: 'panel',
    tab: 'sidechat',
    query: 'explain this regex',
  });

  // SideChat store lifecycle: record -> unbind (keeps badge in sidebar) -> promote (removes badge + binding)
  const initial = parseSideChatStore(null);
  const binding = {
    parentSessionId: 'parent-1',
    sideSessionId: 'side-1',
    cwd: '/workspace/demo',
    forkBoundaryMessageId: 'msg_r_side_3',
    baseMessageCount: 4,
    baseTurnCount: 2,
    createdAt: '2026-12-17T12:00:00.000Z',
  };
  const recorded = recordSideChatBinding(binding, initial);
  assert.equal(recorded.byParent['parent-1']?.sideSessionId, 'side-1');
  assert.equal(recorded.sideSessionIds['side-1']?.parentSessionId, 'parent-1');

  const roundTripped = parseSideChatStore(JSON.stringify(recorded));
  assert.deepEqual(roundTripped, recorded);

  const unbound = unbindSideChatForParent('parent-1', recorded);
  assert.equal(unbound.byParent['parent-1'], undefined, 'reset must unbind active side chat for parent');
  assert.equal(
    unbound.sideSessionIds['side-1']?.parentSessionId,
    'parent-1',
    'reset must preserve history sidebar badge'
  );

  const promoted = promoteSideChatSession('side-1', recorded);
  assert.equal(promoted.byParent['parent-1'], undefined);
  assert.equal(promoted.sideSessionIds['side-1'], undefined, 'promoting to main must remove side-chat badge');

  // extractSideChatMessages: boundary present in window
  const fullMsgs = [
    { id: 'm0', role: 'user' as const, blocks: [{ id: 'b0', kind: 'text' as const, text: 'parent q1' }] },
    { id: 'm1', role: 'assistant' as const, acpMessageId: 'step-1', blocks: [{ id: 'b1', kind: 'text' as const, text: 'parent a1' }] },
    { id: 'm2', role: 'user' as const, blocks: [{ id: 'b2', kind: 'text' as const, text: 'btw q1' }] },
    { id: 'm3', role: 'assistant' as const, acpMessageId: 'step-3', blocks: [{ id: 'b3', kind: 'text' as const, text: 'btw a1' }] },
  ];
  assert.deepEqual(
    extractSideChatMessages(fullMsgs, 'm1', 2, 4).map((m) => m.id),
    ['m2', 'm3']
  );
  // Empty parent fork (null boundary, baseMessageCount 0)
  assert.deepEqual(
    extractSideChatMessages(fullMsgs.slice(2), null, 0, 2).map((m) => m.id),
    ['m2', 'm3']
  );
  // Paginated tail window where boundary scrolled above messages[0] (totalMessages=20, window=last 4, baseMessageCount=18 -> skip 2)
  assert.deepEqual(
    extractSideChatMessages(fullMsgs, 'm_old_boundary', 18, 20).map((m) => m.id),
    ['m2', 'm3']
  );

  // applySessionDelta propagates acpMessageId via message_meta_update
  const snap: ClientSessionSnapshot = {
    sessionId: 'sess-delta-1',
    cwd: '/workspace/demo',
    title: 'Demo',
    isRunning: true,
    usage: null,
    configOptions: [],
    modes: null,
    availableCommands: [],
    messages: [
      { id: 'a1', role: 'assistant', acpMessageId: 'step-1', blocks: [{ id: 'b1', kind: 'text', text: 'hi' }] },
    ],
    pendingPermissions: [],
    pendingElicitations: [],
  };
  const updated = applySessionDelta(snap, {
    kind: 'message_meta_update',
    messageId: 'a1',
    messageMeta: { acpMessageId: 'step-5' },
  });
  assert.equal(updated.messages[0]?.acpMessageId, 'step-5');
});

test('REVIEW_20261218_01 regression guards: SideChat single-flight, fork loading guard, tab single-line, promote defer, and textarea resize', async () => {
  const [hookSrc, appSrc, panelSrc, sideChatSrc, chatAreaSrc, composerSrc] = await Promise.all([
    fs.readFile(path.resolve('client/hooks/useAgyWebUI.ts'), 'utf8'),
    fs.readFile(path.resolve('client/App.tsx'), 'utf8'),
    fs.readFile(path.resolve('client/components/RightWorkspacePanel.tsx'), 'utf8'),
    fs.readFile(path.resolve('client/components/SideChatPane.tsx'), 'utf8'),
    fs.readFile(path.resolve('client/components/ChatArea.tsx'), 'utf8'),
    fs.readFile(path.resolve('client/components/Composer.tsx'), 'utf8'),
  ]);

  // P1-01: single-flight load dedupe, stable prop forwarding, and no prompt send on unloaded side chat
  assert.ok(hookSrc.includes('sideChatLoadInFlightRef'), 'ensureSideChatLoaded must deduplicate in-flight loads');
  assert.ok(
    hookSrc.includes('const loaded = await ensureSideChatLoaded();') &&
      hookSrc.includes('if (!loaded || sideChatSessionIdRef.current !== targetSideId)'),
    'sendSideChatPrompt must abort when side chat failed to load'
  );
  assert.ok(appSrc.includes('onEnsureSideChatLoaded={ui.ensureSideChatLoaded}'));
  assert.ok(panelSrc.includes('onEnsureLoaded={onEnsureSideChatLoaded ?? NOOP}'));
  assert.ok(sideChatSrc.includes('[active, parentSessionId, bindingSideSessionId]'));

  // P1-02: disable per-turn fork during sessionLoading or on any message in the active running turn, and guard forkActiveSession against deadlock
  assert.ok(chatAreaSrc.includes('const activeTurnStartIdx = resolveActiveTurnStartIndex(session);'));
  assert.ok(chatAreaSrc.includes('forkDisabled={Boolean(sessionLoading || forkingSession || isInActiveTurn)}'));
  assert.ok(hookSrc.includes('if (sessionLoadingRef.current)'));

  // P2-01: single-line 4-tab bar with nowrap + shrink-0
  const tabNowrapMatches = panelSrc.match(/inline-flex shrink-0 items-center gap-1 whitespace-nowrap/g) || [];
  assert.equal(tabNowrapMatches.length, 4, 'all 4 RightWorkspacePanel tabs must declare whitespace-nowrap shrink-0');

  // P2-02: promoteSideChatToMain defers unbinding/detaching into openSession onBeforeCommit
  const promoteSlice = hookSrc.slice(
    hookSrc.indexOf('const promoteSideChatToMain = useCallback('),
    hookSrc.indexOf('const visibleSessions = useMemo(')
  );
  assert.ok(promoteSlice.includes('onBeforeCommit: () => {'), 'promoteSideChatToMain must defer unbind until commit');

  // P2-03: Composer awaits onForkSession and clears text only on ok
  assert.ok(composerSrc.includes('const ok = await runForkCommand(localSlash.forkPrompt);'));

  // P2-04: sideChatVisibleRef gates read receipt and unread suppression
  assert.ok(hookSrc.includes('sideChatVisibleRef') && hookSrc.includes('setSideChatVisible'));
  assert.ok(appSrc.includes('setSideChatVisible(open && nextTab === \'sidechat\')'));

  // P2-05: SideChatPane textarea auto-resizes up to max-h-28 (112px)
  assert.ok(sideChatSrc.includes('Math.min(Math.max(el.scrollHeight, 24), 112)'));

  // Option A session-switch visibility: zero-delay progress bar, high-contrast pill with target title, stage dimming & reduced-motion fallback
  const [indexCssSrc, sidebarSrc] = await Promise.all([
    fs.readFile(path.resolve('client/index.css'), 'utf8'),
    fs.readFile(path.resolve('client/components/Sidebar.tsx'), 'utf8'),
  ]);
  assert.ok(chatAreaSrc.includes('data-session-switch-progress="true"'));
  assert.ok(chatAreaSrc.includes('data-session-switch-pill="true"'));
  assert.ok(chatAreaSrc.includes('正在切换至「${pendingSessionTitle}」'));
  assert.ok(chatAreaSrc.includes("showSwitchPill ? 'opacity-55 transition-opacity duration-150' : 'opacity-100'"));
  assert.ok(sidebarSrc.includes('isSwitchingTo && ('));
  assert.ok(indexCssSrc.includes('.agy-switch-progress-bar'));
  assert.ok(indexCssSrc.includes('html[data-ws-transition="none"] .agy-switch-progress-bar'));

  // REVIEW_20261219_01 P2-01: backgroundNotice stays clamped within chat column at narrow desktop splits (1024px + standard/wide panel)
  assert.ok(appSrc.includes('sm:top-3 sm:right-4 sm:left-auto sm:w-96 sm:max-w-[calc(100%-2rem)]'));

  // Native /btw parity + REVIEW_20261220_01 P2-01/P2-02: unconditional latest-completed anchor,
  // read-only plan mode restoration on reload & pre-send, sidebar default hiding, and active-turn steering guard
  assert.ok(hookSrc.includes("anchor: 'latest-completed'"));
  assert.ok(hookSrc.includes("availableModes.find((m) => m.id === 'plan')?.id"));
  assert.ok(hookSrc.includes('const ensureSideChatPlanMode = useCallback('));
  assert.ok(hookSrc.includes("preferredMode: sideSupportsPlan ? 'plan' : undefined"));
  assert.ok(appSrc.includes('hasCompletedTurnBeforeActiveTurn(ui.activeSession)'));
  assert.ok(sidebarSrc.includes('const [showSideChatSessions, setShowSideChatSessions] = useState(false);'));
  assert.ok(sidebarSrc.includes('hiddenSideChatActivity'));
  assert.ok(chatAreaSrc.includes('const draftRecentSessions = useMemo('));
});

test('REVIEW_20261220_01 P2-02: active-turn boundary & steering guards in sessionWindow', () => {
  const baseSnap: ClientSessionSnapshot = {
    sessionId: 'sess-steer-1',
    cwd: '/ws',
    title: 'Steering Test',
    isRunning: true,
    turnStartedAt: '2026-12-20T10:00:00.000Z',
    activeTurnStartMessageId: 'u1',
    usage: null,
    configOptions: [],
    modes: null,
    availableCommands: [],
    messages: [
      { id: 'u1', role: 'user', timestamp: '2026-12-20T10:00:00.000Z', blocks: [{ id: 'b1', kind: 'text', text: 'Turn 1' }] },
      {
        id: 'a1',
        role: 'assistant',
        acpMessageId: 'step-2',
        timestamp: '2026-12-20T10:00:01.000Z',
        timingSource: 'live',
        blocks: [{ id: 'b2', kind: 'text', text: 'Partial turn 1' }],
      },
      {
        id: 'u2',
        role: 'user',
        timestamp: '2026-12-20T10:00:05.000Z',
        blocks: [{ id: 'b3', kind: 'text', text: 'Steering interjection during turn 1' }],
      },
    ],
    totalMessages: 3,
    hasMoreMessages: false,
    pendingPermissions: [],
    pendingElicitations: [],
  };

  // Turn 1 running + steering: authoritative activeTurnStartMessageId pins active turn at index 0
  assert.equal(resolveActiveTurnStartIndex(baseSnap), 0);
  assert.equal(hasCompletedTurnBeforeActiveTurn(baseSnap), false);

  // Even without activeTurnStartMessageId (legacy snapshot), fallback detects live unfinished assistant + steering
  const legacyTurn1Steer: ClientSessionSnapshot = { ...baseSnap, activeTurnStartMessageId: undefined };
  assert.equal(resolveActiveTurnStartIndex(legacyTurn1Steer), 0);
  assert.equal(hasCompletedTurnBeforeActiveTurn(legacyTurn1Steer), false);

  // Turn 2 running + steering: Turn 1 (idx 0..1) is completed & forkable; Turn 2 (idx 2..4) is active
  const turn2Steer: ClientSessionSnapshot = {
    ...baseSnap,
    turnStartedAt: '2026-12-20T10:01:00.000Z',
    activeTurnStartMessageId: 'u2',
    messages: [
      { id: 'u1', role: 'user', timestamp: '2026-12-20T10:00:00.000Z', blocks: [{ id: 'b1', kind: 'text', text: 'Turn 1' }] },
      {
        id: 'a1',
        role: 'assistant',
        acpMessageId: 'step-3',
        timestamp: '2026-12-20T10:00:01.000Z',
        completedAt: '2026-12-20T10:00:10.000Z',
        durationMs: 10000,
        turnStatus: 'completed',
        blocks: [{ id: 'b2', kind: 'text', text: 'Turn 1 done' }],
      },
      { id: 'u2', role: 'user', timestamp: '2026-12-20T10:01:00.000Z', blocks: [{ id: 'b3', kind: 'text', text: 'Turn 2' }] },
      {
        id: 'a2',
        role: 'assistant',
        acpMessageId: 'step-5',
        timestamp: '2026-12-20T10:01:02.000Z',
        timingSource: 'live',
        blocks: [{ id: 'b4', kind: 'text', text: 'Turn 2 partial' }],
      },
      { id: 'u3', role: 'user', timestamp: '2026-12-20T10:01:05.000Z', blocks: [{ id: 'b5', kind: 'text', text: 'Turn 2 steer' }] },
    ],
    totalMessages: 5,
  };
  assert.equal(resolveActiveTurnStartIndex(turn2Steer), 2);
  assert.equal(hasCompletedTurnBeforeActiveTurn(turn2Steer), true);

  // Legacy fallback with replayed Turn 1 (no completedAt/timingSource) does NOT swallow Turn 1 into active Turn 2
  const legacyTurn2Replayed: ClientSessionSnapshot = {
    ...turn2Steer,
    activeTurnStartMessageId: undefined,
    messages: [
      { id: 'u1', role: 'user', blocks: [{ id: 'b1', kind: 'text', text: 'Turn 1' }] },
      { id: 'a1', role: 'assistant', acpMessageId: 'step-3', blocks: [{ id: 'b2', kind: 'text', text: 'Turn 1 replayed' }] },
      ...turn2Steer.messages.slice(2),
    ],
  };
  assert.equal(resolveActiveTurnStartIndex(legacyTurn2Replayed), 2);
  assert.equal(hasCompletedTurnBeforeActiveTurn(legacyTurn2Replayed), true);

  // applySessionDelta running_state updates and clears activeTurnStartMessageId
  const settled = applySessionDelta(turn2Steer, {
    kind: 'running_state',
    isRunning: false,
    turnStartedAt: null,
    activeTurnStartMessageId: null,
  });
  assert.equal(settled.activeTurnStartMessageId, null);
  assert.equal(resolveActiveTurnStartIndex(settled), -1);
  assert.equal(hasCompletedTurnBeforeActiveTurn(settled), true);
});

test('Compaction UI formatting, afterMessageId delta insertion, and CLI local slash bridges', () => {
  // 1) formatCompactionMetaParts covers historical afterTokens, live pre-refresh, and fallback modes
  const histParts = formatCompactionMetaParts({
    stepIndex: 1434,
    trigger: 'manual',
    stepsSummarized: 220,
    beforeTokens: 375_829,
    summaryTokens: 3_255,
    afterTokens: 21_300,
    durationMs: 31_000,
  });
  assert.deepEqual(histParts, [
    '已摘要 220 步',
    '上下文 375.8K → 21.3K（摘要 3.3K）',
    '耗时 31s',
  ]);

  const liveParts = formatCompactionMetaParts({
    stepIndex: 200,
    trigger: 'auto',
    stepsSummarized: 85,
    beforeTokens: 482_788,
    summaryTokens: 3_581,
  });
  assert.deepEqual(liveParts, [
    '已摘要 85 步',
    '上下文 482.8K → 摘要 3.6K（下次发送后更新 CTX）',
  ]);

  const fbParts = formatCompactionMetaParts({
    trigger: 'manual',
    durationMs: 12_400,
  });
  assert.deepEqual(fbParts, ['耗时 12s']);

  // 2) applySessionDelta('message_append') with afterMessageId inserts cleanly in live tail & preserves detached windows
  const liveSnap: ClientSessionSnapshot = {
    sessionId: 'sess-cmp-1',
    cwd: '/ws',
    title: 'Compact Test',
    isRunning: true,
    usage: null,
    configOptions: [],
    modes: null,
    availableCommands: [],
    messages: [
      { id: 'u1', role: 'user', blocks: [{ id: 'b1', kind: 'text', text: '/compact follow up' }] },
      { id: 'a1', role: 'assistant', blocks: [{ id: 'b2', kind: 'text', text: 'Done!' }] },
    ],
    totalMessages: 2,
    hasMoreMessages: false,
    hasNewerMessages: false,
    pendingPermissions: [],
    pendingElicitations: [],
  };
  const compactMsg = {
    id: 'msg_compact_42',
    role: 'system' as const,
    blocks: [{ id: 'blk_compact_42', kind: 'compaction' as const, compaction: { trigger: 'manual' as const, stepIndex: 42 } }],
  };
  const inserted = applySessionDelta(liveSnap, {
    kind: 'message_append',
    message: compactMsg,
    afterMessageId: 'u1',
  });
  assert.deepEqual(
    inserted.messages.map((m) => m.id),
    ['u1', 'msg_compact_42', 'a1']
  );
  assert.equal(inserted.totalMessages, 3);
  // Idempotent on duplicate delivery
  const dup = applySessionDelta(inserted, {
    kind: 'message_append',
    message: compactMsg,
    afterMessageId: 'u1',
  });
  assert.equal(dup.messages.length, 3);

  // Detached historical window must NOT splice live system messages into the frozen slice
  const detachedSnap: ClientSessionSnapshot = {
    ...liveSnap,
    hasNewerMessages: true,
    totalMessages: 20,
  };
  const afterDetached = applySessionDelta(detachedSnap, {
    kind: 'message_append',
    message: compactMsg,
    afterMessageId: 'u1',
  });
  assert.deepEqual(
    afterDetached.messages.map((m) => m.id),
    ['u1', 'a1']
  );
  assert.equal(afterDetached.detachedTailEntries?.[0]?.id, 'msg_compact_42');
  assert.equal(afterDetached.totalMessages, 21);

  // 3) CLI local slash command bridges
  assert.deepEqual(parseLocalPanelSlashCommand('/diff'), { kind: 'panel', tab: 'git', query: undefined });
  assert.deepEqual(parseLocalPanelSlashCommand('/diff server/routes.ts'), {
    kind: 'panel',
    tab: 'git',
    query: 'server/routes.ts',
  });
  assert.deepEqual(parseLocalPanelSlashCommand('/new'), { kind: 'new' });
  assert.deepEqual(parseLocalPanelSlashCommand('/clear'), { kind: 'new' });
  assert.deepEqual(parseLocalPanelSlashCommand('/theme'), { kind: 'theme' });
  assert.deepEqual(parseLocalPanelSlashCommand('/context'), { kind: 'context' });
  assert.deepEqual(parseLocalPanelSlashCommand('/copy'), { kind: 'copy' });
  assert.deepEqual(parseLocalPanelSlashCommand('/plan'), { kind: 'plan_mode' });
  assert.equal(parseLocalPanelSlashCommand('/plan refactor auth module'), null);
  assert.deepEqual(parseLocalPanelSlashCommand('/model'), {
    kind: 'config_select',
    configKey: 'model',
    value: undefined,
  });
  assert.deepEqual(parseLocalPanelSlashCommand('/model gemini-4-neon'), {
    kind: 'config_select',
    configKey: 'model',
    value: 'gemini-4-neon',
  });
  assert.deepEqual(parseLocalPanelSlashCommand('/effort high'), {
    kind: 'config_select',
    configKey: 'thought_level',
    value: 'high',
  });

  // 4) Bare /plan mode toggle resolution (enter plan, toggle back to default or first non-plan, handle plan-only & unsupported)
  assert.deepEqual(
    resolvePlanToggleTarget({
      currentModeId: 'accept-edits',
      availableModes: [
        { id: 'default', name: 'Default' },
        { id: 'accept-edits', name: 'Accept edits' },
        { id: 'plan', name: 'Plan' },
      ],
    }),
    { kind: 'switch', modeId: 'plan', modeName: 'Plan', enteringPlan: true }
  );
  assert.deepEqual(
    resolvePlanToggleTarget({
      currentModeId: 'plan',
      availableModes: [
        { id: 'accept-edits', name: 'Accept edits' },
        { id: 'default', name: 'Default' },
        { id: 'plan', name: 'Plan' },
      ],
    }),
    { kind: 'switch', modeId: 'default', modeName: 'Default', enteringPlan: false }
  );
  assert.deepEqual(
    resolvePlanToggleTarget({
      currentModeId: 'plan',
      availableModes: [
        { id: 'accept-edits', name: 'Accept edits' },
        { id: 'plan', name: 'Plan' },
      ],
    }),
    { kind: 'switch', modeId: 'accept-edits', modeName: 'Accept edits', enteringPlan: false }
  );
  assert.deepEqual(
    resolvePlanToggleTarget({
      currentModeId: 'plan',
      availableModes: [{ id: 'plan', name: 'Plan' }],
    }),
    { kind: 'already_only_plan' }
  );
  assert.deepEqual(
    resolvePlanToggleTarget({
      currentModeId: 'default',
      availableModes: [{ id: 'default', name: 'Default' }],
    }),
    { kind: 'unsupported' }
  );
  assert.deepEqual(resolvePlanToggleTarget(null), { kind: 'unsupported' });
});

test('P3-3: media classification, HTTP Range streaming (/api/workspaces/media & /api/attachments/:id), CSP/XSS guards, and file-tree mediaKind', async () => {
  // 1) Media classification & MIME spoofing protection
  assert.equal(classifyMediaKind('audio/mpeg', 'voice.mp3'), 'audio');
  assert.equal(classifyMediaKind('video/mp4', 'demo.mp4'), 'video');
  assert.equal(classifyMediaKind('application/pdf', 'spec.pdf'), 'pdf');
  assert.equal(classifyMediaKind('application/octet-stream', 'clip.webm'), 'video');
  assert.equal(classifyMediaKind(undefined, 'notes/spec.PDF'), 'pdf');
  assert.equal(classifyMediaKind('text/html', 'evil.pdf'), null);
  assert.equal(classifyMediaKind('image/svg+xml', 'evil.mp4'), null);
  assert.equal(getWorkspaceMediaMimeByExt('index.html'), null);
  assert.equal(getWorkspaceMediaMimeByExt('diagram.svg'), null);
  assert.equal(isSafeInlineMediaMime('text/html'), false);
  assert.equal(isSafeInlineMediaMime('image/svg+xml'), false);
  assert.equal(isSafeInlineMediaMime('application/pdf; charset=binary'), true);

  // 1b) Mobile / non-PDF-viewer browsers must not mount `<iframe src="...pdf">` (prevents Android block page & OEM download popups)
  assert.equal(
    canRenderInlinePdfIframe({
      pdfViewerEnabled: true,
      userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/135.0.0.0 Safari/537.36',
      maxTouchPoints: 0,
      coarsePointer: false,
    }),
    true
  );
  assert.equal(
    canRenderInlinePdfIframe({
      pdfViewerEnabled: false,
      userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/135.0.0.0',
      maxTouchPoints: 0,
      coarsePointer: false,
    }),
    false
  );
  assert.equal(
    canRenderInlinePdfIframe({
      pdfViewerEnabled: true,
      userAgent: 'Mozilla/5.0 (Linux; Android 15; Pixel 9) AppleWebKit/537.36 Chrome/135.0.0.0 Mobile Safari/537.36',
      maxTouchPoints: 5,
      coarsePointer: true,
    }),
    false
  );
  assert.equal(
    canRenderInlinePdfIframe({
      pdfViewerEnabled: true,
      userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 Safari/605.1.15',
      maxTouchPoints: 5,
      coarsePointer: true,
    }),
    false
  );
  assert.equal(
    canRenderInlinePdfIframe({
      pdfViewerEnabled: true,
      userAgent: 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/135.0.0.0 Safari/537.36',
      maxTouchPoints: 5,
      coarsePointer: true,
    }),
    false
  );

  // 2) RFC 9110 single byte range parsing (multi-range & unknown unit ignore Range -> 200 OK)
  assert.deepEqual(parseSingleByteRange(undefined, 100), { kind: 'none' });
  assert.deepEqual(parseSingleByteRange('bytes=0-9', 100), { kind: 'range', start: 0, end: 9 });
  assert.deepEqual(parseSingleByteRange('bytes=90-', 100), { kind: 'range', start: 90, end: 99 });
  assert.deepEqual(parseSingleByteRange('bytes=-10', 100), { kind: 'range', start: 90, end: 99 });
  assert.deepEqual(parseSingleByteRange('bytes=50-999', 100), { kind: 'range', start: 50, end: 99 });
  assert.deepEqual(parseSingleByteRange('bytes=0-1,2-3', 100), { kind: 'none' });
  assert.deepEqual(parseSingleByteRange('items=0-5', 100), { kind: 'none' });
  assert.deepEqual(parseSingleByteRange('bytes=10-5', 100), { kind: 'invalid' });
  assert.deepEqual(parseSingleByteRange('bytes=100-', 100), { kind: 'invalid' });
  assert.deepEqual(parseSingleByteRange('bytes=0-0', 0), { kind: 'invalid' });
  assert.deepEqual(parseSingleByteRange('bytes=abc-def', 100), { kind: 'invalid' });

  // 3) End-to-end HTTP route verification for /api/workspaces/media & /api/attachments/:id
  const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-webui-p33-'));
  const wsDir = path.join(tmpRoot, 'ws');
  const outsideDir = path.join(tmpRoot, 'outside');
  const logDir = path.join(tmpRoot, 'logs');
  const uploadsDir = path.join(tmpRoot, 'uploads');
  await fs.mkdir(wsDir, { recursive: true });
  await fs.mkdir(outsideDir, { recursive: true });
  await fs.mkdir(logDir, { recursive: true });

  const mediaPayload = Buffer.from('0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ');
  const pdfPayload = Buffer.from('%PDF-1.4\n1 0 obj\n<<>>\nendobj\ntrailer\n<<>>\n%%EOF\n');
  await fs.writeFile(path.join(wsDir, 'demo.mp4'), mediaPayload);
  await fs.writeFile(path.join(wsDir, 'voice.mp3'), Buffer.from('ID3-audio-bytes'));
  await fs.writeFile(path.join(wsDir, 'spec.pdf'), pdfPayload);
  await fs.writeFile(path.join(wsDir, 'page.html'), '<script>alert(1)</script>');
  await fs.writeFile(path.join(wsDir, 'vector.svg'), '<svg onload="alert(1)"/>');
  await fs.writeFile(path.join(outsideDir, 'secret.mp4'), mediaPayload);
  await fs.writeFile(path.join(logDir, 'extra.pdf'), pdfPayload);

  const authToken = 'p33-media-test-token-0001';
  const auth = new AuthService(authToken, 'off');
  const cfg = {
    host: '127.0.0.1',
    port: 0,
    authToken,
    authTokenFile: path.join(tmpRoot, '.token'),
    allowedOrigins: [],
    trustProxy: 'off' as const,
    authGlobalMaxFailures: 60,
    authGlobalWindowMs: 60_000,
    agyBin: 'agy',
    agySettingsPath: path.join(tmpRoot, 'no-settings.json'),
    applyCliPermissions: true,
    extraWorkspaces: [wsDir],
    extraLogDirs: [logDir],
    processPerSession: false,
    quotaCacheTtlMs: 300_000,
    updateCheckCacheTtlMs: 1_800_000,
    sessionSizeWaitMs: 0,
    sessionSizeRefreshWaitMs: 0,
    enableSelfUpdate: false,
    selfUpdateRestartMode: 'exit' as const,
    projectRoot: wsDir,
    runtimeRoot: wsDir,
    childEnv: process.env,
  } as unknown as ServerConfig;

  const workspaces = new WorkspaceService(cfg);
  const attachments = new AttachmentStore(uploadsDir);
  const app = express();
  app.use((_req, res, next) => {
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Content-Security-Policy', "default-src 'self'; frame-ancestors 'none'");
    next();
  });
  app.use(createJsonGzipMiddleware());
  app.use(express.json());
  app.use(
    '/api',
    createApiRouter({
      config: cfg,
      auth,
      acp: { getStatus: () => ({ connected: true, serverName: 'mock', version: '1.6.1', stderrTail: [] }) } as unknown as AcpClient,
      cli: {} as unknown as CliBridge,
      workspaces,
      sessions: {} as unknown as SessionManager,
      attachments,
    })
  );

  const server = http.createServer(app);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const addr = server.address();
  assert.ok(addr && typeof addr === 'object');
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  const headers = { Authorization: `Bearer ${authToken}` };

  try {
    // Workspace tree tags mediaKind accurately
    const tree = await workspaces.listWorkspaceTree(wsDir, '');
    const byName = new Map(tree.entries.map((e) => [e.name, e]));
    assert.equal(byName.get('demo.mp4')?.mediaKind, 'video');
    assert.equal(byName.get('voice.mp3')?.mediaKind, 'audio');
    assert.equal(byName.get('spec.pdf')?.mediaKind, 'pdf');
    assert.equal(byName.get('page.html')?.mediaKind, undefined);
    assert.equal(byName.get('vector.svg')?.isImage, true);
    assert.equal(byName.get('vector.svg')?.mediaKind, undefined);

    // Full 200 stream + Range 206 + Range 416 + multi-range/unknown-unit 200 fallback on /api/workspaces/media
    const fullRes = await fetch(`${baseUrl}/api/workspaces/media?path=demo.mp4&cwd=${encodeURIComponent(wsDir)}`, {
      headers,
    });
    assert.equal(fullRes.status, 200);
    assert.equal(fullRes.headers.get('accept-ranges'), 'bytes');
    assert.equal(fullRes.headers.get('content-type'), 'video/mp4');
    assert.equal(fullRes.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(fullRes.headers.get('cache-control'), 'private, no-store');
    assert.equal(fullRes.headers.get('x-frame-options'), 'DENY');
    assert.equal(
      fullRes.headers.get('content-security-policy'),
      "default-src 'none'; media-src 'self'; style-src 'unsafe-inline'; frame-ancestors 'none'"
    );
    assert.ok((fullRes.headers.get('content-disposition') || '').startsWith('inline;'));
    assert.deepEqual(Buffer.from(await fullRes.arrayBuffer()), mediaPayload);

    const videoDlRes = await fetch(
      `${baseUrl}/api/workspaces/media?path=demo.mp4&cwd=${encodeURIComponent(wsDir)}&download=1`,
      { headers }
    );
    assert.equal(videoDlRes.status, 200);
    assert.equal(videoDlRes.headers.get('content-security-policy'), 'sandbox');
    assert.ok((videoDlRes.headers.get('content-disposition') || '').startsWith('attachment;'));

    const partialRes = await fetch(`${baseUrl}/api/workspaces/media?path=demo.mp4&cwd=${encodeURIComponent(wsDir)}`, {
      headers: { ...headers, Range: 'bytes=10-15' },
    });
    assert.equal(partialRes.status, 206);
    assert.equal(partialRes.headers.get('content-range'), `bytes 10-15/${mediaPayload.length}`);
    assert.equal(partialRes.headers.get('content-length'), '6');
    assert.equal(await partialRes.text(), 'ABCDEF');

    const multiRangeRes = await fetch(`${baseUrl}/api/workspaces/media?path=spec.pdf&cwd=${encodeURIComponent(wsDir)}`, {
      headers: { ...headers, Range: 'bytes=0-3, 10-15' },
    });
    assert.equal(multiRangeRes.status, 200);
    assert.equal(multiRangeRes.headers.get('content-range'), null);
    assert.deepEqual(Buffer.from(await multiRangeRes.arrayBuffer()), pdfPayload);

    const unknownUnitRes = await fetch(`${baseUrl}/api/workspaces/media?path=spec.pdf&cwd=${encodeURIComponent(wsDir)}`, {
      headers: { ...headers, Range: 'items=0-5' },
    });
    assert.equal(unknownUnitRes.status, 200);
    assert.deepEqual(Buffer.from(await unknownUnitRes.arrayBuffer()), pdfPayload);

    const badRangeRes = await fetch(`${baseUrl}/api/workspaces/media?path=demo.mp4&cwd=${encodeURIComponent(wsDir)}`, {
      headers: { ...headers, Range: 'bytes=999-1005' },
    });
    assert.equal(badRangeRes.status, 416);
    assert.equal(badRangeRes.headers.get('content-range'), `bytes */${mediaPayload.length}`);

    // PDF inline allows same-origin iframe; ?download=1 forces sandbox + attachment
    const pdfRes = await fetch(`${baseUrl}/api/workspaces/media?path=spec.pdf&cwd=${encodeURIComponent(wsDir)}`, {
      headers,
    });
    assert.equal(pdfRes.status, 200);
    assert.equal(pdfRes.headers.get('content-type'), 'application/pdf');
    assert.equal(pdfRes.headers.get('x-frame-options'), 'SAMEORIGIN');
    assert.equal(pdfRes.headers.get('cache-control'), 'private, no-cache');
    const pdfEtag = pdfRes.headers.get('etag');
    assert.ok(pdfEtag && pdfEtag.startsWith('W/"'), 'inline PDF must emit weak ETag for 304 caching');
    assert.equal(
      pdfRes.headers.get('content-security-policy'),
      "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'self'; object-src 'self'"
    );
    assert.ok((pdfRes.headers.get('content-disposition') || '').startsWith('inline;'));

    // Matching If-None-Match returns 304 Not Modified (0 bytes body) WITH same-origin iframe headers intact
    const pdf304Res = await fetch(`${baseUrl}/api/workspaces/media?path=spec.pdf&cwd=${encodeURIComponent(wsDir)}`, {
      headers: { ...headers, 'If-None-Match': pdfEtag! },
    });
    assert.equal(pdf304Res.status, 304);
    assert.equal(pdf304Res.headers.get('etag'), pdfEtag);
    assert.equal(pdf304Res.headers.get('x-frame-options'), 'SAMEORIGIN');
    assert.equal(
      pdf304Res.headers.get('content-security-policy'),
      "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'self'; object-src 'self'"
    );
    assert.equal((await pdf304Res.arrayBuffer()).byteLength, 0);

    const pdfUnauth304Res = await fetch(`${baseUrl}/api/workspaces/media?path=spec.pdf&cwd=${encodeURIComponent(wsDir)}`, {
      headers: { 'If-None-Match': pdfEtag! },
    });
    assert.equal(pdfUnauth304Res.status, 401);

    // Modifying PDF on disk invalidates ETag and returns 200 OK with fresh bytes
    const updatedPdfPayload = Buffer.concat([pdfPayload, Buffer.from('\n% updated\n')]);
    await fs.writeFile(path.join(wsDir, 'spec.pdf'), updatedPdfPayload);
    const pdfRefreshedRes = await fetch(`${baseUrl}/api/workspaces/media?path=spec.pdf&cwd=${encodeURIComponent(wsDir)}`, {
      headers: { ...headers, 'If-None-Match': pdfEtag! },
    });
    assert.equal(pdfRefreshedRes.status, 200);
    assert.notEqual(pdfRefreshedRes.headers.get('etag'), pdfEtag);
    assert.deepEqual(Buffer.from(await pdfRefreshedRes.arrayBuffer()), updatedPdfPayload);

    // PdfByteCache LRU eviction, ETag storage, oversized replacement eviction, defensive copy isolation, and clear()
    const cache = new PdfByteCache({ maxEntries: 2, maxTotalBytes: 2048 });
    const srcA = new Uint8Array([1, 2, 3, 4]);
    const srcB = new Uint8Array([5, 6, 7, 8]);
    const srcC = new Uint8Array([9, 10, 11, 12]);
    assert.equal(cache.set('/api/attachments/a', srcA, 'W/"4-100"'), true);
    assert.equal(cache.set('/api/attachments/b', srcB, 'W/"4-200"'), true);
    const entryA = cache.getEntry('/api/attachments/a');
    assert.deepEqual(entryA?.data, srcA);
    assert.equal(entryA?.etag, 'W/"4-100"');
    // Mutating returned copy must not corrupt cached entry (protects against worker buffer transfer)
    entryA!.data[0] = 99;
    assert.deepEqual(cache.get('/api/attachments/a'), new Uint8Array([1, 2, 3, 4]));
    // Adding third entry evicts LRU ('/api/attachments/b', since 'a' was just refreshed)
    assert.equal(cache.set('/api/attachments/c', srcC, 'W/"4-300"'), true);
    assert.equal(cache.get('/api/attachments/b'), null);
    assert.deepEqual(cache.get('/api/attachments/a'), srcA);
    assert.deepEqual(cache.get('/api/attachments/c'), srcC);
    // Replacing an existing key with an oversized payload must evict the stale entry instead of keeping it
    assert.equal(cache.set('/api/attachments/a', new Uint8Array(4096), 'W/"4096-400"'), false);
    assert.equal(cache.get('/api/attachments/a'), null);
    cache.clear();
    assert.equal(cache.stats().count, 0);
    assert.equal(cache.stats().totalBytes, 0);

    // P2-02: ?raw=1 raw binary PDF fetch mode avoids Content-Disposition/application/pdf hijacking while keeping CSP sandbox + ETag/304
    assert.equal(toRawPdfFetchUrl('/api/attachments/abc'), '/api/attachments/abc?raw=1');
    assert.equal(
      toRawPdfFetchUrl('/api/workspaces/media?path=spec.pdf&cwd=D%3A%5Cws'),
      '/api/workspaces/media?path=spec.pdf&cwd=D%3A%5Cws&raw=1'
    );
    assert.equal(toRawPdfFetchUrl('blob:http://127.0.0.1:3080/pdf-1'), 'blob:http://127.0.0.1:3080/pdf-1');
    assert.equal(
      toRawPdfFetchUrl('/api/workspaces/media?path=spec.pdf&download=1'),
      '/api/workspaces/media?path=spec.pdf&download=1'
    );

    const rawPdfRes = await fetch(
      `${baseUrl}/api/workspaces/media?path=spec.pdf&cwd=${encodeURIComponent(wsDir)}&raw=1`,
      { headers }
    );
    assert.equal(rawPdfRes.status, 200);
    assert.equal(rawPdfRes.headers.get('content-type'), 'application/octet-stream');
    assert.equal(rawPdfRes.headers.get('content-disposition'), null);
    assert.equal(rawPdfRes.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(rawPdfRes.headers.get('x-frame-options'), 'DENY');
    assert.equal(rawPdfRes.headers.get('content-security-policy'), 'sandbox');
    assert.equal(rawPdfRes.headers.get('cache-control'), 'private, no-cache');
    const rawPdfEtag = rawPdfRes.headers.get('etag');
    assert.ok(rawPdfEtag && rawPdfEtag.startsWith('W/"'));
    assert.deepEqual(Buffer.from(await rawPdfRes.arrayBuffer()), updatedPdfPayload);

    const rawPdf304Res = await fetch(
      `${baseUrl}/api/workspaces/media?path=spec.pdf&cwd=${encodeURIComponent(wsDir)}&raw=1`,
      { headers: { ...headers, 'If-None-Match': rawPdfEtag! } }
    );
    assert.equal(rawPdf304Res.status, 304);
    assert.equal(rawPdf304Res.headers.get('x-frame-options'), 'DENY');
    assert.equal(rawPdf304Res.headers.get('content-security-policy'), 'sandbox');
    assert.equal(rawPdf304Res.headers.get('etag'), rawPdfEtag);
    assert.equal((await rawPdf304Res.arrayBuffer()).byteLength, 0);

    // Explicit download=1 takes precedence over raw=1
    const rawWithDlRes = await fetch(
      `${baseUrl}/api/workspaces/media?path=spec.pdf&cwd=${encodeURIComponent(wsDir)}&raw=1&download=1`,
      { headers }
    );
    assert.equal(rawWithDlRes.status, 200);
    assert.equal(rawWithDlRes.headers.get('content-type'), 'application/pdf');
    assert.ok((rawWithDlRes.headers.get('content-disposition') || '').startsWith('attachment;'));

    // /api/attachments/:id?raw=1 also serves sandboxed application/octet-stream without Content-Disposition
    const pdfAtt = await attachments.saveBuffer(pdfPayload, 'report.pdf', 'application/pdf');
    const rawAttRes = await fetch(`${baseUrl}/api/attachments/${pdfAtt.attachmentId}?raw=1`, { headers });
    assert.equal(rawAttRes.status, 200);
    assert.equal(rawAttRes.headers.get('content-type'), 'application/octet-stream');
    assert.equal(rawAttRes.headers.get('content-disposition'), null);
    assert.equal(rawAttRes.headers.get('x-frame-options'), 'DENY');
    assert.equal(rawAttRes.headers.get('content-security-policy'), 'sandbox');
    const rawAttEtag = rawAttRes.headers.get('etag');
    assert.ok(rawAttEtag && rawAttEtag.startsWith('W/"'));
    assert.deepEqual(Buffer.from(await rawAttRes.arrayBuffer()), pdfPayload);

    // P1-01 & P2-02: fetchPdfBytesWithCache conditional ETag/304 revalidation, disk update pickup, and fail-closed cache eviction
    const origFetch = globalThis.fetch;
    const livePdfPath = path.join(wsDir, 'live-reval.pdf');
    const liveV1 = Buffer.from('%PDF-1.4\n% version-1\n%%EOF\n');
    const liveV2 = Buffer.from('%PDF-1.4\n% version-2-updated-on-disk\n%%EOF\n');
    await fs.writeFile(livePdfPath, liveV1);
    const livePdfUrl = `${baseUrl}/api/workspaces/media?path=live-reval.pdf&cwd=${encodeURIComponent(wsDir)}`;
    const seenRequests: Array<{ url: string; ifNoneMatch: string | null; status: number }> = [];
    let authHeaderMode: 'valid' | 'unauth' = 'valid';
    let syntheticResponse: (() => Response) | null = null;
    clearPdfBytesCache();
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      if (syntheticResponse) {
        return syntheticResponse();
      }
      const reqUrl = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const reqHeaders = new Headers(init?.headers);
      if (authHeaderMode === 'valid') {
        reqHeaders.set('Authorization', `Bearer ${authToken}`);
      }
      const res = await origFetch(input, { ...init, headers: reqHeaders });
      seenRequests.push({
        url: reqUrl,
        ifNoneMatch: reqHeaders.get('if-none-match'),
        status: res.status,
      });
      return res;
    }) as typeof globalThis.fetch;
    try {
      // 1) Initial fetch -> 200 on ?raw=1, populates pdfByteCache with ETag
      const first = await fetchPdfBytesWithCache(livePdfUrl);
      assert.equal(first.fromMemoryCache, false);
      assert.deepEqual(Buffer.from(first.data), liveV1);
      assert.equal(seenRequests.length, 1);
      assert.ok(seenRequests[0].url.includes('raw=1'));
      assert.equal(seenRequests[0].ifNoneMatch, null);
      assert.equal(seenRequests[0].status, 200);
      assert.ok(pdfByteCache.getEntry(livePdfUrl)?.etag);

      // 2) Reopen unchanged -> sends If-None-Match -> server returns 304 -> reuses cached bytes (fromMemoryCache: true)
      const second = await fetchPdfBytesWithCache(livePdfUrl);
      assert.equal(second.fromMemoryCache, true);
      assert.deepEqual(Buffer.from(second.data), liveV1);
      assert.equal(seenRequests.length, 2);
      assert.ok(seenRequests[1].ifNoneMatch?.startsWith('W/"'));
      assert.equal(seenRequests[1].status, 304);

      // 3) Overwrite PDF on disk -> reopen sends stale If-None-Match -> server returns 200 with fresh bytes
      await fs.writeFile(livePdfPath, liveV2);
      const third = await fetchPdfBytesWithCache(livePdfUrl);
      assert.equal(third.fromMemoryCache, false);
      assert.deepEqual(Buffer.from(third.data), liveV2);
      assert.equal(seenRequests.length, 3);
      assert.equal(seenRequests[2].status, 200);

      // 4) Auth revoked (401) -> clears ENTIRE pdfByteCache before throwing
      pdfByteCache.set('/api/attachments/other-doc', new Uint8Array([1, 2, 3]), 'W/"3-1"');
      authHeaderMode = 'unauth';
      await assert.rejects(fetchPdfBytesWithCache(livePdfUrl), /登录状态已失效/);
      assert.equal(pdfByteCache.stats().count, 0);
      authHeaderMode = 'valid';

      // 5) Re-populate then delete PDF on disk (404) -> evicts cached entry before throwing
      const repop = await fetchPdfBytesWithCache(livePdfUrl);
      assert.equal(repop.fromMemoryCache, false);
      assert.ok(pdfByteCache.getEntry(livePdfUrl));
      await fs.unlink(livePdfPath);
      await assert.rejects(fetchPdfBytesWithCache(livePdfUrl), /不存在或已过期/);
      assert.equal(pdfByteCache.getEntry(livePdfUrl), null);

      // 6) Workspace trust revoked (403) -> evicts cached entry before throwing
      pdfByteCache.set(livePdfUrl, new Uint8Array(liveV2), 'W/"99-1"');
      syntheticResponse = () => new Response(JSON.stringify({ error: 'forbidden' }), { status: 403 });
      await assert.rejects(fetchPdfBytesWithCache(livePdfUrl), /无权限读取此 PDF/);
      assert.equal(pdfByteCache.getEntry(livePdfUrl), null);

      // 7) Download-manager HTTP 204 hijack -> explicit diagnostic error & evicts cache (never misreports empty file)
      pdfByteCache.set(livePdfUrl, new Uint8Array(liveV2), 'W/"99-1"');
      syntheticResponse = () => new Response(null, { status: 204 });
      await assert.rejects(fetchPdfBytesWithCache(livePdfUrl), /HTTP 204.*下载管理器拦截/);
      assert.equal(pdfByteCache.getEntry(livePdfUrl), null);

      // 8) Response without ETag must never populate pdfByteCache
      syntheticResponse = () => new Response(liveV1, { status: 200 });
      const noEtagRes = await fetchPdfBytesWithCache(livePdfUrl);
      assert.equal(noEtagRes.fromMemoryCache, false);
      assert.deepEqual(Buffer.from(noEtagRes.data), liveV1);
      assert.equal(pdfByteCache.getEntry(livePdfUrl), null);
    } finally {
      syntheticResponse = null;
      globalThis.fetch = origFetch;
      clearPdfBytesCache();
    }

    // Image Lightbox continuous zoom & pan helpers (small image can zoom in/out; 4K image fits cleanly & clamps pan)
    const smallFit = computeImageFitDimensions(200, 150, 1000, 700);
    assert.deepEqual(smallFit, { baseWidth: 200, baseHeight: 150, fitRatio: 1 });
    const bigFit = computeImageFitDimensions(4000, 2000, 1000, 700);
    assert.equal(bigFit.fitRatio, 0.25);
    assert.equal(bigFit.baseWidth, 1000);
    assert.equal(bigFit.baseHeight, 500);
    assert.equal(stepImageZoom(1, 'in'), 1.25);
    assert.equal(stepImageZoom(1, 'out'), 0.75);
    assert.equal(stepImageZoom(0.25, 'out'), 0.25);
    assert.equal(stepImageZoom(5, 'in'), 5);
    // Pan offset clamps to 0 when scaled image fits inside viewport, and clamps to half-overflow when enlarged
    assert.deepEqual(clampImagePanOffset({ x: 300, y: -200 }, 1, 200, 150, 1000, 700), { x: 0, y: 0 });
    assert.deepEqual(clampImagePanOffset({ x: 999, y: -999 }, 2, 1000, 500, 1000, 700), { x: 500, y: -150 });
    // Cursor-anchored zoom shifts offset toward focal point cleanly
    const anchored = computeAnchoredZoom({
      currentScale: 1,
      nextScale: 2,
      currentOffset: { x: 0, y: 0 },
      focalX: 100,
      focalY: 50,
      baseWidth: 1000,
      baseHeight: 500,
      viewportWidth: 1000,
      viewportHeight: 700,
    });
    assert.equal(anchored.scale, 2);
    assert.deepEqual(anchored.offset, { x: -100, y: -50 });

    const pdfDlRes = await fetch(
      `${baseUrl}/api/workspaces/media?path=spec.pdf&cwd=${encodeURIComponent(wsDir)}&download=1`,
      { headers }
    );
    assert.equal(pdfDlRes.status, 200);
    assert.equal(pdfDlRes.headers.get('content-security-policy'), 'sandbox');
    assert.ok((pdfDlRes.headers.get('content-disposition') || '').startsWith('attachment;'));

    // Reject HTML/SVG (415), outside trustedWorkspaces (403), and EXTRA_LOG_DIRS (403)
    const htmlRes = await fetch(`${baseUrl}/api/workspaces/media?path=page.html&cwd=${encodeURIComponent(wsDir)}`, {
      headers,
    });
    assert.equal(htmlRes.status, 415);
    const svgRes = await fetch(`${baseUrl}/api/workspaces/media?path=vector.svg&cwd=${encodeURIComponent(wsDir)}`, {
      headers,
    });
    assert.equal(svgRes.status, 415);
    const outsideRes = await fetch(
      `${baseUrl}/api/workspaces/media?path=${encodeURIComponent(path.join(outsideDir, 'secret.mp4'))}`,
      { headers }
    );
    assert.equal(outsideRes.status, 403);
    const logDirRes = await fetch(
      `${baseUrl}/api/workspaces/media?path=${encodeURIComponent(path.join(logDir, 'extra.pdf'))}`,
      { headers }
    );
    assert.equal(logDirRes.status, 403);

    // /api/attachments/:id supports Range 206 on audio/PDF while keeping HTML sandboxed as attachment
    const mp3Payload = Buffer.from('ID34567890abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ', 'ascii');
    const audioAtt = await attachments.saveBuffer(mp3Payload, 'clip.mp3', 'application/octet-stream');
    assert.equal(audioAtt.mimeType, 'audio/mpeg');
    assert.equal(audioAtt.isText, false);
    const attRangeRes = await fetch(`${baseUrl}/api/attachments/${audioAtt.attachmentId}`, {
      headers: { ...headers, Range: 'bytes=0-9' },
    });
    assert.equal(attRangeRes.status, 206);
    assert.equal(attRangeRes.headers.get('content-type'), 'audio/mpeg');
    assert.equal(attRangeRes.headers.get('x-frame-options'), 'DENY');
    assert.equal(
      attRangeRes.headers.get('content-security-policy'),
      "default-src 'none'; media-src 'self'; style-src 'unsafe-inline'; frame-ancestors 'none'"
    );
    assert.equal(await attRangeRes.text(), 'ID34567890');

    const htmlAtt = await attachments.saveBuffer(Buffer.from('<h1>hi</h1>'), 'evil.html', 'text/html');
    const htmlAttRes = await fetch(`${baseUrl}/api/attachments/${htmlAtt.attachmentId}`, { headers });
    assert.equal(htmlAttRes.status, 200);
    assert.equal(htmlAttRes.headers.get('content-security-policy'), 'sandbox');
    assert.ok((htmlAttRes.headers.get('content-disposition') || '').startsWith('attachment;'));

    // P2-03: stream open error returns clean 500 JSON with application/json & no-store, never leaking media/Range headers
    const origResolve = workspaces.resolveWorkspaceMedia.bind(workspaces);
    (workspaces as unknown as { resolveWorkspaceMedia: typeof origResolve }).resolveWorkspaceMedia = async () => ({
      path: path.join(wsDir, 'vanished-before-open.mp4'),
      name: 'vanished-before-open.mp4',
      size: 1024,
      mtimeMs: Date.now(),
      mimeType: 'video/mp4',
      mediaKind: 'video',
    });
    try {
      const errRes = await fetch(`${baseUrl}/api/workspaces/media?path=vanished-before-open.mp4&cwd=${encodeURIComponent(wsDir)}`, {
        headers: { ...headers, Range: 'bytes=0-99' },
      });
      assert.equal(errRes.status, 500);
      assert.match(errRes.headers.get('content-type') || '', /^application\/json\b/i);
      assert.equal(errRes.headers.get('cache-control'), 'no-store');
      assert.equal(errRes.headers.get('content-range'), null);
      assert.equal(errRes.headers.get('content-disposition'), null);
      assert.equal(errRes.headers.get('accept-ranges'), null);
      const errJson = (await errRes.json()) as { error?: string };
      assert.equal(errJson.error, '媒体文件读取失败');
    } finally {
      (workspaces as unknown as { resolveWorkspaceMedia: typeof origResolve }).resolveWorkspaceMedia = origResolve;
    }
  } finally {
    attachments.dispose();
    server.close();
    await fs.rm(tmpRoot, { recursive: true, force: true });
  }
});

test('REVIEW_20261221_03 P3-01: Vite dev PDF.js asset middleware enforces post-resolution cmaps/standard_fonts allowlist', async () => {
  const projectRoot = resolveProjectRoot();
  const loaded = await loadConfigFromFile(
    { command: 'serve', mode: 'development' },
    path.join(projectRoot, 'vite.config.ts')
  );
  assert.ok(loaded?.config);
  const rawBase = loaded.config.define?.__PDFJS_ASSET_BASE__;
  assert.equal(typeof rawBase, 'string');
  const assetBase = JSON.parse(rawBase as string) as string;
  assert.match(assetBase, /^\/assets\/pdfjs-/);

  const viteServer = await createViteServer({
    configFile: false,
    root: path.join(projectRoot, 'client'),
    plugins: loaded.config.plugins,
    logLevel: 'silent',
    server: { host: '127.0.0.1', port: 0, hmr: false },
  });
  const rawHttpGet = (port: number, reqPath: string): Promise<{ status: number; contentType: string }> =>
    new Promise((resolve, reject) => {
      const req = http.request({ host: '127.0.0.1', port, path: reqPath, method: 'GET' }, (res) => {
        res.resume();
        res.on('end', () =>
          resolve({
            status: res.statusCode ?? 0,
            contentType: String(res.headers['content-type'] || ''),
          })
        );
      });
      req.on('error', reject);
      req.end();
    });

  try {
    await viteServer.listen();
    const addr = viteServer.httpServer?.address();
    assert.ok(addr && typeof addr === 'object');

    // Traversal out of cmaps/ into pdfjs-dist root (raw .. and percent-encoded %2e%2e) must return 403
    assert.equal((await rawHttpGet(addr.port, `${assetBase}/cmaps/../package.json`)).status, 403);
    assert.equal((await rawHttpGet(addr.port, `${assetBase}/cmaps/%2e%2e/package.json`)).status, 403);
    assert.equal((await rawHttpGet(addr.port, `${assetBase}/standard_fonts/../package.json`)).status, 403);
    assert.equal((await rawHttpGet(addr.port, `${assetBase}/package.json`)).status, 403);

    // Valid cmap file inside cmaps/ still serves 200 application/octet-stream
    const okRes = await rawHttpGet(addr.port, `${assetBase}/cmaps/Adobe-GB1-UCS2.bcmap`);
    assert.equal(okRes.status, 200);
    assert.equal(okRes.contentType, 'application/octet-stream');

    // REVIEW_20261222_01 P2-17: JS fallback decoders in wasm/ are served as text/javascript while unrelated wasm files stay blocked
    const fallbackJsRes = await rawHttpGet(addr.port, `${assetBase}/wasm/jbig2_nowasm_fallback.js`);
    assert.equal(fallbackJsRes.status, 200);
    assert.match(fallbackJsRes.contentType, /^text\/javascript\b/);
    const blockedWasmRes = await rawHttpGet(addr.port, `${assetBase}/wasm/quickjs-eval.wasm`);
    assert.equal(blockedWasmRes.status, 403);
  } finally {
    await viteServer.close();
  }

  // P2-17 + P3-04: custom non-root `base` mounts dev middleware under `<base>/assets/pdfjs-...` and closeBundle copies cmaps/standard_fonts/wasm JS fallbacks
  const subViteServer = await createViteServer({
    configFile: false,
    root: path.join(projectRoot, 'client'),
    base: '/agy-sub/',
    plugins: loaded.config.plugins,
    logLevel: 'silent',
    server: { host: '127.0.0.1', port: 0, hmr: false },
  });
  try {
    await subViteServer.listen();
    const subAddr = subViteServer.httpServer?.address();
    assert.ok(subAddr && typeof subAddr === 'object');
    const subOk = await rawHttpGet(subAddr.port, `/agy-sub${assetBase}/wasm/openjpeg_nowasm_fallback.js`);
    assert.equal(subOk.status, 200);
    assert.match(subOk.contentType, /^text\/javascript\b/);
  } finally {
    await subViteServer.close();
  }

  const tmpOutDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-vite-pdfjs-out-'));
  try {
    const plugins = (loaded.config.plugins || []).flat().filter(Boolean) as Array<{
      name?: string;
      configResolved?: (cfg: { build: { outDir: string }; command: string; base: string }) => void;
      closeBundle?: () => void;
    }>;
    const pdfPlugin = plugins.find((p) => p.name === 'agy-emit-pdfjs-assets');
    assert.ok(pdfPlugin?.configResolved && pdfPlugin?.closeBundle);
    pdfPlugin.configResolved({ build: { outDir: tmpOutDir }, command: 'build', base: '/' });
    pdfPlugin.closeBundle();
    const copiedBase = path.join(tmpOutDir, assetBase.replace(/^\/+/, ''));
    const cmapStat = await fs.stat(path.join(copiedBase, 'cmaps', 'Adobe-GB1-UCS2.bcmap'));
    const fontStat = await fs.stat(path.join(copiedBase, 'standard_fonts', 'FoxitFixed.pfb'));
    const jbig2Stat = await fs.stat(path.join(copiedBase, 'wasm', 'jbig2_nowasm_fallback.js'));
    const openjpegStat = await fs.stat(path.join(copiedBase, 'wasm', 'openjpeg_nowasm_fallback.js'));
    assert.ok(cmapStat.isFile() && fontStat.isFile() && jbig2Stat.isFile() && openjpegStat.isFile());
  } finally {
    await fs.rm(tmpOutDir, { recursive: true, force: true });
  }
});

test('REVIEW_20261222_01: workspace .git/path-boundary guards, upload magic & raster CSP, cache-control, fork validation, window/turn-changes stability, and PDF canvas caps', async () => {
  const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-rev22-core-'));
  const wsA = path.join(tmpRoot, 'ws-a');
  const wsB = path.join(tmpRoot, 'ws-b');
  const untrustedWs = path.join(tmpRoot, 'untrusted');
  const uploadDir = path.join(tmpRoot, 'uploads');

  await fs.mkdir(path.join(wsA, '.git'), { recursive: true });
  await fs.mkdir(path.join(wsA, '.hg'), { recursive: true });
  await fs.mkdir(path.join(wsA, '.svn'), { recursive: true });
  await fs.mkdir(path.join(wsA, '.github'), { recursive: true });
  await fs.mkdir(path.join(wsA, '.agy-update-releases', 'r1'), { recursive: true });
  await fs.mkdir(wsB, { recursive: true });
  await fs.mkdir(untrustedWs, { recursive: true });

  await fs.writeFile(path.join(wsA, '.git', 'config'), '[remote "origin"]\nurl = https://token@example.com/a.git\n');
  await fs.writeFile(path.join(wsA, '.hg', 'hgrc'), '[auth]\n');
  await fs.writeFile(path.join(wsA, '.svn', 'wc.db'), 'svn');
  await fs.writeFile(path.join(wsA, '.agy-update-current.json'), '{"id":"r1"}');
  await fs.writeFile(path.join(wsA, '.agy-update-releases', 'r1', 'secret.txt'), 'internal');
  await fs.writeFile(path.join(wsA, '.gitignore'), 'node_modules/\n');
  await fs.writeFile(path.join(wsA, '.github', 'ci.yml'), 'name: ci\n');
  await fs.writeFile(path.join(wsA, 'hello.txt'), 'ok');
  await fs.writeFile(path.join(wsB, 'other.txt'), 'ws-b');

  const cfg = {
    host: '127.0.0.1',
    port: 0,
    authToken: 'test-token-rev22-core-0001',
    allowedOrigins: [],
    trustProxy: 'off' as const,
    authGlobalMaxFailures: 60,
    authGlobalWindowMs: 60_000,
    agyBin: 'agy',
    agySettingsPath: path.join(tmpRoot, 'missing-settings.json'),
    applyCliPermissions: true,
    extraWorkspaces: [wsA, wsB],
    extraLogDirs: [],
    processPerSession: false,
    quotaCacheTtlMs: 300_000,
    updateCheckCacheTtlMs: 1_800_000,
    sessionSizeWaitMs: 0,
    sessionSizeRefreshWaitMs: 0,
    enableSelfUpdate: false,
    selfUpdateRestartMode: 'exit',
    projectRoot: tmpRoot,
    runtimeRoot: tmpRoot,
  } as unknown as ServerConfig;
  const workspaces = new WorkspaceService(cfg);
  const attachments = new AttachmentStore(uploadDir);
  const auth = new AuthService(cfg.authToken, 'off');

  const app = express();
  app.use(express.json());
  app.use(
    '/api',
    createApiRouter({
      config: cfg,
      auth,
      acp: { getStatus: () => ({ connected: true, version: '1.6.1' }) } as never,
      cli: {} as never,
      workspaces,
      sessions: {
        forkSession: async () => {
          throw new Error('should not be reached on invalid params');
        },
      } as never,
      attachments,
    })
  );
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address();
  assert.ok(addr && typeof addr === 'object');
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  const authHeaders = { Authorization: `Bearer ${cfg.authToken}` };

  try {
    // 1) P1-02: .git / .hg / .svn / .agy-update-* are blocked while .gitignore & .github/* remain readable
    assert.equal(isSensitiveFilePath(path.join(wsA, '.git', 'config')), true);
    assert.equal(isSensitiveFilePath(path.join(wsA, '.agy-update-current.json')), true);
    assert.equal(isSensitiveFilePath(path.join(wsA, '.gitignore')), false);
    assert.equal(isSensitiveFilePath(path.join(wsA, '.github', 'ci.yml')), false);

    await assert.rejects(() => workspaces.readFilePreview('.git/config', wsA), /禁止远程预览敏感文件/);
    await assert.rejects(() => workspaces.readFilePreview('.hg/hgrc', wsA), /禁止远程预览敏感文件/);
    await assert.rejects(() => workspaces.readFilePreview('.svn/wc.db', wsA), /禁止远程预览敏感文件/);
    await assert.rejects(() => workspaces.readFilePreview('.agy-update-current.json', wsA), /禁止远程预览敏感文件/);
    await assert.rejects(() => workspaces.readFilePreview('.agy-update-releases/r1/secret.txt', wsA), /禁止远程预览敏感文件/);
    assert.equal((await workspaces.readFilePreview('.gitignore', wsA)).content.trim(), 'node_modules/');
    assert.equal((await workspaces.readFilePreview('.github/ci.yml', wsA)).content.trim(), 'name: ci');

    // 2) P2-09: relative escape across trusted workspaces, untrusted cwd with absolute path, NUL & Windows drive-relative paths
    await assert.rejects(() => workspaces.readFilePreview('../ws-b/other.txt', wsA), /越出当前工作区边界/);
    await assert.rejects(() => workspaces.readFilePreview(path.join(wsA, 'hello.txt'), untrustedWs), /trustedWorkspaces/i);
    await assert.rejects(() => workspaces.readFilePreview('hello.txt\0.png', wsA), /Invalid file path/);
    if (process.platform === 'win32') {
      await assert.rejects(() => workspaces.readFilePreview('C:hello.txt', wsA), /drive-relative/);
    }

    // 3) P1-04 + P2-07: spoofed X-File-Mime downgraded by magic check; inline raster image gets strict CSP; uploads use private no-store
    const spoofedHtml = Buffer.from('<html><script>alert(1)</script></html>', 'utf8');
    assert.equal(matchesSafeInlineMagic(spoofedHtml, 'application/pdf'), false);
    assert.equal(matchesSafeInlineMagic(spoofedHtml, 'image/png'), false);
    assert.equal(matchesSafeInlineMagic(Buffer.from('%PDF-1.7\n'), 'application/pdf'), true);
    assert.equal(matchesSafeInlineMagic(Buffer.from('\x00\x00\x00\x1cftypmif1\x00\x00\x00\x00mif1avif', 'latin1'), 'image/avif'), true);

    const uploadSpoofRes = await fetch(`${baseUrl}/api/uploads`, {
      method: 'POST',
      headers: {
        ...authHeaders,
        'Content-Type': 'application/octet-stream',
        'X-File-Name': encodeURIComponent('evil.pdf'),
        'X-File-Mime': 'application/pdf',
        'X-Workspace-Path': encodeURIComponent(wsA),
      },
      body: spoofedHtml,
    });
    assert.equal(uploadSpoofRes.status, 201);
    const spoofMeta = (await uploadSpoofRes.json()) as { attachmentId: string; mimeType: string };
    assert.equal(spoofMeta.mimeType, 'application/octet-stream');
    const fetchSpoofRes = await fetch(`${baseUrl}/api/attachments/${spoofMeta.attachmentId}`, { headers: authHeaders });
    assert.equal(fetchSpoofRes.status, 200);
    assert.equal(fetchSpoofRes.headers.get('content-security-policy'), 'sandbox');
    assert.equal(fetchSpoofRes.headers.get('cache-control'), 'private, no-store');
    assert.ok((fetchSpoofRes.headers.get('content-disposition') || '').startsWith('attachment;'));

    const validPng = Buffer.from('89504e470d0a1a0a0000000d494844520000000100000001', 'hex');
    const pngUploadRes = await fetch(`${baseUrl}/api/uploads`, {
      method: 'POST',
      headers: {
        ...authHeaders,
        'Content-Type': 'application/octet-stream',
        'X-File-Name': encodeURIComponent('ok.png'),
        'X-File-Mime': 'image/png',
      },
      body: validPng,
    });
    assert.equal(pngUploadRes.status, 201);
    const pngMeta = (await pngUploadRes.json()) as { attachmentId: string; mimeType: string };
    assert.equal(pngMeta.mimeType, 'image/png');
    const fetchPngRes = await fetch(`${baseUrl}/api/attachments/${pngMeta.attachmentId}`, { headers: authHeaders });
    assert.equal(fetchPngRes.status, 200);
    assert.equal(fetchPngRes.headers.get('x-frame-options'), 'DENY');
    assert.equal(
      fetchPngRes.headers.get('content-security-policy'),
      "default-src 'none'; img-src 'self'; style-src 'unsafe-inline'; frame-ancestors 'none'"
    );
    assert.equal(fetchPngRes.headers.get('cache-control'), 'private, no-store');

    // 4) P3-03: POST /api/sessions/:id/fork rejects non-string anchor and malformed mode
    const badAnchorRes = await fetch(`${baseUrl}/api/sessions/sess-1/fork`, {
      method: 'POST',
      headers: { ...authHeaders, 'Content-Type': 'application/json' },
      body: JSON.stringify({ anchor: 123 }),
    });
    assert.equal(badAnchorRes.status, 400);
    const badModeRes = await fetch(`${baseUrl}/api/sessions/sess-1/fork`, {
      method: 'POST',
      headers: { ...authHeaders, 'Content-Type': 'application/json' },
      body: JSON.stringify({ mode: 'bad mode with space' }),
    });
    assert.equal(badModeRes.status, 400);

    // 5) P1-13 & P1-07: sessionWindow ignores out-of-window afterMessageId, applies compaction_update, and checks bootId on non-detached merge
    const baseSnap: ClientSessionSnapshot = {
      sessionId: 's-win',
      cwd: wsA,
      title: 'Test',
      isRunning: false,
      stateVersion: 5,
      bootId: 'boot-1',
      usage: null,
      configOptions: [],
      modes: null,
      availableCommands: [],
      messages: [
        { id: 'u_5', role: 'user', blocks: [{ id: 'b5', kind: 'text', text: 'hi' }] },
        { id: 'msg_compact_fb_1', role: 'system', blocks: [{ id: 'bf1', kind: 'compaction', compaction: { trigger: 'manual' } }] },
      ],
      totalMessages: 10,
      hasMoreMessages: true,
      pendingPermissions: [],
      pendingElicitations: [],
      lastError: null,
    };
    const afterMissingAnchor = applySessionDelta(baseSnap, {
      kind: 'message_append',
      afterMessageId: 'u_1_outside_window',
      message: { id: 'msg_compact_99', role: 'system', blocks: [{ id: 'b99', kind: 'compaction', compaction: { trigger: 'auto' } }] },
    });
    assert.equal(afterMissingAnchor.messages.length, 2, 'must not append historical compaction to tail when anchor is before window');
    assert.equal(afterMissingAnchor.totalMessages, 11);

    const afterReconcile = applySessionDelta(baseSnap, {
      kind: 'compaction_update',
      messageId: 'msg_compact_fb_1',
      blockId: 'bf1',
      compaction: { trigger: 'manual', stepIndex: 120, beforeTokens: 90_000, afterTokens: 12_000 },
      timestamp: '2026-12-22T01:00:00Z',
    });
    const updatedBlk = afterReconcile.messages[1].blocks[0];
    assert.equal(updatedBlk.kind, 'compaction');
    assert.equal(updatedBlk.compaction.beforeTokens, 90_000);
    assert.equal(afterReconcile.messages[1].timestamp, '2026-12-22T01:00:00Z');

    const prevLong: ClientSessionSnapshot = {
      ...baseSnap,
      messages: [
        { id: 'm1', role: 'user', blocks: [{ id: 'b1', kind: 'text', text: 'old-gen' }] },
        { id: 'm2', role: 'assistant', blocks: [{ id: 'b2', kind: 'text', text: 'old-ans' }] },
        { id: 'm3', role: 'user', blocks: [{ id: 'b3', kind: 'text', text: 'tail' }] },
      ],
    };
    const mergedNewBoot = mergeIncomingSessionSnapshot(prevLong, {
      ...baseSnap,
      bootId: 'boot-2',
      messages: [{ id: 'm2', role: 'assistant', blocks: [{ id: 'b2n', kind: 'text', text: 'new-gen' }] }],
      hasMoreMessages: true,
      totalMessages: 5,
    });
    assert.deepEqual(
      mergedNewBoot.messages.map((m) => m.id),
      ['m2'],
      'bootId change on non-detached merge must not splice stale previous-generation messages'
    );

    // 6) P1-14: resolveWorkspaceLightboxTarget handles both images and audio/video/PDF consistently
    const imgTarget = resolveWorkspaceLightboxTarget({ path: 'assets/logo.png', cwd: wsA });
    assert.equal(imgTarget?.kind, 'image');
    assert.ok(imgTarget?.src.startsWith('/api/workspaces/image?'));
    const pdfTarget = resolveWorkspaceLightboxTarget({ path: 'docs/spec.pdf', cwd: wsA });
    assert.equal(pdfTarget?.kind, 'pdf');
    assert.ok(pdfTarget?.src.startsWith('/api/workspaces/media?'));
    assert.equal(resolveWorkspaceLightboxTarget({ path: 'src/index.ts', cwd: wsA }), null);

    // 7) P1-11: resolveAssistantTurnChangeBuckets preserves strict priorBlocks reference across 3+ segments
    const a1Blocks: ChatBlock[] = [{ id: 't1', kind: 'text', text: 'p1' }];
    const a2Blocks: ChatBlock[] = [{ id: 't2', kind: 'text', text: 'p2' }];
    const a3Blocks: ChatBlock[] = [{ id: 't3', kind: 'text', text: 'p3' }];
    const multiMsgs = [
      { id: 'u1', role: 'user' as const, blocks: [{ id: 'u1b', kind: 'text' as const, text: 'go' }] },
      { id: 'a1', role: 'assistant' as const, blocks: a1Blocks },
      { id: 'c1', role: 'system' as const, blocks: [{ id: 'c1b', kind: 'compaction' as const, compaction: { trigger: 'auto' as const } }] },
      { id: 'a2', role: 'assistant' as const, blocks: a2Blocks },
      { id: 'c2', role: 'system' as const, blocks: [{ id: 'c2b', kind: 'compaction' as const, compaction: { trigger: 'auto' as const } }] },
      { id: 'a3', role: 'assistant' as const, blocks: a3Blocks },
    ];
    const buckets1 = resolveAssistantTurnChangeBuckets(multiMsgs);
    const buckets2 = resolveAssistantTurnChangeBuckets([
      ...multiMsgs,
      { id: 'u2', role: 'user' as const, blocks: [{ id: 'u2b', kind: 'text' as const, text: 'next' }] },
    ]);
    assert.strictEqual(buckets1.get('a3')?.priorBlocks, buckets2.get('a3')?.priorBlocks);

    // 8) P1-15 + P3-02 + P3-04: PDF canvas caps & fetchPdfBytesWithCache AbortSignal / forceRefresh / data: URL
    const hugeDims = computePdfCanvasDimensions({
      pageWidth: 600,
      pageHeight: 12000,
      targetWidth: 2200,
      dpr: 2,
    });
    assert.ok(hugeDims.canvasWidth <= PDF_MAX_CANVAS_DIM);
    assert.ok(hugeDims.canvasHeight <= PDF_MAX_CANVAS_DIM);
    assert.ok(hugeDims.canvasWidth * hugeDims.canvasHeight <= PDF_MAX_CANVAS_PIXELS);
    assert.equal(hugeDims.cssWidth, 2200);

    const origFetch = globalThis.fetch;
    try {
      clearPdfBytesCache();
      let fetchCalls = 0;
      let sawForceReloadCache: RequestCache | undefined;
      globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
        fetchCalls += 1;
        if (init?.signal?.aborted) {
          throw new DOMException('Aborted', 'AbortError');
        }
        const url = String(input);
        if (url.startsWith('data:')) {
          return new Response(Buffer.from('%PDF-1.4\nDATA'), { status: 200 });
        }
        sawForceReloadCache = init?.cache;
        return new Response(Buffer.from('%PDF-1.4\nLIVE'), {
          status: 200,
          headers: { ETag: 'W/"pdf-v1"' },
        });
      }) as typeof fetch;

      const dataUrlRes = await fetchPdfBytesWithCache('data:application/pdf;base64,JVBERi0xLjQ=');
      assert.equal(dataUrlRes.fromMemoryCache, false);
      assert.ok(dataUrlRes.data.byteLength > 0);

      await fetchPdfBytesWithCache('/api/workspaces/media?path=a.pdf');
      const forceRes = await fetchPdfBytesWithCache('/api/workspaces/media?path=a.pdf', { forceRefresh: true });
      assert.equal(forceRes.fromMemoryCache, false);
      assert.equal(sawForceReloadCache, 'reload');
      assert.equal(fetchCalls, 3);

      const abortCtrl = new AbortController();
      abortCtrl.abort();
      await assert.rejects(
        () => fetchPdfBytesWithCache('/api/workspaces/media?path=a.pdf', { signal: abortCtrl.signal }),
        /Abort/i
      );
    } finally {
      globalThis.fetch = origFetch;
      clearPdfBytesCache();
    }
  } finally {
    attachments.dispose();
    server.close();
    await fs.rm(tmpRoot, { recursive: true, force: true });
  }
});

test('REVIEW_20261222_02: readonly media cross-workspace isolation & streamFileWithRange fd/pin cleanup on stat/stream throw', async () => {
  const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-rev22-r2-'));
  const wsA = path.join(tmpRoot, 'ws-a');
  const wsB = path.join(tmpRoot, 'ws-b');
  const sharedDir = path.join(tmpRoot, 'shared');
  await fs.mkdir(wsA, { recursive: true });
  await fs.mkdir(wsB, { recursive: true });
  await fs.mkdir(sharedDir, { recursive: true });

  const sharedPng = path.join(sharedDir, 'shared.png');
  const sharedPdf = path.join(sharedDir, 'shared.pdf');
  const pngBytes = Buffer.from([
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d,
    0x49, 0x48, 0x44, 0x52, 0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
  ]);
  const pdfBytes = Buffer.from('%PDF-1.4\n1 0 obj << >> endobj\n%%EOF\n', 'ascii');
  await fs.writeFile(sharedPng, pngBytes);
  await fs.writeFile(sharedPdf, pdfBytes);

  const cfg = {
    host: '127.0.0.1',
    port: 0,
    authToken: 'test-token-rev22-r2-0001',
    allowedOrigins: [],
    trustProxy: 'off' as const,
    authGlobalMaxFailures: 60,
    authGlobalWindowMs: 60_000,
    agyBin: 'agy',
    agySettingsPath: path.join(tmpRoot, 'missing-settings.json'),
    applyCliPermissions: true,
    extraWorkspaces: [wsA, wsB],
    extraLogDirs: [],
    processPerSession: false,
    quotaCacheTtlMs: 300_000,
    updateCheckCacheTtlMs: 1_800_000,
    sessionSizeWaitMs: 0,
    sessionSizeRefreshWaitMs: 0,
    enableSelfUpdate: false,
    selfUpdateRestartMode: 'exit',
    projectRoot: tmpRoot,
    runtimeRoot: tmpRoot,
  } as unknown as ServerConfig;
  const attachments = new AttachmentStore(path.join(tmpRoot, 'att'));
  const ws = new WorkspaceService(cfg);
  const auth = new AuthService(cfg.authToken, 'off');
  const authHeaders = { Authorization: `Bearer ${cfg.authToken}` };

  const app = express();
  app.use(express.json());
  app.use(
    '/api',
    createApiRouter({
      config: cfg,
      auth,
      acp: { getStatus: () => ({ connected: true, version: '1.6.1' }) } as never,
      cli: {} as never,
      workspaces: ws,
      sessions: {} as never,
      attachments,
      bootId: 'boot-r2',
    })
  );

  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as { port: number }).port;
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    // P2-01: same disk path registered by two workspaces must get separate workspace-scoped IDs
    const imgA = attachments.registerReadOnlyImage(sharedPng, pngBytes.length, 'shared.png', {
      workspacePath: wsA,
      sessionId: 'sess-a',
    });
    const imgB = attachments.registerReadOnlyImage(sharedPng, pngBytes.length, 'shared.png', {
      workspacePath: wsB,
      sessionId: 'sess-b',
    });
    assert.ok(imgA && imgB);
    assert.notEqual(imgA.attachmentId, imgB.attachmentId, 'different workspaces must not share a read-only image ID');
    assert.equal(imgA.workspacePath, wsA);
    assert.equal(imgB.workspacePath, wsB);

    const pdfA = attachments.registerReadOnlyMedia(sharedPdf, pdfBytes.length, 'shared.pdf', {
      workspacePath: wsA,
      sessionId: 'sess-a',
    });
    const pdfB = attachments.registerReadOnlyMedia(sharedPdf, pdfBytes.length, 'shared.pdf', {
      workspacePath: wsB,
      sessionId: 'sess-b',
    });
    assert.ok(pdfA && pdfB);
    assert.notEqual(pdfA.attachmentId, pdfB.attachmentId, 'different workspaces must not share a read-only media ID');

    // Revoking sess-a must remove wsA records without affecting wsB records
    attachments.revokeBySession('sess-a');
    assert.equal(attachments.get(imgA.attachmentId), undefined);
    assert.equal(attachments.get(pdfA.attachmentId), undefined);
    assert.ok(attachments.get(imgB.attachmentId));
    assert.ok(attachments.get(pdfB.attachmentId));

    // P2-02: streamFileWithRange closes FileHandle and releases attachments.pin when stat() or createReadStream() throws
    const ownedAtt = await attachments.saveBuffer(pngBytes, 'pin-test.png', 'image/png', {
      workspacePath: wsA,
      sessionId: 'sess-pin',
    });
    const origOpen = fs.open;
    try {
      // Case 1: handle.stat() throws
      let statCloseCount = 0;
      let pinnedDuringStat = false;
      (fs as unknown as { open: typeof fs.open }).open = (async (p: Parameters<typeof fs.open>[0], ...rest: unknown[]) => {
        if (String(p) === ownedAtt.diskPath) {
          return {
            stat: async () => {
              pinnedDuringStat = attachments.isPinned(ownedAtt.attachmentId);
              throw new Error('simulated stat EIO');
            },
            close: async () => {
              statCloseCount += 1;
            },
          } as unknown as Awaited<ReturnType<typeof fs.open>>;
        }
        return (origOpen as (...args: unknown[]) => ReturnType<typeof fs.open>).call(fs, p, ...rest);
      }) as typeof fs.open;

      const r1 = await fetch(`${baseUrl}/api/attachments/${ownedAtt.attachmentId}`, { headers: authHeaders });
      assert.equal(r1.status, 500);
      assert.equal(pinnedDuringStat, true, 'attachment must be pinned while streaming route runs');
      assert.equal(statCloseCount, 1, 'handle.close() must be called when handle.stat() throws');
      assert.equal(
        attachments.isPinned(ownedAtt.attachmentId),
        false,
        'attachments.pin must be released when handle.stat() throws'
      );

      // Case 2: handle.createReadStream() throws synchronously
      let streamCloseCount = 0;
      let pinnedDuringCreateStream = false;
      (fs as unknown as { open: typeof fs.open }).open = (async (p: Parameters<typeof fs.open>[0], ...rest: unknown[]) => {
        if (String(p) === ownedAtt.diskPath) {
          return {
            stat: async () => ({ isFile: () => true, size: pngBytes.length, mtimeMs: Date.now() }),
            createReadStream: () => {
              pinnedDuringCreateStream = attachments.isPinned(ownedAtt.attachmentId);
              throw new Error('simulated createReadStream failure');
            },
            close: async () => {
              streamCloseCount += 1;
            },
          } as unknown as Awaited<ReturnType<typeof fs.open>>;
        }
        return (origOpen as (...args: unknown[]) => ReturnType<typeof fs.open>).call(fs, p, ...rest);
      }) as typeof fs.open;

      const r2 = await fetch(`${baseUrl}/api/attachments/${ownedAtt.attachmentId}`, { headers: authHeaders });
      assert.equal(r2.status, 500);
      assert.equal(pinnedDuringCreateStream, true, 'attachment must be pinned before createReadStream throws');
      assert.equal(streamCloseCount, 1, 'handle.close() must be called when createReadStream() throws');
      assert.equal(
        attachments.isPinned(ownedAtt.attachmentId),
        false,
        'attachments.pin must be released when createReadStream() throws'
      );
    } finally {
      (fs as unknown as { open: typeof fs.open }).open = origOpen;
    }

    // Revoke removes the registry entry synchronously and unlinks the disk file asynchronously
    assert.equal(attachments.revoke(ownedAtt.attachmentId), true);
    assert.equal(attachments.get(ownedAtt.attachmentId), undefined);
    const unlinkDeadline = Date.now() + 2000;
    let unlinked = false;
    while (Date.now() < unlinkDeadline) {
      try {
        await fs.stat(ownedAtt.diskPath);
        await new Promise((r) => setTimeout(r, 15));
      } catch (err) {
        if ((err as NodeJS.ErrnoException | undefined)?.code === 'ENOENT') {
          unlinked = true;
          break;
        }
        throw err;
      }
    }
    assert.equal(unlinked, true, 'revoked owned attachment file must be unlinked from disk');
  } finally {
    attachments.dispose();
    server.close();
    await fs.rm(tmpRoot, { recursive: true, force: true });
  }
});

test('PWA theme-color modal scrim blending, dual-manifest sync, and manifest JSON invariants', async () => {
  // 1. Pure alpha blending & fail-safe parsing (HEX 3/4/6/8, RGB(A), HSL(A), OKLCH, alpha semantics)
  assert.equal(blendHexWithOverlay('#ffffff', 0.65), '#5b5d68');
  assert.equal(blendHexWithOverlay('#fff', 0.5, '#000'), '#808080');
  assert.equal(blendHexWithOverlay('rgb(255, 255, 255)', 0.9, '#020617'), '#1b1f2e');
  assert.equal(blendHexWithOverlay('rgb(255 255 255)', 0.25, '#020617'), '#c0c1c5');
  assert.equal(blendHexWithOverlay('hsl(35 70% 90%)', 0.25, '#020617'), '#bab0a4');
  assert.equal(blendHexWithOverlay('oklch(0.9 0.05 80)', 0.25, '#020617'), '#b4a691');
  // Translucent bases preserve alpha when composited standalone and flatten cleanly over an explicit backdrop
  assert.equal(blendHexWithOverlay('#ff000080', 0.5, '#000000'), 'rgba(85, 0, 0, 0.751)');
  assert.equal(blendHexWithOverlay('hsl(35 70% 90% / 0.5)', 0.25, '#020617', '#ffffff'), '#bdb8b5');
  assert.equal(blendHexWithOverlay('#ffffff', 0), '#ffffff');
  assert.equal(blendHexWithOverlay('var(--custom)', 0.65), 'var(--custom)');
  assert.equal(resolveManifestHref(true), '/manifest.webmanifest');
  assert.equal(resolveManifestHref(false), '/manifest-light.webmanifest');

  // 2. Dual static manifests share identity/scope and differ only in theme/background colors
  const [darkRaw, lightRaw] = await Promise.all([
    fs.readFile(path.resolve('public/manifest.webmanifest'), 'utf8'),
    fs.readFile(path.resolve('public/manifest-light.webmanifest'), 'utf8'),
  ]);
  const darkManifest = JSON.parse(darkRaw) as Record<string, unknown>;
  const lightManifest = JSON.parse(lightRaw) as Record<string, unknown>;
  assert.equal(darkManifest.id, '/');
  assert.equal(lightManifest.id, '/');
  assert.equal(darkManifest.scope, '/');
  assert.equal(lightManifest.scope, '/');
  assert.equal(darkManifest.start_url, '/');
  assert.equal(lightManifest.start_url, '/');
  assert.equal(darkManifest.background_color, '#0b0f17');
  assert.equal(darkManifest.theme_color, '#0b0f17');
  assert.equal(lightManifest.background_color, '#ffffff');
  assert.equal(lightManifest.theme_color, '#ffffff');

  // 3. DOM synchronization: manifest link switches by color mode, stacked scrim overlays pick strongest & restore cleanly
  type FakeHeadNode = {
    tagName: string;
    name: string;
    content: string;
    rel: string;
    href: string;
    id: string;
    textContent: string;
    parentNode: unknown;
    getAttribute: (attr: string) => string | null;
    remove: () => void;
  };
  const headNodes: FakeHeadNode[] = [];
  const createHeadNode = (tag: string): FakeHeadNode => {
    const node: FakeHeadNode = {
      tagName: tag.toUpperCase(),
      name: '',
      content: '',
      rel: '',
      href: '',
      id: '',
      textContent: '',
      parentNode: null,
      getAttribute(attr: string) {
        if (attr === 'content') return node.content;
        if (attr === 'href') return node.href;
        if (attr === 'name') return node.name;
        if (attr === 'rel') return node.rel;
        return null;
      },
      remove() {
        const idx = headNodes.indexOf(node);
        if (idx >= 0) headNodes.splice(idx, 1);
        node.parentNode = null;
      },
    };
    return node;
  };

  const fakeHead = {
    querySelectorAll(selector: string) {
      const metaMatch = /^meta\[name="([^"]+)"\]$/.exec(selector);
      if (metaMatch) {
        return headNodes.filter((n) => n.tagName === 'META' && n.name === metaMatch[1]);
      }
      if (selector === 'link[rel="manifest"]') {
        return headNodes.filter((n) => n.tagName === 'LINK' && n.rel === 'manifest');
      }
      return [];
    },
    appendChild(node: FakeHeadNode) {
      headNodes.push(node);
      node.parentNode = fakeHead;
      return node;
    },
  };
  const rootClasses = new Set<string>();
  const fakeDoc = {
    head: fakeHead,
    documentElement: {
      dataset: {} as Record<string, string>,
      classList: {
        toggle(cls: string, force?: boolean) {
          if (force) rootClasses.add(cls);
          else rootClasses.delete(cls);
        },
      },
      style: {
        setProperty() {},
      },
    },
    createElement: createHeadNode,
    getElementById(id: string) {
      return headNodes.find((n) => n.id === id) ?? null;
    },
  };

  const origDoc = (globalThis as { document?: unknown }).document;
  (globalThis as { document?: unknown }).document = fakeDoc;
  let releaseModal: (() => void) | null = null;
  let releaseLightbox: (() => void) | null = null;
  try {
    const readMeta = (name: string) =>
      headNodes.find((n) => n.tagName === 'META' && n.name === name)?.content ?? null;
    const readManifest = () =>
      headNodes.find((n) => n.tagName === 'LINK' && n.rel === 'manifest')?.href ?? null;

    applyAppearanceToDocument({
      config: DEFAULT_APPEARANCE_CONFIG,
      local: { ...DEFAULT_LOCAL_APPEARANCE_PREFS, colorMode: 'light' },
      isDark: false,
    });
    assert.equal(readMeta('theme-color'), '#ffffff');
    assert.equal(readManifest(), '/manifest-light.webmanifest');

    releaseModal = acquireThemeColorOverlay(0.65);
    assert.equal(readMeta('theme-color'), '#5b5d68');
    assert.equal(getEffectiveThemeColor(), '#5b5d68');

    releaseLightbox = acquireThemeColorOverlay(0.9);
    assert.equal(readMeta('theme-color'), '#1b1f2e');

    // Switching theme while scrim is active recomputes dimmed status-bar color from the new base
    applyAppearanceToDocument({
      config: DEFAULT_APPEARANCE_CONFIG,
      local: { ...DEFAULT_LOCAL_APPEARANCE_PREFS, colorMode: 'dark' },
      isDark: true,
    });
    assert.equal(readManifest(), '/manifest.webmanifest');
    assert.equal(readMeta('theme-color'), blendHexWithOverlay('#0f172a', 0.9));

    releaseLightbox();
    releaseLightbox(); // idempotent double release
    releaseLightbox = null;
    assert.equal(readMeta('theme-color'), blendHexWithOverlay('#0f172a', 0.65));

    releaseModal();
    releaseModal = null;
    assert.equal(readMeta('theme-color'), '#0f172a');
    assert.equal(getEffectiveThemeColor(), '#0f172a');

    // Custom non-HEX/RGB surface (HSL & translucent HSLA) blends accurately under modal scrims and restores cleanly
    applyAppearanceToDocument({
      config: {
        ...DEFAULT_APPEARANCE_CONFIG,
        customTokens: { light: { surface: 'hsl(35 70% 90%)' } },
      },
      local: { ...DEFAULT_LOCAL_APPEARANCE_PREFS, colorMode: 'light' },
      isDark: false,
    });
    assert.equal(readMeta('theme-color'), 'hsl(35 70% 90%)');
    releaseModal = acquireThemeColorOverlay(0.25);
    assert.equal(readMeta('theme-color'), '#bab0a4');
    releaseModal();
    releaseModal = null;
    assert.equal(readMeta('theme-color'), 'hsl(35 70% 90%)');
  } finally {
    releaseLightbox?.();
    releaseModal?.();
    if (origDoc === undefined) {
      delete (globalThis as { document?: unknown }).document;
    } else {
      (globalThis as { document?: unknown }).document = origDoc;
    }
  }
});

test('REVIEW_20261227_05 P3-01: File tree search preserves loaded and server target-resolved media metadata', async () => {
  // 1. Loaded tree metadata (e.g. extensionless symlink pointing to PDF) wins even if server only returns string paths
  const mergedFromLoaded = mergeFileTreeSearchMatchItems(
    'docs',
    ['docs/linked-report', 'docs/alias-image.png'],
    null,
    [
      { name: 'linked-report', path: 'docs/linked-report', kind: 'file', size: 4096, mediaKind: 'pdf' },
      { name: 'alias-image.png', path: 'docs/alias-image.png', kind: 'file', size: 128 },
    ],
    true
  );
  assert.equal(mergedFromLoaded.length, 2);
  assert.deepEqual(mergedFromLoaded[0], {
    path: 'docs/linked-report',
    size: 4096,
    mediaKind: 'pdf',
    hasResolvedMeta: true,
  });
  // Explicit server-resolved non-media entry preserves `hasResolvedMeta: true` so UI does not misclassify by `.png` name
  assert.deepEqual(mergedFromLoaded[1], {
    path: 'docs/alias-image.png',
    size: 128,
    hasResolvedMeta: true,
  });
  // Verify strictResolvedMeta routes extensionless PDF alias to lightbox & `.png` text alias to text viewer
  assert.equal(
    resolveWorkspaceLightboxTarget({
      path: mergedFromLoaded[0].path,
      cwd: '/ws',
      isImage: mergedFromLoaded[0].isImage,
      mediaKind: mergedFromLoaded[0].mediaKind,
      strictResolvedMeta: mergedFromLoaded[0].hasResolvedMeta,
    })?.kind,
    'pdf'
  );
  assert.equal(
    resolveWorkspaceLightboxTarget({
      path: mergedFromLoaded[1].path,
      cwd: '/ws',
      strictResolvedMeta: mergedFromLoaded[1].hasResolvedMeta,
    }),
    null
  );

  // 2. Unloaded entries returned by `/api/workspaces/files` retain server target-resolved `entries` metadata
  // including reverse aliases (e.g. `readme-alias.pdf` whose resolved target is plain text, so no mediaKind/isImage)
  const mergedFromServerEntries = mergeFileTreeSearchMatchItems(
    'sub',
    ['sub/deep-pdf', 'sub/deep-photo', 'sub/readme-alias.pdf'],
    [
      { path: 'sub/deep-pdf', mediaKind: 'pdf' },
      { path: 'sub/deep-photo', isImage: true },
      { path: 'sub/readme-alias.pdf' },
    ],
    [],
    false
  );
  assert.deepEqual(mergedFromServerEntries, [
    { path: 'sub/deep-pdf', mediaKind: 'pdf', hasResolvedMeta: true },
    { path: 'sub/deep-photo', isImage: true, hasResolvedMeta: true },
    { path: 'sub/readme-alias.pdf', hasResolvedMeta: true },
  ]);
  assert.equal(
    resolveWorkspaceLightboxTarget({
      path: 'sub/readme-alias.pdf',
      cwd: '/ws',
      strictResolvedMeta: true,
    }),
    null,
    'Reverse-aliased `.pdf` resolved by server as text must NOT route to PDF lightbox'
  );

  // 3. WorkspaceService.searchFileEntries classifies media & image files consistently with listWorkspaceTree
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-rev27-r5-search-'));
  const wsDir = path.join(tmpDir, 'ws');
  const settingsPath = path.join(tmpDir, 'settings.json');
  await fs.mkdir(path.join(wsDir, 'assets'), { recursive: true });
  await fs.writeFile(path.join(wsDir, 'assets', 'manual.pdf'), '%PDF-1.4\n', 'utf8');
  await fs.writeFile(path.join(wsDir, 'assets', 'cover.png'), Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
  await fs.writeFile(path.join(wsDir, 'assets', 'notes.txt'), 'hello', 'utf8');
  await fs.writeFile(settingsPath, JSON.stringify({ trustedWorkspaces: [wsDir] }), 'utf8');
  try {
    const svc = new WorkspaceService({
      agySettingsPath: settingsPath,
      extraWorkspaces: [],
    } as unknown as ServerConfig);
    const entries = await svc.searchFileEntries(wsDir, 'assets', 20);
    const byPath = new Map(entries.map((e) => [e.path, e]));
    assert.equal(byPath.get('assets/manual.pdf')?.mediaKind, 'pdf');
    assert.equal(byPath.get('assets/cover.png')?.isImage, true);
    assert.equal(byPath.get('assets/notes.txt')?.mediaKind, undefined);
    assert.equal(byPath.get('assets/notes.txt')?.isImage, undefined);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('P3-4: permission-policy multi-directory sandbox covers additionalDirectories without widening outside roots', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-p34-perm-'));
  const primaryDir = path.join(tmpDir, 'primary');
  const extraDir = path.join(tmpDir, 'shared-lib');
  const unmountedDir = path.join(tmpDir, 'unmounted-other');
  await fs.mkdir(path.join(primaryDir, 'src'), { recursive: true });
  await fs.mkdir(path.join(extraDir, 'src'), { recursive: true });
  await fs.mkdir(path.join(extraDir, 'secrets'), { recursive: true });
  await fs.mkdir(path.join(unmountedDir, 'src'), { recursive: true });
  await fs.writeFile(path.join(extraDir, 'src', 'lib.ts'), 'export const x = 1;\n', 'utf8');
  await fs.writeFile(path.join(extraDir, '.env'), 'SECRET=1\n', 'utf8');
  await fs.writeFile(path.join(extraDir, 'secrets', 'key.txt'), 'secret\n', 'utf8');
  await fs.writeFile(path.join(unmountedDir, 'src', 'other.ts'), 'export const y = 2;\n', 'utf8');

  const rules: CliPermissionRules = {
    deny: ['read_file(*.env*)', 'read_file(secrets/*)'],
    ask: ['read_file(../*)', 'write_file(../*)'],
    allow: ['read_file(*)', 'write_file(src/**)', 'command(npm test*)'],
  };

  try {
    // 1. Reading & writing inside attached additional directory is allowed (not flagged as ../*)
    assert.equal(
      evaluateCliPermission(
        {
          sessionCwd: primaryDir,
          additionalDirectories: [extraDir],
          toolName: 'read_file',
          kind: 'read',
          rawInput: { Path: path.join(extraDir, 'src', 'lib.ts') },
        },
        rules
      ).action,
      'allow'
    );
    assert.equal(
      evaluateCliPermission(
        {
          sessionCwd: primaryDir,
          additionalDirectories: [extraDir],
          toolName: 'write_file',
          kind: 'edit',
          rawInput: { Path: path.join(extraDir, 'src', 'lib.ts') },
        },
        rules
      ).action,
      'allow'
    );

    // 2. Deny rules still block sensitive files & relative-pattern secrets inside additionalDirectories
    assert.equal(
      evaluateCliPermission(
        {
          sessionCwd: primaryDir,
          additionalDirectories: [extraDir],
          toolName: 'read_file',
          kind: 'read',
          rawInput: { Path: path.join(extraDir, '.env') },
        },
        rules
      ).action,
      'deny'
    );
    assert.equal(
      evaluateCliPermission(
        {
          sessionCwd: primaryDir,
          additionalDirectories: [extraDir],
          toolName: 'read_file',
          kind: 'read',
          rawInput: { Path: path.join(extraDir, 'secrets', 'key.txt') },
        },
        rules
      ).action,
      'deny'
    );

    // 3. Unmounted sibling directory is STILL outside all attached roots -> ask
    assert.equal(
      evaluateCliPermission(
        {
          sessionCwd: primaryDir,
          additionalDirectories: [extraDir],
          toolName: 'read_file',
          kind: 'read',
          rawInput: { Path: path.join(unmountedDir, 'src', 'other.ts') },
        },
        rules
      ).action,
      'ask'
    );
    assert.equal(
      evaluateCliPermission(
        {
          sessionCwd: primaryDir,
          additionalDirectories: [extraDir],
          toolName: 'write_file',
          kind: 'edit',
          rawInput: { Path: path.join(unmountedDir, 'src', 'other.ts') },
        },
        rules
      ).action,
      'ask'
    );

    // 4. Shell command Cwd allowed in primary and attached additionalDirectory, but blocked in unmounted dir
    assert.equal(
      evaluateCliPermission(
        {
          sessionCwd: primaryDir,
          additionalDirectories: [extraDir],
          toolName: 'run_command',
          kind: 'execute',
          rawInput: { CommandLine: 'npm test', Cwd: extraDir },
        },
        rules
      ).action,
      'allow'
    );
    assert.equal(
      evaluateCliPermission(
        {
          sessionCwd: primaryDir,
          additionalDirectories: [extraDir],
          toolName: 'run_command',
          kind: 'execute',
          rawInput: { CommandLine: 'npm test', Cwd: unmountedDir },
        },
        rules
      ).action,
      'ask'
    );

    // 5. Symlink inside attached additionalDirectory escaping into unmounted sibling MUST fail closed to ask
    const escapeLink = path.join(extraDir, 'src', 'escape-link.ts');
    let symlinkCreated = false;
    try {
      await fs.symlink(path.join(unmountedDir, 'src', 'other.ts'), escapeLink);
      symlinkCreated = true;
    } catch {
      // Skip symlink sub-assertion on Windows environments without symlink privileges
    }
    if (symlinkCreated) {
      assert.equal(
        evaluateCliPermission(
          {
            sessionCwd: primaryDir,
            additionalDirectories: [extraDir],
            toolName: 'read_file',
            kind: 'read',
            rawInput: { Path: escapeLink },
          },
          rules
        ).action,
        'ask'
      );
    }
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('P3-4: SessionDirsStore atomic persistence, LRU cap, clearing, and corrupt-file degradation', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-p34-dirstore-'));
  const filePath = path.join(tmpDir, SESSION_DIRS_FILE_NAME);
  try {
    const store1 = new SessionDirsStore({ filePath, maxEntries: 2 });
    store1.set('s1', ['/dir/a', '/dir/a', '/dir/b']);
    assert.deepEqual(store1.get('s1'), ['/dir/a', '/dir/b']);

    // Reload from disk verifies atomic persistence
    const store2 = new SessionDirsStore({ filePath, maxEntries: 2 });
    assert.deepEqual(store2.get('s1'), ['/dir/a', '/dir/b']);

    // LRU cap evicts oldest entry
    store2.set('s2', ['/dir/c']);
    await new Promise((r) => setTimeout(r, 15));
    store2.set('s3', ['/dir/d']);
    assert.equal(store2.size(), 2);
    assert.deepEqual(store2.get('s3'), ['/dir/d']);

    // Clearing to [] removes entry cleanly
    store2.set('s3', []);
    assert.deepEqual(store2.get('s3'), []);
    const store3 = new SessionDirsStore({ filePath, maxEntries: 2 });
    assert.deepEqual(store3.get('s3'), []);

    // Corrupt file degrades gracefully without throwing
    await fs.writeFile(filePath, '{not valid json', 'utf8');
    const store4 = new SessionDirsStore({ filePath, maxEntries: 2 });
    assert.equal(store4.size(), 0);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('P3-4: WorkspaceService multi-dir trust validation, multi-root file search, and frontend path/turn helpers', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-p34-ws-'));
  const primaryDir = path.join(tmpDir, 'app');
  const extraDir = path.join(tmpDir, 'shared');
  const untrustedDir = path.join(tmpDir, 'untrusted');
  const settingsPath = path.join(tmpDir, 'settings.json');
  await fs.mkdir(path.join(primaryDir, 'src'), { recursive: true });
  await fs.mkdir(path.join(extraDir, 'pkg'), { recursive: true });
  await fs.mkdir(untrustedDir, { recursive: true });
  await fs.writeFile(path.join(primaryDir, 'src', 'index.ts'), 'export {};\n', 'utf8');
  await fs.writeFile(path.join(extraDir, 'pkg', 'helper.ts'), 'export {};\n', 'utf8');
  await fs.writeFile(path.join(extraDir, 'pkg', '.env'), 'SECRET=1\n', 'utf8');
  await fs.writeFile(settingsPath, JSON.stringify({ trustedWorkspaces: [primaryDir, extraDir] }), 'utf8');

  try {
    const svc = new WorkspaceService({
      agySettingsPath: settingsPath,
      extraWorkspaces: [],
    } as unknown as ServerConfig);

    // Deduplicates and excludes primary cwd
    const validated = svc.assertTrustedAdditionalDirs(primaryDir, [primaryDir, extraDir, extraDir]);
    assert.deepEqual(validated.map((w) => w.path), [extraDir]);

    // Rejects untrusted directory (403) and non-array (400)
    assert.throws(
      () => svc.assertTrustedAdditionalDirs(primaryDir, [untrustedDir]),
      (err: unknown) => err instanceof WorkspaceError && err.statusCode === 403
    );
    assert.throws(
      () => svc.assertTrustedAdditionalDirs(primaryDir, 'not-an-array'),
      (err: unknown) => err instanceof WorkspaceError && err.statusCode === 400
    );

    // Multi-workspace file search aggregates primary + extra, excludes sensitive files, and tags cwd/workspaceName
    const entries = await svc.searchMultiWorkspaceFileEntries(primaryDir, [extraDir], '', 20);
    assert.ok(entries.some((e) => e.path === 'src/index.ts' && e.cwd === primaryDir));
    assert.ok(entries.some((e) => e.path === 'pkg/helper.ts' && e.cwd === extraDir && e.workspaceName === 'shared'));
    assert.ok(!entries.some((e) => e.path.includes('.env')));

    await assert.rejects(
      () => svc.searchMultiWorkspaceFileEntries(primaryDir, [untrustedDir], '', 20),
      (err: unknown) => err instanceof WorkspaceError && err.statusCode === 403
    );

    // Live filter drops revoked directory after settings.json changes
    await fs.writeFile(settingsPath, JSON.stringify({ trustedWorkspaces: [primaryDir] }), 'utf8');
    assert.deepEqual(svc.filterTrustedAdditionalDirs(primaryDir, [extraDir]), []);

    // Frontend helpers: toDisplayRelativePath, formatToolCardTitle, extractTurnChangedFiles, /add-dir
    assert.equal(
      toDisplayRelativePath(path.join(extraDir, 'pkg', 'helper.ts'), primaryDir, [extraDir]),
      '[shared]/pkg/helper.ts'
    );
    assert.equal(
      formatToolCardTitle(
        `File ${path.join(extraDir, 'pkg', 'helper.ts')}`,
        primaryDir,
        'read_file',
        'read',
        [extraDir]
      ),
      '[shared]/pkg/helper.ts'
    );
    const turnFiles = extractTurnChangedFiles(
      [
        {
          id: 'b1',
          kind: 'tool',
          tool: {
            toolCallId: 't1',
            name: 'edit_file',
            kind: 'edit',
            title: `Edit ${path.join(extraDir, 'pkg', 'helper.ts')}`,
            status: 'completed',
            rawInput: { Path: path.join(extraDir, 'pkg', 'helper.ts') },
          },
        },
      ],
      primaryDir,
      [extraDir]
    );
    assert.equal(turnFiles.length, 1);
    assert.equal(turnFiles[0].inWorkspace, true);
    assert.equal(turnFiles[0].displayPath, '[shared]/pkg/helper.ts');
    assert.equal(turnFiles[0].workspaceCwd, extraDir);
    assert.equal(turnFiles[0].workspaceRelativePath, 'pkg/helper.ts');
    assert.deepEqual(parseLocalPanelSlashCommand('/add-dir'), { kind: 'add_dir' });
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('P3-4 (P2-06): nested additional repository takes longest-prefix precedence in titles, turn changes, and real Git diff', async () => {
  const execFileAsync = promisify(execFile);
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-p34-nested-'));
  const parentDir = path.join(tmpDir, 'review');
  const childRepoDir = path.join(parentDir, 'sub');
  const siblingDir = path.join(parentDir, 'sub2');
  const settingsPath = path.join(tmpDir, 'settings.json');

  await fs.mkdir(childRepoDir, { recursive: true });
  await fs.mkdir(siblingDir, { recursive: true });
  await fs.writeFile(path.join(parentDir, 'root.ts'), 'export const root = 1;\n', 'utf8');
  await fs.writeFile(path.join(childRepoDir, 'lib.ts'), 'export const v = 1;\n', 'utf8');
  await fs.writeFile(path.join(siblingDir, 'x.ts'), 'export const s = 2;\n', 'utf8');
  await fs.writeFile(settingsPath, JSON.stringify({ trustedWorkspaces: [parentDir, childRepoDir] }), 'utf8');

  try {
    const childFile = path.join(childRepoDir, 'lib.ts');
    const parentFile = path.join(parentDir, 'root.ts');
    const siblingFile = path.join(siblingDir, 'x.ts');

    // 1. Pure path formatting, tool title shortening, and turn change attribution use longest full prefix
    assert.equal(toDisplayRelativePath(childFile, parentDir, [childRepoDir]), '[sub]/lib.ts');
    assert.equal(toDisplayRelativePath(childRepoDir, parentDir, [childRepoDir]), '[sub]');
    assert.equal(toDisplayRelativePath(parentFile, parentDir, [childRepoDir]), 'root.ts');
    assert.equal(toDisplayRelativePath(siblingFile, parentDir, [childRepoDir]), 'sub2/x.ts');

    assert.equal(
      formatToolCardTitle(`Edit ${childFile}`, parentDir, 'edit_file', 'edit', [childRepoDir]),
      'Edit [sub]/lib.ts'
    );
    assert.equal(
      formatToolCardTitle(`Move ${parentFile} -> ${childFile}`, parentDir, 'move_file', 'move', [childRepoDir]),
      'Move root.ts -> [sub]/lib.ts'
    );

    const turnFiles = extractTurnChangedFiles(
      [
        {
          id: 'b1',
          kind: 'tool',
          tool: {
            toolCallId: 't-child-abs',
            name: 'edit_file',
            kind: 'edit',
            title: `Edit ${childFile}`,
            status: 'completed',
            rawInput: { Path: childFile },
          },
        },
        {
          id: 'b2',
          kind: 'tool',
          tool: {
            toolCallId: 't-child-rel',
            name: 'edit_file',
            kind: 'edit',
            title: 'Edit sub/lib.ts',
            status: 'completed',
            rawInput: { Path: 'sub/lib.ts' },
          },
        },
        {
          id: 'b3',
          kind: 'tool',
          tool: {
            toolCallId: 't-parent',
            name: 'edit_file',
            kind: 'edit',
            title: `Edit ${parentFile}`,
            status: 'completed',
            rawInput: { Path: parentFile },
          },
        },
        {
          id: 'b4',
          kind: 'tool',
          tool: {
            toolCallId: 't-sibling',
            name: 'edit_file',
            kind: 'edit',
            title: `Edit ${siblingFile}`,
            status: 'completed',
            rawInput: { Path: siblingFile },
          },
        },
      ],
      parentDir,
      [childRepoDir]
    );

    const byDisplay = new Map(turnFiles.map((f) => [f.displayPath, f]));
    const childEntry = byDisplay.get('[sub]/lib.ts');
    assert.ok(childEntry, 'nested child repo file must attribute to [sub]/lib.ts');
    assert.equal(childEntry.editCount, 2, 'absolute and parent-relative paths to child repo must deduplicate');
    assert.equal(childEntry.workspaceCwd, childRepoDir);
    assert.equal(childEntry.workspaceRelativePath, 'lib.ts');

    const parentEntry = byDisplay.get('root.ts');
    assert.ok(parentEntry);
    assert.equal(parentEntry.workspaceCwd, parentDir);
    assert.equal(parentEntry.workspaceRelativePath, 'root.ts');

    const siblingEntry = byDisplay.get('sub2/x.ts');
    assert.ok(siblingEntry, 'sub2 must not false-match sub prefix');
    assert.equal(siblingEntry.workspaceCwd, parentDir);
    assert.equal(siblingEntry.workspaceRelativePath, 'sub2/x.ts');

    // 2. Real nested Git repos: parent = plain folder first, then parent = git repo as well
    const runGit = async (cwd: string, args: string[]) => {
      await execFileAsync('git', args, { cwd, windowsHide: true });
    };
    await runGit(childRepoDir, ['init']);
    await runGit(childRepoDir, ['config', 'user.email', 'test@example.com']);
    await runGit(childRepoDir, ['config', 'user.name', 'Test']);
    await runGit(childRepoDir, ['add', 'lib.ts']);
    await runGit(childRepoDir, ['commit', '-m', 'init child']);
    await fs.writeFile(path.join(childRepoDir, 'lib.ts'), 'export const v = 2;\n', 'utf8');
    await runGit(childRepoDir, ['add', 'lib.ts']);

    const svc = new WorkspaceService({
      agySettingsPath: settingsPath,
      extraWorkspaces: [],
    } as unknown as ServerConfig);

    // Case A: parent is a plain folder, child is a git repo
    const plainParentChildDiff = await svc.getGitDiff(
      childEntry.workspaceCwd!,
      childEntry.workspaceRelativePath!
    );
    assert.match(plainParentChildDiff.stagedDiff, /export const v = 2;/);

    // Case B: parent is ALSO a git repo (nested git repos)
    await runGit(parentDir, ['init']);
    await runGit(parentDir, ['config', 'user.email', 'test@example.com']);
    await runGit(parentDir, ['config', 'user.name', 'Test']);
    await runGit(parentDir, ['add', 'root.ts']);
    await runGit(parentDir, ['commit', '-m', 'init parent']);

    const nestedBothChildDiff = await svc.getGitDiff(
      childEntry.workspaceCwd!,
      childEntry.workspaceRelativePath!
    );
    assert.match(nestedBothChildDiff.stagedDiff, /export const v = 2;/);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('P3-4 (P2-05): client sessionWindow rejects stale additionalDirectoriesVersion on delta and snapshot merges', () => {
  const base: ClientSessionSnapshot = {
    sessionId: 'sess-dir-ver',
    cwd: 'D:\\ws\\main',
    additionalDirectories: ['D:\\ws\\alpha'],
    additionalDirectoriesVersion: 2,
    title: 'Dir Version Test',
    isRunning: false,
    bootId: 'boot-1',
    usage: null,
    configOptions: [],
    modes: null,
    availableCommands: [],
    messages: [],
    pendingPermissions: [],
    pendingElicitations: [],
  };

  // Newer WS metadata_update advances version to 3
  const v3 = applySessionDelta(base, {
    kind: 'metadata_update',
    additionalDirectories: ['D:\\ws\\beta'],
    additionalDirectoriesVersion: 3,
  });
  assert.deepEqual(v3.additionalDirectories, ['D:\\ws\\beta']);
  assert.equal(v3.additionalDirectoriesVersion, 3);

  // Older out-of-order metadata_update (v2) MUST NOT roll back [beta] -> [alpha]
  const afterStaleDelta = applySessionDelta(v3, {
    kind: 'metadata_update',
    additionalDirectories: ['D:\\ws\\alpha'],
    additionalDirectoriesVersion: 2,
  });
  assert.deepEqual(afterStaleDelta.additionalDirectories, ['D:\\ws\\beta']);
  assert.equal(afterStaleDelta.additionalDirectoriesVersion, 3);

  // Clearing to [] with newer version (v4) succeeds
  const v4 = applySessionDelta(afterStaleDelta, {
    kind: 'metadata_update',
    additionalDirectories: [],
    additionalDirectoriesVersion: 4,
  });
  assert.deepEqual(v4.additionalDirectories, []);
  assert.equal(v4.additionalDirectoriesVersion, 4);

  // Stale snapshot (same bootId, older v2) preserves cleared [] & v4
  const mergedStale = mergeIncomingSessionSnapshot(v4, {
    ...base,
    additionalDirectories: ['D:\\ws\\alpha'],
    additionalDirectoriesVersion: 2,
  });
  assert.deepEqual(mergedStale.additionalDirectories, []);
  assert.equal(mergedStale.additionalDirectoriesVersion, 4);

  // New server generation (different bootId) accepts reset version
  const mergedNewBoot = mergeIncomingSessionSnapshot(v4, {
    ...base,
    bootId: 'boot-2',
    additionalDirectories: ['D:\\ws\\alpha'],
    additionalDirectoriesVersion: 1,
  });
  assert.deepEqual(mergedNewBoot.additionalDirectories, ['D:\\ws\\alpha']);
  assert.equal(mergedNewBoot.additionalDirectoriesVersion, 1);

  // R07 P2-05: mergeReturnToLatestSnapshot also enforces additionalDirectoriesVersion & unversioned WS guard
  const detachedV2: ClientSessionSnapshot = {
    ...v4,
    additionalDirectories: [],
    additionalDirectoriesVersion: 2,
    hasNewerMessages: true,
    tailObservationSeq: 3,
  };
  const returnedStaleV1 = mergeReturnToLatestSnapshot(
    detachedV2,
    {
      ...base,
      bootId: 'boot-1',
      additionalDirectories: ['D:\\ws\\alpha'],
      additionalDirectoriesVersion: 1,
    },
    3
  );
  assert.deepEqual(returnedStaleV1.additionalDirectories, []);
  assert.equal(returnedStaleV1.additionalDirectoriesVersion, 2);

  // Unversioned delayed return-to-latest GET preserves newer WS dirs when preservePrevDirsIfUnversioned is set
  const returnedUnversioned = mergeReturnToLatestSnapshot(
    { ...detachedV2, additionalDirectoriesVersion: undefined },
    {
      ...base,
      bootId: 'boot-1',
      additionalDirectories: ['D:\\ws\\alpha'],
      additionalDirectoriesVersion: undefined,
    },
    3,
    true
  );
  assert.deepEqual(returnedUnversioned.additionalDirectories, []);

  // R07 P2-05: SessionStateVersionTracker generation checks reject retired server bootIds
  const tracker = new SessionStateVersionTracker();
  tracker.syncBootId('boot-A');
  assert.equal(tracker.isActiveGeneration('boot-A'), true);
  tracker.syncBootId('boot-B');
  assert.equal(tracker.isActiveGeneration('boot-A'), false);
  assert.equal(tracker.isRetiredBootId('boot-A'), true);
  assert.equal(tracker.isActiveGeneration('boot-B'), true);
});

test('P3-5: SessionMetaStore atomic persistence, validation, pinned LRU preservation, and write-failure rollback', async () => {
  const { SessionMetaStore, SessionMetaStoreError, SESSION_META_FILE_NAME } = await import(
    '../server/session-meta-store.js'
  );
  const { MAX_SESSION_CUSTOM_TITLE_CHARS } = await import('../shared/protocol.js');

  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-webui-p35-meta-'));
  const filePath = path.join(tmpDir, SESSION_META_FILE_NAME);
  try {
    const store = new SessionMetaStore({ filePath, maxEntries: 3 });

    // Validation errors
    assert.throws(
      () => store.patch('sess-1', {}),
      (err: unknown) => err instanceof SessionMetaStoreError && err.statusCode === 400
    );
    assert.throws(
      () => store.patch('sess-1', { title: 'bad\0title' }),
      (err: unknown) => err instanceof SessionMetaStoreError && err.statusCode === 400
    );
    assert.throws(
      () => store.patch('sess-1', { title: 'a'.repeat(MAX_SESSION_CUSTOM_TITLE_CHARS + 1) }),
      (err: unknown) => err instanceof SessionMetaStoreError && err.statusCode === 400
    );
    assert.throws(
      () => store.patch('sess-1', { pinned: 'yes' as unknown as boolean }),
      (err: unknown) => err instanceof SessionMetaStoreError && err.statusCode === 400
    );

    // Control characters stripped & newlines collapsed; persists cleanly across restart
    const saved = store.patch('sess-1', { title: '  主线\r\n任务\x07  ', pinned: true });
    assert.equal(saved.title, '主线 任务');
    assert.equal(saved.pinned, true);
    assert.equal(saved.archived, false);

    store.patch('sess-2', { title: '普通会话 2' });
    store.patch('sess-3', { archived: true });
    // Trigger LRU eviction (maxEntries = 3): unpinned oldest (sess-2) is evicted while pinned sess-1 survives
    store.patch('sess-4', { title: '最新会话 4' });
    assert.ok(store.get('sess-1')?.pinned, 'pinned entry must be preserved over older unpinned entries');
    assert.equal(store.get('sess-2'), null, 'oldest unpinned entry should be evicted');
    assert.equal(store.get('sess-4')?.title, '最新会话 4');

    // Reload from disk verifies persistence
    const reloaded = new SessionMetaStore({ filePath, maxEntries: 3 });
    assert.equal(reloaded.get('sess-1')?.title, '主线 任务');
    assert.equal(reloaded.get('sess-1')?.pinned, true);
    assert.equal(reloaded.get('sess-3')?.archived, true);

    // Clearing title & flags removes entry cleanly
    reloaded.patch('sess-1', { title: '   ', pinned: false });
    assert.equal(reloaded.get('sess-1'), null);

    // Disk write failure does not mutate memory
    const blockerDir = path.join(tmpDir, 'occupied-file');
    await fs.mkdir(blockerDir, { recursive: true });
    const unwritable = new SessionMetaStore({ filePath: blockerDir });
    assert.throws(
      () => unwritable.patch('sess-fail', { title: 'should-rollback' }),
      (err: unknown) => err instanceof SessionMetaStoreError && err.statusCode === 500
    );
    assert.equal(unwritable.get('sess-fail'), null, 'failed disk write must not leave diverged in-memory state');

    // Corrupt JSON on disk degrades gracefully without crashing
    const corruptPath = path.join(tmpDir, 'corrupt-meta.json');
    await fs.writeFile(corruptPath, '{not-valid-json', 'utf8');
    const degraded = new SessionMetaStore({ filePath: corruptPath });
    assert.equal(degraded.size(), 0);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('P3-5: sidebar sorting, deleted side-chat cleanup, TurnMetricsStore.deleteSession, and conversation ID validation', async () => {
  const { isValidConversationId } = await import('../server/cli-bridge.js');
  const { TurnMetricsStore, TURN_METRICS_FILE_NAME } = await import('../server/turn-metrics-store.js');

  // 1. Conversation ID validation rejects flag injection, traversal, whitespace, NUL
  assert.equal(isValidConversationId('5b87be64-1234-5678-9abc-def012345678'), true);
  assert.equal(isValidConversationId('sess_01-ok'), true);
  assert.equal(isValidConversationId('-y'), false);
  assert.equal(isValidConversationId('--all'), false);
  assert.equal(isValidConversationId('../secret'), false);
  assert.equal(isValidConversationId('a/b'), false);
  assert.equal(isValidConversationId('abc def'), false);
  assert.equal(isValidConversationId('abc\0def'), false);
  assert.equal(isValidConversationId(''), false);

  // 2. Sidebar sorting puts pinned first, then updatedAt descending
  const sorted = sortSidebarSessions([
    {
      sessionId: 's-old-unpinned',
      cwd: '/ws',
      normalizedCwd: '/ws',
      workspaceName: 'ws',
      title: 'Old Unpinned',
      updatedAt: '2026-12-20T00:00:00Z',
      isTrustedWorkspace: true,
    },
    {
      sessionId: 's-new-unpinned',
      cwd: '/ws',
      normalizedCwd: '/ws',
      workspaceName: 'ws',
      title: 'New Unpinned',
      updatedAt: '2026-12-28T00:00:00Z',
      isTrustedWorkspace: true,
    },
    {
      sessionId: 's-old-pinned',
      cwd: '/ws',
      normalizedCwd: '/ws',
      workspaceName: 'ws',
      title: 'Old Pinned',
      pinned: true,
      updatedAt: '2026-12-21T00:00:00Z',
      isTrustedWorkspace: true,
    },
    {
      sessionId: 's-new-pinned',
      cwd: '/ws',
      normalizedCwd: '/ws',
      workspaceName: 'ws',
      title: 'New Pinned',
      pinned: true,
      updatedAt: '2026-12-27T00:00:00Z',
      isTrustedWorkspace: true,
    },
  ]);
  assert.deepEqual(
    sorted.map((s) => s.sessionId),
    ['s-new-pinned', 's-old-pinned', 's-new-unpinned', 's-old-unpinned']
  );

  // 3. removeDeletedSessionFromSideChatStore clears both parent and child references
  const initialStore = {
    byParent: {
      'parent-1': {
        parentSessionId: 'parent-1',
        sideSessionId: 'side-1',
        cwd: '/ws',
        forkBoundaryMessageId: null,
        baseMessageCount: 2,
        baseTurnCount: 1,
        createdAt: '2026-12-28T00:00:00Z',
      },
      'parent-2': {
        parentSessionId: 'parent-2',
        sideSessionId: 'side-2',
        cwd: '/ws',
        forkBoundaryMessageId: null,
        baseMessageCount: 2,
        baseTurnCount: 1,
        createdAt: '2026-12-28T00:00:00Z',
      },
    },
    sideSessionIds: {
      'side-1': { parentSessionId: 'parent-1', createdAt: '2026-12-28T00:00:00Z' },
      'side-2': { parentSessionId: 'parent-2', createdAt: '2026-12-28T00:00:00Z' },
    },
  };
  const afterDeleteChild = removeDeletedSessionFromSideChatStore('side-1', initialStore);
  assert.equal(afterDeleteChild.byParent['parent-1'], undefined);
  assert.equal(afterDeleteChild.sideSessionIds['side-1'], undefined);
  assert.ok(afterDeleteChild.byParent['parent-2']);
  const afterDeleteParent = removeDeletedSessionFromSideChatStore('parent-2', afterDeleteChild);
  assert.equal(afterDeleteParent.byParent['parent-2'], undefined);
  assert.ok(afterDeleteParent.sideSessionIds['side-2'], 'deleting parent must not erase surviving side session badge');

  // 4. TurnMetricsStore.deleteSession deletes only the target session and persists
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-webui-p35-tm-'));
  try {
    const tmPath = path.join(tmpDir, TURN_METRICS_FILE_NAME);
    const tm = new TurnMetricsStore({ filePath: tmPath });
    tm.recordTurn({
      sessionId: 'sess-a',
      userTurnIndex: 0,
      textHash: 'h1',
      sentAt: '2026-12-28T00:00:00Z',
      completedAt: '2026-12-28T00:00:05Z',
      durationMs: 5000,
      waitMs: 0,
      status: 'completed',
      textBlocks: [],
    });
    tm.recordTurn({
      sessionId: 'sess-a',
      userTurnIndex: 1,
      textHash: 'h2',
      sentAt: '2026-12-28T00:01:00Z',
      completedAt: '2026-12-28T00:01:05Z',
      durationMs: 5000,
      waitMs: 0,
      status: 'completed',
      textBlocks: [],
    });
    tm.recordTurn({
      sessionId: 'sess-b',
      userTurnIndex: 0,
      textHash: 'h3',
      sentAt: '2026-12-28T00:02:00Z',
      completedAt: '2026-12-28T00:02:05Z',
      durationMs: 5000,
      waitMs: 0,
      status: 'completed',
      textBlocks: [],
    });
    assert.equal(tm.deleteSession('sess-a'), 2);
    assert.equal(tm.getSessionMetrics('sess-a').length, 0);
    assert.equal(tm.getSessionMetrics('sess-b').length, 1);
    const tmReloaded = new TurnMetricsStore({ filePath: tmPath });
    assert.equal(tmReloaded.getSessionMetrics('sess-a').length, 0);
    assert.equal(tmReloaded.getSessionMetrics('sess-b').length, 1);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('P3-5: desktop sidebar & right workspace panel resize clamping, auto-collapse thresholds, and storage persistence', async () => {
  const {
    clampSidebarWidth,
    clampWorkspacePanelWidth,
    DESKTOP_MIN_CHAT_WIDTH,
    evaluateSidebarDrag,
    evaluateWorkspacePanelDrag,
    getWorkspacePanelWideThreshold,
    isWorkspacePanelEffectivelyWide,
    parseStoredPanelWidth,
    readStoredSidebarCollapsed,
    readStoredSidebarWidth,
    readStoredWorkspacePanelWidth,
    resolveDesktopPanelLayout,
    SIDEBAR_COLLAPSE_THRESHOLD,
    SIDEBAR_DEFAULT_WIDTH,
    SIDEBAR_MAX_WIDTH,
    SIDEBAR_MIN_WIDTH,
    WORKSPACE_PANEL_COLLAPSE_THRESHOLD,
    WORKSPACE_PANEL_MAX_WIDTH,
    WORKSPACE_PANEL_MIN_WIDTH,
    writeStoredSidebarCollapsed,
    writeStoredSidebarWidth,
    writeStoredWorkspacePanelWidth,
  } = await import('../client/lib/panelLayout.js');

  // 1. Sidebar clamping respects [MIN, MAX] and preserves >= DESKTOP_MIN_CHAT_WIDTH
  assert.equal(clampSidebarWidth(100, 1440, 0), SIDEBAR_MIN_WIDTH);
  assert.equal(clampSidebarWidth(900, 1440, 0), SIDEBAR_MAX_WIDTH);
  assert.equal(clampSidebarWidth(400, 1024, 384), Math.max(SIDEBAR_MIN_WIDTH, 1024 - 384 - DESKTOP_MIN_CHAT_WIDTH));

  // 2. Sidebar drag triggers auto-collapse below threshold and clamps smoothly above
  const sideCollapse = evaluateSidebarDrag(SIDEBAR_COLLAPSE_THRESHOLD - 1, 1440, 0);
  assert.equal(sideCollapse.willCollapse, true);
  assert.equal(sideCollapse.width, SIDEBAR_MIN_WIDTH);
  const sideKeep = evaluateSidebarDrag(280, 1440, 0);
  assert.equal(sideKeep.willCollapse, false);
  assert.equal(sideKeep.width, 280);

  // 3. Right workspace panel clamping respects [MIN, MAX] and preserves >= DESKTOP_MIN_CHAT_WIDTH
  assert.equal(clampWorkspacePanelWidth(200, 1440, 304), WORKSPACE_PANEL_MIN_WIDTH);
  assert.equal(clampWorkspacePanelWidth(1200, 1440, 304), 1440 - 304 - DESKTOP_MIN_CHAT_WIDTH);
  assert.equal(clampWorkspacePanelWidth(1200, 2000, 56), WORKSPACE_PANEL_MAX_WIDTH);

  // 4. Right panel drag triggers auto-collapse when dragged narrower than threshold
  const rightCollapse = evaluateWorkspacePanelDrag(1440 - (WORKSPACE_PANEL_COLLAPSE_THRESHOLD - 5), 1440, 304);
  assert.equal(rightCollapse.willCollapse, true);
  assert.equal(rightCollapse.width, WORKSPACE_PANEL_MIN_WIDTH);
  const rightKeep = evaluateWorkspacePanelDrag(1440 - 480, 1440, 304);
  assert.equal(rightKeep.willCollapse, false);
  assert.equal(rightKeep.width, 480);

  // 5. Storage read/write & invalid-value resilience
  const mem = new Map<string, string>();
  const store = {
    getItem: (k: string) => mem.get(k) ?? null,
    setItem: (k: string, v: string) => { mem.set(k, v); },
    removeItem: (k: string) => { mem.delete(k); },
  };
  assert.equal(readStoredSidebarWidth(store), SIDEBAR_DEFAULT_WIDTH);
  assert.equal(readStoredSidebarCollapsed(store), false);
  assert.equal(readStoredWorkspacePanelWidth(store), null);

  writeStoredSidebarWidth(360, store);
  assert.equal(readStoredSidebarWidth(store), 360);
  writeStoredSidebarWidth(null, store);
  assert.equal(readStoredSidebarWidth(store), SIDEBAR_DEFAULT_WIDTH);

  writeStoredSidebarCollapsed(true, store);
  assert.equal(readStoredSidebarCollapsed(store), true);
  writeStoredSidebarCollapsed(false, store);
  assert.equal(readStoredSidebarCollapsed(store), false);

  writeStoredWorkspacePanelWidth(520, store);
  assert.equal(readStoredWorkspacePanelWidth(store), 520);
  writeStoredWorkspacePanelWidth(null, store);
  assert.equal(readStoredWorkspacePanelWidth(store), null);

  assert.equal(parseStoredPanelWidth('NaN', 220, 420), null);
  assert.equal(parseStoredPanelWidth('50', 220, 420), null);
  assert.equal(parseStoredPanelWidth('999', 220, 420), null);
  assert.equal(parseStoredPanelWidth('300.4', 220, 420), 300);

  // 6. Effective wide-panel threshold guarantees "widen" never shrinks and "restore standard" activates once dragged wide
  const th1440 = getWorkspacePanelWideThreshold(1440);
  assert.equal(th1440, 462);
  assert.equal(isWorkspacePanelEffectivelyWide(false, null, 1440), false);
  assert.equal(isWorkspacePanelEffectivelyWide(true, null, 1440), true);
  assert.equal(isWorkspacePanelEffectivelyWide(false, th1440 - 1, 1440), false);
  assert.equal(isWorkspacePanelEffectivelyWide(false, th1440, 1440), true);
  assert.equal(isWorkspacePanelEffectivelyWide(false, 800, 1440), true);
  assert.equal(isWorkspacePanelEffectivelyWide(true, 360, 1440), false);
  // Narrow lg viewport (1180px): standard 356px, wide floor 420px -> midpoint 388px
  assert.equal(getWorkspacePanelWideThreshold(1180), 388);
  assert.equal(isWorkspacePanelEffectivelyWide(false, 400, 1180), true);

  // 7. Coordinated dual-panel layout resolution (REVIEW_20261229_01 P2-07)
  // Ultrawide 1920px: both saved preferences fit natively
  const wide1920 = resolveDesktopPanelLayout({
    viewportWidth: 1920,
    sidebarCollapsed: false,
    sidebarPreferredWidth: 410,
    workspacePanelOpen: true,
    workspacePanelWide: false,
    workspacePanelCustomWidth: 950,
  });
  assert.equal(wide1920.sidebarWidth, 410);
  assert.equal(wide1920.workspacePanelWidth, 950);
  assert.equal(wide1920.chatWidth, 560);
  assert.equal(wide1920.sidebarCompressed, false);
  assert.equal(wide1920.workspacePanelCompressed, false);

  // Shrinking to 1440px shares budget cleanly without double-clamping dead space (left + right = 1020, chat = 420)
  const shrunk1440 = resolveDesktopPanelLayout({
    viewportWidth: 1440,
    sidebarCollapsed: false,
    sidebarPreferredWidth: 410,
    workspacePanelOpen: true,
    workspacePanelWide: false,
    workspacePanelCustomWidth: 950,
  });
  assert.equal(shrunk1440.sidebarWidth + shrunk1440.workspacePanelWidth, 1440 - DESKTOP_MIN_CHAT_WIDTH);
  assert.equal(shrunk1440.chatWidth, DESKTOP_MIN_CHAT_WIDTH);
  assert.ok(shrunk1440.sidebarWidth > SIDEBAR_MIN_WIDTH, 'left sidebar must not be crushed to 220px');

  // Dragging left narrower on 1440px while latching opposite right cap keeps right panel steady (no jump to 800px)
  const afterLeftDrag = resolveDesktopPanelLayout({
    viewportWidth: 1440,
    sidebarCollapsed: false,
    sidebarPreferredWidth: 260,
    workspacePanelOpen: true,
    workspacePanelWide: false,
    workspacePanelCustomWidth: 950,
    prioritySide: 'left',
    workspacePanelTransientCap: shrunk1440.workspacePanelWidth,
  });
  assert.equal(afterLeftDrag.sidebarWidth, 260);
  assert.equal(afterLeftDrag.workspacePanelWidth, shrunk1440.workspacePanelWidth);
  assert.ok(afterLeftDrag.chatWidth > DESKTOP_MIN_CHAT_WIDTH);
});
