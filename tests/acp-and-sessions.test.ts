import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import express from 'express';
import { WebSocket, WebSocketServer } from 'ws';
import { AcpClient } from '../server/acp-client.js';
import { AttachmentError, AttachmentStore } from '../server/attachment-store.js';
import { AuthService } from '../server/auth.js';
import {
  CliBridge,
  extractSettingsModelPrefs,
  isValidMcpServerName,
  isValidPluginName,
  parseAgyMcpListOutput,
  parseAgyModelsOutput,
  parseAgyPluginListJson,
  parseConversationsListSizes,
  sanitizeCliHooksResult,
  sanitizeMcpCommandOrUrl,
} from '../server/cli-bridge.js';
import {
  parseSimpleYamlFrontmatter,
  resolveCustomizationRoots,
  scanLocalAgents,
  scanLocalHooks,
  scanLocalSkills,
} from '../server/local-customizations.js';
import { normalizeWorkspacePath, type ServerConfig } from '../server/config.js';
import { evaluateCliPermission } from '../server/permission-policy.js';
import { RunningQuotaRefresher } from '../server/running-quota-refresher.js';
import { createApiRouter } from '../server/routes.js';
import { SESSION_DIRS_FILE_NAME, SessionDirsStore } from '../server/session-dirs-store.js';
import { SESSION_META_FILE_NAME, SessionMetaStore } from '../server/session-meta-store.js';
import {
  applyAcpSessionUpdate,
  clampToolOutput,
  extractTranscriptRecords,
  findReverseBlockSplitIndex,
  INLINE_MEDIA_MAX_BYTES,
  mergeSlashCommands,
  readTranscriptTailCheckpoints,
  selectAdaptiveTailMessages,
  SessionManager,
  SessionOperationError,
} from '../server/session-manager.js';
import { TURN_METRICS_FILE_NAME, TurnMetricsStore } from '../server/turn-metrics-store.js';
import { WorkspaceError, WorkspaceService } from '../server/workspace-service.js';
import { parseClientWsMessage, validateWsOrigin } from '../server/ws-guard.js';
import { mergeSessionUserHistory } from '../client/lib/composerKeys.js';
import {
  applySessionDelta,
  mergeIncomingSessionSnapshot,
  shouldApplyRunningFromPromptAck,
  type ClientSessionSnapshot,
} from '../client/lib/sessionWindow.js';
import {
  SessionStateVersionTracker,
  type ChatMessage,
  type ServerWsMessage,
  type SessionDeltaPatch,
} from '../shared/protocol.js';
import { extractTurnChangedFiles } from '../shared/turn-changes.js';
import { makeEmptyManagedState } from './helpers.js';

test('R08 & R25: applyAcpSessionUpdate handles steering queue, cross-message tool_call_update, and initial current_mode_update', () => {
  const state = makeEmptyManagedState({ pendingLocalPromptTexts: ['first prompt', 'steer msg'] });

  // Deduplicates queued local prompts cleanly
  assert.equal(
    applyAcpSessionUpdate(state, {
      sessionUpdate: 'user_message_chunk',
      content: { type: 'text', text: 'first prompt' },
    }).length,
    0
  );

  // Assistant starts tool call in M1
  applyAcpSessionUpdate(state, {
    sessionUpdate: 'tool_call',
    toolCallId: 'call_1',
    name: 'run_command',
    title: 'npm test',
    status: 'in_progress',
  });
  assert.equal(state.messages.length, 1);
  const firstAssistantMsgId = state.messages[0].id;

  // Mid-turn user steering message M2 gets appended directly (as sendPrompt does)
  state.messages.push({
    id: 'msg_steer',
    role: 'user',
    timestamp: new Date().toISOString(),
    blocks: [{ id: 'blk_steer', kind: 'text', text: 'steer msg' }],
  });

  // Subsequent tool_call_update for call_1 must update M1 in place instead of creating a stub in M3
  const patches = applyAcpSessionUpdate(state, {
    sessionUpdate: 'tool_call_update',
    toolCallId: 'call_1',
    status: 'completed',
    rawOutput: { output: 'ok' },
  });
  assert.equal(state.messages.length, 2);
  assert.equal(patches.length, 1);
  assert.equal(patches[0].kind, 'tool_upsert');
  if (patches[0].kind === 'tool_upsert') {
    assert.equal(patches[0].messageId, firstAssistantMsgId);
    assert.equal(patches[0].tool.status, 'completed');
  }

  // current_mode_update when modes was null still records currentModeId (R25)
  applyAcpSessionUpdate(state, {
    sessionUpdate: 'current_mode_update',
    currentModeId: 'plan',
  });
  assert.equal(state.modes?.currentModeId, 'plan');
});

test('applyAcpSessionUpdate reduces streaming thoughts, text, tool calls, and usage cleanly', () => {
  const state = makeEmptyManagedState({ pendingLocalPromptTexts: ['hello'] });

  const echoPatches = applyAcpSessionUpdate(state, {
    sessionUpdate: 'user_message_chunk',
    content: { type: 'text', text: 'hello' },
  });
  assert.equal(echoPatches.length, 0);
  assert.equal(state.messages.length, 0);

  applyAcpSessionUpdate(state, {
    sessionUpdate: 'agent_thought_chunk',
    content: { type: 'text', text: 'Checking ' },
  });
  applyAcpSessionUpdate(state, {
    sessionUpdate: 'agent_thought_chunk',
    content: { type: 'text', text: 'files...' },
  });
  applyAcpSessionUpdate(state, {
    sessionUpdate: 'tool_call',
    toolCallId: 'call_1',
    name: 'run_command',
    title: 'git status',
    status: 'in_progress',
    rawInput: { CommandLine: 'git status' },
  });
  applyAcpSessionUpdate(state, {
    sessionUpdate: 'tool_call_update',
    toolCallId: 'call_1',
    status: 'completed',
    rawOutput: { output: 'On branch main' },
  });
  applyAcpSessionUpdate(state, {
    sessionUpdate: 'agent_message_chunk',
    content: { type: 'text', text: 'All clean!' },
  });
  applyAcpSessionUpdate(state, {
    sessionUpdate: 'usage_update',
    used: 524288,
    size: 1048576,
  });

  assert.equal(state.messages.length, 1);
  assert.equal(state.messages[0].blocks.length, 3);
  assert.equal(state.messages[0].blocks[0].kind, 'thought');
  assert.equal((state.messages[0].blocks[0] as { text: string }).text, 'Checking files...');
  assert.equal(state.messages[0].blocks[1].kind, 'tool');
  const toolBlock = state.messages[0].blocks[1];
  assert.equal(toolBlock.kind, 'tool');
  assert.equal(toolBlock.tool.status, 'completed');
  assert.deepEqual(toolBlock.tool.rawInput, { CommandLine: 'git status' });
  assert.deepEqual(toolBlock.tool.rawOutput, { output: 'On branch main' });
  assert.equal(state.usage?.used, 524288);
  assert.equal(state.usage?.percentage, 50);
});

test('R06: SessionManager auto-rehydrates session in ACP after disconnect before sendPrompt/setMode', async () => {
  const { EventEmitter } = await import('node:events');
  const calls: string[] = [];
  const fakeAcp = Object.assign(new EventEmitter(), {
    async recycle() {},
    async request(method: string) {
      calls.push(method);
      if (method === 'session/new') {
        return {
          sessionId: 'sess-rehydrate-1',
          modes: { currentModeId: 'default', availableModes: [{ id: 'default', name: 'Default' }] },
          configOptions: [],
        };
      }
      if (method === 'session/load') {
        // Emit a replay message during rehydrate; must NOT duplicate existing messages
        fakeAcp.emit('notification', {
          method: 'session/update',
          params: {
            sessionId: 'sess-rehydrate-1',
            update: { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'replayed' } },
          },
        });
        return { sessionId: 'sess-rehydrate-1', configOptions: [] };
      }
      return {};
    },
  });
  const norm = normalizeWorkspacePath('D:\\Projects\\demo');
  const fakeWorkspaces = {
    listTrusted: () => [
      { id: '1', name: 'demo', path: 'D:\\Projects\\demo', normalizedPath: norm, exists: true, source: 'settings' as const },
    ],
    assertTrusted: () => ({
      id: '1',
      name: 'demo',
      path: 'D:\\Projects\\demo',
      normalizedPath: norm,
      exists: true,
      source: 'settings' as const,
    }),
  };

  const mgr = new SessionManager(fakeAcp as never, fakeWorkspaces as never, { initialMetaWaitMs: 0 });
  await mgr.createSession('D:\\Projects\\demo');

  // Simulate ACP process crash/disconnect -> clears loadedInCurrentAcp
  fakeAcp.emit('status', { connected: false, version: '1.5.18', error: 'crashed' });
  calls.length = 0;

  // Next sendPrompt must transparently call session/load before session/prompt
  await mgr.sendPrompt('sess-rehydrate-1', 'after restart');
  assert.deepEqual(calls, ['session/load', 'session/prompt']);

  const snap = await mgr.loadOrGetSession('sess-rehydrate-1', 'D:\\Projects\\demo', false);
  // Only the new prompt should exist (silent rehydrate suppressed replay duplicate)
  assert.equal(snap.messages.length, 1);
});

test('SessionManager prefers fresh ACP session/list title over stale cached title after CLI /rename', async () => {
  const { EventEmitter } = await import('node:events');
  let acpTitle = 'Old Title';
  const fakeAcp = Object.assign(new EventEmitter(), {
    recycleCount: 0,
    async recycle() {
      this.recycleCount += 1;
    },
    async request(method: string) {
      if (method === 'session/list') {
        return {
          sessions: [
            {
              sessionId: 'sess-rename-1',
              cwd: '/D:/Projects/demo',
              title: acpTitle,
              updatedAt: '2026-11-28T05:37:00Z',
            },
          ],
        };
      }
      if (method === 'session/load') {
        return { sessionId: 'sess-rename-1', configOptions: [] };
      }
      if (method === 'session/close') {
        return {};
      }
      return {};
    },
  });
  const norm = normalizeWorkspacePath('D:\\Projects\\demo');
  const fakeWorkspaces = {
    listTrusted: () => [
      { id: '1', name: 'demo', path: 'D:\\Projects\\demo', normalizedPath: norm, exists: true, source: 'settings' as const },
    ],
    assertTrusted: () => ({
      id: '1',
      name: 'demo',
      path: 'D:\\Projects\\demo',
      normalizedPath: norm,
      exists: true,
      source: 'settings' as const,
    }),
  };

  const mgr = new SessionManager(fakeAcp as never, fakeWorkspaces as never, { initialMetaWaitMs: 0 });
  const loaded = await mgr.loadOrGetSession('sess-rename-1', 'D:\\Projects\\demo');
  assert.equal(loaded.title, 'Old Title');

  // Simulate external CLI /rename
  acpTitle = '[agy-webui] feat & fix';
  const listAfterRename = await mgr.listSessions(undefined, true);
  assert.equal(listAfterRename[0].title, '[agy-webui] feat & fix');

  // In-memory active session snapshot should also reflect the renamed title immediately
  const cachedSnap = await mgr.loadOrGetSession('sess-rename-1', 'D:\\Projects\\demo', false);
  assert.equal(cachedSnap.title, '[agy-webui] feat & fix');
});

test('SessionManager handles ACP elicitation/create requests and returns accept content', async () => {
  const { EventEmitter } = await import('node:events');
  const fakeAcp = Object.assign(new EventEmitter(), {
    recycleCount: 0,
    async recycle() {
      this.recycleCount += 1;
    },
    async request(method: string) {
      if (method === 'session/new') {
        return { sessionId: 'sess-elicit-1', configOptions: [] };
      }
      return {};
    },
  });
  const norm = normalizeWorkspacePath('D:\\Projects\\demo');
  const fakeWorkspaces = {
    listTrusted: () => [
      { id: '1', name: 'demo', path: 'D:\\Projects\\demo', normalizedPath: norm, exists: true, source: 'settings' as const },
    ],
    assertTrusted: () => ({
      id: '1',
      name: 'demo',
      path: 'D:\\Projects\\demo',
      normalizedPath: norm,
      exists: true,
      source: 'settings' as const,
    }),
  };

  const mgr = new SessionManager(fakeAcp as never, fakeWorkspaces as never, { initialMetaWaitMs: 0 });
  await mgr.createSession('D:\\Projects\\demo');

  let repliedPayload: unknown = null;
  fakeAcp.emit('serverRequest', {
    id: '1',
    method: 'elicitation/create',
    params: {
      sessionId: 'sess-elicit-1',
      toolCallId: 'call_ask_1',
      mode: 'form',
      message: 'The agent has 1 question.',
      requestedSchema: {
        type: 'object',
        properties: {
          q1: { type: 'string', title: 'Pick one', oneOf: [{ const: '1', title: 'A' }] },
        },
      },
    },
    respond: (res: unknown) => {
      repliedPayload = res;
    },
    reject: () => {
      throw new Error('should not reject');
    },
  });

  const snap = await mgr.loadOrGetSession('sess-elicit-1', 'D:\\Projects\\demo', true);
  assert.equal(snap.pendingElicitations.length, 1);
  const reqId = snap.pendingElicitations[0].requestId;

  // getAllPendingInteractions exposes pending elicitations across sessions for refresh/reconnect hydration
  const allPendingBefore = mgr.getAllPendingInteractions();
  assert.equal(allPendingBefore.elicitations.length, 1);
  assert.equal(allPendingBefore.elicitations[0].requestId, reqId);

  const ok = mgr.respondElicitation('sess-elicit-1', reqId, 'accept', { q1: '1' });
  assert.equal(ok, true);
  assert.deepEqual(repliedPayload, { action: 'accept', content: { q1: '1' } });
  assert.equal(mgr.getAllPendingInteractions().elicitations.length, 0);
  assert.equal(fakeAcp.recycleCount, 0);

  // Now that session is idle, an explicit reload=true recycles ACP to reconcile fresh CLI turns from disk
  await mgr.loadOrGetSession('sess-elicit-1', 'D:\\Projects\\demo', true);
  assert.equal(fakeAcp.recycleCount, 1);
});

test('parseAgyModelsOutput collapses effort-suffixed slugs into base ACP model choices', () => {
  const sample = [
    'Fetching available models...',
    'gemini-4-neon-high\tGemini 4 Neon (High)',
    'gemini-4-neon-xhigh\tGemini 4 Neon (XHigh)',
    'gemini-pro-orchestrator-neon\tOrchestrator (Neon)',
    'gpt-oss-120b-medium\tGPT-OSS 120B (Medium)',
  ].join('\n');
  assert.deepEqual(parseAgyModelsOutput(sample), [
    { value: 'gemini-4-neon', name: 'Gemini 4 Neon' },
    { value: 'gemini-pro-orchestrator-neon', name: 'Orchestrator (Neon)' },
    { value: 'gpt-oss-120b-medium', name: 'GPT-OSS 120B (Medium)' },
  ]);
});

test('parseConversationsListSizes extracts session disk sizes cleanly from agy conversations list stdout', () => {
  const sample = [
    'Saved conversations: 2 (total 44.0 MB)',
    '',
    'ID                                    SIZE     MODIFIED          STATUS  TITLE',
    '0650ea73-80b0-4a8b-9d93-dad40baa8ded  43.1 MB  2026-11-30 01:41  idle    [agy-webui] feat & fix',
    '5b87be64-b316-4c32-b6e2-ce4971029f9a  920 KB   2026-11-30 01:02  active  Tool Call Generation Request',
  ].join('\n');
  const map = parseConversationsListSizes(sample);
  assert.equal(map.size, 2);
  assert.equal(map.get('0650ea73-80b0-4a8b-9d93-dad40baa8ded'), '43.1 MB');
  assert.equal(map.get('5b87be64-b316-4c32-b6e2-ce4971029f9a'), '920 KB');
});

test('SessionManager applies settings.json permissions (allow_once / reject_once / manual ask) and syncs approvalMode', async () => {
  const { EventEmitter } = await import('node:events');
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-webui-perm-'));
  try {
    const settingsPath = path.join(tmpDir, 'settings.json');
    await fs.writeFile(
      settingsPath,
      JSON.stringify({
        approvalMode: 'auto-edit',
        permissions: {
          allow: ['write_file(*)', 'command(*)'],
          deny: ['read_file(*.env*)'],
          ask: ['command(regex:(?is)^.*?\\bgit\\b.*\\s+push\\b.*)', 'write_file(../*)'],
        },
      }),
      'utf8'
    );

    const modeChanges: string[] = [];
    const fakeAcp = Object.assign(new EventEmitter(), {
      async recycle() {},
      async request(method: string, params: Record<string, unknown>) {
        if (method === 'session/new') {
          return {
            sessionId: 'sess-perm-1',
            modes: {
              currentModeId: 'default',
              availableModes: [
                { id: 'default', name: 'Default' },
                { id: 'accept-edits', name: 'Accept edits' },
                { id: 'plan', name: 'Plan' },
              ],
            },
            configOptions: [],
          };
        }
        if (method === 'session/set_mode') {
          modeChanges.push(String(params.modeId));
          return {};
        }
        return {};
      },
    });
    const norm = normalizeWorkspacePath(tmpDir);
    const fakeWorkspaces = {
      listTrusted: () => [{ id: '1', name: 'tmp', path: tmpDir, normalizedPath: norm, exists: true, source: 'env' as const }],
      assertTrusted: () => ({ id: '1', name: 'tmp', path: tmpDir, normalizedPath: norm, exists: true, source: 'env' as const }),
    };

    const mgr = new SessionManager(fakeAcp as never, fakeWorkspaces as never, {
      initialMetaWaitMs: 0,
      agySettingsPath: settingsPath,
      applyCliPermissions: true,
    });
    const created = await mgr.createSession(tmpDir);
    // approvalMode: "auto-edit" automatically aligned ACP mode to "accept-edits"
    assert.deepEqual(modeChanges, ['accept-edits']);
    assert.equal(created.modes?.currentModeId, 'accept-edits');

    const stdOptions = [
      { optionId: 'allow_once', name: 'Allow once', kind: 'allow_once' },
      { optionId: 'allow_always', name: 'Allow always', kind: 'allow_always' },
      { optionId: 'reject_once', name: 'Reject', kind: 'reject_once' },
    ];

    // 1. Safe workspace edit -> auto-allowed with allow_once (never allow_always, no pending popup)
    let editReply: unknown = null;
    fakeAcp.emit('serverRequest', {
      id: 10,
      method: 'session/request_permission',
      params: {
        sessionId: 'sess-perm-1',
        toolCall: { toolCallId: 'c1', kind: 'edit', title: 'Edit app.ts', rawInput: { Path: path.join(tmpDir, 'app.ts') } },
        options: stdOptions,
      },
      respond: (r: unknown) => {
        editReply = r;
      },
      reject: () => {},
    });
    assert.deepEqual(editReply, { outcome: { outcome: 'selected', optionId: 'allow_once' } });

    // 2. Denied .env read -> auto-denied with reject_once
    let denyReply: unknown = null;
    fakeAcp.emit('serverRequest', {
      id: 11,
      method: 'session/request_permission',
      params: {
        sessionId: 'sess-perm-1',
        toolCall: { toolCallId: 'c2', kind: 'read', title: 'Read .env', rawInput: { Path: path.join(tmpDir, '.env') } },
        options: stdOptions,
      },
      respond: (r: unknown) => {
        denyReply = r;
      },
      reject: () => {},
    });
    assert.deepEqual(denyReply, { outcome: { outcome: 'selected', optionId: 'reject_once' } });

    // 3. Dangerous `git push` -> NOT auto-approved, queued in pendingPermissions for manual approval
    let askReply: unknown = null;
    fakeAcp.emit('serverRequest', {
      id: 12,
      method: 'session/request_permission',
      params: {
        sessionId: 'sess-perm-1',
        toolCall: { toolCallId: 'c3', kind: 'execute', title: 'git push origin main', rawInput: { CommandLine: 'git push origin main' } },
        options: stdOptions,
      },
      respond: (r: unknown) => {
        askReply = r;
      },
      reject: () => {},
    });
    assert.equal(askReply, null);
    const snap = await mgr.loadOrGetSession('sess-perm-1', tmpDir, false);
    assert.equal(snap.pendingPermissions.length, 1);
    assert.equal(snap.pendingPermissions[0].toolCall.title, 'git push origin main');
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('R2-02: createSession preserves explicit Default mode even when settings.json has approvalMode auto-edit', async () => {
  const { EventEmitter } = await import('node:events');
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-webui-r202-'));
  try {
    const settingsPath = path.join(tmpDir, 'settings.json');
    await fs.writeFile(settingsPath, JSON.stringify({ approvalMode: 'auto-edit' }), 'utf8');

    const modeChanges: string[] = [];
    const fakeAcp = Object.assign(new EventEmitter(), {
      async recycle() {},
      async request(method: string, params: Record<string, unknown>) {
        if (method === 'session/new') {
          return {
            sessionId: 'sess-mode-1',
            modes: {
              currentModeId: 'default',
              availableModes: [
                { id: 'default', name: 'Default' },
                { id: 'accept-edits', name: 'Accept edits' },
              ],
            },
            configOptions: [],
          };
        }
        if (method === 'session/set_mode') {
          modeChanges.push(String(params.modeId));
          return {};
        }
        return {};
      },
    });
    const norm = normalizeWorkspacePath(tmpDir);
    const fakeWorkspaces = {
      listTrusted: () => [{ id: '1', name: 'tmp', path: tmpDir, normalizedPath: norm, exists: true, source: 'env' as const }],
      assertTrusted: () => ({ id: '1', name: 'tmp', path: tmpDir, normalizedPath: norm, exists: true, source: 'env' as const }),
    };

    const mgr = new SessionManager(fakeAcp as never, fakeWorkspaces as never, {
      initialMetaWaitMs: 0,
      agySettingsPath: settingsPath,
      applyCliPermissions: true,
    });
    const snap = await mgr.createSession(tmpDir, { mode: 'default' });
    assert.deepEqual(modeChanges, []);
    assert.equal(snap.modes?.currentModeId, 'default');
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('R2-04 & R2-05: clampToolOutput truncates large object/diff payloads and reload failure restores prior state', async () => {
  const bigStr = 'x'.repeat(200_000);
  const clampedObj = clampToolOutput({ output: bigStr }) as { output: string };
  assert.ok(clampedObj.output.length < 135_000);
  assert.ok(clampedObj.output.includes('truncated'));

  const state = makeEmptyManagedState();
  applyAcpSessionUpdate(state, {
    sessionUpdate: 'tool_call',
    toolCallId: 'diff_1',
    name: 'edit_file',
    content: [{ type: 'diff', path: 'a.ts', oldText: bigStr, newText: bigStr }],
  });
  const block = state.messages[0].blocks[0];
  assert.equal(block.kind, 'tool');
  if (block.kind === 'tool' && block.tool.content?.[0]) {
    assert.ok((block.tool.content[0].oldText || '').length < 135_000);
    assert.ok((block.tool.content[0].newText || '').length < 135_000);
  }

  // Concurrent loading blocks recycle, and non-recycle reload failure restores previous session state
  const { EventEmitter } = await import('node:events');
  let failSecondLoad = false;
  const fakeAcp = Object.assign(new EventEmitter(), {
    recycleCount: 0,
    async recycle() {
      this.recycleCount += 1;
    },
    async request(method: string, params: Record<string, unknown>) {
      if (method === 'session/load') {
        if (params.sessionId === 'sess-a' && failSecondLoad) {
          throw new Error('transient load timeout');
        }
        return { sessionId: String(params.sessionId), configOptions: [] };
      }
      return {};
    },
  });
  const norm = normalizeWorkspacePath('D:\\Projects\\demo');
  const fakeWorkspaces = {
    listTrusted: () => [{ id: '1', name: 'demo', path: 'D:\\Projects\\demo', normalizedPath: norm, exists: true, source: 'settings' as const }],
    assertTrusted: () => ({ id: '1', name: 'demo', path: 'D:\\Projects\\demo', normalizedPath: norm, exists: true, source: 'settings' as const }),
  };

  const mgr = new SessionManager(fakeAcp as never, fakeWorkspaces as never, { initialMetaWaitMs: 0 });
  await mgr.loadOrGetSession('sess-a', 'D:\\Projects\\demo');
  failSecondLoad = true;

  // Simulate another session actively loading so recycle is skipped and fallback close+load fails
  const pendingLoadB = new Promise<never>(() => {});
  (mgr as unknown as { loadingPromises: Map<string, Promise<unknown>> }).loadingPromises.set('sess-b', pendingLoadB);
  await assert.rejects(() => mgr.loadOrGetSession('sess-a', 'D:\\Projects\\demo', true), /transient load timeout/);
  assert.equal(fakeAcp.recycleCount, 0);

  // Previous state for sess-a must still be intact in memory
  const restored = await mgr.loadOrGetSession('sess-a', 'D:\\Projects\\demo', false);
  assert.equal(restored.sessionId, 'sess-a');
});

test('R2-09: WorkspaceService allows ..notes.md, CliBridge caches/cools down usage, and AcpClient rejects pending on recycle', async () => {
  // 1. WorkspaceService allows filenames starting with `..` inside workspace while blocking `../escape`
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-webui-r209-'));
  try {
    const dotDotFile = path.join(tmpDir, '..notes.md');
    await fs.writeFile(dotDotFile, '# hello\n', 'utf8');
    const cfg: ServerConfig = {
      host: '127.0.0.1',
      port: 3080,
      authToken: 'test-token-strong-12345',
      authTokenGenerated: false,
      authTokenWeak: false,
      authTokenFile: path.join(tmpDir, '.agy-webui.token'),
      allowedOrigins: [],
      agyBin: 'agy',
      agySettingsPath: path.join(tmpDir, 'nonexistent.json'),
      applyCliPermissions: true,
      extraWorkspaces: [tmpDir],
      processPerSession: false,
      quotaCacheTtlMs: 300_000,
      projectRoot: tmpDir,
      childEnv: process.env,
      proxySummary: 'none',
    };
    const ws = new WorkspaceService(cfg);
    const preview = await ws.readFilePreview('..notes.md', tmpDir);
    assert.equal(preview.content, '# hello\n');

    // 2. CliBridge.getUsage preserves valid cache during 60s cooldown and handles negative cache on error
    const cli = new CliBridge(cfg);
    let fetchCount = 0;
    let shouldFail = false;
    (cli as unknown as { fetchUsageAndCredits: () => Promise<unknown> }).fetchUsageAndCredits = async () => {
      fetchCount += 1;
      if (shouldFail) {
        return { fetchedAt: new Date().toISOString(), groups: [], error: 'network error' };
      }
      return {
        fetchedAt: new Date().toISOString(),
        groups: [{ name: 'Gemini', buckets: [] }],
      };
    };
    const first = await cli.getUsage(false);
    assert.equal(first.groups.length, 1);
    assert.equal(fetchCount, 1);
    // Forced refresh within 60s cooldown returns cached value without re-fetching
    await cli.getUsage(true);
    assert.equal(fetchCount, 1);

    // Future fetchedAt (clock skew) should NOT block forced refresh
    (cli as unknown as { cachedUsage: { value: { fetchedAt: string; groups: unknown[] }; expiresAt: number } }).cachedUsage.value.fetchedAt =
      new Date(Date.now() + 120_000).toISOString();
    shouldFail = true;
    const afterFail = await cli.getUsage(true);
    assert.equal(fetchCount, 2);
    // Preserves previous valid groups while surfacing error
    assert.equal(afterFail.groups.length, 1);
    assert.equal(afterFail.error, 'network error');

    // 3. AcpClient rejects all pending RPCs cleanly on dispose()
    const client = new AcpClient({ agyBin: 'agy' });
    let rejectedReason = '';
    (client as unknown as { pending: Map<number, { resolve: () => void; reject: (e: Error) => void; method: string }> }).pending.set(1, {
      resolve: () => {},
      reject: (e: Error) => {
        rejectedReason = e.message;
      },
      method: 'session/prompt',
    });
    client.dispose();
    assert.match(rejectedReason, /shutting down/);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('R3-05: AcpClient handleStdoutLine correlates responses, dispatches notifications & serverRequests, and rejects unhandled methods', async () => {
  const client = new AcpClient({ agyBin: 'agy' });
  const written: Array<Record<string, unknown>> = [];
  // Inject a mock writable stdin to observe JSON-RPC replies without spawning a real process
  (client as unknown as { proc: { stdin: { writable: boolean; write: (s: string) => void } } }).proc = {
    stdin: {
      writable: true,
      write: (s: string) => {
        written.push(JSON.parse(s.trim()) as Record<string, unknown>);
      },
    },
  };
  const feed = (line: string) =>
    (client as unknown as { handleStdoutLine: (l: string) => void }).handleStdoutLine(line);

  // 1. Malformed / blank lines are ignored safely
  feed('');
  feed('not valid json {');

  // 2. Pending RPC resolves on matching result and rejects on matching error
  const pendingMap = (
    client as unknown as {
      pending: Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void; method: string }>;
    }
  ).pending;

  const p1 = new Promise<unknown>((resolve, reject) => pendingMap.set(7, { resolve, reject, method: 'session/new' }));
  feed(JSON.stringify({ jsonrpc: '2.0', id: 7, result: { sessionId: 's-ok' } }));
  assert.deepEqual(await p1, { sessionId: 's-ok' });

  const p2 = new Promise<unknown>((resolve, reject) => pendingMap.set(8, { resolve, reject, method: 'session/load' }));
  feed(JSON.stringify({ jsonrpc: '2.0', id: 8, error: { code: -32000, message: 'boom' } }));
  await assert.rejects(() => p2, /ACP session\/load error \(-32000\): boom/);

  // 3. Notifications emit `notification` event
  const notifs: Array<{ method: string; params: Record<string, unknown> }> = [];
  client.on('notification', (n) => notifs.push(n));
  feed(JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 's-ok' } }));
  assert.equal(notifs.length, 1);
  assert.equal(notifs[0].method, 'session/update');

  // 4. Unhandled serverRequest returns JSON-RPC -32601 automatically
  feed(JSON.stringify({ jsonrpc: '2.0', id: 'req-unhandled', method: 'unknown/method', params: {} }));
  assert.equal(written.length, 1);
  assert.equal(written[0].id, 'req-unhandled');
  assert.equal((written[0].error as { code: number }).code, -32601);

  // 5. Handled serverRequest sends result exactly once even if respond() is called twice
  client.on('serverRequest', (evt: { respond: (r: unknown) => void }) => {
    evt.respond({ ok: true });
    evt.respond({ ok: false });
  });
  feed(JSON.stringify({ jsonrpc: '2.0', id: 42, method: 'session/request_permission', params: { sessionId: 's-ok' } }));
  assert.equal(written.length, 2);
  assert.deepEqual(written[1], { jsonrpc: '2.0', id: 42, result: { ok: true } });
});

test('Model & thought_level preferences persist across settings.json, session switches, reloads, rehydrate, and restarts', async () => {
  const { EventEmitter } = await import('node:events');

  const modelChoices = [
    { value: 'gemini-4-neon', name: 'Gemini 4 Neon' },
    { value: 'claude-opus-5-5', name: 'Claude Opus 5.5' },
    { value: 'gpt-oss-120b-medium', name: 'GPT-OSS 120B (Medium)' },
  ];

  // 1. extractSettingsModelPrefs handles display names, suffixed slugs, fixed-effort models, and standalone effort keys
  assert.deepEqual(extractSettingsModelPrefs({ model: 'Gemini 4 Neon (XHigh)' }, modelChoices), {
    model: 'gemini-4-neon',
    thoughtLevel: 'xhigh',
  });
  assert.deepEqual(extractSettingsModelPrefs({ model: 'claude-opus-5-5-xhigh' }, modelChoices), {
    model: 'claude-opus-5-5',
    thoughtLevel: 'xhigh',
  });
  assert.deepEqual(extractSettingsModelPrefs({ model: 'gpt-oss-120b-medium' }, modelChoices), {
    model: 'gpt-oss-120b-medium',
    thoughtLevel: undefined,
  });
  assert.deepEqual(extractSettingsModelPrefs({ model: 'Gemini 4 Neon', effort: 'extra' }, modelChoices), {
    model: 'gemini-4-neon',
    thoughtLevel: 'xhigh',
  });

  // 2. End-to-end SessionManager preservation across switches, reload, disconnect/rehydrate, and server restart
  const makeDefaultOptions = (modelVal = 'gemini-4-neon', thoughtVal = 'high') => [
    {
      id: 'model',
      name: 'Model',
      category: 'model',
      type: 'select',
      currentValue: modelVal,
      options: modelChoices,
    },
    {
      id: 'thought_level',
      name: 'Thinking Level',
      category: 'thought_level',
      type: 'select',
      currentValue: thoughtVal,
      options:
        modelVal === 'gpt-oss-120b-medium'
          ? [{ value: 'medium', name: 'Medium' }]
          : [
              { value: 'low', name: 'Low' },
              { value: 'medium', name: 'Medium' },
              { value: 'high', name: 'High' },
              { value: 'xhigh', name: 'Extra' },
            ],
    },
  ];

  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-webui-prefs-'));
  try {
    const settingsPath = path.join(tmpDir, 'settings.json');
    await fs.writeFile(settingsPath, JSON.stringify({ model: 'Gemini 4 Neon (XHigh)' }), 'utf8');

    const perSessionState = new Map<string, { model: string; thought: string }>();
    const setConfigCalls: Array<{ sessionId: string; configId: string; value: string }> = [];

    const fakeAcp = Object.assign(new EventEmitter(), {
      async recycle() {},
      async request(method: string, params: Record<string, unknown>) {
        if (method === 'session/load') {
          const sid = String(params.sessionId);
          // Simulate real `agy acp` behavior: session/load ALWAYS resets to gemini-4-neon + high!
          perSessionState.set(sid, { model: 'gemini-4-neon', thought: 'high' });
          return { sessionId: sid, configOptions: makeDefaultOptions('gemini-4-neon', 'high') };
        }
        if (method === 'session/set_config_option') {
          const sid = String(params.sessionId);
          const configId = String(params.configId);
          const value = String(params.value);
          setConfigCalls.push({ sessionId: sid, configId, value });
          const cur = perSessionState.get(sid) || { model: 'gemini-4-neon', thought: 'high' };
          if (configId === 'model') {
            cur.model = value;
            if (value === 'gpt-oss-120b-medium') cur.thought = 'medium';
          } else if (configId === 'thought_level') {
            cur.thought = value;
          }
          perSessionState.set(sid, cur);
          return { configOptions: makeDefaultOptions(cur.model, cur.thought) };
        }
        return {};
      },
    });
    const norm = normalizeWorkspacePath(tmpDir);
    const fakeWorkspaces = {
      listTrusted: () => [{ id: '1', name: 'tmp', path: tmpDir, normalizedPath: norm, exists: true, source: 'env' as const }],
      assertTrusted: () => ({ id: '1', name: 'tmp', path: tmpDir, normalizedPath: norm, exists: true, source: 'env' as const }),
    };

    const mgr = new SessionManager(fakeAcp as never, fakeWorkspaces as never, {
      initialMetaWaitMs: 0,
      agySettingsPath: settingsPath,
      applyCliPermissions: false,
    });

    // 2a. First load with no client prefs picks up settings.json `XHigh` instead of ACP's `high`
    const s1 = await mgr.loadOrGetSession('sess-1', tmpDir);
    assert.equal(s1.configOptions.find((o) => o.id === 'thought_level')?.currentValue, 'xhigh');

    // 2b. User explicitly switches sess-1 -> claude-opus-5-5 + medium; learned defaults for NEW drafts MUST stay settings.json (Neon + XHigh)
    await mgr.setConfigOption('sess-1', 'model', 'claude-opus-5-5');
    await mgr.setConfigOption('sess-1', 'thought_level', 'medium');
    assert.equal(
      mgr.getLearnedDefaults().configOptions?.find((o) => o.id === 'model')?.currentValue,
      'gemini-4-neon'
    );
    assert.equal(
      mgr.getLearnedDefaults().configOptions?.find((o) => o.id === 'thought_level')?.currentValue,
      'xhigh'
    );

    // 2c. Opening an unconfigured sess-2 uses settings.json (Neon + XHigh) and is NOT overwritten by sess-1
    const s2 = await mgr.loadOrGetSession('sess-2', tmpDir);
    assert.equal(s2.configOptions.find((o) => o.id === 'model')?.currentValue, 'gemini-4-neon');
    assert.equal(s2.configOptions.find((o) => o.id === 'thought_level')?.currentValue, 'xhigh');

    // 2c-2. Sending a prompt on unconfigured sess-2 locks in its active Neon + XHigh,
    //       so even if settings.json later changes, sess-2 retains Neon + XHigh on reload!
    await mgr.sendPrompt('sess-2', 'lock in defaults');
    await fs.writeFile(settingsPath, JSON.stringify({ model: 'Gemini 4 Neon (Low)' }), 'utf8');
    const s2AfterSettingsChange = await mgr.loadOrGetSession('sess-2', tmpDir, true);
    assert.equal(s2AfterSettingsChange.configOptions.find((o) => o.id === 'thought_level')?.currentValue, 'xhigh');
    // Restore settings.json back to XHigh for remaining assertions
    await fs.writeFile(settingsPath, JSON.stringify({ model: 'Gemini 4 Neon (XHigh)' }), 'utf8');

    // 2d. Switching back to sess-1 still keeps sess-1's OWN claude-opus-5-5 + medium
    const s1Again = await mgr.loadOrGetSession('sess-1', tmpDir);
    assert.equal(s1Again.configOptions.find((o) => o.id === 'model')?.currentValue, 'claude-opus-5-5');
    assert.equal(s1Again.configOptions.find((o) => o.id === 'thought_level')?.currentValue, 'medium');

    // 2e. Manual sync (`reload=true`) on sess-1 preserves sess-1's model & thought_level even after ACP resets to high
    const s1Reloaded = await mgr.loadOrGetSession('sess-1', tmpDir, true);
    assert.equal(s1Reloaded.configOptions.find((o) => o.id === 'model')?.currentValue, 'claude-opus-5-5');
    assert.equal(s1Reloaded.configOptions.find((o) => o.id === 'thought_level')?.currentValue, 'medium');

    // 2f. ACP crash + transparent rehydrate on sendPrompt re-applies sess-1's OWN model & thought_level
    fakeAcp.emit('status', { connected: false, version: '1.5.19', error: 'crashed' });
    setConfigCalls.length = 0;
    await mgr.sendPrompt('sess-1', 'continue');
    assert.deepEqual(
      setConfigCalls.map((c) => `${c.configId}=${c.value}`),
      ['model=claude-opus-5-5', 'thought_level=medium']
    );

    // 2g. Simulated server restart (fresh SessionManager) restores per-session browser localStorage prefs
    //     and gracefully skips unsupported thought_level when model only supports `medium`
    const freshMgr = new SessionManager(fakeAcp as never, fakeWorkspaces as never, {
      initialMetaWaitMs: 0,
      agySettingsPath: settingsPath,
      applyCliPermissions: false,
    });
    const afterRestart = await freshMgr.loadOrGetSession('sess-3', tmpDir, false, {
      model: 'gpt-oss-120b-medium',
      thoughtLevel: 'xhigh',
    });
    assert.equal(afterRestart.configOptions.find((o) => o.id === 'model')?.currentValue, 'gpt-oss-120b-medium');
    assert.equal(afterRestart.configOptions.find((o) => o.id === 'thought_level')?.currentValue, 'medium');
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('Quota refresh on turn completion respects cache TTL (no redundant fetch while fresh)', async () => {
  const { EventEmitter } = await import('node:events');
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-webui-quota-turn-'));
  try {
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
      applyCliPermissions: false,
      extraWorkspaces: [tmpDir],
      processPerSession: false,
      quotaCacheTtlMs: 300_000,
      projectRoot: tmpDir,
      childEnv: process.env,
      proxySummary: 'none',
    };
    const cli = new CliBridge(cfg);
    let fetchCount = 0;
    (cli as unknown as { fetchUsageAndCredits: () => Promise<unknown> }).fetchUsageAndCredits = async () => {
      fetchCount += 1;
      return { fetchedAt: new Date().toISOString(), groups: [{ name: 'Gemini', buckets: [] }] };
    };

    const fakeAcp = Object.assign(new EventEmitter(), {
      async recycle() {},
      async request(method: string) {
        if (method === 'session/new') return { sessionId: 'sess-q1', configOptions: [] };
        return {};
      },
    });
    const norm = normalizeWorkspacePath(tmpDir);
    const fakeWorkspaces = {
      listTrusted: () => [{ id: '1', name: 'tmp', path: tmpDir, normalizedPath: norm, exists: true, source: 'env' as const }],
      assertTrusted: () => ({ id: '1', name: 'tmp', path: tmpDir, normalizedPath: norm, exists: true, source: 'env' as const }),
    };

    const refreshedResults: Array<unknown> = [];
    const mgr = new SessionManager(fakeAcp as never, fakeWorkspaces as never, {
      initialMetaWaitMs: 0,
      onTurnFinished: () => {
        void cli.refreshUsageIfStale().then((u) => {
          if (u) refreshedResults.push(u);
        });
      },
    });

    await mgr.createSession(tmpDir);

    // 1. First completed turn sees empty cache -> fetches once
    await mgr.sendPrompt('sess-q1', 'turn 1');
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(fetchCount, 1);
    assert.equal(refreshedResults.length, 1);

    // 2. Second completed turn within 5 min TTL -> cache is fresh, zero fetches
    await mgr.sendPrompt('sess-q1', 'turn 2');
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(fetchCount, 1);
    assert.equal(refreshedResults.length, 1);

    // 3. After cache TTL + backoff window expire -> next completed turn fetches again
    const cliInternals = cli as unknown as { cachedUsage: { expiresAt: number }; lastUsageAttemptAt: number };
    cliInternals.cachedUsage.expiresAt = Date.now() - 1;
    cliInternals.lastUsageAttemptAt = Date.now() - 301_000;
    await mgr.sendPrompt('sess-q1', 'turn 3');
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(fetchCount, 2);
    assert.equal(refreshedResults.length, 2);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('G-02 & G-05: performLoadOrReload restores state on recycle failure; model switch preserves thought_level & cache-hit broadcasts', async () => {
  const { EventEmitter } = await import('node:events');
  let failRecycle = false;
  let failReloadAfterRecycle = false;
  const perSession = new Map<string, { model: string; thought: string }>();

  const makeOpts = (m = 'gemini-4-neon', t = 'high') => [
    {
      id: 'model',
      name: 'Model',
      category: 'model',
      type: 'select',
      currentValue: m,
      options: [
        { value: 'gemini-4-neon', name: 'Gemini 4 Neon' },
        { value: 'gemini-4-carbon', name: 'Gemini 4 Carbon' },
      ],
    },
    {
      id: 'thought_level',
      name: 'Thinking Level',
      category: 'thought_level',
      type: 'select',
      currentValue: t,
      options: [
        { value: 'low', name: 'Low' },
        { value: 'high', name: 'High' },
        { value: 'xhigh', name: 'Extra' },
      ],
    },
  ];

  const fakeAcp = Object.assign(new EventEmitter(), {
    async recycle() {
      if (failRecycle) throw new Error('recycle spawn timeout');
    },
    async request(method: string, params: Record<string, unknown>) {
      const sid = String(params.sessionId || '');
      if (method === 'session/load') {
        if (failReloadAfterRecycle) throw new Error('post-recycle load timeout');
        perSession.set(sid, { model: 'gemini-4-neon', thought: 'high' });
        return { sessionId: sid, configOptions: makeOpts('gemini-4-neon', 'high') };
      }
      if (method === 'session/set_config_option') {
        const cur = perSession.get(sid) || { model: 'gemini-4-neon', thought: 'high' };
        if (params.configId === 'model') {
          // Simulate ACP resetting thought_level back to high when switching models
          cur.model = String(params.value);
          cur.thought = 'high';
        } else if (params.configId === 'thought_level') {
          cur.thought = String(params.value);
        }
        perSession.set(sid, cur);
        return { configOptions: makeOpts(cur.model, cur.thought) };
      }
      return {};
    },
  });

  const norm = normalizeWorkspacePath('D:\\Projects\\demo');
  const fakeWorkspaces = {
    listTrusted: () => [{ id: '1', name: 'demo', path: 'D:\\Projects\\demo', normalizedPath: norm, exists: true, source: 'settings' as const }],
    assertTrusted: () => ({ id: '1', name: 'demo', path: 'D:\\Projects\\demo', normalizedPath: norm, exists: true, source: 'settings' as const }),
  };

  const mgr = new SessionManager(fakeAcp as never, fakeWorkspaces as never, { initialMetaWaitMs: 0 });
  await mgr.loadOrGetSession('sess-g02', 'D:\\Projects\\demo');

  // Attach mock subscriber to verify preservation & broadcasts
  const sentFrames: string[] = [];
  const mockWs = {
    OPEN: 1,
    readyState: 1,
    send: (s: string) => sentFrames.push(s),
    on: () => {},
  };
  await mgr.subscribe(mockWs as never, 'sess-g02', true);

  // G-02a: recycle() throws -> previousState & subscriber must survive
  failRecycle = true;
  await assert.rejects(() => mgr.loadOrGetSession('sess-g02', 'D:\\Projects\\demo', true), /recycle spawn timeout/);
  failRecycle = false;
  const afterRecycleFail = await mgr.loadOrGetSession('sess-g02', 'D:\\Projects\\demo', false);
  assert.equal(afterRecycleFail.sessionId, 'sess-g02');

  // G-02b: recycle() succeeds, then session/load throws -> previousState must STILL be restored
  failReloadAfterRecycle = true;
  await assert.rejects(() => mgr.loadOrGetSession('sess-g02', 'D:\\Projects\\demo', true), /post-recycle load timeout/);
  failReloadAfterRecycle = false;
  const afterPostRecycleFail = await mgr.loadOrGetSession('sess-g02', 'D:\\Projects\\demo', false);
  assert.equal(afterPostRecycleFail.sessionId, 'sess-g02');

  // G-05a: Set thought_level = xhigh on sess-g02, then switch model -> ACP resets to high, SessionManager replays xhigh!
  await mgr.setConfigOption('sess-g02', 'thought_level', 'xhigh');
  await mgr.setConfigOption('sess-g02', 'model', 'gemini-4-carbon');
  const snapAfterSwitch = await mgr.loadOrGetSession('sess-g02', 'D:\\Projects\\demo', false);
  assert.equal(snapAfterSwitch.configOptions.find((o) => o.id === 'model')?.currentValue, 'gemini-4-carbon');
  assert.equal(snapAfterSwitch.configOptions.find((o) => o.id === 'thought_level')?.currentValue, 'xhigh');

  // G-05b: Per-session isolation — sess-other is NOT modified by sess-g02's changes;
  //        only explicit per-session preferredConfig for sess-other aligns and broadcasts to its subscribers.
  await mgr.loadOrGetSession('sess-other', 'D:\\Projects\\demo');
  const otherFrames: string[] = [];
  const otherWs = { OPEN: 1, readyState: 1, send: (s: string) => otherFrames.push(s), on: () => {} };
  await mgr.subscribe(otherWs as never, 'sess-other', true);
  await mgr.setConfigOption('sess-g02', 'thought_level', 'low');
  const otherUntouched = await mgr.loadOrGetSession('sess-other', 'D:\\Projects\\demo', false);
  assert.equal(otherUntouched.configOptions.find((o) => o.id === 'model')?.currentValue, 'gemini-4-neon');
  assert.equal(otherUntouched.configOptions.find((o) => o.id === 'thought_level')?.currentValue, 'high');
  assert.equal(otherFrames.length, 0);

  // Explicit per-session preferredConfig for sess-other updates sess-other & broadcasts metadata_update
  await mgr.loadOrGetSession('sess-other', 'D:\\Projects\\demo', false, { thoughtLevel: 'low' });
  assert.ok(otherFrames.some((f) => f.includes('"metadata_update"') && f.includes('"low"')));
});

test('G-04 & G-09: refreshUsageIfStale backs off full TTL on error without /credits; getGitDiff blocks sensitive files', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-webui-g04-'));
  try {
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
      applyCliPermissions: false,
      extraWorkspaces: [tmpDir],
      processPerSession: false,
      quotaCacheTtlMs: 300_000,
      projectRoot: tmpDir,
      childEnv: process.env,
      proxySummary: 'none',
    };

    // G-04a: refreshUsageIfStale passes includeCredits=false and honors full 300s backoff even after error
    const cli = new CliBridge(cfg);
    const calls: Array<{ includeCredits: boolean }> = [];
    (cli as unknown as { fetchUsageAndCredits: (inc?: boolean) => Promise<unknown> }).fetchUsageAndCredits = async (
      inc = true
    ) => {
      calls.push({ includeCredits: inc });
      return { fetchedAt: new Date().toISOString(), groups: [], error: 'upstream 429' };
    };

    const first = await cli.refreshUsageIfStale();
    assert.equal(first?.error, 'upstream 429');
    assert.deepEqual(calls, [{ includeCredits: false }]);

    // Even after the 15s negative cache expires, passive refreshUsageIfStale must STILL back off for full 300s!
    (cli as unknown as { cachedUsage: { expiresAt: number } }).cachedUsage.expiresAt = Date.now() - 1;
    const second = await cli.refreshUsageIfStale();
    assert.equal(second, null);
    assert.equal(calls.length, 1);

    // G-04b: runInfoCommand('usage') enforces cache & 60s cooldown
    let execCount = 0;
    (cli as unknown as { executeInfoCommand: (c: string) => Promise<unknown> }).executeInfoCommand = async (c) => {
      execCount += 1;
      return { command: c, status: 'SUCCESS', response: 'ok' };
    };
    await cli.runInfoCommand('usage', false);
    await cli.runInfoCommand('usage', true); // blocked by 60s cooldown
    assert.equal(execCount, 1);

    // G-09: WorkspaceService.getGitDiff blocks sensitive file paths (.env) with 403
    const ws = new WorkspaceService(cfg);
    await fs.writeFile(path.join(tmpDir, '.env'), 'SECRET=1\n', 'utf8');
    await assert.rejects(() => ws.getGitDiff(tmpDir, '.env'), /禁止查看敏感文件差异/);

    // G-10: parseClientWsMessage parses optional preferredConfig on subscribe
    const subParsed = parseClientWsMessage(
      JSON.stringify({
        type: 'subscribe',
        sessionId: 'sess-1',
        preferredConfig: { model: 'gemini-4-neon', thoughtLevel: 'xhigh' },
      })
    );
    assert.equal(subParsed.ok, true);
    if (subParsed.ok && subParsed.msg.type === 'subscribe') {
      assert.deepEqual(subParsed.msg.preferredConfig, { model: 'gemini-4-neon', thoughtLevel: 'xhigh' });
    }
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('G2-01, G2-02, G2-03, G2-04: WS upgrade auth/origin & server rollback, baseline catalog isolation, deep missing path fail-closed, clock-rollback backoff', async () => {
  const { EventEmitter } = await import('node:events');

  // 1. G2-02: Switching a session to fixed-effort gpt-oss-120b-medium MUST NOT shrink getLearnedDefaults() thought_level options
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-webui-g2-'));
  try {
    const settingsPath = path.join(tmpDir, 'settings.json');
    await fs.writeFile(settingsPath, JSON.stringify({ model: 'Gemini 4 Neon (XHigh)' }), 'utf8');

    const fullChoices = [
      { value: 'gemini-4-neon', name: 'Gemini 4 Neon' },
      { value: 'gpt-oss-120b-medium', name: 'GPT-OSS 120B (Medium)' },
    ];
    const makeOpts = (modelVal = 'gemini-4-neon', thoughtVal = 'high') => [
      { id: 'model', name: 'Model', category: 'model', type: 'select', currentValue: modelVal, options: fullChoices },
      {
        id: 'thought_level',
        name: 'Thinking Level',
        category: 'thought_level',
        type: 'select',
        currentValue: thoughtVal,
        options:
          modelVal === 'gpt-oss-120b-medium'
            ? [{ value: 'medium', name: 'Medium' }]
            : [
                { value: 'low', name: 'Low' },
                { value: 'medium', name: 'Medium' },
                { value: 'high', name: 'High' },
                { value: 'xhigh', name: 'Extra' },
              ],
      },
    ];

    const fakeAcp = Object.assign(new EventEmitter(), {
      async recycle() {},
      async request(method: string, params: Record<string, unknown>) {
        if (method === 'session/load') {
          return { sessionId: String(params.sessionId), configOptions: makeOpts('gemini-4-neon', 'high') };
        }
        if (method === 'session/set_config_option') {
          const val = String(params.value);
          if (params.configId === 'model' && val === 'gpt-oss-120b-medium') {
            return { configOptions: makeOpts('gpt-oss-120b-medium', 'medium') };
          }
          return { configOptions: makeOpts('gemini-4-neon', val) };
        }
        return {};
      },
    });
    const norm = normalizeWorkspacePath(tmpDir);
    const fakeWorkspaces = {
      listTrusted: () => [{ id: '1', name: 'tmp', path: tmpDir, normalizedPath: norm, exists: true, source: 'env' as const }],
      assertTrusted: () => ({ id: '1', name: 'tmp', path: tmpDir, normalizedPath: norm, exists: true, source: 'env' as const }),
    };

    const mgr = new SessionManager(fakeAcp as never, fakeWorkspaces as never, {
      initialMetaWaitMs: 0,
      agySettingsPath: settingsPath,
      applyCliPermissions: false,
    });

    await mgr.loadOrGetSession('sess-fixed', tmpDir);
    await mgr.setConfigOption('sess-fixed', 'model', 'gpt-oss-120b-medium');

    // Learned defaults for NEW drafts must still expose Gemini 4 Neon + all 4 thought levels (with XHigh selected)
    const defaults = mgr.getLearnedDefaults();
    const defModel = defaults.configOptions?.find((o) => o.id === 'model');
    const defThought = defaults.configOptions?.find((o) => o.id === 'thought_level');
    assert.equal(defModel?.currentValue, 'gemini-4-neon');
    assert.equal(defThought?.currentValue, 'xhigh');
    assert.equal(defThought?.options.length, 4);

    // 2. G2-03: 35-level deep non-existent path exceeds climb depth and fails closed to ask
    const deepSegments = Array.from({ length: 35 }, (_, i) => `d${i}`);
    const deepPath = path.join(tmpDir, ...deepSegments, 'file.ts');
    assert.equal(
      evaluateCliPermission(
        { sessionCwd: tmpDir, kind: 'edit', toolName: 'write_file', rawInput: { Path: deepPath } },
        { allow: ['write_file(*)'], deny: [], ask: [] }
      ).action,
      'ask'
    );

    // 3. G2-04: Clock rollback (lastUsageAttemptAt in future) must not wedge refreshUsageIfStale
    const cfg: ServerConfig = {
      host: '127.0.0.1',
      port: 3080,
      authToken: 'test-token-strong-12345',
      authTokenGenerated: false,
      authTokenWeak: false,
      authTokenFile: path.join(tmpDir, '.agy-webui.token'),
      allowedOrigins: [],
      agyBin: 'agy',
      agySettingsPath: settingsPath,
      applyCliPermissions: false,
      extraWorkspaces: [tmpDir],
      processPerSession: false,
      quotaCacheTtlMs: 300_000,
      projectRoot: tmpDir,
      childEnv: process.env,
      proxySummary: 'none',
    };
    const cli = new CliBridge(cfg);
    let clockFetchCount = 0;
    (cli as unknown as { fetchUsageAndCredits: () => Promise<unknown> }).fetchUsageAndCredits = async () => {
      clockFetchCount += 1;
      return { fetchedAt: new Date().toISOString(), groups: [{ name: 'Gemini', buckets: [] }] };
    };
    (cli as unknown as { lastUsageAttemptAt: number }).lastUsageAttemptAt = Date.now() + 120_000;
    const afterClockRollback = await cli.refreshUsageIfStale();
    assert.ok(afterClockRollback);
    assert.equal(clockFetchCount, 1);

    // 4. G2-01 & G2-06: Real HTTP + WebSocket Upgrade integration test (Origin 403, Auth 401, Auth OK + set_config rollback)
    const auth = new AuthService('strong-ws-test-token-99999');
    const server = http.createServer((_req, res) => {
      res.statusCode = 404;
      res.end();
    });
    const wss = new WebSocketServer({ noServer: true });
    server.on('upgrade', (req, socket, head) => {
      const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
      if (url.pathname !== '/ws') {
        socket.destroy();
        return;
      }
      if (!validateWsOrigin(req.headers.origin, req.headers.host, [])) {
        socket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
        socket.destroy();
        return;
      }
      if (!auth.isAuthenticatedRequest(req)) {
        socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
        socket.destroy();
        return;
      }
      wss.handleUpgrade(req, socket, head, (ws) => {
        ws.on('message', (raw) => {
          const parsed = parseClientWsMessage(raw.toString('utf8'));
          if (!parsed.ok) return;
          if (parsed.msg.type === 'set_config') {
            ws.send(JSON.stringify({ type: 'error', sessionId: parsed.msg.sessionId, message: 'rejected' }));
            const snap = mgr.getCachedSnapshot(parsed.msg.sessionId);
            if (snap) ws.send(JSON.stringify({ type: 'session_snapshot', snapshot: snap }));
          }
        });
      });
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      const addr = server.address();
      assert.ok(addr && typeof addr === 'object');
      const wsUrl = `ws://127.0.0.1:${addr.port}/ws`;

      // Cross-origin rejected with 403
      const badOriginCode = await new Promise<number>((resolve) => {
        const ws = new WebSocket(wsUrl, { headers: { Origin: 'https://evil.example' } });
        ws.on('unexpected-response', (_req, res) => resolve(res.statusCode || 0));
      });
      assert.equal(badOriginCode, 403);

      // Unauthenticated rejected with 401
      const unauthCode = await new Promise<number>((resolve) => {
        const ws = new WebSocket(wsUrl);
        ws.on('unexpected-response', (_req, res) => resolve(res.statusCode || 0));
      });
      assert.equal(unauthCode, 401);

      // Authenticated same-origin succeeds; failed set_config receives error + authoritative session_snapshot rollback
      const cookieVal = auth.createSessionCookieValue();
      const received: Array<{ type: string; sessionId?: string }> = [];
      await new Promise<void>((resolve, reject) => {
        const ws = new WebSocket(wsUrl, {
          headers: {
            Origin: `http://127.0.0.1:${addr.port}`,
            Cookie: `agy_webui_session=${cookieVal}`,
          },
        });
        ws.on('error', reject);
        ws.on('open', () => {
          ws.send(JSON.stringify({ type: 'set_config', sessionId: 'sess-fixed', configId: 'model', value: 'bad' }));
        });
        ws.on('message', (data) => {
          received.push(JSON.parse(data.toString('utf8')) as { type: string; sessionId?: string });
          if (received.length === 2) {
            ws.close();
            resolve();
          }
        });
      });
      assert.deepEqual(
        received.map((m) => m.type),
        ['error', 'session_snapshot']
      );
    } finally {
      wss.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('R7-04: CliBridge.getConversationSizes applies failure negative-cache, stale-while-revalidate, and bounded wait budget', async () => {
  const cfg = {
    agyBin: 'agy',
    agySettingsPath: '/nonexistent',
    quotaCacheTtlMs: 300_000,
    childEnv: process.env,
    proxySummary: 'none',
  } as unknown as ServerConfig;
  const cli = new CliBridge(cfg);

  // 1. Failure negative-cache prevents repeated subprocess retries for 60s
  let calls = 0;
  let mode: 'fail' | 'slow' | 'fast' = 'fail';
  let slowResolve: ((v: string) => void) | null = null;
  (cli as unknown as { fetchConversationSizesRaw: () => Promise<string> }).fetchConversationSizesRaw = async () => {
    calls += 1;
    if (mode === 'fail') throw new Error('simulated cli failure');
    if (mode === 'slow') {
      return new Promise<string>((resolve) => {
        slowResolve = resolve;
      });
    }
    return '0650ea73-80b0-4a8b-9d93-dad40baa8ded  43.1 MB  2026-11-29 18:10  Demo\n';
  };

  const rFail1 = await cli.getConversationSizes(false);
  assert.equal(rFail1.size, 0);
  assert.equal(calls, 1);

  // Second call hits 60s negative cache -> zero additional subprocess spawns
  const rFail2 = await cli.getConversationSizes(false);
  assert.equal(rFail2.size, 0);
  assert.equal(calls, 1);

  // 2. Bounded maxWaitMs (including 0ms non-blocking mode) returns fallback fast while letting background warm finish
  mode = 'slow';
  const tZeroStart = Date.now();
  const rZero = await cli.getConversationSizes(true, 0);
  assert.equal(rZero.size, 0);
  assert.ok(Date.now() - tZeroStart < 50);
  assert.equal(calls, 2);

  const tStart = Date.now();
  const rSlow = await cli.getConversationSizes(true, 40);
  assert.equal(rSlow.size, 0);
  assert.ok(Date.now() - tStart < 300);
  assert.equal(calls, 2); // Reuses in-flight refresh started by the 0ms call

  // Complete slow background fetch -> cache is now warm
  assert.ok(slowResolve);
  (slowResolve as (v: string) => void)('0650ea73-80b0-4a8b-9d93-dad40baa8ded  12.5 MB  2026-11-29 18:10  Demo\n');
  await new Promise((r) => setTimeout(r, 20));
  const rWarm = await cli.getConversationSizes(false);
  assert.equal(rWarm.get('0650ea73-80b0-4a8b-9d93-dad40baa8ded'), '12.5 MB');
  assert.equal(calls, 2);

  // 3. Stale-while-revalidate serves stale snapshot immediately and updates cache in background
  mode = 'fast';
  (cli as unknown as { cachedConversationSizes: { value: Map<string, string>; expiresAt: number } }).cachedConversationSizes.expiresAt =
    Date.now() - 1;
  const rStale = await cli.getConversationSizes(false);
  assert.equal(rStale.get('0650ea73-80b0-4a8b-9d93-dad40baa8ded'), '12.5 MB');
  await new Promise((r) => setTimeout(r, 20));
  const rRefreshed = await cli.getConversationSizes(false);
  assert.equal(rRefreshed.get('0650ea73-80b0-4a8b-9d93-dad40baa8ded'), '43.1 MB');
  assert.equal(calls, 3);
});

test('Session adaptive pagination, cursor slicing, and lazy ToolCall detail endpoint', async () => {
  const { EventEmitter } = await import('node:events');
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-webui-page-'));
  try {
    // 1. Adaptive window selects 2 messages when the latest turn already fills >= 1.5 screens,
    //    and expands up to 10 messages when recent turns are short
    const longHistory = Array.from({ length: 12 }, (_, idx) => ({
      id: `lm_${idx + 1}`,
      role: (idx % 2 === 0 ? 'user' : 'assistant') as 'user' | 'assistant',
      timestamp: '2026-12-01T00:00:00.000Z',
      blocks: [
        {
          id: `lb_${idx + 1}`,
          kind: 'text' as const,
          text: idx === 11 ? '详细分析行\n'.repeat(45) : `短消息 ${idx + 1}`,
        },
      ],
    }));
    const adaptiveLong = selectAdaptiveTailMessages(longHistory, 'mobile');
    assert.equal(adaptiveLong.length, 2);
    assert.equal(adaptiveLong[0].id, 'lm_11');
    assert.equal(adaptiveLong[1].id, 'lm_12');

    // Desktop profile loads wider minimum (>= 4 msgs) & expands further for short turns (up to 16)
    const adaptiveLongDesktop = selectAdaptiveTailMessages(longHistory, 'desktop');
    assert.ok(adaptiveLongDesktop.length >= 4);

    const shortHistory = Array.from({ length: 20 }, (_, idx) => ({
      id: `sm_${idx + 1}`,
      role: (idx % 2 === 0 ? 'user' : 'assistant') as 'user' | 'assistant',
      timestamp: '2026-12-01T00:00:00.000Z',
      blocks: [{ id: `sb_${idx + 1}`, kind: 'text' as const, text: '好' }],
    }));
    const adaptiveShort = selectAdaptiveTailMessages(shortHistory, 'mobile');
    assert.equal(adaptiveShort.length, 10);
    assert.equal(adaptiveShort[0].id, 'sm_11');
    const adaptiveShortDesktop = selectAdaptiveTailMessages(shortHistory, 'desktop');
    assert.equal(adaptiveShortDesktop.length, 16);
    assert.equal(adaptiveShortDesktop[0].id, 'sm_5');

    // 2. End-to-end HTTP test: adaptive default, explicit limit, cursor paging, and lazy ToolCall detail fetch
    const fakeAcp = Object.assign(new EventEmitter(), {
      async recycle() {},
      async request(method: string, params: Record<string, unknown>) {
        if (method === 'session/load') {
          const sid = String(params.sessionId);
          for (let i = 1; i <= 55; i++) {
            fakeAcp.emit('notification', {
              method: 'session/update',
              params: {
                sessionId: sid,
                update: {
                  sessionUpdate: i % 2 === 1 ? 'user_message_chunk' : 'agent_message_chunk',
                  content: { type: 'text', text: `msg-${i}` },
                },
              },
            });
            if (i === 54) {
              fakeAcp.emit('notification', {
                method: 'session/update',
                params: {
                  sessionId: sid,
                  update: {
                    sessionUpdate: 'tool_call',
                    toolCallId: 'tool-heavy-54',
                    name: 'read_file',
                    title: 'Read large file',
                    status: 'completed',
                    rawInput: { Path: 'src/index.ts' },
                    rawOutput: { content: 'huge output '.repeat(500) },
                  },
                },
              });
            }
          }
          return { sessionId: sid, configOptions: [] };
        }
        return {};
      },
    });
    const norm = normalizeWorkspacePath(tmpDir);
    const fakeWorkspaces = {
      listTrusted: () => [{ id: '1', name: 'tmp', path: tmpDir, normalizedPath: norm, exists: true, source: 'env' as const }],
      assertTrusted: () => ({ id: '1', name: 'tmp', path: tmpDir, normalizedPath: norm, exists: true, source: 'env' as const }),
    };

    const mgr = new SessionManager(fakeAcp as never, fakeWorkspaces as never, { initialMetaWaitMs: 0 });
    const auth = new AuthService('strong-page-token-12345678');
    const app = express();
    app.use(express.json());
    app.use(
      '/api',
      createApiRouter({
        config: { agySettingsPath: '/nonexistent', processPerSession: false } as unknown as ServerConfig,
        auth,
        acp: fakeAcp as unknown as AcpClient,
        cli: {} as unknown as CliBridge,
        workspaces: fakeWorkspaces as unknown as WorkspaceService,
        sessions: mgr,
      })
    );
    const server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const addr = server.address() as { port: number };
    const base = `http://127.0.0.1:${addr.port}`;
    const headers = { Authorization: 'Bearer strong-page-token-12345678' };

    try {
      // Default GET /api/sessions/:id uses adaptive window (10 short messages: 46..55) and strips tool details
      const resAuto = await fetch(`${base}/api/sessions/sess-page-1?cwd=${encodeURIComponent(tmpDir)}`, { headers });
      assert.equal(resAuto.status, 200);
      const snapAuto = (await resAuto.json()) as {
        messages: Array<{ id: string; blocks: Array<{ kind: string; text?: string; tool?: Record<string, unknown> }> }>;
        totalMessages: number;
        hasMoreMessages: boolean;
      };
      assert.equal(snapAuto.messages.length, 10);
      assert.equal(snapAuto.totalMessages, 55);
      assert.equal(snapAuto.hasMoreMessages, true);
      const toolMsg = snapAuto.messages.find((m) => m.blocks.some((b) => b.kind === 'tool'));
      assert.ok(toolMsg);
      const strippedTool = toolMsg.blocks.find((b) => b.kind === 'tool')?.tool;
      assert.equal(strippedTool?.toolCallId, 'tool-heavy-54');
      assert.equal(strippedTool?.detailOmitted, true);
      assert.equal(strippedTool?.rawOutput, undefined);
      assert.equal(strippedTool?.rawInput, undefined);

      // Lazy tool detail endpoint returns full rawInput/rawOutput on demand
      const resTool = await fetch(`${base}/api/sessions/sess-page-1/tools/tool-heavy-54`, { headers });
      assert.equal(resTool.status, 200);
      const toolDetail = (await resTool.json()) as { tool: { rawInput: unknown; rawOutput: { content: string } } };
      assert.deepEqual(toolDetail.tool.rawInput, { Path: 'src/index.ts' });
      assert.match(toolDetail.tool.rawOutput.content, /^huge output /);

      // Explicit limit=20 returns tail 20 messages (36..55)
      const res1 = await fetch(`${base}/api/sessions/sess-page-1?limit=20`, { headers });
      assert.equal(res1.status, 200);
      const snap1 = (await res1.json()) as {
        messages: Array<{ id: string; blocks: Array<{ kind: string; text?: string }> }>;
        totalMessages: number;
        hasMoreMessages: boolean;
      };
      assert.equal(snap1.messages.length, 20);
      assert.equal(snap1.totalMessages, 55);
      assert.equal(snap1.hasMoreMessages, true);
      assert.equal(snap1.messages[0].blocks[0].text, 'msg-36');
      assert.equal(snap1.messages[19].blocks[0].text, 'msg-55');

      // Append a live tail message before fetching older page -> cursor stays exact with zero shift
      await mgr.sendPrompt('sess-page-1', 'live-msg-56');

      // Page 2: before msg-36 -> gets msg-16..msg-35
      const res2 = await fetch(
        `${base}/api/sessions/sess-page-1/messages?before=${encodeURIComponent(snap1.messages[0].id)}&limit=20`,
        { headers }
      );
      assert.equal(res2.status, 200);
      const page2 = (await res2.json()) as {
        messages: Array<{ id: string; blocks: Array<{ kind: string; text?: string }> }>;
        totalMessages: number;
        hasMoreMessages: boolean;
      };
      assert.equal(page2.messages.length, 20);
      assert.equal(page2.totalMessages, 56);
      assert.equal(page2.hasMoreMessages, true);
      assert.equal(page2.messages[0].blocks[0].text, 'msg-16');
      assert.equal(page2.messages[19].blocks[0].text, 'msg-35');

      // Page 3: before msg-16 -> gets remaining msg-1..msg-15 with hasMoreMessages=false
      const res3 = await fetch(
        `${base}/api/sessions/sess-page-1/messages?before=${encodeURIComponent(page2.messages[0].id)}&limit=20`,
        { headers }
      );
      assert.equal(res3.status, 200);
      const page3 = (await res3.json()) as {
        messages: Array<{ id: string; blocks: Array<{ kind: string; text?: string }> }>;
        hasMoreMessages: boolean;
      };
      assert.equal(page3.messages.length, 15);
      assert.equal(page3.hasMoreMessages, false);
      assert.equal(page3.messages[0].blocks[0].text, 'msg-1');
      assert.equal(page3.messages[14].blocks[0].text, 'msg-15');

      // limit=0 returns full history for backward compatibility
      const resAll = await fetch(`${base}/api/sessions/sess-page-1?limit=0`, { headers });
      const snapAll = (await resAll.json()) as { messages: unknown[]; hasMoreMessages: boolean };
      assert.equal(snapAll.messages.length, 56);
      assert.equal(snapAll.hasMoreMessages, false);

      // WS subscribe accepts messageLimit: 'auto'
      const subAuto = parseClientWsMessage(JSON.stringify({ type: 'subscribe', sessionId: 's1', messageLimit: 'auto' }));
      assert.equal(subAuto.ok, true);
      if (subAuto.ok && subAuto.msg.type === 'subscribe') {
        assert.equal(subAuto.msg.messageLimit, 'auto');
      }
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('Attachments: upload, XSS-safe download headers, lazy-loaded history blocks, ACP image/resource/file routing, and WS guard', async () => {
  const { EventEmitter } = await import('node:events');
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-webui-att-'));
  const uploadDir = path.join(tmpDir, 'uploads');
  const attachments = new AttachmentStore(uploadDir);

  try {
    // WS guard accepts sync_quota, subscribe.messageLimit, valid 24-hex attachmentIds, and rejects bad IDs
    assert.deepEqual(parseClientWsMessage(JSON.stringify({ type: 'sync_quota' })), {
      ok: true,
      msg: { type: 'sync_quota' },
    });
    const subOk = parseClientWsMessage(JSON.stringify({ type: 'subscribe', sessionId: 's1', messageLimit: 20 }));
    assert.equal(subOk.ok, true);
    if (subOk.ok && subOk.msg.type === 'subscribe') {
      assert.equal(subOk.msg.messageLimit, 20);
    }
    assert.equal(
      parseClientWsMessage(
        JSON.stringify({ type: 'prompt', sessionId: 's1', text: 'hi', attachmentIds: ['../etc/passwd'] })
      ).ok,
      false
    );

    const sentPrompts: Array<Array<Record<string, unknown>>> = [];
    const fakeAcp = Object.assign(new EventEmitter(), {
      async recycle() {},
      async request(method: string, params: Record<string, unknown>) {
        if (method === 'session/new') return { sessionId: 'sess-att-1', configOptions: [] };
        if (method === 'session/prompt') {
          sentPrompts.push(params.prompt as Array<Record<string, unknown>>);
          return {};
        }
        return {};
      },
    });
    const norm = normalizeWorkspacePath(tmpDir);
    const fakeWorkspaces = {
      listTrusted: () => [{ id: '1', name: 'tmp', path: tmpDir, normalizedPath: norm, exists: true, source: 'env' as const }],
      assertTrusted: () => ({ id: '1', name: 'tmp', path: tmpDir, normalizedPath: norm, exists: true, source: 'env' as const }),
    };

    const mgr = new SessionManager(fakeAcp as never, fakeWorkspaces as never, {
      initialMetaWaitMs: 0,
      attachments,
    });
    const auth = new AuthService('strong-att-token-12345678');
    const app = express();
    app.use(express.json());
    app.use(
      '/api',
      createApiRouter({
        config: { agySettingsPath: '/nonexistent', processPerSession: false } as unknown as ServerConfig,
        auth,
        acp: fakeAcp as unknown as AcpClient,
        cli: {} as unknown as CliBridge,
        workspaces: fakeWorkspaces as unknown as WorkspaceService,
        sessions: mgr,
        attachments,
      })
    );
    const server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const addr = server.address() as { port: number };
    const base = `http://127.0.0.1:${addr.port}`;
    const authHeader = { Authorization: 'Bearer strong-att-token-12345678' };

    try {
      // 1. Upload PNG raster image -> inline served safely
      const pngBytes = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex');
      const upPng = await fetch(`${base}/api/uploads`, {
        method: 'POST',
        headers: { ...authHeader, 'Content-Type': 'application/octet-stream', 'X-File-Name': 'shot.png', 'X-File-Mime': 'image/png' },
        body: pngBytes,
      });
      assert.equal(upPng.status, 201);
      const pngMeta = (await upPng.json()) as { attachmentId: string; kind: string; isText: boolean };
      assert.equal(pngMeta.kind, 'image');
      assert.equal(pngMeta.isText, false);

      const getPng = await fetch(`${base}/api/attachments/${pngMeta.attachmentId}`, { headers: authHeader });
      assert.equal(getPng.status, 200);
      assert.match(String(getPng.headers.get('content-disposition')), /^inline;/i);
      assert.equal(getPng.headers.get('x-content-type-options'), 'nosniff');

      // 2. Upload SVG (potential XSS vector) -> classified as text file, download forces attachment + sandbox!
      const svgText = '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>';
      const upSvg = await fetch(`${base}/api/uploads`, {
        method: 'POST',
        headers: { ...authHeader, 'Content-Type': 'application/octet-stream', 'X-File-Name': 'icon.svg', 'X-File-Mime': 'image/svg+xml' },
        body: Buffer.from(svgText, 'utf8'),
      });
      assert.equal(upSvg.status, 201);
      const svgMeta = (await upSvg.json()) as { attachmentId: string; kind: string; isText: boolean };
      assert.equal(svgMeta.kind, 'file');
      assert.equal(svgMeta.isText, true);

      const getSvg = await fetch(`${base}/api/attachments/${svgMeta.attachmentId}`, { headers: authHeader });
      assert.equal(getSvg.status, 200);
      assert.match(String(getSvg.headers.get('content-disposition')), /^attachment;/i);
      assert.equal(getSvg.headers.get('content-security-policy'), 'sandbox');

      const previewSvg = await fetch(`${base}/api/attachments/${svgMeta.attachmentId}?preview=1`, { headers: authHeader });
      assert.equal(previewSvg.status, 200);
      const previewJson = (await previewSvg.json()) as { content: string; displayPath: string };
      assert.equal(previewJson.content, svgText);
      assert.equal(previewJson.displayPath, 'icon.svg');

      // 3. Upload binary PDF -> isText=false, preview returns 415, download forces attachment + sandbox
      const pdfBytes = Buffer.from('%PDF-1.4\n\0\0binary', 'latin1');
      const upPdf = await fetch(`${base}/api/uploads`, {
        method: 'POST',
        headers: { ...authHeader, 'Content-Type': 'application/octet-stream', 'X-File-Name': 'spec.pdf', 'X-File-Mime': 'application/pdf' },
        body: pdfBytes,
      });
      assert.equal(upPdf.status, 201);
      const pdfMeta = (await upPdf.json()) as { attachmentId: string; kind: string; isText: boolean };
      assert.equal(pdfMeta.kind, 'file');
      assert.equal(pdfMeta.isText, false);

      const previewPdf = await fetch(`${base}/api/attachments/${pdfMeta.attachmentId}?preview=1`, { headers: authHeader });
      assert.equal(previewPdf.status, 415);

      // 4. Send prompt with PNG + SVG text + PDF -> ACP gets image + embedded resource + temp disk path note,
      //    while snapshot UI blocks stay lazy (attachmentId only, zero inline base64 data)
      await mgr.createSession(tmpDir);
      await mgr.sendPrompt('sess-att-1', '请分析这三个附件', [], [
        pngMeta.attachmentId,
        svgMeta.attachmentId,
        pdfMeta.attachmentId,
      ]);
      assert.equal(sentPrompts.length, 1);
      const acpBlocks = sentPrompts[0];
      assert.equal(acpBlocks[0].type, 'text');
      assert.equal(acpBlocks[1].type, 'image');
      assert.equal(acpBlocks[2].type, 'resource');
      assert.equal((acpBlocks[2].resource as { text: string }).text, svgText);
      assert.equal(acpBlocks[3].type, 'text');
      assert.match(String(acpBlocks[3].text), /spec\.pdf/);

      const snap = mgr.getCachedSnapshot('sess-att-1');
      assert.ok(snap);
      const userBlocks = snap.messages[0].blocks;
      const imgBlock = userBlocks.find((b) => b.kind === 'image');
      assert.ok(imgBlock && imgBlock.kind === 'image');
      assert.equal(imgBlock.attachmentId, pngMeta.attachmentId);
      assert.equal(imgBlock.data, undefined); // Lazy-loaded: no inline base64 in snapshot!
      const fileBlocks = userBlocks.filter((b) => b.kind === 'file');
      assert.equal(fileBlocks.length, 2);

      // 5. Replayed ACP image chunk also converts to lazy attachmentId when AttachmentStore is provided
      const replayState = makeEmptyManagedState({ isReplaying: true, messages: [] });
      applyAcpSessionUpdate(
        replayState,
        {
          sessionUpdate: 'user_message_chunk',
          content: { type: 'image', mimeType: 'image/png', data: pngBytes.toString('base64') },
        },
        attachments
      );
      const replayedImg = replayState.messages[0].blocks[0];
      assert.equal(replayedImg.kind, 'image');
      if (replayedImg.kind === 'image') {
        assert.ok(replayedImg.attachmentId);
        assert.equal(replayedImg.data, undefined);
      }

      // 6. Historical images omitted by ACP session/load are lazily hydrated from brain/<uuid>/.user_uploaded
      //    while strictly rejecting paths outside .user_uploaded and NEVER deleting original files on dispose()
      const brainRoot = path.join(tmpDir, 'brain');
      const histSid = '0650ea73-80b0-4a8b-9d93-dad40baa8ded';
      const histUploadDir = path.join(brainRoot, histSid, '.user_uploaded');
      const histLogsDir = path.join(brainRoot, histSid, '.system_generated', 'logs');
      await fs.mkdir(histUploadDir, { recursive: true });
      await fs.mkdir(histLogsDir, { recursive: true });
      const histImg1 = path.join(histUploadDir, 'uploaded_media_0_100.png');
      const histImg2 = path.join(histUploadDir, 'uploaded_media_1_100.jpg');
      const outsideImg = path.join(tmpDir, 'outside.png');
      await fs.writeFile(histImg1, pngBytes);
      await fs.writeFile(histImg2, Buffer.from([0xff, 0xd8, 0xff, 0xe0]));
      await fs.writeFile(outsideImg, pngBytes);

      const transcriptLine = JSON.stringify({
        step_index: 10,
        type: 'USER_INPUT',
        content:
          `<USER_REQUEST>\n看下这两张历史截图\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\n` +
          `The user has uploaded 3 image(s):\n` +
          `- ${histImg1.replace(/\\/g, '/')}\n` +
          `- ${histImg2.replace(/\\/g, '/')}\n` +
          `- ${outsideImg.replace(/\\/g, '/')}\n` +
          `You can embed this image in an artifact.\n</ADDITIONAL_METADATA>`,
      });
      await fs.writeFile(path.join(histLogsDir, 'transcript_full.jsonl'), `${transcriptLine}\n`, 'utf8');

      const histAcp = Object.assign(new EventEmitter(), {
        async recycle() {},
        async request(method: string, params: Record<string, unknown>) {
          if (method === 'session/load') {
            // Simulate real agy acp v1.5.20: replays text ONLY, omitting user image blocks
            histAcp.emit('notification', {
              method: 'session/update',
              params: {
                sessionId: String(params.sessionId),
                update: { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: '看下这两张历史截图' } },
              },
            });
            return { sessionId: String(params.sessionId), configOptions: [] };
          }
          return {};
        },
      });
      const histStore = new AttachmentStore(path.join(tmpDir, 'hist-uploads'));
      const histMgr = new SessionManager(histAcp as never, fakeWorkspaces as never, {
        initialMetaWaitMs: 0,
        attachments: histStore,
        brainRoots: [brainRoot],
      });
      const histSnap = await histMgr.loadOrGetSession(histSid, tmpDir);
      const histImgBlocks = histSnap.messages[0].blocks.filter((b) => b.kind === 'image');
      assert.equal(histImgBlocks.length, 2); // Outside image strictly rejected
      for (const blk of histImgBlocks) {
        if (blk.kind === 'image') {
          assert.ok(blk.attachmentId);
          assert.equal(blk.data, undefined); // Lazy loaded
          const loadedBuf = await histStore.readBuffer(blk.attachmentId);
          assert.ok(loadedBuf && loadedBuf.length > 0);
        }
      }
      // Disposing AttachmentStore MUST NOT delete read-only historical .user_uploaded files
      histStore.dispose();
      assert.ok((await fs.stat(histImg1)).isFile());
      assert.ok((await fs.stat(histImg2)).isFile());
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  } finally {
    attachments.dispose();
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('POST /api/sessions/:id/prompt returns 202 ACK immediately, auto-loads unloaded sessions, and validates inputs', async () => {
  const { EventEmitter } = await import('node:events');
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-webui-http-prompt-'));
  const attachments = new AttachmentStore(path.join(tmpDir, 'uploads'));
  try {
    let releasePrompt: (() => void) | null = null;
    let acpLoadCount = 0;
    const acpPrompts: Array<{ sessionId: string; prompt: Array<Record<string, unknown>> }> = [];

    const fakeAcp = Object.assign(new EventEmitter(), {
      async recycle() {},
      async request(method: string, params: Record<string, unknown>) {
        if (method === 'session/load') {
          acpLoadCount += 1;
          if (params.sessionId === 'missing-session-id') {
            throw new Error('Session not found: missing-session-id');
          }
          return { sessionId: String(params.sessionId), configOptions: [] };
        }
        if (method === 'session/list') {
          return {
            sessions: [{ sessionId: 'sess-unloaded-1', cwd: tmpDir, title: 'Unloaded Session' }],
          };
        }
        if (method === 'session/prompt') {
          acpPrompts.push({
            sessionId: String(params.sessionId),
            prompt: params.prompt as Array<Record<string, unknown>>,
          });
          // Stay pending until released so we prove HTTP 202 returns BEFORE the ACP turn finishes
          await new Promise<void>((resolve) => {
            releasePrompt = resolve;
          });
          return { stopReason: 'end_turn' };
        }
        return {};
      },
    });
    const norm = normalizeWorkspacePath(tmpDir);
    const fakeWorkspaces = {
      listTrusted: () => [{ id: '1', name: 'tmp', path: tmpDir, normalizedPath: norm, exists: true, source: 'env' as const }],
      assertTrusted: () => ({ id: '1', name: 'tmp', path: tmpDir, normalizedPath: norm, exists: true, source: 'env' as const }),
    };

    const mgr = new SessionManager(fakeAcp as never, fakeWorkspaces as never, {
      initialMetaWaitMs: 0,
      attachments,
    });
    const auth = new AuthService('prompt-ack-test-token-123456');
    const app = express();
    app.use(express.json());
    app.use(
      '/api',
      createApiRouter({
        config: { agySettingsPath: '/nonexistent' } as unknown as ServerConfig,
        auth,
        acp: fakeAcp as unknown as AcpClient,
        cli: {} as unknown as CliBridge,
        workspaces: fakeWorkspaces as unknown as WorkspaceService,
        sessions: mgr,
        attachments,
      })
    );
    const server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const { port } = server.address() as { port: number };
    const base = `http://127.0.0.1:${port}`;
    const headers = {
      Authorization: 'Bearer prompt-ack-test-token-123456',
      'Content-Type': 'application/json',
    };

    try {
      // 1. Validation failures return 400 without loading ACP session
      const emptyRes = await fetch(`${base}/api/sessions/sess-unloaded-1/prompt`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ text: '   ' }),
      });
      assert.equal(emptyRes.status, 400);
      assert.equal(acpLoadCount, 0);

      const badAttRes = await fetch(`${base}/api/sessions/sess-unloaded-1/prompt`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ text: 'hello', attachmentIds: ['../bad'] }),
      });
      assert.equal(badAttRes.status, 400);
      assert.equal(acpLoadCount, 0);

      // 2. Non-existent session returns 404
      const missingRes = await fetch(`${base}/api/sessions/missing-session-id/prompt`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ text: 'hello', cwd: tmpDir }),
      });
      assert.equal(missingRes.status, 404);

      // 3. Unloaded valid session auto-loads and returns 202 IMMEDIATELY while ACP prompt is still running
      assert.equal(mgr.getCachedSnapshot('sess-unloaded-1'), null);
      const okRes = await fetch(`${base}/api/sessions/sess-unloaded-1/prompt`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ text: '网络抖动也不能丢消息', cwd: tmpDir }),
      });
      assert.equal(okRes.status, 202);
      const ack = (await okRes.json()) as {
        ok: boolean;
        message: { id: string; role: string; blocks: Array<{ kind: string; text?: string }> };
      };
      assert.equal(ack.ok, true);
      assert.equal(ack.message.role, 'user');
      assert.equal(ack.message.blocks[0]?.text, '网络抖动也不能丢消息');

      // Turn is still active in background right after 202 ACK
      const duringSnap = mgr.getCachedSnapshot('sess-unloaded-1');
      assert.ok(duringSnap);
      assert.equal(duringSnap.isRunning, true);
      assert.equal(duringSnap.messages.length, 1);
      assert.equal(duringSnap.messages[0].id, ack.message.id);
      assert.equal(acpPrompts.length, 1);
      assert.ok(releasePrompt);

      // Release background ACP turn and confirm clean completion
      (releasePrompt as () => void)();
      await new Promise((r) => setTimeout(r, 20));
      const afterSnap = mgr.getCachedSnapshot('sess-unloaded-1');
      assert.ok(afterSnap);
      assert.equal(afterSnap.isRunning, false);
      assert.equal(afterSnap.lastError, null);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  } finally {
    attachments.dispose();
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('R8-01/02/03/04/06: AttachmentStore ENOENT recovery & ext fallback, HTTP control endpoints, preferredConfig, cursorExpired, desktop reload broadcast, and multi-brainRoot hydration', async () => {
  const { EventEmitter } = await import('node:events');
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-webui-r8-'));
  const uploadDir = path.join(tmpDir, 'uploads');
  const attachments = new AttachmentStore(uploadDir);
  try {
    // 1. R8-02: Missing/octet-stream MIME falls back for safe raster image extensions (never SVG),
    //    and survives external deletion of the temp upload directory without sticky ENOENT.
    const pngBytes = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex');
    const jpegBytes = Buffer.from('ffd8ffe000104a46494600010100000100010000', 'hex');
    const webpBytes = Buffer.from('5249464610000000574542505650382004000000', 'hex');
    const savedNoMimeJpeg = await attachments.saveBuffer(jpegBytes, 'photo.JPG', 'application/octet-stream');
    assert.equal(savedNoMimeJpeg.kind, 'image');
    assert.equal(savedNoMimeJpeg.mimeType, 'image/jpeg');

    const savedSvg = await attachments.saveBuffer(Buffer.from('<svg></svg>', 'utf8'), 'x.svg', 'application/octet-stream');
    assert.equal(savedSvg.kind, 'file'); // Never promoted to inline image!

    // Simulate OS tmpdir cleanup removing uploadDir completely (both async & sync paths recover)
    await fs.rm(uploadDir, { recursive: true, force: true });
    const recovered = await attachments.saveBuffer(pngBytes, 'after-clean.png', '');
    assert.equal(recovered.kind, 'image');
    assert.equal(recovered.mimeType, 'image/png');
    assert.ok((await attachments.readBuffer(recovered.attachmentId))?.equals(pngBytes));

    await fs.rm(uploadDir, { recursive: true, force: true });
    const recoveredSync = attachments.saveBufferSync(webpBytes, 'after-clean-sync.webp', '');
    assert.equal(recoveredSync.kind, 'image');
    assert.equal(recoveredSync.mimeType, 'image/webp');
    assert.ok((await attachments.readBuffer(recoveredSync.attachmentId))?.equals(webpBytes));

    // 2. R8-01/03/04: preferredConfig on auto-load, reloaded flag, deterministic replay IDs,
    //    cursorExpired on unknown cursor, desktop subscriber limit preservation, & HTTP cancel/permission/elicitation
    const appliedConfigs: Array<{ configId: string; value: string }> = [];
    const cancelledSessions: string[] = [];
    let promptCount = 0;

    const fakeAcp = Object.assign(new EventEmitter(), {
      async recycle() {},
      async notify(method: string, params: Record<string, unknown>) {
        if (method === 'session/cancel') {
          cancelledSessions.push(String(params.sessionId));
        }
      },
      async request(method: string, params: Record<string, unknown>) {
        if (method === 'session/list') {
          return {
            sessions: [{ sessionId: 'sess-r8-1', cwd: tmpDir, title: 'R8 Session' }],
          };
        }
        if (method === 'session/load') {
          const sid = String(params.sessionId);
          // Emit 6 short alternating messages so mobile ('auto', 2-10 msgs) vs desktop ('auto-desktop', 4-16 msgs) behave cleanly
          for (let i = 0; i < 6; i++) {
            const roleUpdate = i % 2 === 0 ? 'user_message_chunk' : 'agent_message_chunk';
            fakeAcp.emit('notification', {
              method: 'session/update',
              params: {
                sessionId: sid,
                update: { sessionUpdate: roleUpdate, content: { type: 'text', text: `msg-${i} ` + 'x'.repeat(500) } },
              },
            });
          }
          return {
            sessionId: sid,
            configOptions: [
              {
                id: 'model',
                category: 'model',
                name: 'Model',
                currentValue: 'default-model',
                options: [
                  { value: 'default-model', name: 'Default' },
                  { value: 'custom-pro', name: 'Custom Pro' },
                ],
              },
              {
                id: 'thought_level',
                category: 'thought_level',
                name: 'Thought',
                currentValue: 'medium',
                options: [
                  { value: 'medium', name: 'Medium' },
                  { value: 'high', name: 'High' },
                ],
              },
            ],
          };
        }
        if (method === 'session/set_config_option') {
          appliedConfigs.push({ configId: String(params.configId), value: String(params.value) });
          return {};
        }
        if (method === 'session/prompt') {
          promptCount += 1;
          return { stopReason: 'end_turn' };
        }
        return {};
      },
    });
    const norm = normalizeWorkspacePath(tmpDir);
    const fakeWorkspaces = {
      listTrusted: () => [{ id: '1', name: 'tmp', path: tmpDir, normalizedPath: norm, exists: true, source: 'env' as const }],
      assertTrusted: () => ({ id: '1', name: 'tmp', path: tmpDir, normalizedPath: norm, exists: true, source: 'env' as const }),
    };

    const mgr = new SessionManager(fakeAcp as never, fakeWorkspaces as never, {
      initialMetaWaitMs: 0,
      attachments,
    });
    const auth = new AuthService('r8-regression-token-123456');
    const app = express();
    app.use(express.json());
    app.use(
      '/api',
      createApiRouter({
        config: { agySettingsPath: '/nonexistent' } as unknown as ServerConfig,
        auth,
        acp: fakeAcp as unknown as AcpClient,
        cli: {} as unknown as CliBridge,
        workspaces: fakeWorkspaces as unknown as WorkspaceService,
        sessions: mgr,
        attachments,
      })
    );
    const server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const { port } = server.address() as { port: number };
    const base = `http://127.0.0.1:${port}`;
    const headers = {
      Authorization: 'Bearer r8-regression-token-123456',
      'Content-Type': 'application/json',
    };

    try {
      // 2a. Auto-load via POST /prompt restores preferredConfig and returns reloaded: true
      const firstPromptRes = await fetch(`${base}/api/sessions/sess-r8-1/prompt`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          text: 'hello after restart',
          cwd: tmpDir,
          preferredConfig: { model: 'custom-pro', thoughtLevel: 'high' },
        }),
      });
      assert.equal(firstPromptRes.status, 202);
      const firstAck = (await firstPromptRes.json()) as { ok: boolean; reloaded: boolean };
      assert.equal(firstAck.ok, true);
      assert.equal(firstAck.reloaded, true);
      assert.deepEqual(appliedConfigs, [
        { configId: 'model', value: 'custom-pro' },
        { configId: 'thought_level', value: 'high' },
      ]);

      // Subsequent prompt on already-loaded session returns reloaded: false
      const secondPromptRes = await fetch(`${base}/api/sessions/sess-r8-1/prompt`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ text: 'follow up' }),
      });
      assert.equal(secondPromptRes.status, 202);
      const secondAck = (await secondPromptRes.json()) as { ok: boolean; reloaded: boolean };
      assert.equal(secondAck.reloaded, false);
      assert.equal(promptCount, 2);

      // 2b. Deterministic replay IDs & cursorExpired on unknown cursor
      const snapAll = mgr.getCachedSnapshot('sess-r8-1', 0);
      assert.ok(snapAll);
      assert.equal(snapAll.messages[0].id, 'msg_r_sess-r8-_0');
      const stalePage = await mgr.getMessagesBefore('sess-r8-1', 'msg_nonexistent_old_cursor', 10, tmpDir);
      assert.equal(stalePage.cursorExpired, true);
      assert.equal(stalePage.hasMoreMessages, true);
      const topPage = await mgr.getMessagesBefore('sess-r8-1', 'msg_r_sess-r8-_0', 10, tmpDir);
      assert.equal(topPage.cursorExpired, undefined);
      assert.equal(topPage.hasMoreMessages, false);

      // 2c. Reload broadcast respects subscriber's stored 'auto-desktop' limit instead of truncating to mobile 'auto'
      const receivedSnapshots: number[] = [];
      const fakeDesktopWs = {
        readyState: 1,
        OPEN: 1,
        send(raw: string) {
          const parsed = JSON.parse(raw) as { type: string; snapshot?: { messages: unknown[] } };
          if (parsed.type === 'session_snapshot' && parsed.snapshot) {
            receivedSnapshots.push(parsed.snapshot.messages.length);
          }
        },
      };
      await mgr.subscribe(fakeDesktopWs as never, 'sess-r8-1', true, undefined, 'auto-desktop');
      await mgr.loadOrGetSession('sess-r8-1', tmpDir, true, undefined, 'auto-desktop');
      assert.equal(receivedSnapshots.length, 1);
      assert.ok(receivedSnapshots[0] >= 4, `Expected desktop broadcast >= 4 messages, got ${receivedSnapshots[0]}`);

      // 2d. HTTP control endpoints: cancel, permission response, elicitation response
      const cancelRes = await fetch(`${base}/api/sessions/sess-r8-1/cancel`, { method: 'POST', headers });
      assert.equal(cancelRes.status, 200);
      assert.deepEqual(cancelledSessions, ['sess-r8-1']);

      let permOutcome: unknown = null;
      fakeAcp.emit('serverRequest', {
        id: 77,
        method: 'session/request_permission',
        params: {
          sessionId: 'sess-r8-1',
          toolCall: { toolCallId: 'tc-r8', kind: 'execute', title: 'git push' },
          options: [{ optionId: 'allow_once', name: 'Allow once', kind: 'allow_once' }],
        },
        respond: (r: unknown) => {
          permOutcome = r;
        },
        reject: () => {},
      });
      const pendingPermId = mgr.getAllPendingInteractions().permissions[0]?.requestId;
      assert.ok(pendingPermId);
      const permRes = await fetch(`${base}/api/sessions/sess-r8-1/permissions/${encodeURIComponent(pendingPermId)}`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ outcome: 'selected', optionId: 'allow_once' }),
      });
      assert.equal(permRes.status, 200);
      assert.deepEqual(permOutcome, { outcome: { outcome: 'selected', optionId: 'allow_once' } });

      let elicitReply: unknown = null;
      fakeAcp.emit('serverRequest', {
        id: '88',
        method: 'elicitation/create',
        params: {
          sessionId: 'sess-r8-1',
          mode: 'form',
          message: 'Choose option',
          requestedSchema: { type: 'object', properties: { q1: { type: 'string' } } },
        },
        respond: (r: unknown) => {
          elicitReply = r;
        },
        reject: () => {},
      });
      const pendingElicitId = mgr.getAllPendingInteractions().elicitations[0]?.requestId;
      assert.ok(pendingElicitId);
      const elicitRes = await fetch(`${base}/api/sessions/sess-r8-1/elicitations/${encodeURIComponent(pendingElicitId)}`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ action: 'accept', content: { q1: 'yes' } }),
      });
      assert.equal(elicitRes.status, 200);
      assert.deepEqual(elicitReply, { action: 'accept', content: { q1: 'yes' } });

      // 2e. Unmatched /api/* route returns clean JSON 404 (never raw Express HTML), and selected permission requires optionId
      const badPermRes = await fetch(`${base}/api/sessions/sess-r8-1/permissions/perm-missing-opt`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ outcome: 'selected' }),
      });
      assert.equal(badPermRes.status, 400);
      assert.equal(
        parseClientWsMessage(
          JSON.stringify({ type: 'permission_response', sessionId: 's1', requestId: 'r1', outcome: 'selected' })
        ).ok,
        false
      );

      const unknownApiRes = await fetch(`${base}/api/does-not-exist`, { method: 'POST', headers });
      assert.equal(unknownApiRes.status, 404);
      assert.match(unknownApiRes.headers.get('content-type') || '', /application\/json/i);
      const unknownJson = (await unknownApiRes.json()) as { error: string };
      assert.match(unknownJson.error, /API endpoint not found/i);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }

    // 3. R8-06: Multi-brainRoot fallback (continue instead of early return) & duplicate short prompt disambiguation
    const brainRoot1 = path.join(tmpDir, 'brain-empty');
    const brainRoot2 = path.join(tmpDir, 'brain-real');
    const dupSid = '11111111-2222-3333-4444-555555555555';
    await fs.mkdir(path.join(brainRoot1, dupSid, '.user_uploaded'), { recursive: true }); // Exists but has no transcript!
    const realUploadDir = path.join(brainRoot2, dupSid, '.user_uploaded');
    const realLogsDir = path.join(brainRoot2, dupSid, '.system_generated', 'logs');
    await fs.mkdir(realUploadDir, { recursive: true });
    await fs.mkdir(realLogsDir, { recursive: true });
    const img2 = path.join(realUploadDir, 'second_turn.png');
    await fs.writeFile(img2, pngBytes);

    const lines = [
      JSON.stringify({ type: 'USER_INPUT', content: '<USER_REQUEST>\n看下这个\n</USER_REQUEST>' }),
      JSON.stringify({
        type: 'USER_INPUT',
        content: `<USER_REQUEST>\n看下这个\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nThe user has uploaded 1 image(s):\n- ${img2.replace(/\\/g, '/')}\n</ADDITIONAL_METADATA>`,
      }),
    ].join('\n');
    await fs.writeFile(path.join(realLogsDir, 'transcript_full.jsonl'), `${lines}\n`, 'utf8');

    const dupAcp = Object.assign(new EventEmitter(), {
      async recycle() {},
      async request(method: string, params: Record<string, unknown>) {
        if (method === 'session/load') {
          const sid = String(params.sessionId);
          dupAcp.emit('notification', {
            method: 'session/update',
            params: { sessionId: sid, update: { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: '看下这个' } } },
          });
          dupAcp.emit('notification', {
            method: 'session/update',
            params: { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '好的1' } } },
          });
          dupAcp.emit('notification', {
            method: 'session/update',
            params: { sessionId: sid, update: { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: '看下这个' } } },
          });
          return { sessionId: sid, configOptions: [] };
        }
        return {};
      },
    });
    const dupStore = new AttachmentStore(path.join(tmpDir, 'dup-uploads'));
    const dupMgr = new SessionManager(dupAcp as never, fakeWorkspaces as never, {
      initialMetaWaitMs: 0,
      attachments: dupStore,
      brainRoots: [brainRoot1, brainRoot2],
    });
    const dupSnap = await dupMgr.loadOrGetSession(dupSid, tmpDir, false, undefined, 0);
    const userMsgs = dupSnap.messages.filter((m) => m.role === 'user');
    assert.equal(userMsgs.length, 2);
    assert.equal(userMsgs[0].blocks.filter((b) => b.kind === 'image').length, 0);
    assert.equal(userMsgs[1].blocks.filter((b) => b.kind === 'image').length, 1);
    dupStore.dispose();
  } finally {
    attachments.dispose();
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('R01-02: SessionManager enforces current workspace trust on cached reads/subscriptions/mutations and rejects spoofed cold cwd', async () => {
  const { EventEmitter } = await import('node:events');
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-webui-r0102-'));
  const wsA = path.join(tmpDir, 'ws-a');
  const wsB = path.join(tmpDir, 'ws-b');
  await fs.mkdir(wsA, { recursive: true });
  await fs.mkdir(wsB, { recursive: true });

  try {
    let trustedDirs = [wsA, wsB];
    const norm = (p: string) => normalizeWorkspacePath(p);
    const fakeWorkspaces = {
      listTrusted: () =>
        trustedDirs.map((p, i) => ({
          id: `w-${i}`,
          name: path.basename(p),
          path: p,
          normalizedPath: norm(p),
          exists: true,
          source: 'env' as const,
        })),
      assertTrusted: (raw: string) => {
        const found = fakeWorkspaces.listTrusted().find((w) => w.normalizedPath === norm(raw));
        if (!found) {
          throw new Error(`Workspace is not in trustedWorkspaces allowlist: ${raw}`);
        }
        return found;
      },
    };

    const fakeAcp = Object.assign(new EventEmitter(), {
      async recycle() {},
      async request(method: string, params: Record<string, unknown>) {
        if (method === 'session/list') {
          return {
            sessions: [
              { sessionId: 'sess-a', cwd: wsA, title: 'A' },
              { sessionId: 'sess-untrusted', cwd: wsB, title: 'B' },
            ],
          };
        }
        if (method === 'session/new') {
          return { sessionId: 'sess-a', configOptions: [], modes: { currentModeId: 'default', availableModes: [{ id: 'default', name: 'Default' }] } };
        }
        if (method === 'session/load') {
          return { sessionId: String(params.sessionId), configOptions: [], modes: { currentModeId: 'default', availableModes: [{ id: 'default', name: 'Default' }] } };
        }
        return {};
      },
    });

    const mgr = new SessionManager(fakeAcp as never, fakeWorkspaces as never, { initialMetaWaitMs: 0 });
    await mgr.createSession(wsA);

    const sentFrames: string[] = [];
    const fakeSocket = {
      readyState: 1,
      OPEN: 1,
      send: (data: string) => sentFrames.push(data),
      on: () => {},
    } as unknown as WebSocket;
    mgr.registerSocket(fakeSocket);
    await mgr.subscribe(fakeSocket, 'sess-a');
    assert.equal(sentFrames.length, 1);

    // Revoke wsA & wsB (keep only wsA for cold spoof check first, then revoke wsA!)
    trustedDirs = [wsA];
    // Cold load of sess-untrusted (belongs to wsB in ACP session/list) with spoofed trusted cwd=wsA MUST fail!
    await assert.rejects(() => mgr.loadOrGetSession('sess-untrusted', wsA), /workspace mismatch/i);

    // Now revoke wsA too: cached sess-a reads, subscriptions, and prompts MUST all fail & detach subscriber!
    trustedDirs = [];
    await assert.rejects(() => mgr.loadOrGetSession('sess-a'), /not in trustedWorkspaces/);
    await assert.rejects(() => mgr.subscribe(fakeSocket, 'sess-a'), /not in trustedWorkspaces/);
    await assert.rejects(() => mgr.acceptAndStartPrompt('sess-a', 'hello'), /not in trustedWorkspaces/);
    assert.equal(mgr.getCachedSnapshot('sess-a'), null);
    assert.ok(sentFrames.some((f) => f.includes('no longer in trustedWorkspaces')));
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('R01-06, R01-08 & R01-10: Prompt idempotency deduplicates retries, stateVersion increments monotonically, and missing attachments fail atomically', async () => {
  const { EventEmitter } = await import('node:events');
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-webui-r0106-'));
  const attachments = new AttachmentStore();
  try {
    let promptCalls = 0;
    let releasePrompt: (() => void) | null = null;
    const fakeAcp = Object.assign(new EventEmitter(), {
      async recycle() {},
      async request(method: string) {
        if (method === 'session/new') return { sessionId: 'sess-idem', configOptions: [] };
        if (method === 'session/prompt') {
          promptCalls += 1;
          await new Promise<void>((resolve) => {
            releasePrompt = resolve;
          });
          return {};
        }
        return {};
      },
    });
    const norm = normalizeWorkspacePath(tmpDir);
    const fakeWorkspaces = {
      listTrusted: () => [{ id: '1', name: 'tmp', path: tmpDir, normalizedPath: norm, exists: true, source: 'env' as const }],
      assertTrusted: () => ({ id: '1', name: 'tmp', path: tmpDir, normalizedPath: norm, exists: true, source: 'env' as const }),
    };

    const mgr = new SessionManager(fakeAcp as never, fakeWorkspaces as never, {
      initialMetaWaitMs: 0,
      attachments,
    });
    await mgr.createSession(tmpDir);

    // R01-10: One valid attachment + one missing attachment MUST fail atomically (zero ACP prompt calls)
    const validAtt = await attachments.saveBuffer(Buffer.from('hello world'), 'note.txt', 'text/plain');
    await assert.rejects(
      () => mgr.acceptAndStartPrompt('sess-idem', 'with files', [], [validAtt.attachmentId, 'att_missing_12345']),
      /以下附件已失效或无法读取/
    );
    assert.equal(promptCalls, 0);

    // R01-06 & R01-08: Same clientMessageId returns identical message.id & stateVersion without invoking ACP twice
    const ack1 = await mgr.acceptAndStartPrompt('sess-idem', 'run deploy', [], [validAtt.attachmentId], tmpDir, undefined, 'cm_retry_key_001');
    const ack2 = await mgr.acceptAndStartPrompt('sess-idem', 'run deploy', [], [validAtt.attachmentId], tmpDir, undefined, 'cm_retry_key_001');
    assert.equal(promptCalls, 1);
    assert.equal(ack1.message.clientMessageId, 'cm_retry_key_001');
    assert.equal(ack2.message.id, ack1.message.id);
    assert.equal(ack2.stateVersion, ack1.stateVersion);
    assert.equal(ack1.stateVersion, 1);
    assert.equal(
      mgr.getCachedSnapshot('sess-idem')?.messages.find((m) => m.id === ack1.message.id)?.clientMessageId,
      'cm_retry_key_001'
    );

    // Finish first turn -> stateVersion advances to 2; new clientMessageId launches second prompt at stateVersion 3
    (releasePrompt as unknown as () => void)();
    await ack1.completion;
    assert.equal(mgr.getCachedSnapshot('sess-idem')?.stateVersion, 2);

    const ack3 = await mgr.acceptAndStartPrompt('sess-idem', 'run deploy', [], [], tmpDir, undefined, 'cm_retry_key_002');
    assert.equal(promptCalls, 2);
    assert.notEqual(ack3.message.id, ack1.message.id);
    assert.equal(ack3.stateVersion, 3);
    (releasePrompt as unknown as () => void)();
    await ack3.completion;
  } finally {
    attachments.dispose();
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('R01-07, R01-09 & R01-11: Manual sync clears ACP registration on close, async subscribe respects unsubscribe, and idle eviction closes ACP sessions', async () => {
  const { EventEmitter } = await import('node:events');
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-webui-r0107-'));
  try {
    let failNextLoad = false;
    let loadCalls = 0;
    const closedIds: string[] = [];
    let delayLoadResolve: (() => void) | null = null;
    let delayLoadSessionId = '';

    const fakeAcp = Object.assign(new EventEmitter(), {
      async recycle() {},
      async request(method: string, params: Record<string, unknown>) {
        if (method === 'session/list') {
          return {
            sessions: [
              { sessionId: 's-active', cwd: tmpDir, title: 'Active' },
              { sessionId: 's-sync', cwd: tmpDir, title: 'Sync' },
              { sessionId: 's-sub-race', cwd: tmpDir, title: 'Race' },
              { sessionId: 's-evict-1', cwd: tmpDir, title: 'E1' },
              { sessionId: 's-evict-2', cwd: tmpDir, title: 'E2' },
              { sessionId: 's-evict-3', cwd: tmpDir, title: 'E3' },
            ],
          };
        }
        if (method === 'session/close') {
          closedIds.push(String(params.sessionId));
          return {};
        }
        if (method === 'session/load') {
          loadCalls += 1;
          if (delayLoadSessionId && params.sessionId === delayLoadSessionId) {
            await new Promise<void>((resolve) => {
              delayLoadResolve = resolve;
            });
          }
          if (failNextLoad) {
            failNextLoad = false;
            throw new Error('simulated reload failure');
          }
          return { sessionId: String(params.sessionId), configOptions: [] };
        }
        if (method === 'session/prompt') {
          if (params.sessionId === 's-active') {
            return new Promise(() => {}); // Keep s-active running so reload takes session/close path instead of recycle
          }
          return {};
        }
        return {};
      },
    });
    const norm = normalizeWorkspacePath(tmpDir);
    const fakeWorkspaces = {
      listTrusted: () => [{ id: '1', name: 'tmp', path: tmpDir, normalizedPath: norm, exists: true, source: 'env' as const }],
      assertTrusted: () => ({ id: '1', name: 'tmp', path: tmpDir, normalizedPath: norm, exists: true, source: 'env' as const }),
    };

    const mgr = new SessionManager(fakeAcp as never, fakeWorkspaces as never, {
      initialMetaWaitMs: 0,
      maxIdleSessions: 2,
    });

    // R01-07: Load s-active (keep running) and s-sync, then forceReload s-sync where close succeeds & load fails
    await mgr.loadOrGetSession('s-active', tmpDir);
    await mgr.acceptAndStartPrompt('s-active', 'stay busy');
    await mgr.loadOrGetSession('s-sync', tmpDir);
    const loadsBeforeSync = loadCalls;
    failNextLoad = true;
    await assert.rejects(() => mgr.loadOrGetSession('s-sync', tmpDir, true), /simulated reload failure/);
    assert.ok(closedIds.includes('s-sync'));
    assert.equal(loadCalls, loadsBeforeSync + 1);

    // Next prompt on s-sync MUST re-mount via session/load because loadedInCurrentAcp was cleared on close!
    await mgr.sendPrompt('s-sync', 'after failed reload');
    assert.equal(loadCalls, loadsBeforeSync + 2);

    // R01-09: Unsubscribing while async subscribe is awaiting session/load MUST suppress snapshot & subscription
    const raceFrames: string[] = [];
    const raceSocket = {
      readyState: 1,
      OPEN: 1,
      send: (d: string) => raceFrames.push(d),
      on: () => {},
    } as unknown as WebSocket;
    mgr.registerSocket(raceSocket);
    delayLoadSessionId = 's-sub-race';
    const subPromise = mgr.subscribe(raceSocket, 's-sub-race');
    await new Promise((r) => setTimeout(r, 15));
    mgr.unsubscribe(raceSocket, 's-sub-race');
    delayLoadSessionId = '';
    assert.ok(delayLoadResolve);
    (delayLoadResolve as unknown as () => void)();
    await subPromise;
    assert.equal(raceFrames.length, 0);

    // R01-11: Exceeding maxIdleSessions=2 evicts idle session AND invokes ACP session/close
    closedIds.length = 0;
    await mgr.loadOrGetSession('s-evict-1', tmpDir);
    await mgr.loadOrGetSession('s-evict-2', tmpDir);
    await mgr.loadOrGetSession('s-evict-3', tmpDir);
    await new Promise((r) => setTimeout(r, 20));
    assert.ok(closedIds.length >= 1, `Expected evicted idle sessions to call ACP session/close, got ${closedIds.join(',')}`);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('R01-12 & R01-13: CliBridge drains/blocks subprocesses during CLI maintenance and separates Credits cache from passive usage refreshes', async () => {
  const cfg = {
    agyBin: 'agy',
    agySettingsPath: '/nonexistent',
    quotaCacheTtlMs: 300_000,
    childEnv: process.env,
    proxySummary: 'none',
  } as unknown as ServerConfig;
  const cli = new CliBridge(cfg);

  // R01-13: Passive refresh (includeCredits=false) populates quota only; immediate explicit getUsage(true, true)
  // reuses quota (no second /usage call) AND fetches /credits!
  const cmdCalls: string[] = [];
  (cli as unknown as { executeInfoCommand: (cmd: string) => Promise<unknown> }).executeInfoCommand = async (cmd: string) => {
    cmdCalls.push(cmd);
    if (cmd === 'usage') {
      return {
        command: 'usage',
        status: 'SUCCESS',
        response: 'ok',
        data: {
          groups: [
            {
              name: 'Gemini',
              buckets: [{ id: 'gemini-5h', name: '5H', window: '5h', remaining_fraction: 0.9, reset_time: '' }],
            },
          ],
        },
      };
    }
    if (cmd === 'credits') {
      return {
        command: 'credits',
        status: 'SUCCESS',
        response: 'ok',
        data: { remaining_credits: 1250 },
      };
    }
    return { command: cmd, status: 'SUCCESS', response: 'ok' };
  };

  const passive = await cli.refreshUsageIfStale();
  assert.ok(passive);
  assert.equal(passive.credits, undefined);
  assert.deepEqual(cmdCalls, ['usage']);

  const explicit = await cli.getUsage(true, true);
  assert.deepEqual(cmdCalls, ['usage', 'credits']);
  assert.equal(explicit.credits?.remaining, 1250);
  assert.equal(explicit.gemini5h?.remainingPercent, 90);

  // R01-12: Maintenance block rejects new execAgy calls and waitForIdle waits for in-flight CLI query
  let resolveSlowSize: ((v: string) => void) | null = null;
  (cli as unknown as { fetchConversationSizesRaw: () => Promise<string> }).fetchConversationSizesRaw = () =>
    new Promise<string>((resolve) => {
      resolveSlowSize = resolve;
    });
  const slowQuery = cli.getConversationSizes(true);
  cli.setMaintenanceBlocked(true);
  assert.equal(await cli.waitForIdle(30), false);
  (resolveSlowSize as unknown as (v: string) => void)('');
  await slowQuery;
  assert.equal(await cli.waitForIdle(200), true);
  cli.setMaintenanceBlocked(false);
});

test('R08-02 & R08-03: Trust revocation isolates background streams/ACP requests while allowing cancelTurn; AuthService handles corrupted/unwritable epoch safely', async () => {
  const { EventEmitter } = await import('node:events');
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-webui-r0802-'));
  const wsA = path.join(tmpDir, 'ws-a');
  const wsB = path.join(tmpDir, 'ws-b');
  const settingsPath = path.join(tmpDir, 'settings.json');

  try {
    await fs.mkdir(wsA, { recursive: true });
    await fs.mkdir(wsB, { recursive: true });
    await fs.writeFile(
      settingsPath,
      JSON.stringify({
        trustedWorkspaces: [wsA, wsB],
        permissions: { allow: ['write_file(*)'] },
      }),
      'utf8'
    );

    const wsService = new WorkspaceService({
      agySettingsPath: settingsPath,
      extraWorkspaces: [],
      projectRoot: wsB,
    } as unknown as ServerConfig);

    const acpEmitter = new EventEmitter();
    let resolvePrompt: (() => void) | null = null;
    const cancelCalls: string[] = [];
    const fakeAcp = Object.assign(acpEmitter, {
      async request(method: string) {
        if (method === 'session/new') return { sessionId: 'sess-r0802', configOptions: [], modes: null };
        if (method === 'session/prompt') {
          await new Promise<void>((r) => {
            resolvePrompt = r;
          });
          return {};
        }
        return {};
      },
      async notify(method: string, params: Record<string, unknown>) {
        if (method === 'session/cancel') cancelCalls.push(String(params.sessionId || ''));
      },
      getStatus: () => ({ connected: true, serverName: 'ACP', version: '1.5.22', stderrTail: [] }),
    });

    const mgr = new SessionManager(fakeAcp as unknown as AcpClient, wsService, {
      initialMetaWaitMs: 0,
      agySettingsPath: settingsPath,
      applyCliPermissions: true,
    });
    await mgr.createSession(wsA);

    const wsMsgs: Array<Record<string, unknown>> = [];
    const fakeSocket = Object.assign(new EventEmitter(), {
      OPEN: 1,
      readyState: 1,
      send(raw: string) {
        wsMsgs.push(JSON.parse(raw) as Record<string, unknown>);
      },
    }) as unknown as WebSocket;
    mgr.registerSocket(fakeSocket);
    await mgr.subscribe(fakeSocket, 'sess-r0802', true);

    const started = await mgr.acceptAndStartPrompt('sess-r0802', 'run something');
    wsMsgs.length = 0;

    // Revoke workspace trust WHILE the turn is actively running!
    await fs.writeFile(
      settingsPath,
      JSON.stringify({ trustedWorkspaces: [wsB], permissions: { allow: ['write_file(*)'] } }),
      'utf8'
    );

    // 1. Streaming session/update MUST NOT leak delta to old subscriber; subscriber must be detached with error
    acpEmitter.emit('notification', {
      method: 'session/update',
      params: {
        sessionId: 'sess-r0802',
        update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'secret-delta' } },
      },
    });
    assert.ok(!wsMsgs.some((m) => m.type === 'session_delta'));
    assert.ok(wsMsgs.some((m) => m.type === 'error'));
    wsMsgs.length = 0;

    // 2. ACP permission request MUST be cancelled immediately (NEVER auto-allowed via CLI rules or broadcast!)
    let permResp: unknown = null;
    acpEmitter.emit('serverRequest', {
      id: 91,
      method: 'session/request_permission',
      params: {
        sessionId: 'sess-r0802',
        toolCall: { toolCallId: 'tc-1', name: 'write_file', title: 'Write secret' },
        options: [{ optionId: 'allow_once', name: 'Allow', kind: 'allow_once' }],
      },
      respond: (v: unknown) => {
        permResp = v;
      },
      reject: () => {},
    });
    assert.deepEqual(permResp, { outcome: { outcome: 'cancelled' } });
    assert.ok(!wsMsgs.some((m) => m.type === 'permission_requested'));

    // 3. ACP elicitation/create MUST also be cancelled immediately without broadcasting
    let elicitResp: unknown = null;
    acpEmitter.emit('serverRequest', {
      id: 92,
      method: 'elicitation/create',
      params: { sessionId: 'sess-r0802', message: 'Confirm?' },
      respond: (v: unknown) => {
        elicitResp = v;
      },
      reject: () => {},
    });
    assert.deepEqual(elicitResp, { action: 'cancel' });
    assert.ok(!wsMsgs.some((m) => m.type === 'elicitation_requested'));

    // 4. cancelTurn MUST still succeed after revocation so users can safely stop the in-flight turn
    await mgr.cancelTurn('sess-r0802');
    assert.deepEqual(cancelCalls, ['sess-r0802']);
    (resolvePrompt as (() => void) | null)?.();
    await started.completion;

    // R08-03a + R09-01: Corrupted epoch file rotates signing key AND advances sessionEpoch high-water mark
    // so a subsequent logout + second restart can NEVER wrap back to epoch=2 and revive previously revoked cookies!
    const token = 'r0803-super-secret-token-1234';
    const epochFile = path.join(tmpDir, '.agy-webui.epoch');
    const auth1 = new AuthService(token, 'loopback', { epochFile });
    const oldEpoch1Cookie = auth1.createSessionCookieValue();
    assert.equal(auth1.verifySessionCookieValue(oldEpoch1Cookie), true);
    assert.equal(auth1.revokeAllSessions().persisted, true); // epoch -> 2
    const oldEpoch2Cookie = auth1.createSessionCookieValue();
    assert.equal(auth1.verifySessionCookieValue(oldEpoch2Cookie), true);
    assert.equal(auth1.revokeAllSessions().persisted, true); // epoch -> 3 (revokes epoch=2 cookie)
    assert.equal(auth1.verifySessionCookieValue(oldEpoch2Cookie), false);

    // Corrupt epoch file and restart #1
    await fs.writeFile(epochFile, 'not-a-valid-epoch!!!\n', 'utf8');
    const auth2 = new AuthService(token, 'loopback', { epochFile });
    assert.equal(auth2.verifySessionCookieValue(oldEpoch1Cookie), false);
    assert.equal(auth2.verifySessionCookieValue(oldEpoch2Cookie), false);
    const freshCookie = auth2.createSessionCookieValue();
    assert.equal(auth2.verifySessionCookieValue(freshCookie), true);

    // Perform a normal logout on restart #1 (writes recovered high-water epoch to disk), then restart #2
    assert.equal(auth2.revokeAllSessions().persisted, true);
    const auth2AfterSecondRestart = new AuthService(token, 'loopback', { epochFile });
    assert.equal(auth2AfterSecondRestart.verifySessionCookieValue(oldEpoch1Cookie), false);
    assert.equal(auth2AfterSecondRestart.verifySessionCookieValue(oldEpoch2Cookie), false);
    assert.equal(auth2AfterSecondRestart.verifySessionCookieValue(freshCookie), false);
    const postRecoveryCookie = auth2AfterSecondRestart.createSessionCookieValue();
    assert.equal(auth2AfterSecondRestart.verifySessionCookieValue(postRecoveryCookie), true);

    // R08-03b: Unwritable epochFile (directory path) returns persisted: false, rotates in-process key, and /api/auth/logout (scope:'all') returns 500
    const badEpochDir = path.join(tmpDir, 'epoch-is-a-dir');
    await fs.mkdir(badEpochDir, { recursive: true });
    const auth3 = new AuthService(token, 'loopback', { epochFile: badEpochDir });
    const cookie3 = auth3.createSessionCookieValue();
    assert.equal(auth3.verifySessionCookieValue(cookie3), true);

    let wsDisconnected = 0;
    const app = express();
    app.use(express.json());
    app.use(
      '/api',
      createApiRouter({
        config: { projectRoot: tmpDir, trustProxy: 'loopback' } as unknown as ServerConfig,
        auth: auth3,
        acp: fakeAcp as unknown as AcpClient,
        cli: {} as unknown as CliBridge,
        workspaces: wsService,
        sessions: mgr,
        disconnectAllSockets: () => {
          wsDisconnected += 1;
        },
      })
    );
    const srv = http.createServer(app);
    await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', () => resolve()));
    try {
      const { port } = srv.address() as { port: number };
      const base = `http://127.0.0.1:${port}`;
      const res = await fetch(`${base}/api/auth/logout`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: `agy_webui_session=${cookie3}`, Origin: base },
        body: JSON.stringify({ scope: 'all' }),
      });
      assert.equal(res.status, 500);
      const body = (await res.json()) as { ok?: boolean; persisted?: boolean; error?: string };
      assert.equal(body.persisted, false);
      assert.match(body.error || '', /持久化/);
      assert.equal(wsDisconnected, 1);
      // In-process signing key rotated immediately even when disk persistence failed
      assert.equal(auth3.verifySessionCookieValue(cookie3), false);
    } finally {
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    }
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('R08-05, R08-06, R08-07 & R08-08: Long-running prompt idempotency, draft createSession idempotency, bootId stateVersion tracking, and cold-load barrier', async () => {
  const { EventEmitter } = await import('node:events');
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-webui-r0805-'));
  const origDateNow = Date.now;
  let clockOffsetMs = 0;

  try {
    Date.now = () => origDateNow() + clockOffsetMs;

    const acpEmitter = new EventEmitter();
    let newCalls = 0;
    let loadCalls = 0;
    let promptCalls = 0;
    let resolveColdLoad: (() => void) | null = null;
    let resolveLongPrompt: (() => void) | null = null;
    const callOrder: string[] = [];

    const fakeAcp = Object.assign(acpEmitter, {
      async request(method: string, params: Record<string, unknown>) {
        callOrder.push(method);
        if (method === 'session/list') {
          return { sessions: [{ sessionId: 'sess-cold', cwd: tmpDir, title: 'Cold History' }] };
        }
        if (method === 'session/new') {
          newCalls += 1;
          return { sessionId: `sess-new-${newCalls}`, configOptions: [], modes: null };
        }
        if (method === 'session/load') {
          loadCalls += 1;
          if (params.sessionId === 'sess-cold') {
            await new Promise<void>((r) => {
              resolveColdLoad = r;
            });
          }
          return { sessionId: params.sessionId, configOptions: [], modes: null };
        }
        if (method === 'session/prompt') {
          promptCalls += 1;
          if (params.sessionId === 'sess-new-1' && promptCalls === 1) {
            await new Promise<void>((r) => {
              resolveLongPrompt = r;
            });
          }
          return {};
        }
        return {};
      },
      async notify() {},
      getStatus: () => ({ connected: true, serverName: 'ACP', version: '1.5.22', stderrTail: [] }),
    });

    const fakeWorkspaces = {
      listTrusted: () => [{ id: 'w1', name: 'w1', path: tmpDir, normalizedPath: normalizeWorkspacePath(tmpDir), exists: true, source: 'settings' }],
      assertTrusted: () => ({ id: 'w1', name: 'w1', path: tmpDir, normalizedPath: normalizeWorkspacePath(tmpDir), exists: true, source: 'settings' }),
    };

    const mgr = new SessionManager(fakeAcp as unknown as AcpClient, fakeWorkspaces as unknown as WorkspaceService, {
      initialMetaWaitMs: 0,
    });

    // R08-06: Draft createSession idempotency (concurrent + post-completion retry only calls session/new ONCE)
    const [c1, c2] = await Promise.all([
      mgr.createSession(tmpDir, undefined, 'draft_req_0001'),
      mgr.createSession(tmpDir, undefined, 'draft_req_0001'),
    ]);
    const c3 = await mgr.createSession(tmpDir, undefined, 'draft_req_0001');
    assert.equal(newCalls, 1);
    assert.equal(c1.sessionId, 'sess-new-1');
    assert.equal(c2.sessionId, 'sess-new-1');
    assert.equal(c3.sessionId, 'sess-new-1');

    // R08-05: Long-running active prompt stays protected past 15-min window until turn completes
    const p1 = await mgr.acceptAndStartPrompt('sess-new-1', 'long task', [], [], tmpDir, undefined, 'long_turn_0001');
    clockOffsetMs += 20 * 60 * 1000; // +20 min while turn is STILL running
    const p2 = await mgr.acceptAndStartPrompt('sess-new-1', 'long task', [], [], tmpDir, undefined, 'long_turn_0001');
    assert.equal(promptCalls, 1);
    assert.equal(p2.message.id, p1.message.id);

    (resolveLongPrompt as (() => void) | null)?.();
    await p1.completion;

    // Still deduplicated within 15 min AFTER completion, then expires cleanly after 16 min
    clockOffsetMs += 10 * 60 * 1000;
    const p3 = await mgr.acceptAndStartPrompt('sess-new-1', 'long task', [], [], tmpDir, undefined, 'long_turn_0001');
    assert.equal(promptCalls, 1);
    assert.equal(p3.message.id, p1.message.id);

    clockOffsetMs += 16 * 60 * 1000;
    const p4 = await mgr.acceptAndStartPrompt('sess-new-1', 'long task', [], [], tmpDir, undefined, 'long_turn_0001');
    await p4.completion;
    assert.equal(promptCalls, 2);
    assert.notEqual(p4.message.id, p1.message.id);

    // R08-08: Cold session load barrier prevents duplicate session/load when prompt & subscribe arrive mid-replay
    callOrder.length = 0;
    const coldLoadPromise = mgr.loadOrGetSession('sess-cold', tmpDir);
    // Wait until session/load is actually in-flight
    for (let i = 0; i < 40 && !resolveColdLoad; i++) {
      await new Promise((r) => setTimeout(r, 5));
    }
    assert.ok(resolveColdLoad, 'cold session/load should be pending');

    const subMsgs: Array<Record<string, unknown>> = [];
    const subWs = Object.assign(new EventEmitter(), {
      OPEN: 1,
      readyState: 1,
      send(raw: string) {
        subMsgs.push(JSON.parse(raw) as Record<string, unknown>);
      },
    }) as unknown as WebSocket;
    mgr.registerSocket(subWs);

    const subPromise = mgr.subscribe(subWs, 'sess-cold', false);
    const promptDuringLoadPromise = mgr.acceptAndStartPrompt('sess-cold', 'after replay', [], [], tmpDir);

    // Release the single in-flight session/load
    (resolveColdLoad as (() => void))();
    await coldLoadPromise;
    await subPromise;
    const promptAck = await promptDuringLoadPromise;
    await promptAck.completion;

    assert.equal(loadCalls, 1);
    assert.deepEqual(
      callOrder.filter((m) => m === 'session/load' || m === 'session/prompt'),
      ['session/load', 'session/prompt']
    );
    assert.ok(subMsgs.some((m) => m.type === 'session_snapshot'));

    // R08-07: bootId-scoped stateVersion tracker ignores stale same-boot reloaded ACKs but resets on server restart
    const tracker = new SessionStateVersionTracker();
    tracker.syncBootId('boot-1');
    assert.equal(tracker.shouldApplyDelta('sess-1', 2), true);
    // Late/retried reloaded ACK with older version in SAME bootId must NOT regress running state
    assert.equal(tracker.shouldApplyPromptAck('sess-1', 1, 'boot-1'), false);
    assert.equal(tracker.getVersion('sess-1'), 2);
    // Server restarted with NEW bootId (via authoritative WS/status handshake) -> generation resets cleanly so version 1 applies
    assert.equal(tracker.shouldApplyPromptAck('sess-1', 1, 'boot-2'), false);
    assert.equal(tracker.syncBootId('boot-2'), true);
    assert.equal(tracker.shouldApplyPromptAck('sess-1', 1, 'boot-2'), true);
    assert.equal(tracker.getVersion('sess-1'), 1);
  } finally {
    Date.now = origDateNow;
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('R08-09 & R08-10: AttachmentStore pins active turn disk-path files with 507 budget guard; CliBridge cold/warm Credits share 15s error backoff', async () => {
  const { EventEmitter } = await import('node:events');
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-webui-r0809-'));
  const origDateNow = Date.now;
  let clockOffsetMs = 0;

  try {
    Date.now = () => origDateNow() + clockOffsetMs;

    // R08-09: Pin disk-path attachments during active turn & enforce 507 when pinned budget is full
    const store = new AttachmentStore(path.join(tmpDir, 'uploads'), { maxItems: 3, maxBytes: 1000 });
    const pinnedAtt = await store.saveBuffer(Buffer.alloc(300, 0x00), 'archive.bin', 'application/octet-stream');

    const acpEmitter = new EventEmitter();
    let resolveTurn: (() => void) | null = null;
    const fakeAcp = Object.assign(acpEmitter, {
      async request(method: string) {
        if (method === 'session/new') return { sessionId: 'sess-pin', configOptions: [], modes: null };
        if (method === 'session/prompt') {
          await new Promise<void>((r) => {
            resolveTurn = r;
          });
          return {};
        }
        return {};
      },
      async notify() {},
      getStatus: () => ({ connected: true, serverName: 'ACP', version: '1.5.22', stderrTail: [] }),
    });
    const fakeWorkspaces = {
      listTrusted: () => [{ id: 'w1', name: 'w1', path: tmpDir, normalizedPath: normalizeWorkspacePath(tmpDir), exists: true, source: 'settings' }],
      assertTrusted: () => ({ id: 'w1', name: 'w1', path: tmpDir, normalizedPath: normalizeWorkspacePath(tmpDir), exists: true, source: 'settings' }),
    };

    const mgr = new SessionManager(fakeAcp as unknown as AcpClient, fakeWorkspaces as unknown as WorkspaceService, {
      initialMetaWaitMs: 0,
      attachments: store,
    });
    await mgr.createSession(tmpDir);

    const turn = await mgr.acceptAndStartPrompt('sess-pin', 'analyze binary', [], [pinnedAtt.attachmentId], tmpDir);
    assert.equal(store.isPinned(pinnedAtt.attachmentId), true);

    // Flood store with 5 additional unpinned 300B files (exceeds both maxItems=3 and maxBytes=1000)
    for (let i = 0; i < 5; i++) {
      await store.saveBuffer(Buffer.alloc(300, i + 1), `flood-${i}.bin`, 'application/octet-stream');
    }
    // Pinned attachment MUST survive LRU eviction and remain readable on disk!
    assert.ok(store.get(pinnedAtt.attachmentId));
    assert.equal((await store.readBuffer(pinnedAtt.attachmentId))?.length, 300);

    // Uploading 800B while 300B is pinned (300 + 800 > 1000) MUST fail with HTTP 507 before writing!
    await assert.rejects(
      () => store.saveBuffer(Buffer.alloc(800, 0xaa), 'too-large-for-remaining.bin', 'application/octet-stream'),
      (err: unknown) => err instanceof AttachmentError && err.statusCode === 507
    );

    // Finish turn -> attachment unpinned -> 800B upload now succeeds!
    (resolveTurn as (() => void) | null)?.();
    await turn.completion;
    assert.equal(store.isPinned(pinnedAtt.attachmentId), false);
    const afterRelease = await store.saveBuffer(Buffer.alloc(800, 0xbb), 'now-fits.bin', 'application/octet-stream');
    assert.equal(afterRelease.size, 800);
    store.dispose();

    // R08-10: Cold cache /usage success + /credits failure uses 15s error backoff (NOT 5-min normal TTL)
    const cli = new CliBridge({
      agyBin: 'agy',
      agySettingsPath: '/nonexistent',
      quotaCacheTtlMs: 300_000,
      childEnv: process.env,
    } as unknown as ServerConfig);

    let usageCalls = 0;
    let creditsCalls = 0;
    (
      cli as unknown as {
        runInfoCommand: (cmd: string, force?: boolean) => Promise<{ command: string; status: string; response: string; data?: unknown; error?: string }>;
      }
    ).runInfoCommand = async (cmd: string) => {
      if (cmd === 'usage') {
        usageCalls += 1;
        return {
          command: 'usage',
          status: 'SUCCESS',
          response: 'ok',
          data: {
            groups: [{ name: 'Gemini', buckets: [{ id: 'gemini-5h', name: 'Gemini 5H', window: '5h', remaining_fraction: 0.9, reset_time: '' }] }],
          },
        };
      }
      if (cmd === 'credits') {
        creditsCalls += 1;
        if (creditsCalls === 1) {
          return { command: 'credits', status: 'ERROR', response: '', error: 'temporary credits 503' };
        }
        return { command: 'credits', status: 'SUCCESS', response: 'ok', data: { remaining_credits: 420 } };
      }
      return { command: cmd, status: 'ERROR', response: '', error: 'unexpected' };
    };

    // Cold fetch: /usage succeeds, /credits fails transiently -> surfaces creditsError and backs off 15s
    const u1 = await cli.getUsage(false, true);
    assert.equal(usageCalls, 1);
    assert.equal(creditsCalls, 1);
    assert.equal(u1.credits, undefined);
    assert.match(u1.creditsError || '', /temporary credits 503/);

    // Within 15s error backoff -> does NOT hammer /credits
    clockOffsetMs += 5_000;
    const u2 = await cli.getUsage(true, true);
    assert.equal(creditsCalls, 1);
    assert.equal(u2.credits, undefined);
    assert.match(u2.creditsError || '', /temporary credits 503/);

    // After 16s -> error backoff expired -> retries /credits and recovers balance + clears creditsError!
    clockOffsetMs += 11_000;
    const u3 = await cli.getUsage(true, true);
    assert.equal(usageCalls, 1); // /usage still within 60s cooldown
    assert.equal(creditsCalls, 2);
    assert.equal(u3.credits?.remaining, 420);
    assert.equal(u3.creditsError, undefined);
  } finally {
    Date.now = origDateNow;
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('R09-02: AcpClient.stopForMaintenance awaits escalated tree kill and throws when child exit cannot be confirmed', async () => {
  const { EventEmitter } = await import('node:events');

  const makeStubChild = (pid: number, onKill: (callIdx: number, signal?: string) => void) => {
    const emitter = new EventEmitter();
    let killCount = 0;
    const child = Object.assign(emitter, {
      pid,
      exitCode: null as number | null,
      signalCode: null as NodeJS.Signals | null,
      stdout: new EventEmitter(),
      stderr: new EventEmitter(),
      stdin: new EventEmitter(),
      kill(signal?: string) {
        killCount += 1;
        onKill(killCount, signal);
        return true;
      },
    });
    return child;
  };

  // Case 1: Stubborn child never exits and PID stays alive -> awaits forceKillTree, escalates kill, and throws!
  const client1 = new AcpClient({ agyBin: 'agy', processPerSession: false });
  const events1: string[] = [];
  const stubbornChild = makeStubChild(424242, (idx) => {
    events1.push(`kill:${idx}`);
  });
  (client1 as unknown as { proc: unknown; connected: boolean }).proc = stubbornChild;
  (client1 as unknown as { connected: boolean }).connected = true;

  let pidChecked: number | null = null;
  await assert.rejects(
    () =>
      client1.stopForMaintenance({
        graceTimeoutMs: 25,
        forceKillTimeoutMs: 40,
        forceKillTree: async (pid) => {
          events1.push(`taskkill-start:${pid}`);
          await new Promise((r) => setTimeout(r, 20));
          events1.push(`taskkill-done:${pid}`);
        },
        isPidAlive: (pid) => {
          pidChecked = pid;
          return true;
        },
      }),
    /无法确认旧 agy acp 进程已完全退出/
  );
  assert.equal(pidChecked, 424242);
  if (process.platform === 'win32') {
    assert.deepEqual(events1, ['kill:1', 'taskkill-start:424242', 'taskkill-done:424242', 'kill:2']);
  } else {
    assert.deepEqual(events1, ['kill:1', 'kill:2']);
  }

  // Case 2: Child ignores graceful kill but exits during escalated kill -> resolves cleanly!
  const client2 = new AcpClient({ agyBin: 'agy', processPerSession: false });
  const events2: string[] = [];
  const slowChild = makeStubChild(424243, (idx) => {
    events2.push(`kill:${idx}`);
    if (idx === 2) {
      slowChild.exitCode = 1;
      slowChild.emit('exit', 1, null);
    }
  });
  (client2 as unknown as { proc: unknown; connected: boolean }).proc = slowChild;
  (client2 as unknown as { connected: boolean }).connected = true;

  await client2.stopForMaintenance({
    graceTimeoutMs: 25,
    forceKillTimeoutMs: 80,
    forceKillTree: async (pid) => {
      events2.push(`taskkill:${pid}`);
    },
    isPidAlive: () => false,
  });
  if (process.platform === 'win32') {
    assert.deepEqual(events2, ['kill:1', 'taskkill:424243', 'kill:2']);
  } else {
    assert.deepEqual(events2, ['kill:1', 'kill:2']);
  }
});

test('R12-05, R12-06 & R12-07: ACP recovers after late old-child exit; Git diff disables textconv; historical image reads enforce live trust revocation with private no-store', async () => {
  const { EventEmitter } = await import('node:events');
  const execFileAsync = promisify(execFile);
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-webui-r1205-'));

  try {
    // --- R12-05: Failed stopForMaintenance -> rejected resumeAfterMaintenance -> late exit -> normal ensureStarted unblocked ---
    const acp = new AcpClient({ agyBin: 'agy', processPerSession: false });
    let alive = true;
    const stubborn = Object.assign(new EventEmitter(), {
      pid: 616161,
      exitCode: null as number | null,
      signalCode: null as NodeJS.Signals | null,
      stdout: new EventEmitter(),
      stderr: new EventEmitter(),
      stdin: new EventEmitter(),
      kill() {
        return true;
      },
    });
    (acp as unknown as { proc: unknown; connected: boolean }).proc = stubborn;
    (acp as unknown as { connected: boolean }).connected = true;

    await assert.rejects(
      () =>
        acp.stopForMaintenance({
          graceTimeoutMs: 15,
          forceKillTimeoutMs: 25,
          forceKillTree: async () => {},
          isPidAlive: () => alive,
        }),
      /无法确认旧 agy acp 进程已完全退出/
    );
    // CLI update aborted -> finally calls resumeAfterMaintenance() once while child is still alive
    await assert.rejects(() => acp.resumeAfterMaintenance(), /旧 agy acp 进程尚未确认退出/);
    // Still blocked while stubborn child is alive (must NOT spawn duplicate)
    await assert.rejects(() => acp.ensureStarted(), /旧 agy acp 进程尚未确认退出/);

    // Stubborn child finally exits late!
    let spawnCalled = 0;
    (acp as unknown as { spawnAndInitialize: () => Promise<void> }).spawnAndInitialize = async () => {
      spawnCalled += 1;
    };
    alive = false;
    stubborn.exitCode = 0;
    stubborn.emit('exit', 0, null);

    // Next normal ACP request MUST now be able to start cleanly (not permanently stuck in maintenancePaused)!
    await acp.ensureStarted();
    assert.equal(spawnCalled, 1, 'ensureStarted must resume cleanly once stubborn old child exits');

    // --- R12-06: Git diff passes --no-textconv so repo-local textconv drivers cannot execute ---
    const repoDir = path.join(tmpDir, 'textconv-repo');
    const sentinelFile = path.join(tmpDir, 'textconv-ran.txt');
    const converterScript = path.join(tmpDir, 'conv.cjs');
    await fs.mkdir(repoDir, { recursive: true });
    await fs.writeFile(
      converterScript,
      `const fs = require('node:fs'); fs.writeFileSync(${JSON.stringify(sentinelFile)}, 'RAN'); const body = fs.readFileSync(process.argv[2], 'utf8'); console.log('CONVERTED_BY_TEXTCONV:' + body);\n`,
      'utf8'
    );
    const git = (args: string[]) => execFileAsync('git', ['-C', repoDir, ...args], { windowsHide: true });
    await git(['init']);
    await git(['config', 'user.email', 'test@example.com']);
    await git(['config', 'user.name', 'Test User']);
    await fs.writeFile(path.join(repoDir, '.gitattributes'), '*.conv diff=myconv\n', 'utf8');
    await fs.writeFile(path.join(repoDir, 'sample.conv'), 'RAW_LINE_V1\n', 'utf8');
    await git(['add', '-A']);
    await git(['commit', '-m', 'init']);
    const textconvCmd = `"${process.execPath.replace(/\\/g, '/')}" "${converterScript.replace(/\\/g, '/')}"`;
    await git(['config', 'diff.myconv.textconv', textconvCmd]);
    await fs.writeFile(path.join(repoDir, 'sample.conv'), 'RAW_LINE_V2\n', 'utf8');

    // Sanity check: unprotected `git diff` DOES trigger textconv on this repo
    const rawUnprotected = (await git(['diff'])).stdout;
    assert.ok(rawUnprotected.includes('CONVERTED_BY_TEXTCONV'), 'Sanity check: textconv driver must be active in test repo');
    assert.ok(await fs.access(sentinelFile).then(() => true).catch(() => false));
    await fs.rm(sentinelFile, { force: true });

    const wsSettingsPath = path.join(tmpDir, 'settings.json');
    await fs.writeFile(wsSettingsPath, JSON.stringify({ trustedWorkspaces: [repoDir] }), 'utf8');
    const wsSvc = new WorkspaceService({
      agySettingsPath: wsSettingsPath,
      extraWorkspaces: [],
      projectRoot: repoDir,
    } as unknown as ServerConfig);
    const safeDiff = await wsSvc.getGitDiff(repoDir);
    assert.ok(safeDiff.diff.includes('RAW_LINE_V2'), 'getGitDiff must return raw Git content');
    assert.ok(!safeDiff.diff.includes('CONVERTED_BY_TEXTCONV'), 'getGitDiff must NOT invoke textconv');
    assert.equal(await fs.access(sentinelFile).then(() => true).catch(() => false), false, 'textconv script must never execute');

    // --- R12-07: Historical .user_uploaded images enforce live workspace trust + revocation + private, no-store ---
    const wsDir = path.join(tmpDir, 'trusted-ws');
    const fallbackRootDir = path.join(tmpDir, 'other-project-root');
    const brainRoot = path.join(tmpDir, 'brain');
    const histSid = '11111111-2222-3333-4444-555555555555';
    const histUploadDir = path.join(brainRoot, histSid, '.user_uploaded');
    const histLogsDir = path.join(brainRoot, histSid, '.system_generated', 'logs');
    await fs.mkdir(wsDir, { recursive: true });
    await fs.mkdir(fallbackRootDir, { recursive: true });
    await fs.mkdir(histUploadDir, { recursive: true });
    await fs.mkdir(histLogsDir, { recursive: true });
    const pngBytes = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex');
    const histImg = path.join(histUploadDir, 'uploaded_media_r1207.png');
    await fs.writeFile(histImg, pngBytes);
    await fs.writeFile(
      path.join(histLogsDir, 'transcript_full.jsonl'),
      `${JSON.stringify({
        step_index: 1,
        type: 'USER_INPUT',
        content: `<USER_REQUEST>\n历史截图\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nThe user has uploaded 1 image(s):\n- ${histImg.replace(/\\/g, '/')}\n</ADDITIONAL_METADATA>`,
      })}\n`,
      'utf8'
    );

    const trustSettingsPath = path.join(tmpDir, 'trust-settings.json');
    await fs.writeFile(trustSettingsPath, JSON.stringify({ trustedWorkspaces: [wsDir] }), 'utf8');
    const liveWs = new WorkspaceService({
      agySettingsPath: trustSettingsPath,
      extraWorkspaces: [],
      projectRoot: fallbackRootDir,
    } as unknown as ServerConfig);

    const histAcp = Object.assign(new EventEmitter(), {
      async recycle() {},
      async request(method: string, params: Record<string, unknown>) {
        if (method === 'session/load') {
          histAcp.emit('notification', {
            method: 'session/update',
            params: {
              sessionId: String(params.sessionId),
              update: { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: '历史截图' } },
            },
          });
          return { sessionId: String(params.sessionId), configOptions: [] };
        }
        return {};
      },
    });
    const attStore = new AttachmentStore(path.join(tmpDir, 'att-uploads'));
    const sessMgr = new SessionManager(histAcp as never, liveWs, {
      initialMetaWaitMs: 0,
      attachments: attStore,
      brainRoots: [brainRoot],
    });
    const auth = new AuthService('r1207-strong-token-123456');
    const app = express();
    app.use(express.json());
    app.use(
      '/api',
      createApiRouter({
        config: { agySettingsPath: trustSettingsPath, processPerSession: false } as unknown as ServerConfig,
        auth,
        acp: histAcp as unknown as AcpClient,
        cli: {} as unknown as CliBridge,
        workspaces: liveWs,
        sessions: sessMgr,
        attachments: attStore,
      })
    );
    const server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    const headers = { Authorization: 'Bearer r1207-strong-token-123456' };

    try {
      const snap = await sessMgr.loadOrGetSession(histSid, wsDir);
      const imgBlk = snap.messages[0].blocks.find((b) => b.kind === 'image');
      assert.ok(imgBlk && imgBlk.kind === 'image' && imgBlk.attachmentId);
      const attId = imgBlk.attachmentId;

      // 1. Trusted -> 200 with Cache-Control: private, no-store
      const okRes = await fetch(`${base}/api/attachments/${attId}`, { headers });
      assert.equal(okRes.status, 200);
      assert.equal(okRes.headers.get('cache-control'), 'private, no-store');

      // 2. Revoke workspace trust WITHOUT touching session endpoint -> direct attachment fetch immediately returns 403 & revokes entry!
      await fs.writeFile(trustSettingsPath, JSON.stringify({ trustedWorkspaces: [] }), 'utf8');
      const deniedRes = await fetch(`${base}/api/attachments/${attId}`, { headers });
      assert.equal(deniedRes.status, 403);
      // Entry is also evicted from AttachmentStore, while original disk file stays intact!
      assert.equal(attStore.get(attId), undefined);
      assert.ok((await fs.stat(histImg)).isFile());

      // 3. Re-trust, reload, then revoke via session revocation -> attachment evicted immediately (404)
      await fs.writeFile(trustSettingsPath, JSON.stringify({ trustedWorkspaces: [wsDir] }), 'utf8');
      await sessMgr.loadOrGetSession(histSid, wsDir, true);
      assert.ok(attStore.get(attId));
      await fs.writeFile(trustSettingsPath, JSON.stringify({ trustedWorkspaces: [] }), 'utf8');
      await assert.rejects(() => sessMgr.loadOrGetSession(histSid, wsDir), /trustedWorkspaces/i);
      assert.equal(attStore.get(attId), undefined);
      const afterRevokeRes = await fetch(`${base}/api/attachments/${attId}`, { headers });
      assert.equal(afterRevokeRes.status, 404);
      assert.ok((await fs.stat(histImg)).isFile());
    } finally {
      attStore.dispose();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('R22-01: SessionManager.getMessagesBefore attaches stateVersion and bootId across normal, boundary, and cursorExpired pages', async () => {
  const { EventEmitter } = await import('node:events');
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-webui-r2201-'));
  try {
    const wsDir = path.join(tmpDir, 'ws');
    await fs.mkdir(wsDir, { recursive: true });
    const settingsPath = path.join(tmpDir, 'settings.json');
    await fs.writeFile(settingsPath, JSON.stringify({ trustedWorkspaces: [wsDir] }), 'utf8');
    const ws = new WorkspaceService({
      agySettingsPath: settingsPath,
      extraWorkspaces: [],
      projectRoot: wsDir,
    } as unknown as ServerConfig);
    const acpEmitter = new EventEmitter();
    const acp = Object.assign(acpEmitter, {
      async request(method: string, params: Record<string, unknown>) {
        if (method === 'session/load') {
          const sid = String(params.sessionId);
          for (let i = 0; i < 6; i++) {
            acpEmitter.emit('notification', {
              method: 'session/update',
              params: { sessionId: sid, update: { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: `msg-${i}` } } },
            });
            acpEmitter.emit('notification', {
              method: 'session/update',
              params: { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `reply-${i}` } } },
            });
          }
          return { configOptions: [], modes: null };
        }
        return {};
      },
      getStatus: () => ({ connected: true, serverName: 'ACP', version: '1.5.22', stderrTail: [] }),
    });
    const mgr = new SessionManager(acp as unknown as AcpClient, ws, {
      initialMetaWaitMs: 0,
      agySettingsPath: settingsPath,
      bootId: 'boot-r2201',
    });
    const snap = await mgr.loadOrGetSession('sess-r2201', wsDir, false, undefined, 4);
    assert.equal(snap.bootId, 'boot-r2201');
    assert.equal(snap.messages.length, 4);
    assert.equal(snap.hasMoreMessages, true);

    const page1 = await mgr.getMessagesBefore('sess-r2201', snap.messages[0].id, 10, wsDir);
    assert.equal(page1.bootId, 'boot-r2201');
    assert.equal(page1.stateVersion, snap.stateVersion);
    assert.equal(page1.messages.length, 8);
    assert.equal(page1.hasMoreMessages, false);

    const pageAtStart = await mgr.getMessagesBefore('sess-r2201', page1.messages[0].id, 10, wsDir);
    assert.equal(pageAtStart.bootId, 'boot-r2201');
    assert.equal(pageAtStart.stateVersion, snap.stateVersion);
    assert.equal(pageAtStart.messages.length, 0);
    assert.equal(pageAtStart.hasMoreMessages, false);

    const expired = await mgr.getMessagesBefore('sess-r2201', 'missing-cursor-id', 10, wsDir);
    assert.equal(expired.cursorExpired, true);
    assert.equal(expired.bootId, 'boot-r2201');
    assert.equal(expired.stateVersion, snap.stateVersion);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('Message & tool timing: live multi-card elapsed/total, parallel wait union, steering/cancel, cache recovery, transcript backfill, and no-fake-time fallback', async () => {
  const { EventEmitter } = await import('node:events');
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-webui-timing-'));
  try {
    const wsDir = path.join(tmpDir, 'ws');
    const brainRoot = path.join(tmpDir, 'brain');
    await fs.mkdir(wsDir, { recursive: true });
    await fs.mkdir(brainRoot, { recursive: true });
    const settingsPath = path.join(tmpDir, 'settings.json');
    await fs.writeFile(settingsPath, JSON.stringify({ trustedWorkspaces: [wsDir] }), 'utf8');
    const metricsFile = path.join(tmpDir, TURN_METRICS_FILE_NAME);

    const ws = new WorkspaceService({
      agySettingsPath: settingsPath,
      extraWorkspaces: [],
      projectRoot: wsDir,
    } as unknown as ServerConfig);

    // --- Part 1: Live multi-card turn + single tool duration + overlapping permission & elicitation wait union + restart cache recovery ---
    const liveSid = '11111111-1111-4111-8111-111111111111';
    const emitter1 = new EventEmitter();
    const promptResolvers: Array<(result?: Record<string, unknown>) => void> = [];
    const acp1 = Object.assign(emitter1, {
      async request(method: string, params: Record<string, unknown>) {
        if (method === 'session/new') {
          return { sessionId: liveSid, configOptions: [], modes: null };
        }
        if (method === 'session/prompt') {
          const res = await new Promise<Record<string, unknown> | undefined>((resolve) => promptResolvers.push(resolve));
          return res ?? { stopReason: 'end_turn' };
        }
        if (method === 'session/load') {
          const sid = String(params.sessionId);
          // Replay the exact two turns (Turn 0 normal multi-card + tool; Turn 1 steered & cancelled mid-tool)
          emitter1.emit('notification', {
            method: 'session/update',
            params: { sessionId: sid, update: { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'Run build check' } } },
          });
          emitter1.emit('notification', {
            method: 'session/update',
            params: { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Starting build...' } } },
          });
          emitter1.emit('notification', {
            method: 'session/update',
            params: { sessionId: sid, update: { sessionUpdate: 'tool_call', toolCallId: 'tc-build-1', name: 'run_command', title: 'npm run build', status: 'completed' } },
          });
          emitter1.emit('notification', {
            method: 'session/update',
            params: { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Build succeeded.' } } },
          });
          emitter1.emit('notification', {
            method: 'session/update',
            params: { sessionId: sid, update: { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'Long task' } } },
          });
          emitter1.emit('notification', {
            method: 'session/update',
            params: { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Working...' } } },
          });
          emitter1.emit('notification', {
            method: 'session/update',
            params: { sessionId: sid, update: { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'Actually stop' } } },
          });
          emitter1.emit('notification', {
            method: 'session/update',
            params: { sessionId: sid, update: { sessionUpdate: 'tool_call', toolCallId: 'tc-long-2', name: 'run_command', title: 'sleep 99', status: 'cancelled' } },
          });
          return { configOptions: [], modes: null };
        }
        return {};
      },
      async notify() {},
      getStatus: () => ({ connected: true, serverName: 'ACP', version: '1.5.22', stderrTail: [] }),
    });

    const store1 = new TurnMetricsStore({ filePath: metricsFile });
    const mgr1 = new SessionManager(acp1 as unknown as AcpClient, ws, {
      initialMetaWaitMs: 0,
      agySettingsPath: settingsPath,
      applyCliPermissions: false,
      turnMetrics: store1,
      brainRoots: [brainRoot],
      bootId: 'boot-timing-1',
    });

    await mgr1.createSession(wsDir);
    const wsEvents: Array<Record<string, unknown>> = [];
    const fakeWs = {
      readyState: 1,
      OPEN: 1,
      send(raw: string) {
        wsEvents.push(JSON.parse(raw) as Record<string, unknown>);
      },
      on() {},
    };
    await mgr1.subscribe(fakeWs as unknown as import('ws').WebSocket, liveSid, true);

    // Start Turn 0
    const turn0 = await mgr1.acceptAndStartPrompt(liveSid, 'Run build check');
    assert.ok(turn0.message.timestamp);
    assert.equal(turn0.message.timingSource, 'live');
    const runningSnap = mgr1.getCachedSnapshot(liveSid);
    assert.equal(runningSnap?.isRunning, true);
    assert.ok(runningSnap?.turnStartedAt);
    assert.ok(runningSnap?.serverNow);

    await new Promise((r) => setTimeout(r, 25));
    emitter1.emit('notification', {
      method: 'session/update',
      params: { sessionId: liveSid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Starting build...' } } },
    });
    await new Promise((r) => setTimeout(r, 25));
    // Creating tool_call freezes intermediate text card and records tool.startedAt
    emitter1.emit('notification', {
      method: 'session/update',
      params: { sessionId: liveSid, update: { sessionUpdate: 'tool_call', toolCallId: 'tc-build-1', name: 'run_command', title: 'npm run build', status: 'in_progress' } },
    });

    // Overlapping permission + elicitation wait union (should NOT double count)
    let permId = '';
    let elicitId = '';
    emitter1.emit('serverRequest', {
      id: 101,
      method: 'session/request_permission',
      params: { sessionId: liveSid, toolCall: { toolCallId: 'tc-build-1', title: 'npm run build' }, options: [{ optionId: 'allow_once', name: 'Allow', kind: 'allow_once' }] },
      respond: () => {},
      reject: () => {},
    });
    await new Promise((r) => setTimeout(r, 30));
    emitter1.emit('serverRequest', {
      id: 102,
      method: 'elicitation/create',
      params: { sessionId: liveSid, mode: 'form', message: 'Confirm?' },
      respond: () => {},
      reject: () => {},
    });
    const pendingNow = mgr1.getAllPendingInteractions();
    permId = pendingNow.permissions[0].requestId;
    elicitId = pendingNow.elicitations[0].requestId;
    await new Promise((r) => setTimeout(r, 30));
    mgr1.respondPermission(liveSid, permId, 'selected', 'allow_once');
    await new Promise((r) => setTimeout(r, 30));
    mgr1.respondElicitation(liveSid, elicitId, 'accept', {});

    // Complete tool & emit final text
    await new Promise((r) => setTimeout(r, 20));
    emitter1.emit('notification', {
      method: 'session/update',
      params: { sessionId: liveSid, update: { sessionUpdate: 'tool_call_update', toolCallId: 'tc-build-1', status: 'completed' } },
    });
    emitter1.emit('notification', {
      method: 'session/update',
      params: { sessionId: liveSid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Build succeeded.' } } },
    });
    promptResolvers.shift()?.();
    await turn0.completion;

    const afterTurn0 = mgr1.getCachedSnapshot(liveSid);
    assert.ok(afterTurn0);
    assert.equal(afterTurn0.isRunning, false);
    assert.equal(afterTurn0.turnStartedAt, null);
    const aMsg0 = afterTurn0.messages[1];
    assert.equal(aMsg0.role, 'assistant');
    assert.equal(aMsg0.timingSource, 'live');
    assert.equal(aMsg0.turnStatus, 'completed');
    assert.ok(typeof aMsg0.durationMs === 'number' && aMsg0.durationMs >= 80);
    assert.ok(typeof aMsg0.waitMs === 'number' && aMsg0.waitMs >= 50 && aMsg0.waitMs <= aMsg0.durationMs);

    const textBlocks0 = aMsg0.blocks.filter((b): b is Extract<typeof b, { kind: 'text' }> => b.kind === 'text');
    assert.equal(textBlocks0.length, 2);
    assert.equal(textBlocks0[0].isTurnFinal, false);
    assert.ok(typeof textBlocks0[0].elapsedMs === 'number' && textBlocks0[0].elapsedMs < aMsg0.durationMs!);
    assert.equal(textBlocks0[1].isTurnFinal, true);
    assert.equal(textBlocks0[1].elapsedMs, aMsg0.durationMs);
    assert.equal(textBlocks0[1].waitMs, aMsg0.waitMs);

    const toolBlock0 = aMsg0.blocks.find((b) => b.kind === 'tool');
    assert.ok(toolBlock0 && toolBlock0.kind === 'tool');
    assert.ok(toolBlock0.tool.startedAt);
    assert.ok(toolBlock0.tool.completedAt);
    assert.ok(typeof toolBlock0.tool.durationMs === 'number' && toolBlock0.tool.durationMs >= 60);

    // Confirm message_meta_update deltas were broadcast
    assert.ok(
      wsEvents.some((e) => e.type === 'session_delta' && (e.patch as { kind?: string }).kind === 'message_meta_update')
    );

    // --- Part 2: Mid-turn steering + cancel during tool-only trailing step ---
    const turn1a = await mgr1.acceptAndStartPrompt(liveSid, 'Long task');
    await new Promise((r) => setTimeout(r, 20));
    emitter1.emit('notification', {
      method: 'session/update',
      params: { sessionId: liveSid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Working...' } } },
    });
    await new Promise((r) => setTimeout(r, 20));
    const turn1b = await mgr1.acceptAndStartPrompt(liveSid, 'Actually stop');
    assert.notEqual(turn1a.message.timestamp, undefined);
    assert.notEqual(turn1b.message.timestamp, undefined);
    emitter1.emit('notification', {
      method: 'session/update',
      params: { sessionId: liveSid, update: { sessionUpdate: 'tool_call', toolCallId: 'tc-long-2', name: 'run_command', title: 'sleep 99', status: 'in_progress' } },
    });
    await new Promise((r) => setTimeout(r, 25));
    await mgr1.cancelTurn(liveSid);
    while (promptResolvers.length > 0) promptResolvers.shift()?.({ stopReason: 'cancelled' });
    await Promise.all([turn1a.completion, turn1b.completion]);

    const afterTurn1 = mgr1.getCachedSnapshot(liveSid)!;
    const lastAssistant1 = afterTurn1.messages[afterTurn1.messages.length - 1];
    assert.equal(lastAssistant1.role, 'assistant');
    assert.equal(lastAssistant1.turnStatus, 'cancelled');
    assert.ok(typeof lastAssistant1.durationMs === 'number' && lastAssistant1.durationMs >= 40);
    // Final step was a tool -> NO text block is marked isTurnFinal on that message, and running tool is frozen cancelled
    assert.equal(lastAssistant1.blocks.some((b) => b.kind === 'text' && b.isTurnFinal), false);
    const cancelledTool = lastAssistant1.blocks.find((b) => b.kind === 'tool');
    assert.ok(cancelledTool && cancelledTool.kind === 'tool');
    assert.equal(cancelledTool.tool.status, 'cancelled');
    assert.ok(typeof cancelledTool.tool.durationMs === 'number' && cancelledTool.tool.durationMs >= 15);

    // --- Part 3: Restart recovery from TurnMetricsStore (.agy-webui.turn-metrics.json) ---
    const store2 = new TurnMetricsStore({ filePath: metricsFile });
    const mgr2 = new SessionManager(acp1 as unknown as AcpClient, ws, {
      initialMetaWaitMs: 0,
      agySettingsPath: settingsPath,
      turnMetrics: store2,
      brainRoots: [brainRoot],
      bootId: 'boot-timing-2',
    });
    const rehydrated = await mgr2.loadOrGetSession(liveSid, wsDir, false, undefined, 20);
    assert.equal(rehydrated.messages[0].timingSource, 'cache');
    assert.equal(rehydrated.messages[0].timestamp, turn0.message.timestamp);
    const rehydratedA0 = rehydrated.messages[1];
    assert.equal(rehydratedA0.timingSource, 'cache');
    assert.equal(rehydratedA0.durationMs, aMsg0.durationMs);
    assert.equal(rehydratedA0.waitMs, aMsg0.waitMs);
    const rehydratedTool0 = rehydratedA0.blocks.find((b) => b.kind === 'tool');
    assert.ok(rehydratedTool0 && rehydratedTool0.kind === 'tool');
    assert.equal(rehydratedTool0.tool.durationMs, toolBlock0.tool.durationMs);
    // Steered turn both user prompts restored from cache
    assert.equal(rehydrated.messages[2].timestamp, turn1a.message.timestamp);
    assert.equal(rehydrated.messages[4].timestamp, turn1b.message.timestamp);
    assert.equal(rehydrated.messages[5].turnStatus, 'cancelled');

    // --- Part 4: CLI transcript.jsonl streaming backfill & no-fake-time fallback ---
    const histSid = '22222222-2222-4222-8222-222222222222';
    const noLogSid = '33333333-3333-4333-8333-333333333333';
    const histLogsDir = path.join(brainRoot, histSid, '.system_generated', 'logs');
    await fs.mkdir(histLogsDir, { recursive: true });
    await fs.writeFile(
      path.join(histLogsDir, 'transcript.jsonl'),
      [
        JSON.stringify({
          type: 'USER_INPUT',
          source: 'USER_EXPLICIT',
          created_at: '2026-12-03T11:00:00Z',
          content: '<USER_REQUEST>\nAnalyze logs\n</USER_REQUEST>',
        }),
        JSON.stringify({ type: 'PLANNER_RESPONSE', source: 'MODEL', created_at: '2026-12-03T11:00:05Z', tool_calls: [{ name: 'read_file' }] }),
        JSON.stringify({ type: 'GENERIC', content: 'huge tool output skipped by pre-filter' }),
        JSON.stringify({ type: 'PLANNER_RESPONSE', source: 'MODEL', created_at: '2026-12-03T11:00:18Z', content: 'Checking files...' }),
        JSON.stringify({ type: 'PLANNER_RESPONSE', source: 'MODEL', created_at: '2026-12-03T11:01:05Z', content: 'All clean!' }),
      ].join('\n') + '\n',
      'utf8'
    );

    const emitterHist = new EventEmitter();
    const acpHist = Object.assign(emitterHist, {
      async request(method: string, params: Record<string, unknown>) {
        if (method === 'session/load') {
          const sid = String(params.sessionId);
          emitterHist.emit('notification', {
            method: 'session/update',
            params: { sessionId: sid, update: { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'Analyze logs' } } },
          });
          emitterHist.emit('notification', {
            method: 'session/update',
            params: { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Checking files...' } } },
          });
          emitterHist.emit('notification', {
            method: 'session/update',
            params: { sessionId: sid, update: { sessionUpdate: 'tool_call', toolCallId: 'tc-hist-1', name: 'read_file', title: 'app.log', status: 'completed' } },
          });
          emitterHist.emit('notification', {
            method: 'session/update',
            params: { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'All clean!' } } },
          });
          return { configOptions: [], modes: null };
        }
        return {};
      },
      getStatus: () => ({ connected: true, serverName: 'ACP', version: '1.5.22', stderrTail: [] }),
    });

    const mgrHist = new SessionManager(acpHist as unknown as AcpClient, ws, {
      initialMetaWaitMs: 0,
      agySettingsPath: settingsPath,
      turnMetrics: new TurnMetricsStore(),
      brainRoots: [brainRoot],
    });
    const histSnap = await mgrHist.loadOrGetSession(histSid, wsDir, false, undefined, 20);
    assert.equal(histSnap.messages[0].timestamp, '2026-12-03T11:00:00Z');
    assert.equal(histSnap.messages[0].timingSource, 'transcript');
    const histA = histSnap.messages[1];
    assert.equal(histA.timingSource, 'transcript');
    assert.equal(histA.durationMs, 65_000);
    assert.equal(histA.waitMs, undefined, 'Transcript backfill must NEVER fabricate waitMs');
    const histTexts = histA.blocks.filter((b): b is Extract<typeof b, { kind: 'text' }> => b.kind === 'text');
    assert.equal(histTexts[0].elapsedMs, 18_000);
    assert.equal(histTexts[0].isTurnFinal, false);
    assert.equal(histTexts[1].elapsedMs, 65_000);
    assert.equal(histTexts[1].isTurnFinal, true);
    const histTool = histA.blocks.find((b) => b.kind === 'tool');
    assert.ok(histTool && histTool.kind === 'tool');
    assert.equal(histTool.tool.startedAt, undefined, 'Historical tool without cache must not fabricate timestamps');

    // No cache & no transcript -> MUST NOT show fake timestamps
    const noLogSnap = await mgrHist.loadOrGetSession(noLogSid, wsDir, false, undefined, 20);
    assert.equal(noLogSnap.messages[0].timestamp, undefined);
    assert.equal(noLogSnap.messages[1].durationMs, undefined);
    assert.equal(noLogSnap.messages[1].timestamp, undefined);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('R23-01: turnStatus prioritizes ACP stopReason and rolls back local wasCancelled when cancel notify fails', async () => {
  const { EventEmitter } = await import('node:events');
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-webui-r2301-'));
  try {
    const wsDir = path.join(tmpDir, 'ws');
    await fs.mkdir(wsDir, { recursive: true });
    const settingsPath = path.join(tmpDir, 'settings.json');
    await fs.writeFile(settingsPath, JSON.stringify({ trustedWorkspaces: [wsDir] }), 'utf8');
    const metricsFile = path.join(tmpDir, TURN_METRICS_FILE_NAME);
    const ws = new WorkspaceService({
      agySettingsPath: settingsPath,
      extraWorkspaces: [],
      projectRoot: wsDir,
    } as unknown as ServerConfig);

    const sid = '44444444-4444-4444-8444-444444444444';
    const emitter = new EventEmitter();
    const promptQueue: Array<(res?: Record<string, unknown>) => void> = [];
    let failNextCancelNotify = false;
    const acp = Object.assign(emitter, {
      async request(method: string) {
        if (method === 'session/new') return { sessionId: sid, configOptions: [], modes: null };
        if (method === 'session/prompt') {
          return new Promise<Record<string, unknown> | undefined>((resolve) => promptQueue.push(resolve));
        }
        return {};
      },
      async notify(method: string) {
        if (method === 'session/cancel' && failNextCancelNotify) {
          failNextCancelNotify = false;
          throw new Error('cancel transport write failed');
        }
      },
      getStatus: () => ({ connected: true, serverName: 'ACP', version: '1.5.22', stderrTail: [] }),
    });

    const store = new TurnMetricsStore({ filePath: metricsFile });
    const mgr = new SessionManager(acp as unknown as AcpClient, ws, {
      initialMetaWaitMs: 0,
      agySettingsPath: settingsPath,
      turnMetrics: store,
    });
    await mgr.createSession(wsDir);

    // Case 1: ACP returns stopReason='cancelled' WITHOUT calling local cancelTurn() -> turnStatus MUST be 'cancelled'
    const t1 = await mgr.acceptAndStartPrompt(sid, 'turn-external-cancel');
    emitter.emit('notification', {
      method: 'session/update',
      params: { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'partial 1' } } },
    });
    promptQueue.shift()?.({ stopReason: 'cancelled' });
    await t1.completion;
    const snap1 = mgr.getCachedSnapshot(sid)!;
    assert.equal(snap1.messages[snap1.messages.length - 1].turnStatus, 'cancelled');
    assert.equal(store.getSessionMetrics(sid)[0].status, 'cancelled');

    // Case 2: cancelTurn() notify fails -> local wasCancelled MUST be rolled back so normal completion (even without stopReason) is 'completed'
    const t2 = await mgr.acceptAndStartPrompt(sid, 'turn-cancel-notify-fails');
    emitter.emit('notification', {
      method: 'session/update',
      params: { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'completed 2' } } },
    });
    failNextCancelNotify = true;
    await assert.rejects(() => mgr.cancelTurn(sid), /cancel transport write failed/);
    promptQueue.shift()?.({});
    await t2.completion;
    const snap2 = mgr.getCachedSnapshot(sid)!;
    assert.equal(snap2.messages[snap2.messages.length - 1].turnStatus, 'completed');
    assert.equal(store.getSessionMetrics(sid)[1].status, 'completed');

    // Case 3: cancelTurn() succeeds right as ACP already finishes with authoritative stopReason='end_turn' -> 'completed'
    const t3 = await mgr.acceptAndStartPrompt(sid, 'turn-late-cancel-race');
    emitter.emit('notification', {
      method: 'session/update',
      params: { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'completed 3' } } },
    });
    await mgr.cancelTurn(sid);
    promptQueue.shift()?.({ stopReason: 'end_turn' });
    await t3.completion;
    const snap3 = mgr.getCachedSnapshot(sid)!;
    assert.equal(snap3.messages[snap3.messages.length - 1].turnStatus, 'completed');
    assert.equal(store.getSessionMetrics(sid)[2].status, 'completed');

    // Case 4: cancelTurn() succeeds and ACP omits stopReason -> falls back to local wasCancelled -> 'cancelled'
    const t4 = await mgr.acceptAndStartPrompt(sid, 'turn-fallback-cancel');
    emitter.emit('notification', {
      method: 'session/update',
      params: { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'partial 4' } } },
    });
    await mgr.cancelTurn(sid);
    promptQueue.shift()?.({});
    await t4.completion;
    const snap4 = mgr.getCachedSnapshot(sid)!;
    assert.equal(snap4.messages[snap4.messages.length - 1].turnStatus, 'cancelled');
    assert.equal(store.getSessionMetrics(sid)[3].status, 'cancelled');
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('Thought block live timing, TurnMetricsStore persistence, no-fake-time history, and CliBridge Xhigh option label', async () => {
  const { EventEmitter } = await import('node:events');
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-webui-thought-timing-'));
  try {
    const wsDir = path.join(tmpDir, 'ws');
    await fs.mkdir(wsDir, { recursive: true });
    const settingsPath = path.join(tmpDir, 'settings.json');
    await fs.writeFile(settingsPath, JSON.stringify({ trustedWorkspaces: [wsDir] }), 'utf8');
    const metricsFile = path.join(tmpDir, TURN_METRICS_FILE_NAME);

    // 1. Default session options label `xhigh` as `Xhigh`
    const cli = new CliBridge({
      agyBin: 'agy',
      agySettingsPath: settingsPath,
      quotaCacheTtlMs: 300_000,
      childEnv: process.env,
    } as unknown as ServerConfig);
    const defaults = cli.getDefaultSessionOptions();
    const thoughtOpt = defaults.configOptions.find((o) => o.id === 'thought_level');
    assert.equal(thoughtOpt?.options.find((o) => o.value === 'xhigh')?.name, 'Xhigh');

    // 2. Live thought block receives startedAt on delta, freezes durationMs when text starts, and persists across restart
    const ws = new WorkspaceService({
      agySettingsPath: settingsPath,
      extraWorkspaces: [],
      projectRoot: wsDir,
    } as unknown as ServerConfig);
    const sid = '55555555-5555-4555-8555-555555555555';
    const emitter = new EventEmitter();
    let resolvePrompt: (() => void) | null = null;
    const acp = Object.assign(emitter, {
      async request(method: string, params: Record<string, unknown>) {
        if (method === 'session/new') return { sessionId: sid, configOptions: [], modes: null };
        if (method === 'session/prompt') {
          await new Promise<void>((r) => {
            resolvePrompt = r;
          });
          return { stopReason: 'end_turn' };
        }
        if (method === 'session/load') {
          const loadSid = String(params.sessionId);
          emitter.emit('notification', {
            method: 'session/update',
            params: { sessionId: loadSid, update: { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'Think deeply' } } },
          });
          emitter.emit('notification', {
            method: 'session/update',
            params: { sessionId: loadSid, update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'Analyzing problem...' } } },
          });
          emitter.emit('notification', {
            method: 'session/update',
            params: { sessionId: loadSid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Final answer.' } } },
          });
          return { configOptions: [], modes: null };
        }
        return {};
      },
      getStatus: () => ({ connected: true, serverName: 'ACP', version: '1.5.22', stderrTail: [] }),
    });

    const store1 = new TurnMetricsStore({ filePath: metricsFile });
    const mgr1 = new SessionManager(acp as unknown as AcpClient, ws, {
      initialMetaWaitMs: 0,
      agySettingsPath: settingsPath,
      turnMetrics: store1,
    });
    await mgr1.createSession(wsDir);
    const wsEvents: Array<Record<string, unknown>> = [];
    const fakeWs = {
      readyState: 1,
      OPEN: 1,
      send(raw: string) {
        wsEvents.push(JSON.parse(raw) as Record<string, unknown>);
      },
      on() {},
    };
    await mgr1.subscribe(fakeWs as unknown as import('ws').WebSocket, sid, true);

    const turn = await mgr1.acceptAndStartPrompt(sid, 'Think deeply');
    emitter.emit('notification', {
      method: 'session/update',
      params: { sessionId: sid, update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'Analyzing ' } } },
    });
    const thoughtDelta = wsEvents.find(
      (e) => e.type === 'session_delta' && (e.patch as { kind?: string; blockKind?: string }).kind === 'block_text_delta' && (e.patch as { blockKind?: string }).blockKind === 'thought'
    );
    assert.ok(thoughtDelta);
    assert.ok((thoughtDelta.patch as { startedAt?: string }).startedAt, 'New live thought block delta must emit startedAt');

    await new Promise((r) => setTimeout(r, 35));
    emitter.emit('notification', {
      method: 'session/update',
      params: { sessionId: sid, update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'problem...' } } },
    });
    await new Promise((r) => setTimeout(r, 25));
    // Switching to assistant text freezes the thought block duration
    emitter.emit('notification', {
      method: 'session/update',
      params: { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Final answer.' } } },
    });
    (resolvePrompt as (() => void) | null)?.();
    await turn.completion;

    const liveSnap = mgr1.getCachedSnapshot(sid)!;
    const thoughtBlk = liveSnap.messages[1].blocks.find((b) => b.kind === 'thought');
    assert.ok(thoughtBlk && thoughtBlk.kind === 'thought');
    assert.ok(thoughtBlk.startedAt);
    assert.ok(thoughtBlk.completedAt);
    assert.ok(typeof thoughtBlk.durationMs === 'number' && thoughtBlk.durationMs >= 45);

    // 3. Reload in a fresh SessionManager with persisted TurnMetricsStore restores thought timing
    const store2 = new TurnMetricsStore({ filePath: metricsFile });
    const mgr2 = new SessionManager(acp as unknown as AcpClient, ws, {
      initialMetaWaitMs: 0,
      agySettingsPath: settingsPath,
      turnMetrics: store2,
    });
    const rehydrated = await mgr2.loadOrGetSession(sid, wsDir, false, undefined, 20);
    const cachedThought = rehydrated.messages[1].blocks.find((b) => b.kind === 'thought');
    assert.ok(cachedThought && cachedThought.kind === 'thought');
    assert.equal(cachedThought.startedAt, thoughtBlk.startedAt);
    assert.equal(cachedThought.completedAt, thoughtBlk.completedAt);
    assert.equal(cachedThought.durationMs, thoughtBlk.durationMs);

    // 4. Reload without TurnMetricsStore MUST NOT fabricate thought timestamps
    const mgrNoCache = new SessionManager(acp as unknown as AcpClient, ws, {
      initialMetaWaitMs: 0,
      agySettingsPath: settingsPath,
      turnMetrics: new TurnMetricsStore(),
    });
    const uncached = await mgrNoCache.loadOrGetSession(sid, wsDir, false, undefined, 20);
    const uncachedThought = uncached.messages[1].blocks.find((b) => b.kind === 'thought');
    assert.ok(uncachedThought && uncachedThought.kind === 'thought');
    assert.equal(uncachedThought.startedAt, undefined);
    assert.equal(uncachedThought.durationMs, undefined);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('Intermediate text auto-finalizes at exact lastChunkAtMs after idle pause; thought timing anchors to post-tool reasoning start', async () => {
  const { EventEmitter } = await import('node:events');
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-webui-idle-thought-'));
  try {
    const wsDir = path.join(tmpDir, 'ws');
    await fs.mkdir(wsDir, { recursive: true });
    const settingsPath = path.join(tmpDir, 'settings.json');
    await fs.writeFile(settingsPath, JSON.stringify({ trustedWorkspaces: [wsDir] }), 'utf8');
    const ws = new WorkspaceService({
      agySettingsPath: settingsPath,
      extraWorkspaces: [],
      projectRoot: wsDir,
    } as unknown as ServerConfig);

    const sid = '66666666-6666-4666-8666-666666666666';
    const emitter = new EventEmitter();
    let resolvePrompt: (() => void) | null = null;
    const acp = Object.assign(emitter, {
      async request(method: string) {
        if (method === 'session/new') return { sessionId: sid, configOptions: [], modes: null };
        if (method === 'session/prompt') {
          await new Promise<void>((r) => {
            resolvePrompt = r;
          });
          return { stopReason: 'end_turn' };
        }
        return {};
      },
      getStatus: () => ({ connected: true, serverName: 'ACP', version: '1.5.22', stderrTail: [] }),
    });

    const mgr = new SessionManager(acp as unknown as AcpClient, ws, {
      initialMetaWaitMs: 0,
      textIdleFinalizeMs: 45,
      agySettingsPath: settingsPath,
    });
    await mgr.createSession(wsDir);
    const wsMetaPatches: Array<Record<string, unknown>> = [];
    const fakeWs = {
      readyState: 1,
      OPEN: 1,
      send(raw: string) {
        const parsed = JSON.parse(raw) as { type?: string; patch?: { kind?: string } };
        if (parsed.type === 'session_delta' && parsed.patch?.kind === 'message_meta_update') {
          wsMetaPatches.push(parsed.patch as Record<string, unknown>);
        }
      },
      on() {},
    };
    await mgr.subscribe(fakeWs as unknown as import('ws').WebSocket, sid, true);

    const turn = await mgr.acceptAndStartPrompt(sid, 'Run slow verification');
    // Start a background tool (runs ~220ms total)
    emitter.emit('notification', {
      method: 'session/update',
      params: { sessionId: sid, update: { sessionUpdate: 'tool_call', toolCallId: 'bg-task-1', name: 'run_command', title: 'npm test', status: 'in_progress' } },
    });
    await new Promise((r) => setTimeout(r, 20));

    // Model outputs intermediate progress card while background tool runs, then pauses
    emitter.emit('notification', {
      method: 'session/update',
      params: { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Running verification...' } } },
    });
    const textFinishedApproxMs = Date.now();
    // Wait > textIdleFinalizeMs (45ms) so provisional finalize fires BEFORE tool finishes!
    await new Promise((r) => setTimeout(r, 90));

    const midSnap = mgr.getCachedSnapshot(sid)!;
    const midText = midSnap.messages[1].blocks.find((b) => b.kind === 'text');
    assert.ok(midText && midText.kind === 'text');
    assert.equal(midText.isTurnFinal, false);
    assert.ok(midText.timestamp, 'Intermediate text card must auto-finalize after idle pause');
    const midTsMs = Date.parse(midText.timestamp);
    assert.ok(
      Math.abs(midTsMs - textFinishedApproxMs) < 40,
      `Expected timestamp near last chunk (${textFinishedApproxMs}), got ${midTsMs}`
    );
    assert.equal(wsMetaPatches.length, 1);

    // Wait another 90ms while background tool is still running, then complete the tool
    await new Promise((r) => setTimeout(r, 90));
    const toolDoneMs = Date.now();
    emitter.emit('notification', {
      method: 'session/update',
      params: { sessionId: sid, update: { sessionUpdate: 'tool_call_update', toolCallId: 'bg-task-1', status: 'completed' } },
    });

    // Model silently reasons for ~80ms before bursting a single agent_thought_chunk right before closing text
    await new Promise((r) => setTimeout(r, 80));
    emitter.emit('notification', {
      method: 'session/update',
      params: { sessionId: sid, update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'Summary of silent reasoning' } } },
    });
    await new Promise((r) => setTimeout(r, 10));
    emitter.emit('notification', {
      method: 'session/update',
      params: { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'All checks passed.' } } },
    });
    (resolvePrompt as (() => void) | null)?.();
    await turn.completion;

    const finalSnap = mgr.getCachedSnapshot(sid)!;
    const blocks = finalSnap.messages[1].blocks;
    const textBlocks = blocks.filter((b): b is Extract<typeof b, { kind: 'text' }> => b.kind === 'text');
    const thoughtBlk = blocks.find((b) => b.kind === 'thought');
    assert.equal(textBlocks.length, 2);
    // Intermediate card preserved its exact early timestamp (never overwritten by the 180ms-later thought arrival!)
    assert.equal(textBlocks[0].timestamp, midText.timestamp);
    assert.equal(textBlocks[0].elapsedMs, midText.elapsedMs);
    assert.equal(textBlocks[0].isTurnFinal, false);
    assert.equal(textBlocks[1].isTurnFinal, true);

    // Thought block anchored to toolDoneMs (captured the ~80ms silent reasoning, excluded the ~200ms background tool!)
    assert.ok(thoughtBlk && thoughtBlk.kind === 'thought');
    assert.ok(thoughtBlk.startedAt);
    assert.ok(Math.abs(Date.parse(thoughtBlk.startedAt) - toolDoneMs) < 35);
    assert.ok(
      typeof thoughtBlk.durationMs === 'number' && thoughtBlk.durationMs >= 70 && thoughtBlk.durationMs < 180,
      `Expected thought duration to capture ~90ms reasoning without preceding 200ms tool, got ${thoughtBlk.durationMs}ms`
    );
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('R24-01 & R24-02: post-plan thought starts a fresh timed block and non-text updates do not delay intermediate text auto-finalize', async () => {
  const { EventEmitter } = await import('node:events');
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-webui-r24-'));
  try {
    const wsDir = path.join(tmpDir, 'ws');
    await fs.mkdir(wsDir, { recursive: true });
    const settingsPath = path.join(tmpDir, 'settings.json');
    await fs.writeFile(settingsPath, JSON.stringify({ trustedWorkspaces: [wsDir] }), 'utf8');
    const ws = new WorkspaceService({
      agySettingsPath: settingsPath,
      extraWorkspaces: [],
      projectRoot: wsDir,
    } as unknown as ServerConfig);

    const sid = '77777777-7777-4777-8777-777777777777';
    const emitter = new EventEmitter();
    let resolvePrompt: (() => void) | null = null;
    const acp = Object.assign(emitter, {
      async request(method: string) {
        if (method === 'session/new') return { sessionId: sid, configOptions: [], modes: null };
        if (method === 'session/prompt') {
          await new Promise<void>((r) => {
            resolvePrompt = r;
          });
          return { stopReason: 'end_turn' };
        }
        return {};
      },
      getStatus: () => ({ connected: true, serverName: 'ACP', version: '1.5.22', stderrTail: [] }),
    });

    const mgr = new SessionManager(acp as unknown as AcpClient, ws, {
      initialMetaWaitMs: 0,
      textIdleFinalizeMs: 70,
      agySettingsPath: settingsPath,
    });
    await mgr.createSession(wsDir);

    const turn = await mgr.acceptAndStartPrompt(sid, 'Plan and think twice');
    // R24-01: plan -> thought1 -> in-place plan update -> thought2 -> text
    emitter.emit('notification', {
      method: 'session/update',
      params: { sessionId: sid, update: { sessionUpdate: 'plan', entries: [{ content: 'Step 1', status: 'in_progress' }] } },
    });
    await new Promise((r) => setTimeout(r, 25));
    emitter.emit('notification', {
      method: 'session/update',
      params: { sessionId: sid, update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'Thought phase 1' } } },
    });
    await new Promise((r) => setTimeout(r, 25));
    // Updating existing plan in place finalizes thought1 while keeping thought1 as the last block in msg.blocks
    emitter.emit('notification', {
      method: 'session/update',
      params: { sessionId: sid, update: { sessionUpdate: 'plan', entries: [{ content: 'Step 1', status: 'completed' }] } },
    });
    await new Promise((r) => setTimeout(r, 35));
    // Subsequent thought chunks MUST open a fresh thought block instead of appending onto finalized thought1
    emitter.emit('notification', {
      method: 'session/update',
      params: { sessionId: sid, update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'Thought phase 2' } } },
    });
    const midThoughts = mgr.getCachedSnapshot(sid)!.messages[1].blocks.filter((b) => b.kind === 'thought');
    assert.equal(midThoughts.length, 2, 'Post-plan thought must create a new block');
    assert.equal(midThoughts[1].completedAt, undefined, 'New thought block must remain live until next non-thought block');
    await new Promise((r) => setTimeout(r, 30));

    // R24-02: Emit intermediate text, then spam non-text usage_update events within the 70ms idle window
    emitter.emit('notification', {
      method: 'session/update',
      params: { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Progress update' } } },
    });
    await new Promise((r) => setTimeout(r, 35));
    emitter.emit('notification', {
      method: 'session/update',
      params: { sessionId: sid, update: { sessionUpdate: 'usage_update', used: 1000, size: 100000 } },
    });
    await new Promise((r) => setTimeout(r, 30));
    emitter.emit('notification', {
      method: 'session/update',
      params: { sessionId: sid, update: { sessionUpdate: 'usage_update', used: 1200, size: 100000 } },
    });
    // Total elapsed since text chunk is now ~65ms; waiting 30ms more (~95ms total) MUST have auto-finalized
    // even though the last usage_update was only 30ms ago (< 70ms)!
    await new Promise((r) => setTimeout(r, 30));
    const afterUsageSnap = mgr.getCachedSnapshot(sid)!;
    const textBlk = afterUsageSnap.messages[1].blocks.find((b) => b.kind === 'text');
    assert.ok(textBlk && textBlk.kind === 'text');
    assert.ok(textBlk.timestamp, 'Non-text usage_update events must NOT postpone intermediate text idle finalize');

    (resolvePrompt as (() => void) | null)?.();
    await turn.completion;

    const finalThoughts = mgr.getCachedSnapshot(sid)!.messages[1].blocks.filter((b) => b.kind === 'thought');
    assert.equal(finalThoughts.length, 2);
    assert.ok(typeof finalThoughts[0].durationMs === 'number' && finalThoughts[0].durationMs >= 35);
    assert.ok(typeof finalThoughts[1].durationMs === 'number' && finalThoughts[1].durationMs >= 50);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('P1-2: SessionManager broadcasts global session_run_state with terminal statuses, hydrates getRunningSessionsSync, and enforces trust & WS auth guards', async () => {
  const { EventEmitter } = await import('node:events');
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-webui-p12-'));
  try {
    const wsDir = path.join(tmpDir, 'ws');
    const otherWsDir = path.join(tmpDir, 'other-ws');
    await fs.mkdir(wsDir, { recursive: true });
    await fs.mkdir(otherWsDir, { recursive: true });
    const settingsPath = path.join(tmpDir, 'settings.json');
    await fs.writeFile(settingsPath, JSON.stringify({ trustedWorkspaces: [wsDir, otherWsDir] }), 'utf8');
    const wsSvc = new WorkspaceService({
      agySettingsPath: settingsPath,
      extraWorkspaces: [],
      projectRoot: otherWsDir,
    } as unknown as ServerConfig);

    const sidA = '11111111-1111-4111-8111-111111111111';
    const sidB = '22222222-2222-4222-8222-222222222222';
    const sidC = '33333333-3333-4333-8333-333333333333';
    const newIds = [sidA, sidB, sidC];
    const promptControls = new Map<
      string,
      Array<{ resolve: (v: { stopReason?: string }) => void; reject: (err: Error) => void }>
    >();

    const emitter = new EventEmitter();
    const acp = Object.assign(emitter, {
      async request(method: string, params?: Record<string, unknown>) {
        if (method === 'session/new') {
          return { sessionId: newIds.shift(), configOptions: [], modes: null };
        }
        if (method === 'session/prompt') {
          const sid = String(params?.sessionId || '');
          return await new Promise<{ stopReason?: string }>((resolve, reject) => {
            const list = promptControls.get(sid) || [];
            list.push({ resolve, reject });
            promptControls.set(sid, list);
          });
        }
        return {};
      },
      async notify() {},
      getStatus: () => ({ connected: true, serverName: 'ACP', version: '1.5.25', stderrTail: [] }),
    });

    const makeMockSocket = () => {
      const sockEmitter = new EventEmitter();
      const sent: Array<Record<string, unknown>> = [];
      let closedCode: number | null = null;
      const socket = Object.assign(sockEmitter, {
        OPEN: 1,
        readyState: 1,
        send(raw: string) {
          sent.push(JSON.parse(raw) as Record<string, unknown>);
        },
        close(code?: number) {
          closedCode = code ?? 1000;
          socket.readyState = 3;
        },
      });
      return { socket: socket as unknown as WebSocket, sent, getClosedCode: () => closedCode };
    };

    const observer = makeMockSocket();
    const revoked = makeMockSocket();
    const revokedSet = new Set<WebSocket>([revoked.socket]);

    const mgr = new SessionManager(acp as unknown as AcpClient, wsSvc, {
      initialMetaWaitMs: 0,
      agySettingsPath: settingsPath,
      bootId: 'boot-p12',
      isSocketAuthorized: (s) => !revokedSet.has(s),
    });

    mgr.registerSocket(observer.socket);
    mgr.registerSocket(revoked.socket);

    await mgr.createSession(wsDir);
    await mgr.createSession(wsDir);
    await mgr.createSession(wsDir);

    // 1. Session A starts (with mid-turn steer) -> only one running=true broadcast, revoked WS blocked & closed 4001
    const turnA1 = await mgr.acceptAndStartPrompt(sidA, 'First task');
    const turnA2 = await mgr.acceptAndStartPrompt(sidA, 'Steer task');

    const runEventsAfterStart = observer.sent.filter((m) => m.type === 'session_run_state');
    assert.equal(runEventsAfterStart.length, 1);
    assert.equal(runEventsAfterStart[0].sessionId, sidA);
    assert.equal(runEventsAfterStart[0].isRunning, true);
    assert.equal(runEventsAfterStart[0].bootId, 'boot-p12');
    assert.equal(revoked.sent.length, 0);
    assert.equal(revoked.getClosedCode(), 4001);

    const midSync = mgr.getRunningSessionsSync();
    assert.deepEqual(midSync.runningSessionIds, [sidA]);

    // Resolve both prompts on A -> single completed terminal broadcast
    for (const ctrl of promptControls.get(sidA) || []) {
      ctrl.resolve({ stopReason: 'end_turn' });
    }
    await Promise.all([turnA1.completion, turnA2.completion]);

    const eventsA = observer.sent.filter((m) => m.type === 'session_run_state' && m.sessionId === sidA);
    assert.equal(eventsA.length, 2);
    assert.equal(eventsA[1].isRunning, false);
    assert.equal(eventsA[1].turnStatus, 'completed');
    assert.equal(eventsA[1].workspaceName, 'ws');

    const syncAfterA = mgr.getRunningSessionsSync();
    assert.deepEqual(syncAfterA.runningSessionIds, []);
    assert.ok(syncAfterA.recentFinishes.some((f) => f.sessionId === sidA && f.turnStatus === 'completed'));

    // Cross-device markSessionRead broadcasts `session_read`, clears recentFinishes, and hydrates recentReads
    assert.equal(mgr.markSessionRead(sidA), true);
    const readEventsA = observer.sent.filter((m) => m.type === 'session_read' && m.sessionId === sidA);
    assert.equal(readEventsA.length, 1);
    const syncAfterReadA = mgr.getRunningSessionsSync();
    assert.equal(syncAfterReadA.recentFinishes.some((f) => f.sessionId === sidA), false);
    assert.equal(syncAfterReadA.recentReads.some((r) => r.sessionId === sidA), true);

    // 2. Session B cancelled -> terminal status 'cancelled'
    const turnB = await mgr.acceptAndStartPrompt(sidB, 'Will cancel');
    await mgr.cancelTurn(sidB);
    promptControls.get(sidB)?.[0]?.resolve({ stopReason: 'cancelled' });
    await turnB.completion;

    const eventsB = observer.sent.filter((m) => m.type === 'session_run_state' && m.sessionId === sidB);
    assert.equal(eventsB.length, 2);
    assert.equal(eventsB[1].isRunning, false);
    assert.equal(eventsB[1].turnStatus, 'cancelled');

    // 3. Session C fails via ACP disconnect -> single 'failed' broadcast (no duplicate when prompt rejects)
    const turnC = await mgr.acceptAndStartPrompt(sidC, 'Will disconnect');
    emitter.emit('status', { connected: false, serverName: 'ACP', version: '1.5.25', error: 'ACP exited' });
    promptControls.get(sidC)?.[0]?.reject(new Error('ACP exited'));
    await turnC.completion;

    const eventsC = observer.sent.filter((m) => m.type === 'session_run_state' && m.sessionId === sidC);
    assert.equal(eventsC.length, 2, 'ACP disconnect + prompt rejection must not emit duplicate terminal broadcasts');
    assert.equal(eventsC[1].isRunning, false);
    assert.equal(eventsC[1].turnStatus, 'failed');

    // 4. Live workspace trust revocation filters getRunningSessionsSync() & blocks future broadcasts
    const turnADuringRevoke = await mgr.acceptAndStartPrompt(sidA, 'Will be revoked mid-turn');
    const observerCountBeforeRevoke = observer.sent.length;
    await fs.writeFile(settingsPath, JSON.stringify({ trustedWorkspaces: [otherWsDir] }), 'utf8');
    const syncRevoked = mgr.getRunningSessionsSync();
    assert.deepEqual(syncRevoked.runningSessionIds, []);
    assert.deepEqual(syncRevoked.recentFinishes, []);
    assert.deepEqual(syncRevoked.recentReads, []);
    assert.equal(mgr.markSessionRead(sidA), false);

    const lastCtrlA = promptControls.get(sidA)?.slice(-1)[0];
    lastCtrlA?.resolve({ stopReason: 'end_turn' });
    await turnADuringRevoke.completion;
    const postRevokeRunEvents = observer.sent
      .slice(observerCountBeforeRevoke)
      .filter((m) => m.type === 'session_run_state');
    assert.equal(postRevokeRunEvents.length, 0, 'Revoked workspace must never emit global session_run_state broadcasts');
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('P1-3: snapshot cloneMessage preserves bounded locations for mutating tools while stripping heavy payloads and read tool locations', async () => {
  const { EventEmitter } = await import('node:events');
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-webui-p13-snap-'));
  try {
    const sid = 'sess-p13-snap';
    const manyLocations = Array.from({ length: 25 }, (_, i) => ({
      path: path.join(tmpDir, `file-${i}.ts`),
      line: i + 1,
    }));

    const fakeAcp = Object.assign(new EventEmitter(), {
      async recycle() {},
      async request(method: string) {
        if (method === 'session/load') {
          fakeAcp.emit('notification', {
            method: 'session/update',
            params: {
              sessionId: sid,
              update: {
                sessionUpdate: 'tool_call',
                toolCallId: 'tool-edit-1',
                name: 'edit_file',
                kind: 'edit',
                title: 'Edit file',
                status: 'completed',
                rawInput: { Path: path.join(tmpDir, 'a.ts'), Content: 'big '.repeat(200) },
                rawOutput: { ok: true },
                content: [{ type: 'diff', path: path.join(tmpDir, 'a.ts'), oldText: 'old', newText: 'new' }],
                locations: manyLocations,
              },
            },
          });
          fakeAcp.emit('notification', {
            method: 'session/update',
            params: {
              sessionId: sid,
              update: {
                sessionUpdate: 'tool_call',
                toolCallId: 'tool-read-1',
                name: 'read_file',
                kind: 'read',
                title: 'Read file',
                status: 'completed',
                rawInput: { Path: path.join(tmpDir, 'b.ts') },
                locations: [{ path: path.join(tmpDir, 'b.ts'), line: 5 }],
              },
            },
          });
          return { sessionId: sid, configOptions: [] };
        }
        return {};
      },
    });
    const norm = normalizeWorkspacePath(tmpDir);
    const fakeWorkspaces = {
      listTrusted: () => [{ id: '1', name: 'tmp', path: tmpDir, normalizedPath: norm, exists: true, source: 'env' as const }],
      assertTrusted: () => ({ id: '1', name: 'tmp', path: tmpDir, normalizedPath: norm, exists: true, source: 'env' as const }),
    };

    const mgr = new SessionManager(fakeAcp as never, fakeWorkspaces as never, { initialMetaWaitMs: 0 });
    const snap = await mgr.loadOrGetSession(sid, tmpDir);
    const toolBlocks = snap.messages.flatMap((m) => m.blocks).filter((b) => b.kind === 'tool');

    const editTool = toolBlocks.find((b) => b.tool.toolCallId === 'tool-edit-1')?.tool;
    assert.ok(editTool);
    assert.equal(editTool.detailOmitted, true);
    assert.equal(editTool.rawInput, undefined);
    assert.equal(editTool.rawOutput, undefined);
    assert.equal(editTool.content, undefined);
    assert.equal(editTool.locations?.length, 20, 'mutating tool locations should be bounded to 20 entries');
    assert.deepEqual(editTool.locations?.[0], { path: path.join(tmpDir, 'file-0.ts'), line: 1 });

    // Full tool detail endpoint still returns all 25 locations & rawInput
    const fullEdit = await mgr.getToolCallDetail(sid, 'tool-edit-1', tmpDir);
    assert.equal(fullEdit?.locations?.length, 25);
    assert.ok(fullEdit?.rawInput);

    // Non-mutating read tool must NOT keep locations in stripped snapshot
    const readTool = toolBlocks.find((b) => b.tool.toolCallId === 'tool-read-1')?.tool;
    assert.ok(readTool);
    assert.equal(readTool.detailOmitted, true);
    assert.equal(readTool.locations, undefined);
    assert.equal(readTool.changedFiles, undefined);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('R31-03: stripped snapshots and older message pages preserve apply_patch changedFiles without ACP locations', async () => {
  const { EventEmitter } = await import('node:events');
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-webui-r3103-'));
  try {
    const sid = 'sess-r3103';
    const fakeAcp = Object.assign(new EventEmitter(), {
      async recycle() {},
      async request(method: string) {
        if (method === 'session/load') {
          // Turn 1 (will sit in older page when snapshot slices tail 2 messages): apply_patch with NO locations
          fakeAcp.emit('notification', {
            method: 'session/update',
            params: {
              sessionId: sid,
              update: {
                sessionUpdate: 'user_message_chunk',
                content: { type: 'text', text: 'patch files' },
              },
            },
          });
          fakeAcp.emit('notification', {
            method: 'session/update',
            params: {
              sessionId: sid,
              update: {
                sessionUpdate: 'tool_call',
                toolCallId: 'tool-patch-old',
                name: 'apply_patch',
                kind: 'edit',
                title: 'Apply patch',
                status: 'completed',
                rawInput: {
                  patch: [
                    '*** Begin Patch',
                    '*** Add File: src/a.ts',
                    '+export const a = 1;',
                    '*** Update File: src/b.ts',
                    '@@',
                    '-1',
                    '+2',
                    '*** End Patch',
                  ].join('\n'),
                },
              },
            },
          });
          // Turn 2 (in tail snapshot): apply_patch with NO locations either
          fakeAcp.emit('notification', {
            method: 'session/update',
            params: {
              sessionId: sid,
              update: {
                sessionUpdate: 'user_message_chunk',
                content: { type: 'text', text: 'second patch' },
              },
            },
          });
          fakeAcp.emit('notification', {
            method: 'session/update',
            params: {
              sessionId: sid,
              update: {
                sessionUpdate: 'tool_call',
                toolCallId: 'tool-patch-tail',
                name: 'apply_patch',
                kind: 'edit',
                title: 'Apply patch',
                status: 'completed',
                rawInput: {
                  patch: [
                    '*** Begin Patch',
                    '*** Delete File: src/old.ts',
                    '*** End Patch',
                  ].join('\n'),
                },
              },
            },
          });
          return { sessionId: sid, configOptions: [] };
        }
        return {};
      },
    });
    const norm = normalizeWorkspacePath(tmpDir);
    const fakeWorkspaces = {
      listTrusted: () => [{ id: '1', name: 'tmp', path: tmpDir, normalizedPath: norm, exists: true, source: 'env' as const }],
      assertTrusted: () => ({ id: '1', name: 'tmp', path: tmpDir, normalizedPath: norm, exists: true, source: 'env' as const }),
    };

    const mgr = new SessionManager(fakeAcp as never, fakeWorkspaces as never, { initialMetaWaitMs: 0 });
    const snap = await mgr.loadOrGetSession(sid, tmpDir, false, undefined, 2);
    assert.equal(snap.messages.length, 2);
    const tailAssistant = snap.messages[1];
    const tailTool = tailAssistant.blocks.find((b) => b.kind === 'tool')?.tool;
    assert.equal(tailTool?.detailOmitted, true);
    assert.equal(tailTool?.rawInput, undefined);
    assert.deepEqual(
      extractTurnChangedFiles(tailAssistant.blocks, tmpDir).map((f) => [f.displayPath, f.changeKind]),
      [['src/old.ts', 'deleted']]
    );

    const older = await mgr.getMessagesBefore(sid, snap.messages[0].id, 10, tmpDir);
    const olderAssistant = older.messages.find((m) => m.role === 'assistant');
    assert.ok(olderAssistant);
    assert.deepEqual(
      extractTurnChangedFiles(olderAssistant.blocks, tmpDir).map((f) => [f.displayPath, f.changeKind]),
      [
        ['src/a.ts', 'created'],
        ['src/b.ts', 'modified'],
      ]
    );
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('P1-4 & R31-05: snapshot includes up to 20 ID-keyed recentUserPrompts and aligns cleanly across >16KB prompts', async () => {
  const { EventEmitter } = await import('node:events');
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-webui-p14-snap-'));
  try {
    const sid = 'sess-p14-snap';
    const longPrompt = 'x'.repeat(17_000);
    const fakeAcp = Object.assign(new EventEmitter(), {
      async recycle() {},
      async request(method: string) {
        if (method === 'session/load') {
          for (let i = 1; i <= 25; i++) {
            fakeAcp.emit('notification', {
              method: 'session/update',
              params: {
                sessionId: sid,
                update: {
                  sessionUpdate: 'user_message_chunk',
                  content: { type: 'text', text: `prompt-${i}` },
                },
              },
            });
            // Inject an adjacent duplicate for prompt-24 to confirm dedup keeps newest ID
            if (i === 24) {
              fakeAcp.emit('notification', {
                method: 'session/update',
                params: {
                  sessionId: sid,
                  update: {
                    sessionUpdate: 'agent_message_chunk',
                    content: { type: 'text', text: 'ack-24' },
                  },
                },
              });
              fakeAcp.emit('notification', {
                method: 'session/update',
                params: {
                  sessionId: sid,
                  update: {
                    sessionUpdate: 'user_message_chunk',
                    content: { type: 'text', text: 'prompt-24' },
                  },
                },
              });
            }
            fakeAcp.emit('notification', {
              method: 'session/update',
              params: {
                sessionId: sid,
                update: {
                  sessionUpdate: 'agent_message_chunk',
                  content: { type: 'text', text: `reply-${i}` },
                },
              },
            });
            // Insert an oversized (>16KB) prompt right before prompt-25 so tail window contains [prompt-24, longPrompt, prompt-25]
            if (i === 24) {
              fakeAcp.emit('notification', {
                method: 'session/update',
                params: {
                  sessionId: sid,
                  update: {
                    sessionUpdate: 'user_message_chunk',
                    content: { type: 'text', text: longPrompt },
                  },
                },
              });
              fakeAcp.emit('notification', {
                method: 'session/update',
                params: {
                  sessionId: sid,
                  update: {
                    sessionUpdate: 'agent_message_chunk',
                    content: { type: 'text', text: 'ack-long' },
                  },
                },
              });
            }
          }
          return { sessionId: sid, configOptions: [] };
        }
        return {};
      },
    });
    const norm = normalizeWorkspacePath(tmpDir);
    const fakeWorkspaces = {
      listTrusted: () => [{ id: '1', name: 'tmp', path: tmpDir, normalizedPath: norm, exists: true, source: 'env' as const }],
      assertTrusted: () => ({ id: '1', name: 'tmp', path: tmpDir, normalizedPath: norm, exists: true, source: 'env' as const }),
    };

    const mgr = new SessionManager(fakeAcp as never, fakeWorkspaces as never, { initialMetaWaitMs: 0 });
    const snap = await mgr.loadOrGetSession(sid, tmpDir, false, undefined, 6);
    assert.equal(snap.messages.length, 6);
    assert.equal(snap.hasMoreMessages, true);
    assert.equal(snap.recentUserPrompts?.length, 20);
    assert.equal(snap.recentUserPrompts?.[0]?.text, 'prompt-6');
    assert.equal(snap.recentUserPrompts?.[18]?.text, 'prompt-24');
    assert.equal(snap.recentUserPrompts?.[19]?.text, 'prompt-25');
    assert.ok(snap.recentUserPrompts?.[19]?.id);

    // Merging snapshot with tail window containing the >16KB prompt preserves exact chronological order with zero duplicates
    const merged = mergeSessionUserHistory(snap.recentUserPrompts, snap.messages);
    assert.equal(merged.length, 21);
    assert.equal(merged[0], 'prompt-6');
    assert.equal(merged[18], 'prompt-24');
    assert.equal(merged[19], longPrompt);
    assert.equal(merged[20], 'prompt-25');
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('R31-01: GET /api/sessions refreshes live isRunning flags after slow disk-size enrichment completes', async () => {
  const { EventEmitter } = await import('node:events');
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-webui-r3101-'));
  try {
    const sid = 'sess-r3101-bg';
    let resolvePrompt!: (val: unknown) => void;
    let resolveSizes!: (val: Map<string, string>) => void;
    const sizeDeferred = new Promise<Map<string, string>>((r) => {
      resolveSizes = r;
    });

    const fakeAcp = Object.assign(new EventEmitter(), {
      async recycle() {},
      async request(method: string) {
        if (method === 'session/new') return { sessionId: sid, configOptions: [] };
        if (method === 'session/list') {
          return { sessions: [{ sessionId: sid, cwd: tmpDir, title: 'BG Task', updatedAt: '2026-12-10T01:00:00Z' }] };
        }
        if (method === 'session/prompt') {
          return await new Promise((r) => {
            resolvePrompt = r;
          });
        }
        return {};
      },
    });
    const norm = normalizeWorkspacePath(tmpDir);
    const fakeWorkspaces = {
      listTrusted: () => [{ id: '1', name: 'tmp', path: tmpDir, normalizedPath: norm, exists: true, source: 'env' as const }],
      assertTrusted: () => ({ id: '1', name: 'tmp', path: tmpDir, normalizedPath: norm, exists: true, source: 'env' as const }),
    };

    const mgr = new SessionManager(fakeAcp as never, fakeWorkspaces as never, { initialMetaWaitMs: 0 });
    await mgr.createSession(tmpDir);
    const turn = await mgr.acceptAndStartPrompt(sid, 'work');

    const auth = new AuthService('strong-r3101-token-12345678');
    const app = express();
    app.use(express.json());
    app.use(
      '/api',
      createApiRouter({
        config: { agySettingsPath: '/nonexistent', processPerSession: false } as unknown as ServerConfig,
        auth,
        acp: fakeAcp as unknown as AcpClient,
        cli: { getConversationSizes: () => sizeDeferred } as unknown as CliBridge,
        workspaces: fakeWorkspaces as unknown as WorkspaceService,
        sessions: mgr,
      })
    );
    const server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const addr = server.address() as { port: number };
    const base = `http://127.0.0.1:${addr.port}`;

    try {
      // Kick off GET /api/sessions while session is running and size lookup is still pending
      const listFetchPromise = fetch(`${base}/api/sessions`, {
        headers: { Authorization: 'Bearer strong-r3101-token-12345678' },
      });
      await new Promise((r) => setTimeout(r, 25));

      // Finish the turn BEFORE size lookup finishes
      resolvePrompt({ stopReason: 'end_turn' });
      await turn.completion;
      resolveSizes(new Map([[sid, '12 KB']]));

      const res = await listFetchPromise;
      assert.equal(res.status, 200);
      const body = (await res.json()) as { sessions: Array<{ sessionId: string; isRunning?: boolean; size?: string }> };
      assert.equal(body.sessions.length, 1);
      assert.equal(body.sessions[0].isRunning, false, 'HTTP response must reflect live post-completion isRunning=false');
      assert.equal(body.sessions[0].size, '12 KB');
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('P2-2: parseAgyMcpListOutput, sanitizeMcpCommandOrUrl, and isValidMcpServerName handle tabular/empty/JSON/malformed outputs and redact secrets', () => {
  // Server name validation strictly blocks flag injection, spaces, path separators, and shell metachars
  assert.equal(isValidMcpServerName('context7'), true);
  assert.equal(isValidMcpServerName('my_server-1.0:v2@prod'), true);
  assert.equal(isValidMcpServerName(''), false);
  assert.equal(isValidMcpServerName('-flag'), false);
  assert.equal(isValidMcpServerName('--help'), false);
  assert.equal(isValidMcpServerName('bad name'), false);
  assert.equal(isValidMcpServerName('a/b'), false);
  assert.equal(isValidMcpServerName('../etc'), false);
  assert.equal(isValidMcpServerName('foo;rm'), false);
  assert.equal(isValidMcpServerName(' leading'), false);

  // Secret redaction preserves normal URLs/commands while redacting credentials/tokens/headers/env
  assert.equal(sanitizeMcpCommandOrUrl('https://mcp.context7.com/mcp'), 'https://mcp.context7.com/mcp');
  assert.equal(
    sanitizeMcpCommandOrUrl('npx -y @modelcontextprotocol/server-filesystem /work'),
    'npx -y @modelcontextprotocol/server-filesystem /work'
  );
  assert.equal(
    sanitizeMcpCommandOrUrl('https://alice:s3cr3t@mcp.example.com/mcp?api_key=abc123&mode=fast'),
    'https://***:***@mcp.example.com/mcp?api_key=[REDACTED]&mode=fast'
  );
  assert.equal(
    sanitizeMcpCommandOrUrl('npx -y @upstash/context7-mcp --api-key ctx7_secret123 --token=tok_999'),
    'npx -y @upstash/context7-mcp --api-key [REDACTED] --token=[REDACTED]'
  );
  assert.equal(
    sanitizeMcpCommandOrUrl('docker run -e GITHUB_TOKEN=ghp_abc123 --header "Authorization: Bearer eyJhbGci.sig"'),
    'docker run -e GITHUB_TOKEN=[REDACTED] --header "Authorization: Bearer [REDACTED]"'
  );

  // Empty & "No MCP servers configured."
  assert.deepEqual(parseAgyMcpListOutput(''), { servers: [], raw: '', parseFailed: false });
  assert.deepEqual(parseAgyMcpListOutput('No MCP servers configured.\n'), {
    servers: [],
    raw: 'No MCP servers configured.',
    parseFailed: false,
  });

  // Official agy 1.5.24 tabular format with spaces in stdio command and embedded secrets
  const tabular = [
    'NAME      TYPE   STATUS    COMMAND/URL',
    'context7  http   enabled   https://mcp.context7.com/mcp?api_key=secret_q',
    'fs        stdio  disabled  npx -y @upstash/context7-mcp --api-key ctx7_live',
  ].join('\n');
  const parsedTable = parseAgyMcpListOutput(tabular);
  assert.equal(parsedTable.parseFailed, false);
  assert.equal(parsedTable.servers.length, 2);
  assert.deepEqual(parsedTable.servers[0], {
    name: 'context7',
    type: 'http',
    status: 'enabled',
    target: 'https://mcp.context7.com/mcp?api_key=[REDACTED]',
  });
  assert.deepEqual(parsedTable.servers[1], {
    name: 'fs',
    type: 'stdio',
    status: 'disabled',
    target: 'npx -y @upstash/context7-mcp --api-key [REDACTED]',
  });
  assert.equal(parsedTable.raw.includes('secret_q'), false);
  assert.equal(parsedTable.raw.includes('ctx7_live'), false);

  // JSON format fallback redacts env & headers in raw output
  const jsonOut = JSON.stringify({
    mcpServers: {
      gh: {
        command: 'docker',
        args: ['run', '-i', 'ghcr.io/github/mcp'],
        env: { GITHUB_TOKEN: 'ghp_super_secret' },
        headers: { Authorization: 'Bearer xyz' },
        disabled: true,
      },
    },
  });
  const parsedJson = parseAgyMcpListOutput(jsonOut);
  assert.equal(parsedJson.parseFailed, false);
  assert.equal(parsedJson.servers.length, 1);
  assert.equal(parsedJson.servers[0].name, 'gh');
  assert.equal(parsedJson.servers[0].status, 'disabled');
  assert.equal(parsedJson.raw.includes('ghp_super_secret'), false);
  assert.equal(parsedJson.raw.includes('Bearer xyz'), false);

  // Malformed/unrecognized CLI output degrades safely to parseFailed=true with sanitized raw
  const bad = parseAgyMcpListOutput('WARNING: unexpected output GITHUB_TOKEN=ghp_leak\nnot-a-table');
  assert.equal(bad.parseFailed, true);
  assert.deepEqual(bad.servers, []);
  assert.equal(bad.raw.includes('ghp_leak'), false);
  assert.equal(bad.raw.includes('GITHUB_TOKEN=[REDACTED]'), true);
});

test('P2-2: MCP REST routes enforce name/existence validation, Cookie CSRF origin guard, maintenance locks, concurrency lock, and waitForIdle', async () => {
  const token = 'strong-p22-mcp-token-12345678';
  const auth = new AuthService(token);
  const serverState = new Map<string, { type: string; status: 'enabled' | 'disabled'; target: string }>([
    ['context7', { type: 'http', status: 'enabled', target: 'https://mcp.context7.com/mcp?token=topsecret' }],
    ['fs', { type: 'stdio', status: 'disabled', target: 'npx -y @modelcontextprotocol/server-filesystem /work' }],
  ]);

  let simulateUnparseable = false;
  let holdNextMutation: (() => void) | null = null;
  let blockNextMutation = false;
  let isUpdatingFlag = false;
  let isCliMaintenanceFlag = false;
  const execCalls: string[][] = [];

  const cli = new CliBridge({
    agyBin: 'agy',
    agySettingsPath: '/nonexistent',
    quotaCacheTtlMs: 300_000,
    childEnv: process.env,
    proxySummary: 'direct',
  } as unknown as ServerConfig);

  (
    cli as unknown as {
      execAgy: (args: string[], opts: { timeout: number; maxBuffer?: number }) => Promise<{ stdout: string; stderr: string }>;
    }
  ).execAgy = async (args: string[]) => {
    if ((cli as unknown as { maintenanceBlocked: boolean }).maintenanceBlocked) {
      throw new Error('正在更新 Antigravity CLI，已暂停 CLI 查询');
    }
    execCalls.push([...args]);
    if (args[0] === 'mcp' && args[1] === 'list') {
      if (simulateUnparseable) {
        return { stdout: 'UNEXPECTED FORMAT OUTPUT', stderr: '' };
      }
      const rows = ['NAME      TYPE   STATUS    COMMAND/URL'];
      for (const [name, info] of serverState.entries()) {
        rows.push(`${name}  ${info.type}  ${info.status}  ${info.target}`);
      }
      return { stdout: `${rows.join('\n')}\n`, stderr: '' };
    }
    if (args[0] === 'mcp' && (args[1] === 'enable' || args[1] === 'disable')) {
      if (blockNextMutation) {
        blockNextMutation = false;
        await new Promise<void>((resolve) => {
          holdNextMutation = resolve;
        });
      }
      const targetName = args[2];
      const existing = serverState.get(targetName);
      if (!existing) throw new Error(`server not found: ${targetName}`);
      existing.status = args[1] === 'enable' ? 'enabled' : 'disabled';
      return { stdout: `Updated ${targetName}\n`, stderr: '' };
    }
    throw new Error(`unexpected command: ${args.join(' ')}`);
  };

  const app = express();
  app.use(express.json());
  app.use(
    '/api',
    createApiRouter({
      config: { agySettingsPath: '/nonexistent', processPerSession: false, allowedOrigins: [] } as unknown as ServerConfig,
      auth,
      acp: { getStatus: () => ({ connected: true, version: '1.5.24', serverName: 'test' }) } as unknown as AcpClient,
      cli,
      workspaces: { listTrusted: () => [] } as unknown as WorkspaceService,
      sessions: { getLearnedDefaults: () => ({}) } as unknown as SessionManager,
      updates: {
        isUpdating: () => isUpdatingFlag,
        isCliMaintenanceActive: () => isCliMaintenanceFlag,
      } as unknown as import('../server/update-service.js').UpdateService,
    })
  );

  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address() as { port: number };
  const base = `http://127.0.0.1:${addr.port}`;

  try {
    // Login to obtain a real session cookie for CSRF origin checks
    const loginRes = await fetch(`${base}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token }),
    });
    assert.equal(loginRes.status, 200);
    const cookieHeader = (loginRes.headers.get('set-cookie') || '').split(';')[0];
    assert.ok(cookieHeader.includes('agy_webui_session='));

    // 1. GET /api/mcp returns sanitized server list and caches subsequent call
    const listRes = await fetch(`${base}/api/mcp`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    assert.equal(listRes.status, 200);
    const listBody = (await listRes.json()) as {
      servers: Array<{ name: string; type: string; status: string; target: string }>;
      raw: string;
      parseFailed: boolean;
    };
    assert.equal(listBody.parseFailed, false);
    assert.equal(listBody.servers.length, 2);
    assert.equal(listBody.servers[0].target, 'https://mcp.context7.com/mcp?token=[REDACTED]');
    assert.equal(listBody.raw.includes('topsecret'), false);
    assert.equal(execCalls.length, 1);

    const cachedRes = await fetch(`${base}/api/mcp`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    assert.equal(cachedRes.status, 200);
    assert.equal(execCalls.length, 1, 'cached GET /api/mcp should not spawn CLI again within TTL');

    // 2. Flag-like invalid server name rejected with 400 before invoking CLI
    const badNameRes = await fetch(`${base}/api/mcp/-evil/enable`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
    });
    assert.equal(badNameRes.status, 400);
    assert.equal(execCalls.length, 1);

    // 3. Nonexistent server name rejected with 404 after live list check (never invokes enable/disable)
    const missingRes = await fetch(`${base}/api/mcp/does_not_exist/disable`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
    });
    assert.equal(missingRes.status, 404);
    assert.equal(execCalls.some((c) => c[1] === 'disable'), false);

    // 4. Cookie-authenticated write from untrusted Origin is blocked by enforceCookieWriteOrigin (403)
    const csrfRes = await fetch(`${base}/api/mcp/context7/disable`, {
      method: 'POST',
      headers: {
        Cookie: cookieHeader,
        Origin: 'https://evil.example',
      },
    });
    assert.equal(csrfRes.status, 403);
    assert.equal(serverState.get('context7')?.status, 'enabled');

    // 5. Same-origin Cookie write disables context7 and returns authoritative refreshed list
    const disableRes = await fetch(`${base}/api/mcp/context7/disable`, {
      method: 'POST',
      headers: {
        Cookie: cookieHeader,
        Origin: base,
      },
    });
    assert.equal(disableRes.status, 200);
    const disableBody = (await disableRes.json()) as {
      ok: boolean;
      server?: { name: string; status: string };
      servers: Array<{ name: string; status: string }>;
    };
    assert.equal(disableBody.ok, true);
    assert.equal(disableBody.server?.status, 'disabled');
    assert.equal(disableBody.servers.find((s) => s.name === 'context7')?.status, 'disabled');

    // 6. Maintenance locks return 503 for both WebUI update and CLI maintenance
    isUpdatingFlag = true;
    const updBlockedRes = await fetch(`${base}/api/mcp/context7/enable`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
    });
    assert.equal(updBlockedRes.status, 503);
    isUpdatingFlag = false;

    isCliMaintenanceFlag = true;
    const cliMaintListRes = await fetch(`${base}/api/mcp`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    assert.equal(cliMaintListRes.status, 503);
    isCliMaintenanceFlag = false;

    // 7. Unparseable list output fails closed with 502 on write attempts
    simulateUnparseable = true;
    const failClosedRes = await fetch(`${base}/api/mcp/context7/enable`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
    });
    assert.equal(failClosedRes.status, 502);
    simulateUnparseable = false;

    // 8. Concurrent mutation rejected with 409 and CliBridge.waitForIdle() waits for in-flight toggle
    blockNextMutation = true;
    const firstTogglePromise = fetch(`${base}/api/mcp/context7/enable`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
    });
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(await cli.waitForIdle(30), false, 'waitForIdle must report busy while MCP mutation is running');

    const secondToggleRes = await fetch(`${base}/api/mcp/fs/enable`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
    });
    assert.equal(secondToggleRes.status, 409);

    assert.ok(holdNextMutation, 'first mutation should be awaiting release');
    (holdNextMutation as unknown as () => void)();
    const firstToggleRes = await firstTogglePromise;
    assert.equal(firstToggleRes.status, 200);
    const firstToggleBody = (await firstToggleRes.json()) as { server?: { status: string } };
    assert.equal(firstToggleBody.server?.status, 'enabled');
    assert.equal(await cli.waitForIdle(200), true);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('P2-3: local customization scanner enforces symlink boundaries, redacts hook secrets, filters internal builtin skills, and supports SWR + CLI cross-check', async () => {
  const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-webui-p23-local-'));
  try {
    const geminiRoot = path.join(tmpRoot, '.gemini');
    const cliDir = path.join(geminiRoot, 'antigravity-cli');
    const configDir = path.join(geminiRoot, 'config');
    const pluginDir = path.join(configDir, 'plugins', 'polyglot-dev-kit');
    const outsideDir = path.join(tmpRoot, 'outside');
    const settingsPath = path.join(cliDir, 'settings.json');

    await fs.mkdir(path.join(cliDir, 'builtin', 'skills', 'visible-builtin'), { recursive: true });
    await fs.mkdir(path.join(cliDir, 'builtin', 'skills', 'hidden-monitor'), { recursive: true });
    await fs.mkdir(path.join(cliDir, 'builtin', 'contrib', 'skills', 'contrib-doc'), { recursive: true });
    await fs.mkdir(path.join(configDir, 'agents'), { recursive: true });
    await fs.mkdir(path.join(configDir, 'skills', 'global-helper'), { recursive: true });
    await fs.mkdir(path.join(pluginDir, 'agents'), { recursive: true });
    await fs.mkdir(path.join(pluginDir, 'skills', 'polyglot-verify'), { recursive: true });
    await fs.mkdir(outsideDir, { recursive: true });

    await fs.writeFile(settingsPath, JSON.stringify({ approvalMode: 'default' }), 'utf8');
    await fs.writeFile(
      path.join(outsideDir, 'secret-agent.md'),
      '---\nname: leaked-agent\ndescription: outside secret\n---\n',
      'utf8'
    );

    // YAML frontmatter parser checks (folded, literal, list, boolean)
    const parsedFm = parseSimpleYamlFrontmatter(
      [
        '---',
        'name: demo-skill',
        'description: >-',
        '  Line one',
        '  and line two.',
        'disable-model-invocation: true',
        'tools:',
        '  - read_file',
        '  - search_web',
        '---',
        '# Body',
      ].join('\n')
    );
    assert.equal(parsedFm.name, 'demo-skill');
    assert.equal(parsedFm.description, 'Line one and line two.');
    assert.equal(parsedFm['disable-model-invocation'], true);
    assert.deepEqual(parsedFm.tools, ['read_file', 'search_web']);

    // Built-in skills (one visible + manual-only, one hidden via disable-slash-command, one contrib)
    await fs.writeFile(
      path.join(cliDir, 'builtin', 'skills', 'visible-builtin', 'SKILL.md'),
      '---\nname: swarm\ndescription: >-\n  Run a swarm\ndisable-model-invocation: true\n---\n',
      'utf8'
    );
    await fs.writeFile(
      path.join(cliDir, 'builtin', 'skills', 'hidden-monitor', 'SKILL.md'),
      '---\nname: swarm_monitor\ndescription: Internal only\ndisable-slash-command: true\n---\n',
      'utf8'
    );
    await fs.writeFile(
      path.join(cliDir, 'builtin', 'contrib', 'skills', 'contrib-doc', 'SKILL.md'),
      '---\nname: document_deliverables\ndescription: Build docs\n---\n',
      'utf8'
    );

    // Global skill, global agent, global hook with secret token
    await fs.writeFile(
      path.join(configDir, 'skills', 'global-helper', 'SKILL.md'),
      '---\nname: global-helper\ndescription: User global skill\n---\n',
      'utf8'
    );
    await fs.writeFile(
      path.join(configDir, 'agents', 'local-auditor.md'),
      '---\nname: local-auditor\ndescription: Global auditor\nmodel: flash\ntools:\n  - read_file\n---\n',
      'utf8'
    );
    await fs.writeFile(
      path.join(configDir, 'hooks.json'),
      JSON.stringify({
        'global-guard': {
          PreToolUse: [
            {
              matcher: 'run_command',
              hooks: [{ type: 'command', command: 'node guard.mjs --api-key super_secret_123', timeout: 5 }],
            },
          ],
        },
      }),
      'utf8'
    );

    // Escaping symlink inside agents/ must be rejected by realpath containment
    try {
      await fs.symlink(path.join(outsideDir, 'secret-agent.md'), path.join(configDir, 'agents', 'escape.md'));
    } catch {
      // Ignore if host OS forbids unprivileged file symlinks
    }

    // Plugin skill, agent, and hook
    await fs.writeFile(
      path.join(pluginDir, 'skills', 'polyglot-verify', 'SKILL.md'),
      '---\nname: polyglot-verify\ndescription: Polyglot checks\n---\n',
      'utf8'
    );
    await fs.writeFile(
      path.join(pluginDir, 'agents', 'polyglot-code-reviewer.md'),
      '---\nname: polyglot-code-reviewer\ndescription: Java/Python/Go/TS reviewer\n---\n',
      'utf8'
    );
    await fs.writeFile(
      path.join(pluginDir, 'hooks.json'),
      JSON.stringify({
        'workspace-stack-detector': {
          SessionStart: [{ type: 'command', command: 'node ./scripts/detect-stack.mjs', timeout: 5 }],
        },
      }),
      'utf8'
    );

    const roots = resolveCustomizationRoots(settingsPath);
    const enabledPlugins = [{ name: 'polyglot-dev-kit', enabled: true, path: pluginDir }];

    const hooksRes = scanLocalHooks(roots, enabledPlugins, sanitizeMcpCommandOrUrl);
    const hooksList = (hooksRes.data as { hooks: Array<{ name: string; actions: Array<{ command: string; matcher?: string }> }> }).hooks;
    assert.equal(hooksList.length, 2);
    assert.equal(hooksList[0].actions[0].command.includes('super_secret_123'), false);
    assert.equal(hooksList[0].actions[0].command.includes('[REDACTED]'), true);
    assert.equal(hooksList[0].actions[0].matcher, 'run_command');
    assert.equal(hooksRes.response.includes('super_secret_123'), false);

    const agentsRes = scanLocalAgents(roots, enabledPlugins);
    const agentsList = (agentsRes.data as { agents: Array<{ name: string; source: string; plugin?: string }> }).agents;
    assert.deepEqual(
      agentsList.map((a) => a.name),
      ['local-auditor', 'polyglot-code-reviewer']
    );
    assert.equal(agentsList.some((a) => a.name === 'leaked-agent'), false, 'escaping symlink must not be read');

    const skillsRes = scanLocalSkills(roots, enabledPlugins);
    const skillsList = (skillsRes.data as { skills: Array<{ name: string; builtin: boolean; model_invocable: boolean }> }).skills;
    assert.deepEqual(
      skillsList.map((s) => s.name),
      ['document_deliverables', 'global-helper', 'polyglot-dev-kit:polyglot-verify', 'swarm']
    );
    assert.equal(skillsList.some((s) => s.name === 'swarm_monitor'), false, 'disable-slash-command builtin must be skipped');
    assert.equal(skillsList.find((s) => s.name === 'swarm')?.model_invocable, false);

    // CLI /hooks redaction helper strips tokens from CLI fallback payload too
    const sanitizedCliHooks = sanitizeCliHooksResult({
      command: 'hooks',
      status: 'SUCCESS',
      response: 'h1\tenabled\tPreToolUse\trun_command\tcommand\tenv GITHUB_TOKEN=ghp_abc node x.mjs\n',
      data: {
        hooks: [{ name: 'h1', enabled: true, actions: [{ event: 'PreToolUse', command: 'env GITHUB_TOKEN=ghp_abc node x.mjs' }] }],
      },
    });
    assert.equal(sanitizedCliHooks.response.includes('ghp_abc'), false);
    assert.equal(JSON.stringify(sanitizedCliHooks.data).includes('ghp_abc'), false);

    // CliBridge SWR + explicit source=cli escape hatch
    const cli = new CliBridge({
      agyBin: 'agy',
      agySettingsPath: settingsPath,
      quotaCacheTtlMs: 300_000,
      childEnv: process.env,
      proxySummary: 'direct',
    } as unknown as ServerConfig);

    let cliCalls: string[][] = [];
    (
      cli as unknown as {
        execAgy: (args: string[]) => Promise<{ stdout: string; stderr: string }>;
      }
    ).execAgy = async (args: string[]) => {
      cliCalls.push([...args]);
      if (args[0] === 'plugin' && args[1] === 'list') {
        return {
          stdout: JSON.stringify([{ name: 'polyglot-dev-kit', enabled: true, path: pluginDir, version: '1.0.0' }]),
          stderr: '',
        };
      }
      if (args[0] === '-p' && args[1] === '/hooks') {
        return {
          stdout: JSON.stringify({
            status: 'SUCCESS',
            response: 'cli-hook\tenabled\tSessionStart\t-\tcommand\tnode run.mjs --token cli_secret\n',
            command: {
              name: 'hooks',
              data: { hooks: [{ name: 'cli-hook', enabled: true, actions: [{ event: 'SessionStart', command: 'node run.mjs --token cli_secret' }] }] },
            },
          }),
          stderr: '',
        };
      }
      return { stdout: '', stderr: '' };
    };

    const localHooks = await cli.runInfoCommand('hooks');
    assert.equal(localHooks.source, 'local');
    assert.equal(cliCalls.length, 1, 'local hooks scan should only call plugin list --json once');

    // Expire infoCache entry manually and verify SWR returns stale immediately while refreshing in background
    const cacheMap = (cli as unknown as { infoCache: Map<string, { value: unknown; fetchedAt: number; expiresAt: number }> }).infoCache;
    const entry = cacheMap.get('hooks');
    assert.ok(entry);
    entry.expiresAt = Date.now() - 1000;
    const swrHooks = await cli.runInfoCommand('hooks');
    assert.equal(swrHooks.source, 'local');

    // Explicit source=cli runs official `agy -p /hooks` and redacts secrets
    cliCalls = [];
    const cliAuthHooks = await cli.runInfoCommand('hooks', true, false, 'cli');
    assert.equal(cliAuthHooks.source, 'cli');
    assert.equal(cliCalls.some((c) => c[0] === '-p' && c[1] === '/hooks'), true);
    assert.equal(cliAuthHooks.response.includes('cli_secret'), false);
    assert.equal(JSON.stringify(cliAuthHooks.data).includes('cli_secret'), false);
  } finally {
    await fs.rm(tmpRoot, { recursive: true, force: true });
  }
});

test('P2-3: Plugin toggle routes enforce name/existence validation, CSRF guard, maintenance/concurrency locks, and invalidate linked caches', async () => {
  assert.equal(isValidPluginName('polyglot-dev-kit'), true);
  assert.equal(isValidPluginName('-evil'), false);
  assert.equal(isValidPluginName('bad name'), false);
  assert.equal(parseAgyPluginListJson('[]').parseOk, true);
  assert.equal(parseAgyPluginListJson('not json').parseOk, false);

  const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-webui-p23-plugin-'));
  try {
    const cliDir = path.join(tmpRoot, '.gemini', 'antigravity-cli');
    const pluginDir = path.join(tmpRoot, '.gemini', 'config', 'plugins', 'polyglot-dev-kit');
    const settingsPath = path.join(cliDir, 'settings.json');
    await fs.mkdir(path.join(pluginDir, 'agents'), { recursive: true });
    await fs.mkdir(cliDir, { recursive: true });
    await fs.writeFile(settingsPath, '{}', 'utf8');
    await fs.writeFile(
      path.join(pluginDir, 'agents', 'polyglot-code-reviewer.md'),
      '---\nname: polyglot-code-reviewer\ndescription: Reviewer\n---\n',
      'utf8'
    );

    const token = 'strong-p23-plugin-token-12345678';
    const auth = new AuthService(token);
    let pluginEnabled = true;
    let blockNextToggle = false;
    let releaseToggle: (() => void) | null = null;
    let isUpdatingFlag = false;
    let isCliMaintenanceFlag = false;

    const cli = new CliBridge({
      agyBin: 'agy',
      agySettingsPath: settingsPath,
      quotaCacheTtlMs: 300_000,
      childEnv: process.env,
      proxySummary: 'direct',
    } as unknown as ServerConfig);

    (
      cli as unknown as {
        execAgy: (args: string[]) => Promise<{ stdout: string; stderr: string }>;
      }
    ).execAgy = async (args: string[]) => {
      if ((cli as unknown as { maintenanceBlocked: boolean }).maintenanceBlocked) {
        throw new Error('正在更新 Antigravity CLI，已暂停 CLI 查询');
      }
      if (args[0] === 'plugin' && args[1] === 'list' && args[2] === '--json') {
        return {
          stdout: JSON.stringify([
            {
              name: 'polyglot-dev-kit',
              enabled: pluginEnabled,
              version: '1.0.0',
              source: 'antigravity',
              path: pluginDir,
              skills: ['polyglot-verify'],
              agents: ['polyglot-code-reviewer'],
              hooks: ['workspace-stack-detector'],
            },
          ]),
          stderr: '',
        };
      }
      if (args[0] === 'plugin' && (args[1] === 'enable' || args[1] === 'disable')) {
        if (blockNextToggle) {
          blockNextToggle = false;
          await new Promise<void>((resolve) => {
            releaseToggle = resolve;
          });
        }
        if (args[2] !== 'polyglot-dev-kit') throw new Error('plugin not found');
        pluginEnabled = args[1] === 'enable';
        return { stdout: 'ok\n', stderr: '' };
      }
      throw new Error(`unexpected command: ${args.join(' ')}`);
    };

    const app = express();
    app.use(express.json());
    app.use(
      '/api',
      createApiRouter({
        config: { agySettingsPath: settingsPath, processPerSession: false, allowedOrigins: [] } as unknown as ServerConfig,
        auth,
        acp: { getStatus: () => ({ connected: true, version: '1.5.24', serverName: 'test' }) } as unknown as AcpClient,
        cli,
        workspaces: { listTrusted: () => [] } as unknown as WorkspaceService,
        sessions: { getLearnedDefaults: () => ({}) } as unknown as SessionManager,
        updates: {
          isUpdating: () => isUpdatingFlag,
          isCliMaintenanceActive: () => isCliMaintenanceFlag,
        } as unknown as import('../server/update-service.js').UpdateService,
      })
    );

    const server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const addr = server.address() as { port: number };
    const base = `http://127.0.0.1:${addr.port}`;

    try {
      const loginRes = await fetch(`${base}/api/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ token }),
      });
      const cookieHeader = (loginRes.headers.get('set-cookie') || '').split(';')[0];

      // 1. Agents initially includes polyglot-code-reviewer from enabled plugin
      const initialAgentsRes = await fetch(`${base}/api/cli/agents`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      assert.equal(initialAgentsRes.status, 200);
      const initialAgents = (await initialAgentsRes.json()) as { data?: { agents: Array<{ name: string }> } };
      assert.equal(initialAgents.data?.agents.length, 1);

      // 2. Invalid name -> 400; missing plugin -> 404; untrusted Cookie Origin -> 403
      assert.equal(
        (await fetch(`${base}/api/plugins/-bad/enable`, { method: 'POST', headers: { Authorization: `Bearer ${token}` } })).status,
        400
      );
      assert.equal(
        (await fetch(`${base}/api/plugins/missing-plugin/disable`, { method: 'POST', headers: { Authorization: `Bearer ${token}` } })).status,
        404
      );
      assert.equal(
        (
          await fetch(`${base}/api/plugins/polyglot-dev-kit/disable`, {
            method: 'POST',
            headers: { Cookie: cookieHeader, Origin: 'https://evil.example' },
          })
        ).status,
        403
      );

      // 3. Same-origin Cookie disable succeeds and invalidates linked agents cache immediately
      const disableRes = await fetch(`${base}/api/plugins/polyglot-dev-kit/disable`, {
        method: 'POST',
        headers: { Cookie: cookieHeader, Origin: base },
      });
      assert.equal(disableRes.status, 200);
      const disableBody = (await disableRes.json()) as { ok: boolean; plugin?: { enabled: boolean } };
      assert.equal(disableBody.ok, true);
      assert.equal(disableBody.plugin?.enabled, false);

      const postAgentsRes = await fetch(`${base}/api/cli/agents`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      const postAgents = (await postAgentsRes.json()) as { data?: { agents: Array<{ name: string }> } };
      assert.equal(postAgents.data?.agents.length, 0, 'disabling plugin must invalidate linked agents cache');

      // 4. Maintenance locks return 503
      isUpdatingFlag = true;
      assert.equal(
        (await fetch(`${base}/api/plugins/polyglot-dev-kit/enable`, { method: 'POST', headers: { Authorization: `Bearer ${token}` } })).status,
        503
      );
      isUpdatingFlag = false;
      isCliMaintenanceFlag = true;
      assert.equal(
        (await fetch(`${base}/api/plugins/polyglot-dev-kit/enable`, { method: 'POST', headers: { Authorization: `Bearer ${token}` } })).status,
        503
      );
      isCliMaintenanceFlag = false;

      // 5. Concurrent mutation lock returns 409 and waitForIdle waits until done
      blockNextToggle = true;
      const firstPromise = fetch(`${base}/api/plugins/polyglot-dev-kit/enable`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}` },
      });
      await new Promise((r) => setTimeout(r, 30));
      assert.equal(await cli.waitForIdle(30), false);
      const secondRes = await fetch(`${base}/api/plugins/polyglot-dev-kit/disable`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}` },
      });
      assert.equal(secondRes.status, 409);

      assert.ok(releaseToggle);
      (releaseToggle as unknown as () => void)();
      assert.equal((await firstPromise).status, 200);
      assert.equal(await cli.waitForIdle(200), true);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  } finally {
    await fs.rm(tmpRoot, { recursive: true, force: true });
  }
});

test('R32-01 & R32-02: MCP redacts standalone env vars and split JSON args in both target and raw; source=cli cannot bypass usage/credits cooldown', async () => {
  // R32-01a: Text table with unprefixed env vars (TOKEN=, SECRET=, API_KEY=, PASSWORD=) and quoted -H header
  const tableOut = [
    'NAME  TYPE   STATUS   COMMAND/URL',
    'env1  stdio  enabled  env TOKEN=tok_bare_123 SECRET=sec_bare_456 API_KEY=ak_789 PASSWORD=pw_000 -H "X-Custom: hdr_bare_val" node srv.js',
  ].join('\n');
  const parsedTable = parseAgyMcpListOutput(tableOut);
  assert.equal(parsedTable.parseFailed, false);
  for (const leak of ['tok_bare_123', 'sec_bare_456', 'ak_789', 'pw_000', 'hdr_bare_val']) {
    assert.equal(parsedTable.servers[0].target.includes(leak), false, `target must redact ${leak}`);
    assert.equal(parsedTable.raw.includes(leak), false, `raw must redact ${leak}`);
  }
  assert.ok(parsedTable.servers[0].target.includes('TOKEN=[REDACTED]'));
  assert.ok(parsedTable.servers[0].target.includes('SECRET=[REDACTED]'));
  assert.ok(parsedTable.servers[0].target.includes('API_KEY=[REDACTED]'));
  assert.ok(parsedTable.servers[0].target.includes('PASSWORD=[REDACTED]'));
  assert.ok(parsedTable.servers[0].target.includes('X-Custom: [REDACTED]'));

  // R32-01b: JSON output with split CLI secret flag/value pairs inside `args` must be redacted in BOTH raw and target
  const jsonSplitOut = JSON.stringify([
    {
      name: 'ctx7',
      type: 'stdio',
      status: 'enabled',
      command: 'npx',
      args: [
        '-y',
        '@upstash/context7-mcp',
        '--api-key',
        'ctx7_split_secret',
        '--token',
        'tok_split_secret',
        '--header',
        'X-Custom-Auth: hdr_split_secret',
        'TOKEN=env_split_secret',
      ],
    },
  ]);
  const parsedJson = parseAgyMcpListOutput(jsonSplitOut);
  assert.equal(parsedJson.parseFailed, false);
  assert.equal(parsedJson.servers.length, 1);
  for (const leak of ['ctx7_split_secret', 'tok_split_secret', 'hdr_split_secret', 'env_split_secret']) {
    assert.equal(parsedJson.servers[0].target.includes(leak), false, `JSON target must redact ${leak}`);
    assert.equal(parsedJson.raw.includes(leak), false, `JSON raw must redact ${leak}`);
  }
  assert.ok(parsedJson.raw.includes('"--api-key",\n      "[REDACTED]"'));

  // R33-01: Values containing spaces in quoted text assignments and JSON argv elements must be fully redacted
  const spacedTableOut = [
    'NAME  TYPE   STATUS   COMMAND/URL',
    'sp1   stdio  enabled  docker run -e "TOKEN=part1 secret_tail_a" -e \'SECRET=part2 secret_tail_b\' "--api-key=part3 secret_tail_c" "Authorization: Bearer part4 secret_tail_d" img',
  ].join('\n');
  const parsedSpacedTable = parseAgyMcpListOutput(spacedTableOut);
  assert.equal(parsedSpacedTable.parseFailed, false);
  for (const leak of ['part1', 'secret_tail_a', 'part2', 'secret_tail_b', 'part3', 'secret_tail_c', 'part4', 'secret_tail_d']) {
    assert.equal(parsedSpacedTable.servers[0].target.includes(leak), false, `spaced table target must redact ${leak}`);
    assert.equal(parsedSpacedTable.raw.includes(leak), false, `spaced table raw must redact ${leak}`);
  }
  assert.ok(parsedSpacedTable.servers[0].target.includes('"TOKEN=[REDACTED]"'));
  assert.ok(parsedSpacedTable.servers[0].target.includes("'SECRET=[REDACTED]'"));
  assert.ok(parsedSpacedTable.servers[0].target.includes('"--api-key=[REDACTED]"'));

  const spacedJsonOut = JSON.stringify({
    mcpServers: {
      // R33-02: Legitimate server name containing "token" inside mcpServers map must NOT be redacted as a secret field
      'token-helper': {
        command: 'docker',
        args: [
          'run',
          '-e',
          'TOKEN=json_part1 json_tail_1',
          '--env=API_KEY=json_part2 json_tail_2',
          '--api-key=json_part3 json_tail_3',
          'Authorization: Bearer json_part4 json_tail_4',
          'ghcr.io/example/mcp',
        ],
        env: { SECRET: 'env_val_secret' },
      },
      context7: {
        url: 'https://mcp.context7.com/mcp',
      },
    },
  });
  const parsedSpacedJson = parseAgyMcpListOutput(spacedJsonOut);
  assert.equal(parsedSpacedJson.parseFailed, false, 'mcpServers map with server name "token-helper" must parse cleanly');
  assert.equal(parsedSpacedJson.servers.length, 2);
  assert.deepEqual(
    parsedSpacedJson.servers.map((s) => s.name),
    ['token-helper', 'context7']
  );
  for (const leak of [
    'json_part1',
    'json_tail_1',
    'json_part2',
    'json_tail_2',
    'json_part3',
    'json_tail_3',
    'json_part4',
    'json_tail_4',
    'env_val_secret',
  ]) {
    assert.equal(parsedSpacedJson.servers[0].target.includes(leak), false, `spaced JSON target must redact ${leak}`);
    assert.equal(parsedSpacedJson.raw.includes(leak), false, `spaced JSON raw must redact ${leak}`);
  }
  assert.ok(parsedSpacedJson.raw.includes('"token-helper"'));
  assert.ok(parsedSpacedJson.raw.includes('"TOKEN=[REDACTED]"'));
  assert.ok(parsedSpacedJson.raw.includes('"--env=API_KEY=[REDACTED]"'));
  assert.ok(parsedSpacedJson.raw.includes('"--api-key=[REDACTED]"'));

  // R34-01: Unquoted sensitive option/env values containing embedded literal quotes must be redacted completely
  const literalQuoteTable = [
    'NAME  TYPE   STATUS   COMMAND/URL',
    'lq1   stdio  enabled  node srv.js --password=abc"tail_dq --api-key=foo\'tail_sq --token p"q\'tail_sp PASSWORD=x"y\'tail_env --password="a"tail_mid --header="X-Key: k\'tail_hdr"',
  ].join('\n');
  const parsedLitQuote = parseAgyMcpListOutput(literalQuoteTable);
  assert.equal(parsedLitQuote.parseFailed, false);
  for (const leak of ['tail_dq', 'tail_sq', 'tail_sp', 'tail_env', 'tail_mid', 'tail_hdr']) {
    assert.equal(parsedLitQuote.servers[0].target.includes(leak), false, `literal-quote target must redact ${leak}`);
    assert.equal(parsedLitQuote.raw.includes(leak), false, `literal-quote raw must redact ${leak}`);
  }
  assert.ok(parsedLitQuote.servers[0].target.includes('--password=[REDACTED]'));
  assert.ok(parsedLitQuote.servers[0].target.includes('--api-key=[REDACTED]'));
  assert.ok(parsedLitQuote.servers[0].target.includes('--token [REDACTED]'));
  assert.ok(parsedLitQuote.servers[0].target.includes('PASSWORD=[REDACTED]'));
  assert.ok(parsedLitQuote.servers[0].target.includes('--header="X-Key: [REDACTED]"'));

  // R35-01: Auth schemes adjacent to `:` (or spaces on either side of `:`) in flat text and split JSON args must redact credentials
  const colonLayoutTable = [
    'NAME  TYPE   STATUS   COMMAND/URL',
    'cl1   stdio  enabled  curl -H Authorization:Bearer cred_h_nospace -H Authorization : Bearer cred_h_spcolon --header=Authorization:Basic cred_heq_basic Authorization:Bearer cred_bare_nospace Authorization :Bearer cred_sp_nospace Authorization :cred_sp_val',
  ].join('\n');
  const parsedColonLayout = parseAgyMcpListOutput(colonLayoutTable);
  assert.equal(parsedColonLayout.parseFailed, false);
  for (const leak of [
    'cred_h_nospace',
    'cred_h_spcolon',
    'cred_heq_basic',
    'cred_bare_nospace',
    'cred_sp_nospace',
    'cred_sp_val',
  ]) {
    assert.equal(parsedColonLayout.servers[0].target.includes(leak), false, `colon-layout target must redact ${leak}`);
    assert.equal(parsedColonLayout.raw.includes(leak), false, `colon-layout raw must redact ${leak}`);
  }
  const splitSchemeJson = parseAgyMcpListOutput(
    JSON.stringify([
      {
        name: 'cl2',
        type: 'stdio',
        status: 'enabled',
        command: 'mcp-remote',
        args: ['-H', 'Authorization:Bearer', 'json_nospace_cred', 'Authorization:Basic', 'json_bare_basic'],
      },
    ])
  );
  assert.equal(splitSchemeJson.parseFailed, false);
  for (const leak of ['json_nospace_cred', 'json_bare_basic']) {
    assert.equal(splitSchemeJson.servers[0].target.includes(leak), false, `split-scheme JSON target must redact ${leak}`);
    assert.equal(splitSchemeJson.raw.includes(leak), false, `split-scheme JSON raw must redact ${leak}`);
  }

  // R36-01: Empty-value header (`-H X-Empty:`) followed by another `-H`/`--header` must preserve option boundary and redact the second header
  const consecutiveHeadersJson = parseAgyMcpListOutput(
    JSON.stringify([
      {
        name: 'ch1',
        type: 'stdio',
        status: 'enabled',
        command: 'mcp-remote',
        args: [
          '-H',
          'X-Empty:',
          '-H',
          'X-Custom-Auth: custom_secret_json_1',
          '-H',
          'Expect:',
          '--header',
          'X-Vendor-Key: custom_secret_json_2',
          '-H',
          'X-Empty-2:',
          '--header=X-Eq-Header: custom_secret_json_3',
          '-H',
          'X-Empty-3:',
          'Authorization:',
          'Bearer',
          'custom_secret_json_4',
          'https://mcp.example.com/mcp',
        ],
      },
    ])
  );
  assert.equal(consecutiveHeadersJson.parseFailed, false);
  for (const leak of [
    'custom_secret_json_1',
    'custom_secret_json_2',
    'custom_secret_json_3',
    'custom_secret_json_4',
  ]) {
    assert.equal(
      consecutiveHeadersJson.servers[0].target.includes(leak),
      false,
      `consecutive JSON headers target must redact ${leak}`
    );
    assert.equal(
      consecutiveHeadersJson.raw.includes(leak),
      false,
      `consecutive JSON headers raw must redact ${leak}`
    );
  }
  assert.ok(consecutiveHeadersJson.servers[0].target.includes('-H X-Empty: -H X-Custom-Auth: [REDACTED]'));
  assert.ok(consecutiveHeadersJson.servers[0].target.includes('https://mcp.example.com/mcp'));

  const consecutiveHeadersTable = parseAgyMcpListOutput(
    [
      'NAME  TYPE   STATUS   COMMAND/URL',
      'ch2   stdio  enabled  curl -H X-Empty: -H "X-Custom: custom_secret_txt_1" -H Expect: --header X-Other:custom_secret_txt_2 -H X-Blank: Authorization : Bearer custom_secret_txt_3 https://mcp.example.com/mcp',
    ].join('\n')
  );
  assert.equal(consecutiveHeadersTable.parseFailed, false);
  for (const leak of ['custom_secret_txt_1', 'custom_secret_txt_2', 'custom_secret_txt_3']) {
    assert.equal(
      consecutiveHeadersTable.servers[0].target.includes(leak),
      false,
      `consecutive table headers target must redact ${leak}`
    );
    assert.equal(
      consecutiveHeadersTable.raw.includes(leak),
      false,
      `consecutive table headers raw must redact ${leak}`
    );
  }
  assert.ok(consecutiveHeadersTable.servers[0].target.includes('-H X-Empty: -H "X-Custom: [REDACTED]"'));
  assert.ok(consecutiveHeadersTable.servers[0].target.includes('https://mcp.example.com/mcp'));

  // R37-01: RFC 6750 Bearer / header credentials shaped like CLI long/short options (e.g. `--bearer-secret`)
  // must be redacted in both split JSON args and flat text, without breaking empty-header boundaries or fail-closed scheme tails.
  const flagShapedCredJson = parseAgyMcpListOutput(
    JSON.stringify([
      {
        name: 'fsc1',
        type: 'stdio',
        status: 'enabled',
        command: 'mcp-remote',
        args: [
          '-H',
          'Authorization:Bearer',
          '--bearer-flag-json-1',
          '-H',
          'Authorization:',
          'Bearer',
          '--bearer-flag-json-2',
          '--header=Authorization:Bearer',
          '--bearer-flag-json-3',
          'Authorization:Bearer',
          '--bearer-flag-json-4',
          '-H',
          'X-Api-Key:',
          '--apikey-flag-json-5',
          '-H',
          'Authorization',
          ':',
          'Bearer',
          '--bearer-flag-json-6',
          '-H',
          'Authorization:Bearer',
          '-H',
          'X-Custom: fail_closed_json_7',
          '-H',
          'Authorization:Bearer',
          '--token',
          '-H',
          'X-Custom-2: fail_closed_json_8',
          'https://mcp.example.com/mcp',
        ],
      },
    ])
  );
  assert.equal(flagShapedCredJson.parseFailed, false);
  for (const leak of [
    '--bearer-flag-json-1',
    '--bearer-flag-json-2',
    '--bearer-flag-json-3',
    '--bearer-flag-json-4',
    '--apikey-flag-json-5',
    '--bearer-flag-json-6',
    'fail_closed_json_7',
    'fail_closed_json_8',
  ]) {
    assert.equal(
      flagShapedCredJson.servers[0].target.includes(leak),
      false,
      `flag-shaped JSON credential target must redact ${leak}`
    );
    assert.equal(
      flagShapedCredJson.raw.includes(leak),
      false,
      `flag-shaped JSON credential raw must redact ${leak}`
    );
  }
  assert.ok(flagShapedCredJson.servers[0].target.includes('https://mcp.example.com/mcp'));

  const flagShapedCredTable = parseAgyMcpListOutput(
    [
      'NAME  TYPE   STATUS   COMMAND/URL',
      'fsc2  stdio  enabled  curl -H Authorization:Bearer --bearer-flag-txt-1 -H Authorization: Bearer --bearer-flag-txt-2 -H Authorization : Bearer --bearer-flag-txt-3 --header=Authorization:Bearer --bearer-flag-txt-4 Authorization:Bearer --bearer-flag-txt-5 -H X-Api-Key: --apikey-flag-txt-6 -H Authorization:Bearer -H "X-Custom: fail_closed_txt_7" https://mcp.example.com/mcp',
    ].join('\n')
  );
  assert.equal(flagShapedCredTable.parseFailed, false);
  for (const leak of [
    '--bearer-flag-txt-1',
    '--bearer-flag-txt-2',
    '--bearer-flag-txt-3',
    '--bearer-flag-txt-4',
    '--bearer-flag-txt-5',
    '--apikey-flag-txt-6',
    'fail_closed_txt_7',
  ]) {
    assert.equal(
      flagShapedCredTable.servers[0].target.includes(leak),
      false,
      `flag-shaped table credential target must redact ${leak}`
    );
    assert.equal(
      flagShapedCredTable.raw.includes(leak),
      false,
      `flag-shaped table credential raw must redact ${leak}`
    );
  }
  assert.ok(flagShapedCredTable.servers[0].target.includes('https://mcp.example.com/mcp'));

  // R32-02: GET /api/cli/usage?refresh=1&source=cli and /credits?refresh=1&source=cli MUST still enforce 60s cooldown
  const token = 'strong-r3202-token-12345678';
  const auth = new AuthService(token);
  const cli = new CliBridge({
    agyBin: 'agy',
    agySettingsPath: '/nonexistent',
    quotaCacheTtlMs: 300_000,
    childEnv: process.env,
    proxySummary: 'direct',
  } as unknown as ServerConfig);

  let usageExecCount = 0;
  let creditsExecCount = 0;
  let hooksExecCount = 0;
  (
    cli as unknown as {
      execAgy: (args: string[]) => Promise<{ stdout: string; stderr: string }>;
    }
  ).execAgy = async (args: string[]) => {
    if (args[0] === '-p' && args[1] === '/usage') {
      usageExecCount += 1;
      return {
        stdout: JSON.stringify({ status: 'SUCCESS', response: 'ok', command: { name: 'usage', data: { groups: [] } } }),
        stderr: '',
      };
    }
    if (args[0] === '-p' && args[1] === '/credits') {
      creditsExecCount += 1;
      return {
        stdout: JSON.stringify({
          status: 'SUCCESS',
          response: 'ok',
          command: { name: 'credits', data: { remaining_credits: 500 } },
        }),
        stderr: '',
      };
    }
    if (args[0] === '-p' && args[1] === '/hooks') {
      hooksExecCount += 1;
      return {
        stdout: JSON.stringify({ status: 'SUCCESS', response: '', command: { name: 'hooks', data: { hooks: [] } } }),
        stderr: '',
      };
    }
    return { stdout: '', stderr: '' };
  };

  const app = express();
  app.use(express.json());
  app.use(
    '/api',
    createApiRouter({
      config: { agySettingsPath: '/nonexistent', processPerSession: false, allowedOrigins: [] } as unknown as ServerConfig,
      auth,
      acp: { getStatus: () => ({ connected: true, version: '1.5.28', serverName: 'test' }) } as unknown as AcpClient,
      cli,
      workspaces: { listTrusted: () => [] } as unknown as WorkspaceService,
      sessions: { getLearnedDefaults: () => ({}) } as unknown as SessionManager,
    })
  );

  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address() as { port: number };
  const base = `http://127.0.0.1:${addr.port}`;

  try {
    // First /usage populates cache; second /usage with refresh=1&source=cli within 60s MUST hit cooldown cache
    assert.equal((await fetch(`${base}/api/cli/usage?source=cli`, { headers: { Authorization: `Bearer ${token}` } })).status, 200);
    assert.equal(
      (await fetch(`${base}/api/cli/usage?refresh=1&source=cli`, { headers: { Authorization: `Bearer ${token}` } })).status,
      200
    );
    assert.equal(usageExecCount, 1, 'source=cli must not bypass 60s /usage cooldown');

    // Same for /credits and direct CliBridge.runInfoCommand('credits', true, false, 'cli')
    assert.equal((await fetch(`${base}/api/cli/credits?source=cli`, { headers: { Authorization: `Bearer ${token}` } })).status, 200);
    assert.equal(
      (await fetch(`${base}/api/cli/credits?refresh=1&source=cli`, { headers: { Authorization: `Bearer ${token}` } })).status,
      200
    );
    await cli.runInfoCommand('credits', true, false, 'cli');
    assert.equal(creditsExecCount, 1, 'source=cli must not bypass 60s /credits cooldown');

    // Supported local-fast command (/hooks) still honors explicit source=cli
    assert.equal((await fetch(`${base}/api/cli/hooks?source=cli`, { headers: { Authorization: `Bearer ${token}` } })).status, 200);
    assert.equal(hooksExecCount, 1, 'source=cli must still work for hooks');
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('P2-4: session outline, cross-page search, until jump slicing, validation, and live workspace trust enforcement', async () => {
  const { EventEmitter } = await import('node:events');
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-webui-p24-'));
  let workspaceTrusted = true;
  const norm = normalizeWorkspacePath(tmpDir);
  const wsInfo = { id: 'ws-p24', name: 'p24', path: tmpDir, normalizedPath: norm, exists: true, source: 'env' as const };
  const fakeWorkspaces = {
    listTrusted: () => (workspaceTrusted ? [wsInfo] : []),
    assertTrusted: () => {
      if (!workspaceTrusted) {
        throw new WorkspaceError('Workspace trust revoked', 403);
      }
      return wsInfo;
    },
  };

  const fakeAcp = Object.assign(new EventEmitter(), {
    async recycle() {},
    async request(method: string, params: Record<string, unknown>) {
      if (method === 'session/load') {
        const sid = String(params.sessionId);
        // Emit 25 user turns + 25 assistant turns = 50 messages spanning multiple pages
        for (let turn = 1; turn <= 25; turn++) {
          const userText =
            turn === 1
              ? `   第一轮问题   foo[bar](baz).*?   ${'长内容'.repeat(60)}`
              : turn === 3
                ? '请排查 foo[bar](baz).*? 的异常行为并检查 auth'
                : turn === 4
                  ? ''
                  : `第 ${turn} 轮提问：常规任务说明`;
          if (turn === 4) {
            fakeAcp.emit('notification', {
              method: 'session/update',
              params: {
                sessionId: sid,
                update: {
                  sessionUpdate: 'user_message_chunk',
                  content: { type: 'image', mimeType: 'image/png', data: 'iVBORw0KGgo=' },
                },
              },
            });
            fakeAcp.emit('notification', {
              method: 'session/update',
              params: {
                sessionId: sid,
                update: {
                  sessionUpdate: 'user_message_chunk',
                  content: { type: 'image', mimeType: 'image/png', data: 'iVBORw0KGgo=' },
                },
              },
            });
          } else {
            fakeAcp.emit('notification', {
              method: 'session/update',
              params: {
                sessionId: sid,
                update: {
                  sessionUpdate: 'user_message_chunk',
                  content: { type: 'text', text: userText },
                },
              },
            });
          }

          if (turn === 2) {
            fakeAcp.emit('notification', {
              method: 'session/update',
              params: {
                sessionId: sid,
                update: {
                  sessionUpdate: 'agent_thought_chunk',
                  content: { type: 'text', text: '仅出现在思考里的 unique_thought_marker 细节' },
                },
              },
            });
          }
          if (turn === 3) {
            fakeAcp.emit('notification', {
              method: 'session/update',
              params: {
                sessionId: sid,
                update: {
                  sessionUpdate: 'agent_thought_chunk',
                  content: { type: 'text', text: '思考里也提到 foo[bar](baz).*?' },
                },
              },
            });
            fakeAcp.emit('notification', {
              method: 'session/update',
              params: {
                sessionId: sid,
                update: {
                  sessionUpdate: 'tool_call',
                  toolCallId: 'tool-p24-turn3',
                  name: 'read_file',
                  title: 'Read special_tool_target.ts',
                  status: 'completed',
                  locations: [{ path: path.join(tmpDir, 'src/special_tool_target.ts'), line: 12 }],
                  rawInput: { path: 'src/special_tool_target.ts' },
                  rawOutput: { content: 'RAW_OUTPUT_ONLY_MARKER_SHOULD_NOT_SCAN '.repeat(200) },
                },
              },
            });
          }
          fakeAcp.emit('notification', {
            method: 'session/update',
            params: {
              sessionId: sid,
              update: {
                sessionUpdate: 'agent_message_chunk',
                content: {
                  type: 'text',
                  text:
                    turn === 3
                      ? '正文优先命中 foo[bar](baz).*? 以及第二次 foo[bar](baz).*? 排查结论'
                      : `第 ${turn} 轮助手回复`,
                },
              },
            },
          });
        }
        return { sessionId: sid, configOptions: [] };
      }
      return {};
    },
  });

  const token = 'strong-p24-token-12345678';
  const auth = new AuthService(token);
  const bootId = 'boot-p24-test';
  const mgr = new SessionManager(fakeAcp as never, fakeWorkspaces as never, { initialMetaWaitMs: 0, bootId });
  const app = express();
  app.use(express.json());
  app.use(
    '/api',
    createApiRouter({
      config: { agySettingsPath: '/nonexistent', processPerSession: false, allowedOrigins: [] } as unknown as ServerConfig,
      auth,
      acp: { getStatus: () => ({ connected: true, version: '1.5.28', serverName: 'test' }) } as unknown as AcpClient,
      cli: {} as unknown as CliBridge,
      workspaces: fakeWorkspaces as unknown as WorkspaceService,
      sessions: mgr,
      bootId,
    })
  );

  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address() as { port: number };
  const base = `http://127.0.0.1:${addr.port}`;
  const headers = { Authorization: `Bearer ${token}` };

  try {
    // 1. Load initial tail window (last 6 messages of 50)
    const initRes = await fetch(`${base}/api/sessions/sess-p24?cwd=${encodeURIComponent(tmpDir)}&limit=6`, { headers });
    assert.equal(initRes.status, 200);
    const snap = (await initRes.json()) as {
      messages: Array<{ id: string }>;
      totalMessages: number;
      hasMoreMessages: boolean;
      bootId?: string;
    };
    assert.equal(snap.totalMessages, 50);
    assert.equal(snap.messages.length, 6);
    assert.equal(snap.hasMoreMessages, true);
    assert.equal(snap.bootId, bootId);
    const oldestLoadedId = snap.messages[0].id;

    // 2. GET /api/sessions/:id/outline returns all 25 user turns with collapsed/truncated summaries & attachment fallback
    const outlineRes = await fetch(`${base}/api/sessions/sess-p24/outline`, { headers });
    assert.equal(outlineRes.status, 200);
    const outline = (await outlineRes.json()) as {
      totalMessages: number;
      totalTurns: number;
      items: Array<{ turnIndex: number; messageId: string; summary: string; attachmentCount?: number }>;
      bootId?: string;
    };
    assert.equal(outline.totalMessages, 50);
    assert.equal(outline.totalTurns, 25);
    assert.equal(outline.bootId, bootId);
    assert.equal(outline.items[0].turnIndex, 1);
    assert.ok(outline.items[0].summary.length <= 140);
    assert.ok(outline.items[0].summary.endsWith('…'));
    assert.ok(!outline.items[0].summary.includes('   '));
    assert.equal(outline.items[3].turnIndex, 4);
    assert.equal(outline.items[3].summary, '[图片 ×2]');
    assert.equal(outline.items[3].attachmentCount, 2);

    // 3. GET /api/sessions/:id/search validation (empty, >120 chars, invalid scope)
    assert.equal((await fetch(`${base}/api/sessions/sess-p24/search?q=`, { headers })).status, 400);
    assert.equal(
      (await fetch(`${base}/api/sessions/sess-p24/search?q=${'a'.repeat(121)}`, { headers })).status,
      400
    );
    assert.equal(
      (await fetch(`${base}/api/sessions/sess-p24/search?q=test&scope=invalid`, { headers })).status,
      400
    );

    // 4. Literal search with regex metacharacters (ReDoS-safe) + multi-block priority + scope + limit/truncation
    const regexNeedle = 'foo[bar](baz).*?';
    const searchAllRes = await fetch(
      `${base}/api/sessions/sess-p24/search?q=${encodeURIComponent(regexNeedle)}`,
      { headers }
    );
    assert.equal(searchAllRes.status, 200);
    const searchAll = (await searchAllRes.json()) as {
      totalMatches: number;
      truncated: boolean;
      matches: Array<{
        messageId: string;
        role: string;
        turnIndex: number;
        blockKind: string;
        matchCount: number;
        snippet: string;
        matchStart: number;
        matchLength: number;
      }>;
    };
    // Hits: turn 1 user, turn 3 user, turn 3 assistant (text + thought -> text prioritized, total count = 3)
    assert.equal(searchAll.totalMatches, 3);
    assert.equal(searchAll.truncated, false);
    const assistantHit = searchAll.matches.find((m) => m.role === 'assistant');
    assert.ok(assistantHit);
    assert.equal(assistantHit.turnIndex, 3);
    assert.equal(assistantHit.blockKind, 'text');
    assert.equal(assistantHit.matchCount, 3);
    assert.equal(
      assistantHit.snippet.slice(assistantHit.matchStart, assistantHit.matchStart + assistantHit.matchLength).toLowerCase(),
      regexNeedle.toLowerCase()
    );

    // Scope=user + limit=1 reports totalMatches=2 and truncated=true
    const searchUserRes = await fetch(
      `${base}/api/sessions/sess-p24/search?q=${encodeURIComponent(regexNeedle)}&scope=user&limit=1`,
      { headers }
    );
    const searchUser = (await searchUserRes.json()) as { totalMatches: number; truncated: boolean; matches: Array<{ role: string }> };
    assert.equal(searchUser.totalMatches, 2);
    assert.equal(searchUser.truncated, true);
    assert.equal(searchUser.matches.length, 1);
    assert.equal(searchUser.matches[0].role, 'user');

    // Thought-only hit & tool-path hit work; huge rawOutput is NOT scanned
    const thoughtHit = (await (
      await fetch(`${base}/api/sessions/sess-p24/search?q=unique_thought_marker`, { headers })
    ).json()) as { matches: Array<{ blockKind: string; turnIndex: number }> };
    assert.equal(thoughtHit.matches.length, 1);
    assert.equal(thoughtHit.matches[0].blockKind, 'thought');
    assert.equal(thoughtHit.matches[0].turnIndex, 2);

    const toolHit = (await (
      await fetch(`${base}/api/sessions/sess-p24/search?q=special_tool_target.ts`, { headers })
    ).json()) as { matches: Array<{ blockKind: string; turnIndex: number }> };
    assert.equal(toolHit.matches.length, 1);
    assert.equal(toolHit.matches[0].blockKind, 'tool');
    assert.equal(toolHit.matches[0].turnIndex, 3);

    const rawOutHit = (await (
      await fetch(`${base}/api/sessions/sess-p24/search?q=RAW_OUTPUT_ONLY_MARKER_SHOULD_NOT_SCAN`, { headers })
    ).json()) as { totalMatches: number };
    assert.equal(rawOutHit.totalMatches, 0);

    // 5a. Far jump (> 20 messages gap) returns a bounded O(1) 12-message centered window (`windowMode: 'around'`)
    const turn3UserId = outline.items[2].messageId; // index 4 (0-based), gap = 44 - 4 = 40 > 20
    const farJumpRes = await fetch(
      `${base}/api/sessions/sess-p24/messages?before=${encodeURIComponent(oldestLoadedId)}&until=${encodeURIComponent(turn3UserId)}`,
      { headers }
    );
    assert.equal(farJumpRes.status, 200);
    const farJumpPage = (await farJumpRes.json()) as {
      messages: Array<{ id: string; blocks: Array<{ kind: string; tool?: { detailOmitted?: boolean; rawOutput?: unknown } }> }>;
      hasMoreMessages: boolean;
      hasNewerMessages?: boolean;
      windowMode?: string;
      reachedTarget?: boolean;
      totalMessages: number;
    };
    assert.equal(farJumpPage.reachedTarget, true);
    assert.equal(farJumpPage.windowMode, 'around');
    assert.equal(farJumpPage.messages.length, 12); // indices 0..11 inclusive (4 before + target + 7 after)
    assert.equal(farJumpPage.messages[4].id, turn3UserId);
    assert.equal(farJumpPage.hasMoreMessages, false); // start=0
    assert.equal(farJumpPage.hasNewerMessages, true); // end=12 < 50
    const toolBlock = farJumpPage.messages
      .flatMap((m) => m.blocks)
      .find((b) => b.kind === 'tool' && b.tool);
    assert.equal(toolBlock?.tool?.detailOmitted, true);
    assert.equal(toolBlock?.tool?.rawOutput, undefined);

    // 5b. Near jump (<= 20 messages gap) stays contiguous and prepends target + 2 leading context messages
    const turn18UserId = outline.items[17].messageId; // index 34 (0-based), gap = 44 - 34 = 10 <= 20
    const nearJumpRes = await fetch(
      `${base}/api/sessions/sess-p24/messages?before=${encodeURIComponent(oldestLoadedId)}&until=${encodeURIComponent(turn18UserId)}`,
      { headers }
    );
    const nearJumpPage = (await nearJumpRes.json()) as {
      messages: Array<{ id: string }>;
      windowMode?: string;
      direction?: string;
      hasMoreMessages: boolean;
      hasNewerMessages?: boolean;
      reachedTarget?: boolean;
    };
    assert.equal(nearJumpPage.reachedTarget, true);
    assert.equal(nearJumpPage.windowMode, 'contiguous');
    assert.equal(nearJumpPage.direction, 'before');
    assert.equal(nearJumpPage.hasMoreMessages, true);
    assert.equal(nearJumpPage.hasNewerMessages, false);
    assert.equal(nearJumpPage.messages.length, 12); // indices 32..43 inclusive
    assert.equal(nearJumpPage.messages[2].id, turn18UserId);

    // 5c. From detached window [0..11], near forward jump (<= 20) appends contiguously, far forward jumps to tail
    const detachedFirstId = farJumpPage.messages[0].id;
    const detachedLastId = farJumpPage.messages[farJumpPage.messages.length - 1].id; // index 11
    const turn10UserId = outline.items[9].messageId; // index 18 (18 - 11 = 7 <= 20)
    const forwardNearRes = await fetch(
      `${base}/api/sessions/sess-p24/messages?before=${encodeURIComponent(detachedFirstId)}&after=${encodeURIComponent(detachedLastId)}&until=${encodeURIComponent(turn10UserId)}`,
      { headers }
    );
    const forwardNearPage = (await forwardNearRes.json()) as {
      messages: Array<{ id: string }>;
      windowMode?: string;
      direction?: string;
      hasMoreMessages: boolean;
      hasNewerMessages?: boolean;
      reachedTarget?: boolean;
    };
    assert.equal(forwardNearPage.reachedTarget, true);
    assert.equal(forwardNearPage.windowMode, 'contiguous');
    assert.equal(forwardNearPage.direction, 'after');
    assert.equal(forwardNearPage.hasMoreMessages, false);
    assert.equal(forwardNearPage.hasNewerMessages, true);
    assert.ok(forwardNearPage.messages.some((m) => m.id === turn10UserId));

    // Far forward jump near tail (turn 24 -> index 46) returns centered window reaching end with hasNewerMessages=false
    const turn24UserId = outline.items[23].messageId;
    const forwardFarRes = await fetch(
      `${base}/api/sessions/sess-p24/messages?before=${encodeURIComponent(detachedFirstId)}&after=${encodeURIComponent(detachedLastId)}&until=${encodeURIComponent(turn24UserId)}`,
      { headers }
    );
    const forwardFarPage = (await forwardFarRes.json()) as {
      messages: Array<{ id: string }>;
      windowMode?: string;
      hasMoreMessages: boolean;
      hasNewerMessages?: boolean;
      reachedTarget?: boolean;
    };
    assert.equal(forwardFarPage.reachedTarget, true);
    assert.equal(forwardFarPage.windowMode, 'around');
    assert.equal(forwardFarPage.messages.length, 12); // indices 38..49
    assert.equal(forwardFarPage.hasMoreMessages, true);
    assert.equal(forwardFarPage.hasNewerMessages, false);

    // 5d. Downward paging via `after=<id>&limit=10` returns next 10 messages symmetrically
    const afterRes = await fetch(
      `${base}/api/sessions/sess-p24/messages?after=${encodeURIComponent(detachedLastId)}&limit=10`,
      { headers }
    );
    assert.equal(afterRes.status, 200);
    const afterPage = (await afterRes.json()) as {
      messages: Array<{ id: string }>;
      direction?: string;
      hasNewerMessages?: boolean;
    };
    assert.equal(afterPage.direction, 'after');
    assert.equal(afterPage.messages.length, 10);
    assert.equal(afterPage.hasNewerMessages, true);

    // Target already inside loaded window returns empty messages with reachedTarget=true
    const alreadyLoadedRes = await fetch(
      `${base}/api/sessions/sess-p24/messages?before=${encodeURIComponent(oldestLoadedId)}&until=${encodeURIComponent(snap.messages[2].id)}`,
      { headers }
    );
    const alreadyLoadedPage = (await alreadyLoadedRes.json()) as { messages: unknown[]; reachedTarget?: boolean };
    assert.equal(alreadyLoadedPage.messages.length, 0);
    assert.equal(alreadyLoadedPage.reachedTarget, true);

    // Unknown cursor returns cursorExpired=true (both until and after)
    const expiredRes = await fetch(
      `${base}/api/sessions/sess-p24/messages?before=${encodeURIComponent(oldestLoadedId)}&until=nonexistent-id`,
      { headers }
    );
    const expiredPage = (await expiredRes.json()) as { cursorExpired?: boolean; reachedTarget?: boolean };
    assert.equal(expiredPage.cursorExpired, true);
    assert.equal(expiredPage.reachedTarget, false);

    const expiredAfterRes = await fetch(
      `${base}/api/sessions/sess-p24/messages?after=nonexistent-id&limit=10`,
      { headers }
    );
    assert.equal(((await expiredAfterRes.json()) as { cursorExpired?: boolean }).cursorExpired, true);

    // 6. Live workspace trust revocation blocks outline, search, until jump, and after paging with 403
    workspaceTrusted = false;
    assert.equal((await fetch(`${base}/api/sessions/sess-p24/outline`, { headers })).status, 403);
    assert.equal((await fetch(`${base}/api/sessions/sess-p24/search?q=test`, { headers })).status, 403);
    assert.equal(
      (
        await fetch(
          `${base}/api/sessions/sess-p24/messages?before=${encodeURIComponent(oldestLoadedId)}&until=${encodeURIComponent(turn3UserId)}`,
          { headers }
        )
      ).status,
      403
    );
    assert.equal(
      (await fetch(`${base}/api/sessions/sess-p24/messages?after=${encodeURIComponent(detachedLastId)}&limit=10`, { headers })).status,
      403
    );
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
});

test('R49-02 & R50-02: post-HTTP and new-session subscribe snapshots close HTTP->WS gaps without message loss or duplication', async () => {
  const { EventEmitter } = await import('node:events');
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-webui-r4902-'));
  try {
    let createdCounter = 0;
    const sid = 'sess-r4902-gap';
    let resolvePrompt!: (val: unknown) => void;

    const fakeAcp = Object.assign(new EventEmitter(), {
      async recycle() {},
      async request(method: string) {
        if (method === 'session/new') {
          createdCounter += 1;
          return {
            sessionId: createdCounter === 1 ? sid : `sess-r5002-new-${createdCounter}`,
            configOptions: [],
          };
        }
        if (method === 'session/prompt') {
          return await new Promise((r) => {
            resolvePrompt = r;
          });
        }
        return {};
      },
    });
    const norm = normalizeWorkspacePath(tmpDir);
    const fakeWorkspaces = {
      listTrusted: () => [{ id: 'ws-r49', name: 'tmp', path: tmpDir, normalizedPath: norm, exists: true, source: 'env' as const }],
      assertTrusted: () => ({ id: 'ws-r49', name: 'tmp', path: tmpDir, normalizedPath: norm, exists: true, source: 'env' as const }),
    };

    const mgr = new SessionManager(fakeAcp as never, fakeWorkspaces as never, {
      initialMetaWaitMs: 0,
      bootId: 'boot-r4902',
    });
    await mgr.createSession(tmpDir);

    const makeMockClient = () => {
      const tracker = new SessionStateVersionTracker();
      tracker.syncBootId('boot-r4902');
      let clientSnap: ClientSessionSnapshot | null = null;
      const frames: ServerWsMessage[] = [];
      const ws = {
        OPEN: WebSocket.OPEN,
        readyState: WebSocket.OPEN,
        send: (raw: string) => {
          const msg = JSON.parse(raw) as ServerWsMessage;
          frames.push(msg);
          if (msg.type === 'session_snapshot') {
            if (!tracker.shouldApplySnapshot(msg.snapshot.sessionId, msg.snapshot.stateVersion, msg.bootId ?? msg.snapshot.bootId)) {
              return;
            }
            clientSnap = mergeIncomingSessionSnapshot(clientSnap, msg.snapshot);
          } else if (msg.type === 'session_delta' && clientSnap && clientSnap.sessionId === msg.sessionId) {
            if (msg.patch.kind === 'running_state') {
              if (!tracker.shouldApplyDelta(msg.sessionId, msg.patch.stateVersion, msg.bootId)) return;
            }
            clientSnap = applySessionDelta(clientSnap, msg.patch);
          }
        },
        close: () => {},
      };
      return {
        ws,
        frames,
        applyHttpSnapshot: (snap: ClientSessionSnapshot) => {
          assert.equal(tracker.shouldApplySnapshot(snap.sessionId, snap.stateVersion, snap.bootId), true);
          clientSnap = snap;
        },
        applyPromptAck: (ack: { message: ChatMessage; stateVersion?: number; bootId?: string; fromWs?: boolean }) => {
          if (!clientSnap) return;
          const sidCurr = clientSnap.sessionId;
          const shouldApplyRunning = shouldApplyRunningFromPromptAck(tracker, sidCurr, ack);
          let next = applySessionDelta(clientSnap, { kind: 'message_append', message: ack.message });
          if (shouldApplyRunning) {
            next = applySessionDelta(next, {
              kind: 'running_state',
              isRunning: true,
              lastError: null,
              stateVersion: ack.stateVersion,
              turnStartedAt: next.turnStartedAt || ack.message.timestamp,
            });
          }
          clientSnap = next;
        },
        getSnap: () => clientSnap,
      };
    };

    const getAssistantTexts = (snap: ClientSessionSnapshot | null) =>
      (snap?.messages || [])
        .filter((m) => m.role === 'assistant')
        .map((m) =>
          m.blocks
            .filter((b): b is { id: string; kind: 'text'; text: string } => b.kind === 'text')
            .map((b) => b.text)
            .join('')
        );

    // Subcase 1: HTTP snapshot sees "AAA", gap emits "BBB", WS subscribes without skipSnapshot, then "CCC" + end_turn
    const turn1 = await mgr.acceptAndStartPrompt(sid, 'turn 1');
    fakeAcp.emit('notification', {
      method: 'session/update',
      params: { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'AAA' } } },
    });

    const client1 = makeMockClient();
    const httpSnap1 = await mgr.loadOrGetSession(sid, tmpDir, false, undefined, 30);
    client1.applyHttpSnapshot(httpSnap1);

    // Emit "BBB" in the HTTP->WS subscribe gap
    fakeAcp.emit('notification', {
      method: 'session/update',
      params: { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'BBB' } } },
    });

    // Subscribe with default skipSnapshot=false (matching fixed openSession / refreshBootstrap)
    await mgr.subscribe(client1.ws as never, sid, false, undefined, 30);

    // Emit "CCC" and complete turn after subscribe
    fakeAcp.emit('notification', {
      method: 'session/update',
      params: { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'CCC' } } },
    });
    resolvePrompt({ stopReason: 'end_turn' });
    await turn1.completion;

    const finalSnap1 = client1.getSnap();
    assert.ok(finalSnap1);
    assert.equal(finalSnap1.isRunning, false);
    const assistantMsg1 = finalSnap1.messages.filter((m) => m.role === 'assistant');
    assert.equal(assistantMsg1.length, 1);
    const text1 = assistantMsg1[0].blocks
      .filter((b): b is { id: string; kind: 'text'; text: string } => b.kind === 'text')
      .map((b) => b.text)
      .join('');
    assert.equal(text1, 'AAABBBCCC', 'Client must recover gap delta BBB without duplicating AAA');
    mgr.unsubscribe(client1.ws as never, sid);

    // Subcase 2: HTTP snapshot taken before any assistant message; gap creates reply AND finishes turn before subscribe
    const turn2 = await mgr.acceptAndStartPrompt(sid, 'turn 2');
    const client2 = makeMockClient();
    const httpSnap2 = await mgr.loadOrGetSession(sid, tmpDir, false, undefined, 30);
    client2.applyHttpSnapshot(httpSnap2);
    assert.equal(httpSnap2.isRunning, true);

    fakeAcp.emit('notification', {
      method: 'session/update',
      params: { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Gap reply' } } },
    });
    resolvePrompt({ stopReason: 'end_turn' });
    await turn2.completion;

    await mgr.subscribe(client2.ws as never, sid, false, undefined, 30);
    const finalSnap2 = client2.getSnap();
    assert.ok(finalSnap2);
    assert.equal(finalSnap2.isRunning, false, 'Client must observe turn completion that happened during gap');
    const assistantMsgs2 = finalSnap2.messages.filter((m) => m.role === 'assistant');
    assert.equal(assistantMsgs2.length, 2);
    const text2 = assistantMsgs2[1].blocks
      .filter((b): b is { id: string; kind: 'text'; text: string } => b.kind === 'text')
      .map((b) => b.text)
      .join('');
    assert.equal(text2, 'Gap reply');

    // R50-02 Subcase 3a: Brand-new session where HTTP POST /prompt + entire turn (AAA, BBB, end_turn)
    // complete BEFORE delayed initial WS subscribe reaches server -> client recovers AAABBB & isRunning=false
    const created3a = await mgr.createSession(tmpDir);
    const client3a = makeMockClient();
    client3a.applyHttpSnapshot(created3a);
    const turn3a = await mgr.acceptAndStartPrompt(created3a.sessionId, 'first prompt 3a', undefined, undefined, 'cmid-3a');
    client3a.applyPromptAck({
      message: turn3a.message,
      stateVersion: turn3a.stateVersion,
      bootId: 'boot-r4902',
    });
    assert.equal(client3a.getSnap()?.isRunning, true);

    // Entire assistant reply completes while WS subscribe is still delayed in transit
    fakeAcp.emit('notification', {
      method: 'session/update',
      params: { sessionId: created3a.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'AAA' } } },
    });
    fakeAcp.emit('notification', {
      method: 'session/update',
      params: { sessionId: created3a.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'BBB' } } },
    });
    resolvePrompt({ stopReason: 'end_turn' });
    await turn3a.completion;

    // Delayed first subscribe arrives (skipSnapshot=false), followed by post-ACK subscribe (skipSnapshot=true)
    await mgr.subscribe(client3a.ws as never, created3a.sessionId, false, undefined, 30);
    await mgr.subscribe(client3a.ws as never, created3a.sessionId, true, undefined, 30);

    const final3a = client3a.getSnap();
    assert.ok(final3a);
    assert.equal(final3a.isRunning, false);
    assert.equal(final3a.messages.filter((m) => m.role === 'user').length, 1);
    assert.deepEqual(getAssistantTexts(final3a), ['AAABBB']);
    mgr.unsubscribe(client3a.ws as never, created3a.sessionId);

    // R50-02 Subcase 3b: Brand-new session where first chunk AAA arrives BEFORE delayed WS subscribe,
    // and BBB + end_turn arrive AFTER subscribe -> client recovers AAA, appends BBB, and finishes cleanly
    const created3b = await mgr.createSession(tmpDir);
    const client3b = makeMockClient();
    client3b.applyHttpSnapshot(created3b);
    const turn3b = await mgr.acceptAndStartPrompt(created3b.sessionId, 'first prompt 3b', undefined, undefined, 'cmid-3b');
    client3b.applyPromptAck({
      message: turn3b.message,
      stateVersion: turn3b.stateVersion,
      bootId: 'boot-r4902',
    });

    fakeAcp.emit('notification', {
      method: 'session/update',
      params: { sessionId: created3b.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'AAA' } } },
    });

    // Delayed first subscribe arrives mid-turn (skipSnapshot=false)
    await mgr.subscribe(client3b.ws as never, created3b.sessionId, false, undefined, 30);
    await mgr.subscribe(client3b.ws as never, created3b.sessionId, true, undefined, 30);

    fakeAcp.emit('notification', {
      method: 'session/update',
      params: { sessionId: created3b.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'BBB' } } },
    });
    resolvePrompt({ stopReason: 'end_turn' });
    await turn3b.completion;

    const final3b = client3b.getSnap();
    assert.ok(final3b);
    assert.equal(final3b.isRunning, false);
    assert.equal(final3b.messages.filter((m) => m.role === 'user').length, 1);
    assert.deepEqual(getAssistantTexts(final3b), ['AAABBB']);
    mgr.unsubscribe(client3b.ws as never, created3b.sessionId);

    // R50-02 Subcase 3c: Delayed HTTP 202 ACK arrives AFTER WS subscribe snapshot (turn already completed)
    // -> must NOT duplicate user message and must NOT revert isRunning back to true
    const created3c = await mgr.createSession(tmpDir);
    const client3c = makeMockClient();
    client3c.applyHttpSnapshot(created3c);
    const turn3c = await mgr.acceptAndStartPrompt(created3c.sessionId, 'first prompt 3c', undefined, undefined, 'cmid-3c');
    fakeAcp.emit('notification', {
      method: 'session/update',
      params: { sessionId: created3c.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'AAABBB' } } },
    });
    resolvePrompt({ stopReason: 'end_turn' });
    await turn3c.completion;

    await mgr.subscribe(client3c.ws as never, created3c.sessionId, false, undefined, 30);
    // Late HTTP 202 ACK arrives after v=2 completed snapshot
    client3c.applyPromptAck({
      message: turn3c.message,
      stateVersion: turn3c.stateVersion,
      bootId: 'boot-r4902',
    });
    const final3c = client3c.getSnap();
    assert.ok(final3c);
    assert.equal(final3c.isRunning, false);
    assert.equal(final3c.messages.filter((m) => m.role === 'user').length, 1);
    assert.deepEqual(getAssistantTexts(final3c), ['AAABBB']);
    mgr.unsubscribe(client3c.ws as never, created3c.sessionId);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('P3-2: SessionManager.forkSession & POST /api/sessions/:id/fork enforce trust, running 409, per-turn _meta, idempotency, CSRF, maintenance lock, and per-session WS limits', async () => {
  const { EventEmitter } = await import('node:events');
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-webui-p32-fork-'));
  const settingsPath = path.join(tmpDir, 'settings.json');
  const wsDir = path.join(tmpDir, 'repo-fork');
  const fallbackDir = path.join(tmpDir, 'fallback-root');
  await fs.mkdir(wsDir, { recursive: true });
  await fs.mkdir(fallbackDir, { recursive: true });
  await fs.writeFile(settingsPath, JSON.stringify({ trustedWorkspaces: [wsDir] }), 'utf8');

  try {
    const parentId = '11111111-1111-4111-8111-111111111111';
    const forkCalls: Array<Record<string, unknown>> = [];
    const setModeCalls: Array<Record<string, unknown>> = [];
    let forkCounter = 0;
    let simulateForkUnsupported = false;
    const forkHistories = new Map<string, Array<{ role: 'user' | 'assistant'; text: string; stepId?: string }>>();
    const pendingPromptResolvers: Array<(v: unknown) => void> = [];
    const flushPendingPrompts = (result: unknown = { stopReason: 'end_turn' }) => {
      while (pendingPromptResolvers.length > 0) {
        pendingPromptResolvers.shift()?.(result);
      }
    };
    const promptOrderLog: Array<{ method: string; sessionId?: string; modeId?: string }> = [];

    const fakeAcp = Object.assign(new EventEmitter(), {
      getStatus: () => ({ connected: true, version: '1.5.32', serverName: 'mock-acp', stderrTail: [] }),
      async recycle() {},
      async request(method: string, params: Record<string, unknown> = {}) {
        if (method === 'session/load') {
          const sid = String(params.sessionId || '');
          const entries =
            sid === parentId
              ? [
                  { role: 'user' as const, text: 'Turn 1 question' },
                  { role: 'assistant' as const, text: 'Turn 1 answer', stepId: 'step-3' },
                  { role: 'user' as const, text: 'Turn 2 question' },
                  { role: 'assistant' as const, text: 'Turn 2 answer', stepId: 'step-7' },
                ]
              : forkHistories.get(sid) || [];
          for (const item of entries) {
            if (item.role === 'user') {
              fakeAcp.emit('notification', {
                method: 'session/update',
                params: {
                  sessionId: sid,
                  update: { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: item.text } },
                },
              });
            } else {
              fakeAcp.emit('notification', {
                method: 'session/update',
                params: {
                  sessionId: sid,
                  update: {
                    sessionUpdate: 'agent_thought_chunk',
                    messageId: item.stepId ? item.stepId.replace(/\d+$/, (n) => String(Math.max(1, Number(n) - 1))) : undefined,
                    content: { type: 'text', text: 'thinking...' },
                  },
                },
              });
              fakeAcp.emit('notification', {
                method: 'session/update',
                params: {
                  sessionId: sid,
                  update: {
                    sessionUpdate: 'agent_message_chunk',
                    messageId: item.stepId,
                    content: { type: 'text', text: item.text },
                  },
                },
              });
            }
          }
          fakeAcp.emit('notification', {
            method: 'session/update',
            params: {
              sessionId: sid,
              update: { sessionUpdate: 'session_info_update', title: sid === parentId ? 'Original Session' : '' },
            },
          });
          return {
            sessionId: sid,
            modes: {
              currentModeId: 'accept-edits',
              availableModes: [
                { id: 'default', name: 'Default' },
                { id: 'accept-edits', name: 'Accept edits' },
                { id: 'plan', name: 'Plan' },
              ],
            },
            configOptions: [
              {
                id: 'model',
                name: 'Model',
                category: 'model',
                type: 'select',
                currentValue: 'gemini-4-neon',
                options: [
                  { value: 'gemini-4-neon', name: 'Gemini 4 Neon' },
                  { value: 'claude-opus-5-5', name: 'Claude Opus 5.5' },
                ],
              },
              {
                id: 'thought_level',
                name: 'Thinking Level',
                category: 'thought_level',
                type: 'select',
                currentValue: 'high',
                options: [
                  { value: 'medium', name: 'Medium' },
                  { value: 'high', name: 'High' },
                ],
              },
            ],
          };
        }
        if (method === 'session/fork') {
          if (simulateForkUnsupported) {
            const err = new Error('Method not found: session/fork') as Error & { code?: number };
            err.code = -32601;
            throw err;
          }
          forkCalls.push(params);
          const meta = params._meta as { jetbrains?: { air?: { fork?: { messageId?: string } } } } | undefined;
          const targetStep = meta?.jetbrains?.air?.fork?.messageId;
          const newSid = `22222222-2222-4222-8222-00000000000${++forkCounter}`;
          if (targetStep === 'step-3') {
            forkHistories.set(newSid, [
              { role: 'user', text: 'Turn 1 question' },
              { role: 'assistant', text: 'Turn 1 answer', stepId: 'step-3' },
            ]);
          } else {
            forkHistories.set(newSid, [
              { role: 'user', text: 'Turn 1 question' },
              { role: 'assistant', text: 'Turn 1 answer', stepId: 'step-3' },
              { role: 'user', text: 'Turn 2 question' },
              { role: 'assistant', text: 'Turn 2 answer', stepId: 'step-7' },
            ]);
          }
          return { sessionId: newSid };
        }
        if (method === 'session/set_config_option') {
          return {};
        }
        if (method === 'session/set_mode') {
          setModeCalls.push(params);
          promptOrderLog.push({
            method: 'session/set_mode',
            sessionId: typeof params.sessionId === 'string' ? params.sessionId : undefined,
            modeId: typeof params.modeId === 'string' ? params.modeId : undefined,
          });
          return {};
        }
        if (method === 'session/prompt') {
          promptOrderLog.push({
            method: 'session/prompt',
            sessionId: typeof params.sessionId === 'string' ? params.sessionId : undefined,
          });
          return new Promise((resolve) => {
            pendingPromptResolvers.push(resolve);
          });
        }
        return {};
      },
    });

    const cfg = {
      host: '127.0.0.1',
      port: 0,
      authToken: 'test-token-p32-fork-0001',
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
      projectRoot: fallbackDir,
      runtimeRoot: fallbackDir,
      clientDistDir: fallbackDir,
    } as unknown as ServerConfig;

    const workspaces = new WorkspaceService(cfg);
    const mgr = new SessionManager(fakeAcp as never, workspaces, {
      initialMetaWaitMs: 0,
      bootId: 'boot-p32',
    });

    // 1) Replay captures latest step-keyed acpMessageId on every assistant turn
    const loadedParent = await mgr.loadOrGetSession(parentId, wsDir, false);
    assert.equal(loadedParent.messages.length, 4);
    assert.equal(loadedParent.messages[1].acpMessageId, 'step-3');
    assert.equal(loadedParent.messages[3].acpMessageId, 'step-7');

    // Live streaming also emits message_meta_update when acpMessageId advances
    const liveState = makeEmptyManagedState({ sessionId: 'live-step-check', cwd: wsDir });
    const livePatches1 = applyAcpSessionUpdate(liveState, {
      sessionUpdate: 'agent_thought_chunk',
      messageId: 'step-10',
      content: { type: 'text', text: 'plan' },
    });
    assert.equal(liveState.messages[0]?.acpMessageId, 'step-10');
    assert.equal(livePatches1.some((p) => p.kind === 'message_append' && p.message.acpMessageId === 'step-10'), true);
    const livePatches2 = applyAcpSessionUpdate(liveState, {
      sessionUpdate: 'agent_message_chunk',
      messageId: 'step-12',
      content: { type: 'text', text: 'answer' },
    });
    assert.equal(liveState.messages[0]?.acpMessageId, 'step-12');
    assert.equal(
      livePatches2.some(
        (p) => p.kind === 'message_meta_update' && p.messageMeta?.acpMessageId === 'step-12'
      ),
      true
    );

    // 2) Express route tests (tail fork, per-turn fork, idempotency, invalid messageId, 409 running, 503 maintenance, 403 CSRF, 403 untrusted)
    const auth = new AuthService(cfg.authToken);
    let isUpdating = false;
    const fakeUpdates = {
      isUpdating: () => isUpdating,
      isCliMaintenanceActive: () => false,
    };
    const app = express();
    app.use(express.json());
    app.use(
      '/api',
      createApiRouter({
        config: cfg,
        auth,
        acp: fakeAcp as never,
        workspaces,
        sessions: mgr,
        cli: {} as never,
        updates: fakeUpdates as never,
        bootId: 'boot-p32',
      })
    );
    const srv = await new Promise<http.Server>((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });

    try {
      const addr = srv.address();
      assert.ok(addr && typeof addr === 'object');
      const base = `http://127.0.0.1:${addr.port}`;
      const headers = {
        Authorization: `Bearer ${cfg.authToken}`,
        'Content-Type': 'application/json',
      };

      // Tail fork + idempotency (with ?limit=2 verifying full unpaginated baseTurnCount=2)
      const r1 = await fetch(`${base}/api/sessions/${parentId}/fork?limit=2`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ cwd: wsDir, clientRequestId: 'fork_req_idem_001' }),
      });
      assert.equal(r1.status, 201);
      const j1 = (await r1.json()) as {
        sessionId: string;
        title: string;
        forkedFromSessionId: string;
        forkedAtMessageId?: string;
        baseMessageCount: number;
        baseTurnCount: number;
        messages: ChatMessage[];
        forkBoundaryMessageId: string | null;
        bootId: string;
      };
      assert.equal(j1.forkedFromSessionId, parentId);
      assert.equal(j1.forkedAtMessageId, undefined);
      assert.equal(j1.baseMessageCount, 4);
      assert.equal(j1.baseTurnCount, 2);
      assert.equal(j1.messages.length, 2);
      assert.ok(j1.forkBoundaryMessageId);
      assert.equal(j1.title, 'Original Session (分支)');
      assert.equal(j1.bootId, 'boot-p32');
      assert.equal(forkCalls.length, 1);
      assert.equal(forkCalls[0]._meta, undefined);

      // Same clientRequestId returns same fork & exact baseTurnCount without invoking ACP again
      const r1Dup = await fetch(`${base}/api/sessions/${parentId}/fork?limit=2`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ cwd: wsDir, clientRequestId: 'fork_req_idem_001' }),
      });
      assert.equal(r1Dup.status, 201);
      const j1Dup = (await r1Dup.json()) as { sessionId: string; baseTurnCount: number };
      assert.equal(j1Dup.sessionId, j1.sessionId);
      assert.equal(j1Dup.baseTurnCount, 2);
      assert.equal(forkCalls.length, 1);

      // Per-turn fork at step-3 (passes _meta.jetbrains.air.fork.messageId)
      const rTurn = await fetch(`${base}/api/sessions/${parentId}/fork`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ cwd: wsDir, messageId: 'step-3' }),
      });
      assert.equal(rTurn.status, 201);
      const jTurn = (await rTurn.json()) as {
        sessionId: string;
        forkedAtMessageId?: string;
        baseMessageCount: number;
        baseTurnCount: number;
        messages: ChatMessage[];
      };
      assert.equal(jTurn.forkedAtMessageId, 'step-3');
      assert.equal(jTurn.baseMessageCount, 2);
      assert.equal(jTurn.baseTurnCount, 1);
      assert.equal(jTurn.messages.length, 2);
      assert.deepEqual(forkCalls[1]._meta, {
        jetbrains: { air: { fork: { messageId: 'step-3' } } },
      });

      // Unknown messageId rejected fail-closed with 400
      const rBadMsg = await fetch(`${base}/api/sessions/${parentId}/fork`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ cwd: wsDir, messageId: 'step-999' }),
      });
      assert.equal(rBadMsg.status, 400);

      // Concurrent dual-session WS subscribe isolates per-(ws, sessionId) subscriberLimits
      const receivedSnapshots = new Map<string, number>();
      const receivedDeltas: string[] = [];
      const mockWs = {
        readyState: 1,
        OPEN: 1,
        send(raw: string) {
          const parsed = JSON.parse(raw) as ServerWsMessage;
          if (parsed.type === 'session_snapshot') {
            receivedSnapshots.set(parsed.snapshot.sessionId, parsed.snapshot.messages.length);
          } else if (parsed.type === 'session_delta') {
            receivedDeltas.push(parsed.sessionId);
          }
        },
      };
      await mgr.subscribe(mockWs as never, parentId, false, undefined, 2);
      await mgr.subscribe(mockWs as never, j1.sessionId, false, undefined, 4);
      assert.equal(receivedSnapshots.get(parentId), 2);
      assert.equal(receivedSnapshots.get(j1.sessionId), 4);
      // Both sessions concurrently deliver deltas to the same socket
      fakeAcp.emit('notification', {
        method: 'session/update',
        params: {
          sessionId: j1.sessionId,
          update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'side delta' } },
        },
      });
      assert.ok(receivedDeltas.includes(j1.sessionId));
      mgr.unsubscribe(mockWs as never, j1.sessionId);
      mgr.unsubscribe(mockWs as never, parentId);

      // Update maintenance lock returns 503
      isUpdating = true;
      const rMaint = await fetch(`${base}/api/sessions/${parentId}/fork`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ cwd: wsDir }),
      });
      assert.equal(rMaint.status, 503);
      isUpdating = false;

      // Cookie-authenticated cross-origin POST is blocked by CSRF guard (403)
      const loginRes = await fetch(`${base}/api/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ token: cfg.authToken }),
      });
      const cookieHeader = (loginRes.headers.get('set-cookie') || '').split(';')[0];
      assert.ok(cookieHeader.includes('agy_webui_session='));
      const rCsrf = await fetch(`${base}/api/sessions/${parentId}/fork`, {
        method: 'POST',
        headers: {
          Cookie: cookieHeader,
          Origin: 'https://evil.example',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ cwd: wsDir }),
      });
      assert.equal(rCsrf.status, 403);

      // Running parent session:
      // - tail fork (no messageId/anchor) still returns 409 Conflict
      // - invalid anchor returns 400
      // - explicit completed messageId ('step-3') succeeds 201 mid-turn
      // - anchor:'latest-completed' resolves to prior completed 'step-7' (excluding active streaming 'step-99') & applies mode:'plan'
      // - active in-flight turn's messageId ('step-99') returns 409 Conflict
      const activeTurn = await mgr.acceptAndStartPrompt(parentId, 'still working');
      fakeAcp.emit('notification', {
        method: 'session/update',
        params: {
          sessionId: parentId,
          update: {
            sessionUpdate: 'agent_message_chunk',
            messageId: 'step-99',
            content: { type: 'text', text: 'partial turn 3 answer' },
          },
        },
      });
      const rRunningTail = await fetch(`${base}/api/sessions/${parentId}/fork`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ cwd: wsDir }),
      });
      assert.equal(rRunningTail.status, 409);

      const rBadAnchor = await fetch(`${base}/api/sessions/${parentId}/fork`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ cwd: wsDir, anchor: 'bogus-anchor' }),
      });
      assert.equal(rBadAnchor.status, 400);

      const rActiveTurnMsg = await fetch(`${base}/api/sessions/${parentId}/fork`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ cwd: wsDir, messageId: 'step-99' }),
      });
      assert.equal(rActiveTurnMsg.status, 409);

      const rPriorCompleted = await fetch(`${base}/api/sessions/${parentId}/fork`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ cwd: wsDir, messageId: 'step-3' }),
      });
      assert.equal(rPriorCompleted.status, 201);
      const jPriorCompleted = (await rPriorCompleted.json()) as {
        forkedAtMessageId?: string;
        baseTurnCount: number;
      };
      assert.equal(jPriorCompleted.forkedAtMessageId, 'step-3');
      assert.equal(jPriorCompleted.baseTurnCount, 1);

      const rMidTurnBtw = await fetch(`${base}/api/sessions/${parentId}/fork`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ cwd: wsDir, anchor: 'latest-completed', mode: 'plan' }),
      });
      assert.equal(rMidTurnBtw.status, 201);
      const jMidTurnBtw = (await rMidTurnBtw.json()) as {
        sessionId: string;
        forkedAtMessageId?: string;
        baseTurnCount: number;
      };
      assert.equal(jMidTurnBtw.forkedAtMessageId, 'step-7');
      assert.equal(jMidTurnBtw.baseTurnCount, 2);
      assert.equal(
        setModeCalls.some((c) => c.sessionId === jMidTurnBtw.sessionId && c.modeId === 'plan'),
        true,
        'mid-turn /btw fork must apply requested plan mode'
      );

      flushPendingPrompts({ stopReason: 'end_turn' });
      await activeTurn.completion;

      // Turn-1 running session + steering:
      // - activeTurnStartMessageId stays pinned to Turn 1's opening user message across steering
      // - anchor:'latest-completed' rejects with 409 even when steering follows a partial assistant chunk
      const freshId = '33333333-3333-4333-8333-000000000001';
      forkHistories.set(freshId, []);
      await mgr.loadOrGetSession(freshId, wsDir, false);
      const freshTurn = await mgr.acceptAndStartPrompt(freshId, 'first turn still running');
      fakeAcp.emit('notification', {
        method: 'session/update',
        params: {
          sessionId: freshId,
          update: {
            sessionUpdate: 'agent_message_chunk',
            messageId: 'step-2',
            content: { type: 'text', text: 'partial turn 1 before steer' },
          },
        },
      });
      const steerTurn = await mgr.acceptAndStartPrompt(freshId, 'steering during turn 1');
      const snapDuringSteer = await mgr.loadOrGetSession(freshId, wsDir, false);
      assert.equal(snapDuringSteer.isRunning, true);
      assert.equal(
        snapDuringSteer.activeTurnStartMessageId,
        freshTurn.message.id,
        'activeTurnStartMessageId must remain pinned to the opening user message of Turn 1 across steering'
      );
      const rTurn1Btw = await fetch(`${base}/api/sessions/${freshId}/fork`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ cwd: wsDir, anchor: 'latest-completed', mode: 'plan' }),
      });
      assert.equal(rTurn1Btw.status, 409);
      flushPendingPrompts({ stopReason: 'end_turn' });
      await Promise.all([freshTurn.completion, steerTurn.completion]);
      const snapAfterSteer = await mgr.loadOrGetSession(freshId, wsDir, false);
      assert.equal(snapAfterSteer.isRunning, false);
      assert.equal(snapAfterSteer.activeTurnStartMessageId, null);

      // REVIEW_20261220_01 P2-01:
      // 1) POST /api/sessions/:id/mode enforces CSRF, validates modeId/loaded state, and restores plan mode
      const rModeCsrf = await fetch(`${base}/api/sessions/${jMidTurnBtw.sessionId}/mode`, {
        method: 'POST',
        headers: {
          Cookie: cookieHeader,
          Origin: 'https://evil.example',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ modeId: 'plan' }),
      });
      assert.equal(rModeCsrf.status, 403);

      const rModeBad = await fetch(`${base}/api/sessions/${jMidTurnBtw.sessionId}/mode`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ modeId: 'nonexistent-mode' }),
      });
      assert.equal(rModeBad.status, 400);

      const rModeMissing = await fetch(`${base}/api/sessions/99999999-9999-4999-8999-999999999999/mode`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ modeId: 'plan' }),
      });
      assert.equal(rModeMissing.status, 404);

      // Simulate side chat drifting to accept-edits (e.g. after server restart / settings.json sync)
      const rSetWritable = await fetch(`${base}/api/sessions/${jMidTurnBtw.sessionId}/mode`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ modeId: 'accept-edits' }),
      });
      assert.equal(rSetWritable.status, 200);
      const jWritable = (await rSetWritable.json()) as { ok: boolean; modes?: { currentModeId: string } };
      assert.equal(jWritable.modes?.currentModeId, 'accept-edits');

      const rRestorePlan = await fetch(`${base}/api/sessions/${jMidTurnBtw.sessionId}/mode`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ modeId: 'plan' }),
      });
      assert.equal(rRestorePlan.status, 200);
      const jRestoredPlan = (await rRestorePlan.json()) as { ok: boolean; modes?: { currentModeId: string } };
      assert.equal(jRestoredPlan.modes?.currentModeId, 'plan');

      // 2) POST /api/sessions/:id/prompt with preferredMode:'plan' restores plan BEFORE session/prompt
      await fetch(`${base}/api/sessions/${jMidTurnBtw.sessionId}/mode`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ modeId: 'accept-edits' }),
      });
      promptOrderLog.length = 0;
      const rBadPrefMode = await fetch(`${base}/api/sessions/${jMidTurnBtw.sessionId}/prompt`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ text: 'bad mode', cwd: wsDir, preferredMode: 'bad mode with space' }),
      });
      assert.equal(rBadPrefMode.status, 400);

      const rSidePrompt = await fetch(`${base}/api/sessions/${jMidTurnBtw.sessionId}/prompt`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ text: 'follow-up in plan mode', cwd: wsDir, preferredMode: 'plan' }),
      });
      assert.equal(rSidePrompt.status, 202);
      const sideEvents = promptOrderLog.filter((e) => e.sessionId === jMidTurnBtw.sessionId);
      assert.ok(sideEvents.length >= 2, `expected set_mode before prompt, got ${JSON.stringify(sideEvents)}`);
      assert.equal(sideEvents[0].method, 'session/set_mode');
      assert.equal(sideEvents[0].modeId, 'plan');
      assert.equal(sideEvents[1].method, 'session/prompt');
      flushPendingPrompts({ stopReason: 'end_turn' });
      await new Promise((r) => setTimeout(r, 30));

      // Older CLI returning JSON-RPC -32601 (Method not found) maps cleanly to 501 with upgrade hint
      simulateForkUnsupported = true;
      const rUnsupported = await fetch(`${base}/api/sessions/${parentId}/fork`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ cwd: wsDir }),
      });
      assert.equal(rUnsupported.status, 501);
      const jUnsupported = (await rUnsupported.json()) as { error?: string };
      assert.match(jUnsupported.error || '', /升级/);
      simulateForkUnsupported = false;

      // Live workspace trust revocation blocks fork with 403
      await fs.writeFile(settingsPath, JSON.stringify({ trustedWorkspaces: [] }), 'utf8');
      const rUntrusted = await fetch(`${base}/api/sessions/${parentId}/fork`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ cwd: wsDir }),
      });
      assert.equal(rUntrusted.status, 403);
    } finally {
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    }
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('/compact visualization: transcript CHECKPOINT hydration, stale CTX gating, live retry/fallback, and pagination/slash safety', async () => {
  const { EventEmitter } = await import('node:events');
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-webui-compact-'));
  const wsDir = path.join(tmpDir, 'ws');
  const brainRoot = path.join(tmpDir, 'brain');
  const settingsPath = path.join(tmpDir, 'settings.json');
  await fs.mkdir(wsDir, { recursive: true });
  await fs.writeFile(settingsPath, JSON.stringify({ trustedWorkspaces: [wsDir] }), 'utf8');

  try {
    // 1) Pure extractTranscriptRecords & readTranscriptTailCheckpoints (multi-checkpoint, half-line guard, transcript_full fallback)
    const parseFile = path.join(tmpDir, 'parse.jsonl');
    const line1 = JSON.stringify({
      step_index: 10,
      type: 'USER_INPUT',
      source: 'USER_EXPLICIT',
      created_at: '2026-12-20T10:00:00Z',
      content: '<USER_REQUEST>\nFirst task\n</USER_REQUEST>',
    });
    const line2 = JSON.stringify({
      step_index: 15,
      type: 'PLANNER_RESPONSE',
      source: 'MODEL',
      created_at: '2026-12-20T10:00:10Z',
      input_tokens: 10_000,
      cache_read_tokens: 200_000,
      output_tokens: 400,
      content: 'First answer',
    });
    const line3 = JSON.stringify({
      step_index: 120,
      type: 'CHECKPOINT',
      source: 'SYSTEM',
      status: 'DONE',
      created_at: '2026-12-20T10:01:00Z',
      input_tokens: 3_000,
      cache_read_tokens: 372_800,
      output_tokens: 3_255,
      content: '# Resuming...',
    });
    const line4 = JSON.stringify({
      step_index: 121,
      type: 'PLANNER_RESPONSE',
      source: 'MODEL',
      created_at: '2026-12-20T10:01:05Z',
      input_tokens: 17_000,
      cache_read_tokens: 4_300,
      output_tokens: 200,
      content: 'Continued after auto-compact',
    });
    const line5 = JSON.stringify({
      step_index: 200,
      type: 'USER_INPUT',
      source: 'USER_EXPLICIT',
      created_at: '2026-12-20T10:05:00Z',
      content: '<USER_REQUEST>\n/compact\n</USER_REQUEST>',
    });
    const line6 = JSON.stringify({
      step_index: 340,
      type: 'CHECKPOINT',
      source: 'SYSTEM',
      status: 'DONE',
      created_at: '2026-12-20T10:05:31Z',
      input_tokens: 482_788,
      cache_read_tokens: 0,
      output_tokens: 3_581,
      content: '# Resuming...',
    });

    // Write lines 1..5 + HALF of line6 (no trailing newline) to verify half-line protection
    await fs.writeFile(
      parseFile,
      [line1, line2, line3, line4, line5].join('\n') + '\n' + line6.slice(0, 40),
      'utf8'
    );
    const partial = await extractTranscriptRecords(parseFile);
    assert.equal(partial.checkpoints.length, 1);
    assert.equal(partial.checkpoints[0].trigger, 'auto');
    assert.equal(partial.checkpoints[0].stepsSummarized, 120);
    assert.equal(partial.checkpoints[0].beforeTokens, 375_800);
    assert.equal(partial.checkpoints[0].summaryTokens, 3_255);
    assert.equal(partial.checkpoints[0].afterTokens, 21_300);
    assert.equal(partial.trailingCompactPending, false);

    // Finish writing the rest of line6 + '\n' and incrementally read from cursor
    await fs.appendFile(parseFile, line6.slice(40) + '\n', 'utf8');
    const tail = await readTranscriptTailCheckpoints(parseFile, partial.cursor);
    assert.equal(tail.checkpoints.length, 1);
    assert.equal(tail.checkpoints[0].stepIndex, 340);
    assert.equal(tail.checkpoints[0].trigger, 'manual');
    assert.equal(tail.checkpoints[0].stepsSummarized, 220);
    assert.equal(tail.checkpoints[0].beforeTokens, 482_788);
    assert.equal(tail.checkpoints[0].summaryTokens, 3_581);
    assert.equal(tail.checkpoints[0].afterTokens, undefined);
    assert.equal(tail.trailingCompactPending, true);

    // 2) Historical hydration decoupled from TurnMetricsStore claimed turns + Promise.all stale CTX gating + reload idempotency
    const histSid = '44444444-4444-4444-8444-000000000001';
    const histLogsDir = path.join(brainRoot, histSid, '.system_generated', 'logs');
    await fs.mkdir(histLogsDir, { recursive: true });
    // Use transcript_full.jsonl only to also exercise dual-path fallback
    await fs.writeFile(
      path.join(histLogsDir, 'transcript_full.jsonl'),
      [line1, line2, line5, line6].join('\n') + '\n',
      'utf8'
    );

    const metricsStore = new TurnMetricsStore({ filePath: path.join(tmpDir, TURN_METRICS_FILE_NAME) });
    metricsStore.recordTurn({
      sessionId: histSid,
      userTurnIndex: 0,
      textHash: '00000000',
      sentAt: '2026-12-20T10:00:00Z',
      completedAt: '2026-12-20T10:00:10Z',
      durationMs: 10_000,
      waitMs: 0,
      status: 'completed',
      textBlocks: [],
      thoughtBlocks: [],
      tools: [],
    });

    const emitter = new EventEmitter();
    let nextPromptBehavior: 'pure-compact-delayed' | 'compact-with-answer' | 'normal-post-compact' | 'cancel' =
      'normal-post-compact';
    const fakeAcp = Object.assign(emitter, {
      getStatus: () => ({ connected: true, version: '1.6.1', serverName: 'mock-acp', stderrTail: [] }),
      async recycle() {},
      async request(method: string, params: Record<string, unknown> = {}) {
        const sid = String(params.sessionId || '');
        if (method === 'session/load') {
          if (sid === histSid) {
            emitter.emit('notification', {
              method: 'session/update',
              params: {
                sessionId: sid,
                update: { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'First task' } },
              },
            });
            emitter.emit('notification', {
              method: 'session/update',
              params: {
                sessionId: sid,
                update: {
                  sessionUpdate: 'agent_message_chunk',
                  messageId: 'step-15',
                  content: { type: 'text', text: 'First answer' },
                },
              },
            });
            emitter.emit('notification', {
              method: 'session/update',
              params: {
                sessionId: sid,
                update: { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: '/compact' } },
              },
            });
            setTimeout(() => {
              emitter.emit('notification', {
                method: 'session/update',
                params: {
                  sessionId: sid,
                  update: { sessionUpdate: 'usage_update', used: 482_788, size: 1_048_576 },
                },
              });
              emitter.emit('notification', {
                method: 'session/update',
                params: {
                  sessionId: sid,
                  update: {
                    sessionUpdate: 'available_commands_update',
                    availableCommands: [
                      { name: 'compact', description: 'Compact' },
                      { name: 'usage', description: 'Show usage' },
                    ],
                  },
                },
              });
            }, 5);
          }
          return {
            modes: { currentModeId: 'default', availableModes: [{ id: 'default', name: 'Default' }] },
            configOptions: [],
          };
        }
        if (method === 'session/prompt') {
          if (nextPromptBehavior === 'normal-post-compact') {
            emitter.emit('notification', {
              method: 'session/update',
              params: {
                sessionId: sid,
                update: {
                  sessionUpdate: 'agent_message_chunk',
                  messageId: 'step-400',
                  content: { type: 'text', text: 'Fresh reply' },
                },
              },
            });
            emitter.emit('notification', {
              method: 'session/update',
              params: {
                sessionId: sid,
                update: { sessionUpdate: 'usage_update', used: 22_000, size: 1_048_576 },
              },
            });
            return { stopReason: 'end_turn' };
          }
          if (nextPromptBehavior === 'pure-compact-delayed') {
            const logFile = path.join(brainRoot, sid, '.system_generated', 'logs', 'transcript.jsonl');
            await fs.mkdir(path.dirname(logFile), { recursive: true });
            // Simulate delayed flush 15ms AFTER session/prompt returns
            setTimeout(() => {
              const cpLine = JSON.stringify({
                step_index: 500,
                type: 'CHECKPOINT',
                source: 'SYSTEM',
                status: 'DONE',
                created_at: '2026-12-20T10:10:00Z',
                input_tokens: 300_000,
                cache_read_tokens: 50_000,
                output_tokens: 2_800,
              });
              void fs.appendFile(logFile, cpLine + '\n', 'utf8');
            }, 15);
            return { stopReason: 'end_turn' };
          }
          if (nextPromptBehavior === 'compact-with-answer') {
            const logFile = path.join(brainRoot, sid, '.system_generated', 'logs', 'transcript.jsonl');
            await fs.mkdir(path.dirname(logFile), { recursive: true });
            const cpLine = JSON.stringify({
              step_index: 610,
              type: 'CHECKPOINT',
              source: 'SYSTEM',
              status: 'DONE',
              created_at: '2026-12-20T10:15:00Z',
              input_tokens: 210_000,
              cache_read_tokens: 0,
              output_tokens: 1_900,
            });
            await fs.appendFile(logFile, cpLine + '\n', 'utf8');
            emitter.emit('notification', {
              method: 'session/update',
              params: {
                sessionId: sid,
                update: {
                  sessionUpdate: 'agent_message_chunk',
                  messageId: 'step-612',
                  content: { type: 'text', text: 'Answer after compact' },
                },
              },
            });
            emitter.emit('notification', {
              method: 'session/update',
              params: {
                sessionId: sid,
                update: { sessionUpdate: 'usage_update', used: 19_500, size: 1_048_576 },
              },
            });
            return { stopReason: 'end_turn' };
          }
          if (nextPromptBehavior === 'cancel') {
            return { stopReason: 'cancelled' };
          }
        }
        return {};
      },
    });

    const cfg = {
      host: '127.0.0.1',
      port: 0,
      authToken: 'test-token-compact-0001',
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
      projectRoot: tmpDir,
      runtimeRoot: tmpDir,
    } as unknown as ServerConfig;
    const workspaces = new WorkspaceService(cfg);
    const mgr = new SessionManager(fakeAcp as unknown as AcpClient, workspaces, {
      initialMetaWaitMs: 80,
      compactRetryDelaysMs: [25, 40],
      brainRoots: [brainRoot],
      turnMetrics: metricsStore,
    });

    const snap1 = await mgr.loadOrGetSession(histSid, wsDir, false);
    assert.deepEqual(
      snap1.messages.map((m) => `${m.role}:${m.id}`),
      [
        `user:${snap1.messages[0].id}`,
        `assistant:${snap1.messages[1].id}`,
        `user:${snap1.messages[2].id}`,
        'system:msg_compact_340',
      ]
    );
    assert.equal(snap1.usage?.staleAfterCompact, true, 'trailing CHECKPOINT must mark initial usage staleAfterCompact');

    // Late idle usage_update arriving AFTER load must preserve staleAfterCompact: true
    emitter.emit('notification', {
      method: 'session/update',
      params: { sessionId: histSid, update: { sessionUpdate: 'usage_update', used: 482_788, size: 1_048_576 } },
    });
    const snapAfterLateIdleUsage = await mgr.loadOrGetSession(histSid, wsDir, false);
    assert.equal(snapAfterLateIdleUsage.usage?.staleAfterCompact, true);

    // Outline and search ignore system compaction dividers
    const outline = await mgr.getSessionOutline(histSid, wsDir);
    assert.equal(outline.totalTurns, 2);
    const searchRes = await mgr.searchSessionMessages(histSid, 'Resuming', { cwd: wsDir });
    assert.equal(searchRes.totalMatches, 0);

    // Reloading is 100% idempotent (zero duplicate msg_compact_340)
    const snapReload = await mgr.loadOrGetSession(histSid, wsDir, true);
    assert.equal(snapReload.messages.filter((m) => m.id === 'msg_compact_340').length, 1);

    // Next real prompt clears staleAfterCompact when fresh usage_update arrives while running
    nextPromptBehavior = 'normal-post-compact';
    const nextTurn = await mgr.acceptAndStartPrompt(histSid, 'Continue working');
    await nextTurn.completion;
    const snapAfterNextTurn = await mgr.loadOrGetSession(histSid, wsDir, false);
    assert.equal(snapAfterNextTurn.usage?.used, 22_000);
    assert.equal(snapAfterNextTurn.usage?.staleAfterCompact, undefined);

    // 3) Live pure /compact with delayed transcript flush: strict WS causal ordering (message_append -> usage_update -> running_state(false))
    const wsEvents: SessionDeltaPatch[] = [];
    const fakeWs = {
      readyState: 1,
      OPEN: 1,
      send(raw: string) {
        const msg = JSON.parse(raw) as ServerWsMessage;
        if (msg.type === 'session_delta' && msg.sessionId === histSid) {
          wsEvents.push(msg.patch);
        }
      },
      on() {},
    } as unknown as WebSocket;
    await mgr.subscribe(fakeWs, histSid);
    wsEvents.length = 0;

    nextPromptBehavior = 'pure-compact-delayed';
    const compactTurn = await mgr.acceptAndStartPrompt(histSid, '/compact');
    await compactTurn.completion;
    const cmpAppendIdx = wsEvents.findIndex(
      (p) => p.kind === 'message_append' && p.message.id === 'msg_compact_500'
    );
    const staleUsageIdx = wsEvents.findIndex(
      (p) => p.kind === 'usage_update' && p.usage.staleAfterCompact === true
    );
    const runningFalseIdx = wsEvents.findIndex(
      (p) => p.kind === 'running_state' && p.isRunning === false
    );
    assert.ok(cmpAppendIdx >= 0, `expected msg_compact_500 append in ${JSON.stringify(wsEvents)}`);
    assert.ok(staleUsageIdx > cmpAppendIdx, 'stale usage_update must follow compaction message_append');
    assert.ok(runningFalseIdx > staleUsageIdx, 'running_state(false) must follow compaction + stale usage_update');

    // 4) Live /compact <question> inserts compaction right after user message with afterMessageId (before assistant reply)
    wsEvents.length = 0;
    nextPromptBehavior = 'compact-with-answer';
    const compactWithQ = await mgr.acceptAndStartPrompt(histSid, '/compact summarize status');
    await compactWithQ.completion;
    const cmpQPatch = wsEvents.find(
      (p): p is Extract<SessionDeltaPatch, { kind: 'message_append' }> =>
        p.kind === 'message_append' && p.message.id === 'msg_compact_610'
    );
    assert.ok(cmpQPatch, 'expected msg_compact_610 for /compact <question>');
    assert.equal(cmpQPatch.afterMessageId, compactWithQ.message.id);
    const snapAfterQ = await mgr.loadOrGetSession(histSid, wsDir, false);
    const qUserIdx = snapAfterQ.messages.findIndex((m) => m.id === compactWithQ.message.id);
    assert.equal(snapAfterQ.messages[qUserIdx + 1]?.id, 'msg_compact_610');
    assert.equal(snapAfterQ.messages[qUserIdx + 2]?.role, 'assistant');
    assert.equal(snapAfterQ.usage?.staleAfterCompact, undefined);

    // 5) Fallback banner when no transcript file exists + NO fallback when cancelled
    const noLogSid = '55555555-5555-4555-8555-000000000001';
    await mgr.loadOrGetSession(noLogSid, wsDir, false);
    nextPromptBehavior = 'cancel';
    const cancelledCompact = await mgr.acceptAndStartPrompt(noLogSid, '/compact');
    await cancelledCompact.completion;
    const snapCancelled = await mgr.loadOrGetSession(noLogSid, wsDir, false);
    assert.equal(
      snapCancelled.messages.filter((m) => m.role === 'system').length,
      0,
      'cancelled /compact must not emit fallback'
    );

    fakeAcp.request = async (method: string) => (method === 'session/prompt' ? { stopReason: 'end_turn' } : {});
    const fbTurn = await mgr.acceptAndStartPrompt(noLogSid, '/compact');
    await fbTurn.completion;
    const snapFb = await mgr.loadOrGetSession(noLogSid, wsDir, false);
    const sysMsgs = snapFb.messages.filter((m) => m.role === 'system');
    assert.equal(sysMsgs.length, 1);
    assert.equal(sysMsgs[0].blocks[0].kind, 'compaction');
    if (sysMsgs[0].blocks[0].kind === 'compaction') {
      assert.equal(sysMsgs[0].blocks[0].compaction.trigger, 'manual');
      assert.equal(typeof sysMsgs[0].blocks[0].compaction.durationMs, 'number');
    }

    // 5b) P2-03 regression: if the delayed manual CHECKPOINT flushes AFTER fallback banner, the next normal turn
    // MUST reconcile it in place without duplicating/misplacing a banner under the new user turn or re-marking CTX stale;
    // a genuine subsequent auto-compaction must still be emitted normally.
    const lateLogFile = path.join(brainRoot, noLogSid, '.system_generated', 'logs', 'transcript.jsonl');
    await fs.mkdir(path.dirname(lateLogFile), { recursive: true });
    await fs.writeFile(
      lateLogFile,
      [
        JSON.stringify({
          step_index: 88,
          type: 'USER_INPUT',
          source: 'USER_EXPLICIT',
          created_at: '2026-12-20T10:20:00Z',
          content: '<USER_REQUEST>\n/compact\n</USER_REQUEST>',
        }),
        JSON.stringify({
          step_index: 90,
          type: 'CHECKPOINT',
          source: 'SYSTEM',
          status: 'DONE',
          created_at: '2026-12-20T10:20:05Z',
          input_tokens: 180_000,
          cache_read_tokens: 0,
          output_tokens: 2_400,
        }),
      ].join('\n') + '\n',
      'utf8'
    );

    fakeAcp.request = async (method: string) => {
      if (method === 'session/prompt') {
        await fs.appendFile(
          lateLogFile,
          [
            JSON.stringify({
              step_index: 91,
              type: 'USER_INPUT',
              source: 'USER_EXPLICIT',
              created_at: '2026-12-20T10:21:00Z',
              content: '<USER_REQUEST>\nFollow up after delayed compact\n</USER_REQUEST>',
            }),
            JSON.stringify({
              step_index: 92,
              type: 'PLANNER_RESPONSE',
              created_at: '2026-12-20T10:21:02Z',
              content: 'Normal reply',
              input_tokens: 25_000,
              cache_read_tokens: 0,
            }),
          ].join('\n') + '\n',
          'utf8'
        );
        emitter.emit('notification', {
          method: 'session/update',
          params: {
            sessionId: noLogSid,
            update: {
              sessionUpdate: 'agent_message_chunk',
              messageId: 'step-92',
              content: { type: 'text', text: 'Normal reply' },
            },
          },
        });
        emitter.emit('notification', {
          method: 'session/update',
          params: {
            sessionId: noLogSid,
            update: { sessionUpdate: 'usage_update', used: 25_000, size: 1_048_576 },
          },
        });
        return { stopReason: 'end_turn' };
      }
      return {};
    };

    const followUpAfterFb = await mgr.acceptAndStartPrompt(noLogSid, 'Follow up after delayed compact');
    await followUpAfterFb.completion;
    const snapAfterReconcile = await mgr.loadOrGetSession(noLogSid, wsDir, false);
    const reconciledSys = snapAfterReconcile.messages.filter((m) => m.role === 'system');
    assert.equal(reconciledSys.length, 1, 'late manual CHECKPOINT after fallback must not duplicate under next turn');
    const fbUserIdx = snapAfterReconcile.messages.findIndex((m) => m.id === fbTurn.message.id);
    assert.equal(snapAfterReconcile.messages[fbUserIdx + 1]?.id, reconciledSys[0].id);
    if (reconciledSys[0].blocks[0].kind === 'compaction') {
      assert.equal(reconciledSys[0].blocks[0].compaction.stepIndex, 90);
      assert.equal(reconciledSys[0].blocks[0].compaction.beforeTokens, 180_000);
      assert.equal(reconciledSys[0].blocks[0].compaction.summaryTokens, 2_400);
      assert.equal(reconciledSys[0].blocks[0].compaction.afterTokens, 25_000);
    }
    assert.equal(snapAfterReconcile.usage?.used, 25_000);
    assert.equal(snapAfterReconcile.usage?.staleAfterCompact, undefined);

    // Genuine auto-compaction on a later normal turn is still emitted normally
    fakeAcp.request = async (method: string) => {
      if (method === 'session/prompt') {
        await fs.appendFile(
          lateLogFile,
          [
            JSON.stringify({
              step_index: 140,
              type: 'USER_INPUT',
              source: 'USER_EXPLICIT',
              created_at: '2026-12-20T10:25:00Z',
              content: '<USER_REQUEST>\nLong task triggering auto compact\n</USER_REQUEST>',
            }),
            JSON.stringify({
              step_index: 150,
              type: 'CHECKPOINT',
              source: 'SYSTEM',
              status: 'DONE',
              created_at: '2026-12-20T10:25:05Z',
              input_tokens: 410_000,
              cache_read_tokens: 0,
              output_tokens: 3_100,
            }),
            JSON.stringify({
              step_index: 151,
              type: 'PLANNER_RESPONSE',
              created_at: '2026-12-20T10:25:08Z',
              content: 'Auto-compacted reply',
              input_tokens: 28_000,
              cache_read_tokens: 0,
            }),
          ].join('\n') + '\n',
          'utf8'
        );
        emitter.emit('notification', {
          method: 'session/update',
          params: {
            sessionId: noLogSid,
            update: {
              sessionUpdate: 'agent_message_chunk',
              messageId: 'step-151',
              content: { type: 'text', text: 'Auto-compacted reply' },
            },
          },
        });
        emitter.emit('notification', {
          method: 'session/update',
          params: {
            sessionId: noLogSid,
            update: { sessionUpdate: 'usage_update', used: 28_000, size: 1_048_576 },
          },
        });
        return { stopReason: 'end_turn' };
      }
      return {};
    };
    const autoTurn = await mgr.acceptAndStartPrompt(noLogSid, 'Long task triggering auto compact');
    await autoTurn.completion;
    const snapAfterAuto = await mgr.loadOrGetSession(noLogSid, wsDir, false);
    const autoSys = snapAfterAuto.messages.filter((m) => m.role === 'system');
    assert.equal(autoSys.length, 2, 'subsequent genuine auto-compaction must still be emitted');
    assert.equal(autoSys[1].id, 'msg_compact_150');

    // 6) selectAdaptiveTailMessages keeps user + system compaction + assistant grouped together
    const longHistory: ChatMessage[] = [];
    for (let i = 0; i < 12; i += 1) {
      longHistory.push({ id: `old_u_${i}`, role: 'user', blocks: [{ id: `ou_${i}`, kind: 'text', text: 'x'.repeat(240) }] });
      longHistory.push({ id: `old_a_${i}`, role: 'assistant', blocks: [{ id: `oa_${i}`, kind: 'text', text: 'y'.repeat(240) }] });
    }
    longHistory.push(
      { id: 'tail_u', role: 'user', blocks: [{ id: 'tu', kind: 'text', text: '/compact continue' }] },
      { id: 'tail_sys', role: 'system', blocks: [{ id: 'ts', kind: 'compaction', compaction: { trigger: 'manual' } }] },
      { id: 'tail_a', role: 'assistant', blocks: [{ id: 'ta', kind: 'text', text: 'z'.repeat(1800) }] }
    );
    const tailSlice = selectAdaptiveTailMessages(longHistory, 'mobile');
    assert.ok(tailSlice.some((m) => m.id === 'tail_u'), 'tail slice must include paired user message across system divider');
    assert.ok(tailSlice.some((m) => m.id === 'tail_sys'), 'tail slice must include system compaction divider');

    // Auto-compaction after a normal (non-`/compact`) prompt must ALSO keep its paired user prompt in mobile tail slice
    const autoCompactHistory: ChatMessage[] = [
      ...longHistory.slice(0, 24),
      { id: 'auto_u', role: 'user', blocks: [{ id: 'au', kind: 'text', text: 'review/REVIEW_20261221_02.md' }] },
      { id: 'auto_sys', role: 'system', blocks: [{ id: 'as', kind: 'compaction', compaction: { trigger: 'auto' } }] },
      { id: 'auto_a', role: 'assistant', blocks: [{ id: 'aa', kind: 'text', text: 'z'.repeat(3000) }] },
    ];
    const autoTailSlice = selectAdaptiveTailMessages(autoCompactHistory, 'mobile');
    assert.deepEqual(
      autoTailSlice.map((m) => m.id),
      ['auto_u', 'auto_sys', 'auto_a'],
      'mobile tail slice starting on auto-compaction divider must include preceding non-/compact user prompt'
    );

    // 7) mergeSlashCommands prefers localized WebUI metadata for intercepted commands like /usage
    const merged = mergeSlashCommands([
      { name: 'compact', description: 'Compact now', source: 'acp' },
      { name: 'usage', description: 'English usage', source: 'acp' },
    ]);
    const usageCmd = merged.find((c) => c.name === 'usage');
    assert.equal(usageCmd?.source, 'webui');
    assert.ok(merged.some((c) => c.name === 'diff' && c.source === 'webui'));
    assert.ok(merged.some((c) => c.name === 'compact' && c.source === 'acp'));
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('P3-3: SessionManager sends native ACP audio/video/PDF blocks when supported, degrades safely on older CLI or oversized media, and replays audio/blob resources', async () => {
  const { EventEmitter } = await import('node:events');
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-webui-p33-acp-'));
  const wsDir = path.join(tmpDir, 'ws');
  const uploadsDir = path.join(tmpDir, 'uploads');
  await fs.mkdir(wsDir, { recursive: true });
  const attachments = new AttachmentStore(uploadsDir);

  try {
    const emitter = new EventEmitter();
    let promptCaps = { image: true, audio: true, embeddedContext: true };
    const sentPrompts: Array<Array<Record<string, unknown>>> = [];
    let rejectWithInvalidParams = false;

    const fakeAcp = Object.assign(emitter, {
      getStatus: () => ({ connected: true, serverName: 'Antigravity ACP Server', version: '1.6.1', stderrTail: [] }),
      getPromptCapabilities: () => ({ ...promptCaps }),
      notify: async () => {},
      request: async (method: string, params?: Record<string, unknown>) => {
        if (method === 'session/new') {
          return { sessionId: 'sess-p33-1', modes: { currentModeId: 'default', availableModes: [{ id: 'default', name: 'Default' }] }, configOptions: [] };
        }
        if (method === 'session/prompt') {
          if (rejectWithInvalidParams) {
            throw new Error('ACP session/prompt error (-32602): unsupported media codec');
          }
          sentPrompts.push((params?.prompt as Array<Record<string, unknown>>) || []);
          return { stopReason: 'end_turn' };
        }
        return {};
      },
    });

    const cfg = {
      host: '127.0.0.1',
      port: 0,
      authToken: 'test-token-p33-0001',
      authTokenFile: path.join(tmpDir, '.token'),
      allowedOrigins: [],
      trustProxy: 'off' as const,
      authGlobalMaxFailures: 60,
      authGlobalWindowMs: 60_000,
      agyBin: 'agy',
      agySettingsPath: path.join(tmpDir, 'no-settings.json'),
      applyCliPermissions: true,
      extraWorkspaces: [wsDir],
      extraLogDirs: [],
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
    const mgr = new SessionManager(fakeAcp as unknown as AcpClient, workspaces, {
      initialMetaWaitMs: 0,
      attachments,
    });
    await mgr.createSession(wsDir);

    // 1) Native multimodal send when promptCapabilities.audio + embeddedContext are true
    const audioBuf = Buffer.from('ID3-fake-mp3-data');
    const videoBuf = Buffer.from('\x00\x00\x00\x18ftypisom\x00\x00\x02\x00isommp41', 'latin1');
    const pdfBuf = Buffer.from('%PDF-1.4\n%%EOF');
    const audioAtt = await attachments.saveBuffer(audioBuf, 'note.mp3', 'audio/mp3');
    const videoAtt = await attachments.saveBuffer(videoBuf, 'repro.mp4', 'video/mp4');
    const pdfAtt = await attachments.saveBuffer(pdfBuf, 'design.pdf', 'application/pdf');
    assert.equal(audioAtt.mimeType, 'audio/mpeg');

    const t1 = await mgr.acceptAndStartPrompt(
      'sess-p33-1',
      'Inspect media',
      [],
      [audioAtt.attachmentId, videoAtt.attachmentId, pdfAtt.attachmentId],
      wsDir
    );
    await t1.completion;

    const blocks1 = sentPrompts[0];
    assert.equal(blocks1[0]?.type, 'text');
    assert.deepEqual(blocks1[1], {
      type: 'audio',
      data: audioBuf.toString('base64'),
      mimeType: 'audio/mpeg',
    });
    assert.equal(blocks1[2]?.type, 'resource');
    assert.equal((blocks1[2]?.resource as { mimeType?: string; blob?: string })?.mimeType, 'video/mp4');
    assert.equal((blocks1[2]?.resource as { blob?: string })?.blob, videoBuf.toString('base64'));
    assert.equal(blocks1[3]?.type, 'resource');
    assert.equal((blocks1[3]?.resource as { mimeType?: string; blob?: string })?.mimeType, 'application/pdf');
    assert.equal((blocks1[3]?.resource as { blob?: string })?.blob, pdfBuf.toString('base64'));

    // 2) Graceful fallback to disk-path note when CLI does NOT advertise promptCapabilities.audio
    promptCaps = { image: true, audio: false, embeddedContext: true };
    const t2 = await mgr.acceptAndStartPrompt('sess-p33-1', 'Older CLI fallback', [], [audioAtt.attachmentId, pdfAtt.attachmentId], wsDir);
    await t2.completion;
    const blocks2 = sentPrompts[1];
    assert.equal(blocks2.every((b) => b.type === 'text'), true);
    assert.ok(String(blocks2[1]?.text || '').includes('已保存至临时路径'));
    assert.ok(String(blocks2[2]?.text || '').includes('已保存至临时路径'));

    // 3) Graceful fallback when attachment exceeds INLINE_MEDIA_MAX_BYTES (10 MB)
    promptCaps = { image: true, audio: true, embeddedContext: true };
    const bigPdf = await attachments.saveBuffer(
      Buffer.concat([Buffer.from('%PDF-1.4\n'), Buffer.alloc(INLINE_MEDIA_MAX_BYTES + 128, 0x25)]),
      'huge.pdf',
      'application/pdf'
    );
    const t3 = await mgr.acceptAndStartPrompt('sess-p33-1', 'Large PDF', [], [bigPdf.attachmentId], wsDir);
    await t3.completion;
    const blocks3 = sentPrompts[2];
    assert.equal(blocks3[1]?.type, 'text');
    assert.ok(String(blocks3[1]?.text || '').includes('已保存至临时路径'));

    // 4) Clear localized error message on JSON-RPC -32602 rejection for inline media
    rejectWithInvalidParams = true;
    const t4 = await mgr.acceptAndStartPrompt('sess-p33-1', 'Bad codec', [], [audioAtt.attachmentId], wsDir);
    await t4.completion;
    const snapErr = await mgr.loadOrGetSession('sess-p33-1', wsDir, false);
    assert.ok((snapErr.lastError || '').includes('媒体附件被 CLI 拒绝'));

    // 5) session/load replay restores audio chunks and blob PDF/video resources into AttachmentStore
    const replayState = makeEmptyManagedState({ isReplaying: true });
    applyAcpSessionUpdate(
      replayState,
      {
        sessionUpdate: 'user_message_chunk',
        content: { type: 'audio', data: audioBuf.toString('base64'), mimeType: 'audio/mpeg' },
      },
      attachments
    );
    applyAcpSessionUpdate(
      replayState,
      {
        sessionUpdate: 'user_message_chunk',
        content: {
          type: 'resource',
          resource: { uri: 'file:///tmp/spec.pdf', mimeType: 'application/pdf', blob: pdfBuf.toString('base64') },
        },
      },
      attachments
    );
    assert.equal(replayState.messages.length, 1);
    const replayedBlocks = replayState.messages[0].blocks;
    assert.equal(replayedBlocks.length, 2);
    assert.equal(replayedBlocks[0].kind, 'file');
    if (replayedBlocks[0].kind === 'file') {
      assert.equal(replayedBlocks[0].mimeType, 'audio/mpeg');
      assert.equal(replayedBlocks[0].isText, false);
      assert.ok(replayedBlocks[0].attachmentId);
    }
    assert.equal(replayedBlocks[1].kind, 'file');
    if (replayedBlocks[1].kind === 'file') {
      assert.equal(replayedBlocks[1].name, 'spec.pdf');
      assert.equal(replayedBlocks[1].mimeType, 'application/pdf');
      assert.equal(replayedBlocks[1].isText, false);
      assert.ok(replayedBlocks[1].attachmentId);
    }

    // Live echo suppression for audio chunk
    const liveState = makeEmptyManagedState({ isReplaying: false });
    const livePatches = applyAcpSessionUpdate(
      liveState,
      {
        sessionUpdate: 'user_message_chunk',
        content: { type: 'audio', data: audioBuf.toString('base64'), mimeType: 'audio/mpeg' },
      },
      attachments
    );
    assert.equal(livePatches.length, 0);
    assert.equal(liveState.messages.length, 0);
  } finally {
    attachments.dispose();
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('Compact UX & replay fixes: split consecutive user chunks, fallback divider keeps prior Q&A intact, trailing /compact timestamp match, and mid-turn compaction emission', async () => {
  const { EventEmitter } = await import('node:events');
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-webui-compact-fixes-'));
  const wsDir = path.join(tmpDir, 'ws');
  const brainDir = path.join(tmpDir, 'brain');
  await fs.mkdir(wsDir, { recursive: true });
  await fs.mkdir(brainDir, { recursive: true });

  try {
    // 1) Replay splitting: consecutive user_message_chunk without intervening assistant turn must NOT glue together,
    //    except when ACP splits `/cmd <arg>` into `"/cmd"` + `" <arg>"`, and normal multi-block [text, image] stays together.
    const replayState = makeEmptyManagedState({ isReplaying: true });
    const pushUser = (content: Record<string, unknown>) =>
      applyAcpSessionUpdate(replayState, { sessionUpdate: 'user_message_chunk', content });
    const pushAgent = (text: string) =>
      applyAcpSessionUpdate(replayState, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } });

    pushUser({ type: 'text', text: '/compact' });
    pushUser({ type: 'text', text: '如果打断 /compact 会怎样？' });
    pushAgent('可以安全打断。');
    pushUser({ type: 'text', text: '/compact' });
    pushUser({ type: 'text', text: ' 再试试这条' });
    pushAgent('收到。');
    pushUser({ type: 'text', text: 'cancelled prompt' });
    pushUser({ type: 'text', text: 'ask again' });
    pushAgent('ok');
    pushUser({ type: 'text', text: '/compact' });
    pushUser({ type: 'image', data: Buffer.from('png').toString('base64'), mimeType: 'image/png' });
    pushUser({ type: 'text', text: '请看这张图' });

    const userMsgs = replayState.messages.filter((m) => m.role === 'user');
    assert.equal(userMsgs.length, 7);
    assert.deepEqual(
      userMsgs.map((m) => m.blocks.map((b) => (b.kind === 'text' ? b.text : b.kind))),
      [
        ['/compact'],
        ['如果打断 /compact 会怎样？'],
        ['/compact 再试试这条'],
        ['cancelled prompt'],
        ['ask again'],
        ['/compact'],
        ['image', '请看这张图'],
      ]
    );

    // 2) End-to-end replay hydration: pure `/compact` + short prompt with trailing `/compact` tag in transcript + unmatched turn fallback
    const sidReplay = '11111111-2222-4333-8444-555555555551';
    const replayLogsDir = path.join(brainDir, sidReplay, '.system_generated', 'logs');
    await fs.mkdir(replayLogsDir, { recursive: true });
    await fs.writeFile(
      path.join(replayLogsDir, 'transcript.jsonl'),
      [
        JSON.stringify({
          step_index: 1,
          type: 'USER_INPUT',
          source: 'USER_EXPLICIT',
          status: 'DONE',
          created_at: '2026-12-10T02:56:10Z',
          content: '<USER_REQUEST>\nhello?\n</USER_REQUEST>',
        }),
        JSON.stringify({
          step_index: 2,
          type: 'PLANNER_RESPONSE',
          source: 'MODEL',
          status: 'DONE',
          created_at: '2026-12-10T02:56:11Z',
          content: '在的，一切正常！',
        }),
        // An unmatched user turn in transcript (not present in ACP replay) followed by a CHECKPOINT -> must fall back AFTER `在的，一切正常！`
        JSON.stringify({
          step_index: 3,
          type: 'USER_INPUT',
          source: 'USER_EXPLICIT',
          status: 'DONE',
          created_at: '2026-12-20T16:10:00Z',
          content: '<USER_REQUEST>\nmissing-turn-only-in-transcript\n</USER_REQUEST>',
        }),
        JSON.stringify({
          step_index: 4,
          type: 'CHECKPOINT',
          source: 'SYSTEM',
          status: 'DONE',
          created_at: '2026-12-20T16:10:02Z',
          input_tokens: 1000,
          cache_read_tokens: 49000,
          output_tokens: 2000,
          content: '# Resuming from a compaction',
        }),
        JSON.stringify({
          step_index: 5,
          type: 'USER_INPUT',
          source: 'USER_EXPLICIT',
          status: 'DONE',
          created_at: '2026-12-20T16:12:30Z',
          content: '<USER_REQUEST>\n/compact\n</USER_REQUEST>',
        }),
        JSON.stringify({
          step_index: 6,
          type: 'CHECKPOINT',
          source: 'SYSTEM',
          status: 'DONE',
          created_at: '2026-12-20T16:12:31Z',
          input_tokens: 2000,
          cache_read_tokens: 59400,
          output_tokens: 2100,
          content: '# Resuming from a compaction',
        }),
        JSON.stringify({
          step_index: 7,
          type: 'USER_INPUT',
          source: 'USER_EXPLICIT',
          status: 'DONE',
          created_at: '2026-12-20T16:13:20Z',
          content: '<USER_REQUEST>\n如果打断 /compact 会怎样？/compact\n</USER_REQUEST>',
        }),
        JSON.stringify({
          step_index: 8,
          type: 'PLANNER_RESPONSE',
          source: 'MODEL',
          status: 'DONE',
          created_at: '2026-12-20T16:13:25Z',
          input_tokens: 25000,
          cache_read_tokens: 0,
          output_tokens: 300,
          content: '可以安全打断。',
        }),
      ].join('\n') + '\n',
      'utf8'
    );

    const emitter = new EventEmitter();
    let resolvePrompt2: (() => void) | null = null;
    let resolvePrompt3: (() => void) | null = null;
    let promptCallCount = 0;
    const fakeAcp = Object.assign(emitter, {
      getStatus: () => ({ connected: true, serverName: 'mock', version: '1.6.1', stderrTail: [] }),
      getPromptCapabilities: () => ({ image: true, audio: true, embeddedContext: true }),
      notify: async () => {},
      request: async (method: string, params?: Record<string, unknown>) => {
        if (method === 'session/load' && params?.sessionId === sidReplay) {
          emitter.emit('notification', {
            method: 'session/update',
            params: { sessionId: sidReplay, update: { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'hello?' } } },
          });
          emitter.emit('notification', {
            method: 'session/update',
            params: { sessionId: sidReplay, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '在的，一切正常！' } } },
          });
          emitter.emit('notification', {
            method: 'session/update',
            params: { sessionId: sidReplay, update: { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: '/compact' } } },
          });
          emitter.emit('notification', {
            method: 'session/update',
            params: { sessionId: sidReplay, update: { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: '如果打断 /compact 会怎样？' } } },
          });
          emitter.emit('notification', {
            method: 'session/update',
            params: { sessionId: sidReplay, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '可以安全打断。' } } },
          });
          return { modes: { currentModeId: 'default', availableModes: [{ id: 'default', name: 'Default' }] }, configOptions: [] };
        }
        if (method === 'session/new') {
          return {
            sessionId: '11111111-2222-4333-8444-555555555552',
            modes: { currentModeId: 'default', availableModes: [{ id: 'default', name: 'Default' }] },
            configOptions: [],
          };
        }
        if (method === 'session/prompt') {
          promptCallCount += 1;
          if (promptCallCount === 1) {
            await new Promise<void>((r) => {
              resolvePrompt2 = r;
            });
          } else if (promptCallCount === 2) {
            await new Promise<void>((r) => {
              resolvePrompt3 = r;
            });
          }
          return { stopReason: 'end_turn' };
        }
        return {};
      },
    });

    const cfg = {
      host: '127.0.0.1',
      port: 0,
      authToken: 'test-token-compact-fixes-01',
      authTokenFile: path.join(tmpDir, '.token'),
      allowedOrigins: [],
      trustProxy: 'off' as const,
      authGlobalMaxFailures: 60,
      authGlobalWindowMs: 60_000,
      agyBin: 'agy',
      agySettingsPath: path.join(tmpDir, 'no-settings.json'),
      applyCliPermissions: true,
      extraWorkspaces: [wsDir],
      extraLogDirs: [],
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
    const mgr = new SessionManager(fakeAcp as unknown as AcpClient, workspaces, {
      initialMetaWaitMs: 0,
      compactRetryDelaysMs: [10],
      brainRoots: [brainDir],
    });

    const loaded = await mgr.loadOrGetSession(sidReplay, wsDir, true);
    const summaryOrder = loaded.messages.map((m) =>
      m.role === 'system' ? `sys:${m.id}` : `${m.role}:${m.blocks.map((b) => (b.kind === 'text' ? b.text : b.kind)).join('')}`
    );
    assert.deepEqual(summaryOrder, [
      'user:hello?',
      'assistant:在的，一切正常！',
      'sys:msg_compact_4',
      'user:/compact',
      'sys:msg_compact_6',
      'user:如果打断 /compact 会怎样？',
      'assistant:可以安全打断。',
    ]);
    const shortQuestionMsg = loaded.messages.find(
      (m) => m.role === 'user' && m.blocks[0]?.kind === 'text' && m.blocks[0].text === '如果打断 /compact 会怎样？'
    );
    assert.equal(shortQuestionMsg?.timestamp, '2026-12-20T16:13:20Z', 'short prompt with trailing /compact in transcript must still receive timestamp');

    // 3) Mid-turn `/compact <msg>`: emits compaction divider with frozen duration BEFORE session/prompt finishes, no duplicate on turn end
    const sidLive = '11111111-2222-4333-8444-555555555552';
    const liveLogsDir = path.join(brainDir, sidLive, '.system_generated', 'logs');
    await fs.mkdir(liveLogsDir, { recursive: true });
    const liveTranscriptPath = path.join(liveLogsDir, 'transcript.jsonl');
    await mgr.createSession(wsDir);

    const turnCompactWithArg = await mgr.acceptAndStartPrompt(sidLive, '/compact 随便回复点什么', [], [], wsDir);
    const compactUserMsgId = turnCompactWithArg.message.id;

    // Wait a short beat to simulate compaction duration, write CHECKPOINT, then stream first assistant chunk mid-turn
    await new Promise((r) => setTimeout(r, 35));
    await fs.writeFile(
      liveTranscriptPath,
      [
        JSON.stringify({
          step_index: 10,
          type: 'USER_INPUT',
          source: 'USER_EXPLICIT',
          status: 'DONE',
          created_at: new Date().toISOString(),
          content: '<USER_REQUEST>\n/compact 随便回复点什么\n</USER_REQUEST>',
        }),
        JSON.stringify({
          step_index: 11,
          type: 'CHECKPOINT',
          source: 'SYSTEM',
          status: 'DONE',
          created_at: new Date().toISOString(),
          input_tokens: 3000,
          cache_read_tokens: 35000,
          output_tokens: 2100,
          content: '# Resuming from a compaction',
        }),
      ].join('\n') + '\n',
      'utf8'
    );
    emitter.emit('notification', {
      method: 'session/update',
      params: { sessionId: sidLive, update: { sessionUpdate: 'usage_update', used: 22_000, size: 1_000_000 } },
    });
    emitter.emit('notification', {
      method: 'session/update',
      params: { sessionId: sidLive, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '收到！' } } },
    });

    // Wait briefly for async mid-turn scan to complete BEFORE resolving session/prompt!
    for (let i = 0; i < 30; i += 1) {
      const midSnap = await mgr.loadOrGetSession(sidLive, wsDir, false);
      if (midSnap.messages.some((m) => m.id === 'msg_compact_11')) break;
      await new Promise((r) => setTimeout(r, 15));
    }

    const midSnap = await mgr.loadOrGetSession(sidLive, wsDir, false);
    assert.equal(midSnap.isRunning, true, 'turn must still be running when mid-turn compaction divider appears');
    const midOrder = midSnap.messages.map((m) => `${m.role}:${m.id}`);
    const uIdx = midSnap.messages.findIndex((m) => m.id === compactUserMsgId);
    const cIdx = midSnap.messages.findIndex((m) => m.id === 'msg_compact_11');
    const aIdx = midSnap.messages.findIndex((m) => m.role === 'assistant');
    assert.ok(uIdx >= 0 && cIdx === uIdx + 1 && aIdx > cIdx, `expected user -> compaction -> assistant, got ${midOrder.join(', ')}`);
    const midCompactionBlock = midSnap.messages[cIdx].blocks[0];
    assert.equal(midCompactionBlock?.kind, 'compaction');
    if (midCompactionBlock?.kind === 'compaction') {
      assert.equal(midCompactionBlock.compaction.trigger, 'manual');
      assert.equal(midCompactionBlock.compaction.afterTokens, 22_000);
      assert.ok(
        typeof midCompactionBlock.compaction.durationMs === 'number' && midCompactionBlock.compaction.durationMs >= 20,
        'mid-turn /compact <msg> must record frozen compaction duration'
      );
    }
    const frozenDur = midCompactionBlock?.kind === 'compaction' ? midCompactionBlock.compaction.durationMs : undefined;

    // Now finish the turn after an extra delay: must NOT duplicate or inflate frozen compaction duration
    await new Promise((r) => setTimeout(r, 40));
    resolvePrompt2!();
    await turnCompactWithArg.completion;

    const afterTurnSnap = await mgr.loadOrGetSession(sidLive, wsDir, false);
    const compactMsgs = afterTurnSnap.messages.filter((m) => m.id === 'msg_compact_11');
    assert.equal(compactMsgs.length, 1, 'post-turn scan must not duplicate already-emitted mid-turn compaction divider');
    if (compactMsgs[0].blocks[0]?.kind === 'compaction') {
      assert.equal(compactMsgs[0].blocks[0].compaction.durationMs, frozenDur);
    }

    // 4) Mid-turn auto-compaction triggered by sharp usage_update drop (>100k -> <60%)
    emitter.emit('notification', {
      method: 'session/update',
      params: { sessionId: sidLive, update: { sessionUpdate: 'usage_update', used: 240_000, size: 1_000_000 } },
    });
    const turnAuto = await mgr.acceptAndStartPrompt(sidLive, '继续长任务', [], [], wsDir);
    emitter.emit('notification', {
      method: 'session/update',
      params: { sessionId: sidLive, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '处理中...' } } },
    });
    await fs.appendFile(
      liveTranscriptPath,
      [
        JSON.stringify({
          step_index: 50,
          type: 'USER_INPUT',
          source: 'USER_EXPLICIT',
          status: 'DONE',
          created_at: new Date().toISOString(),
          content: '<USER_REQUEST>\n继续长任务\n</USER_REQUEST>',
        }),
        JSON.stringify({
          step_index: 51,
          type: 'PLANNER_RESPONSE',
          source: 'MODEL',
          status: 'DONE',
          created_at: new Date().toISOString(),
          content: '处理中...',
        }),
        JSON.stringify({
          step_index: 60,
          type: 'CHECKPOINT',
          source: 'SYSTEM',
          status: 'DONE',
          created_at: new Date().toISOString(),
          input_tokens: 4000,
          cache_read_tokens: 236000,
          output_tokens: 3000,
          content: '# Resuming from a compaction',
        }),
      ].join('\n') + '\n',
      'utf8'
    );
    emitter.emit('notification', {
      method: 'session/update',
      params: { sessionId: sidLive, update: { sessionUpdate: 'usage_update', used: 42_000, size: 1_000_000 } },
    });

    for (let i = 0; i < 30; i += 1) {
      const snapAutoMid = await mgr.loadOrGetSession(sidLive, wsDir, false);
      if (snapAutoMid.messages.some((m) => m.id === 'msg_compact_60')) break;
      await new Promise((r) => setTimeout(r, 15));
    }
    const snapAutoMid = await mgr.loadOrGetSession(sidLive, wsDir, false);
    assert.equal(snapAutoMid.isRunning, true);
    const autoMsg = snapAutoMid.messages.find((m) => m.id === 'msg_compact_60');
    assert.ok(autoMsg, 'sharp usage drop must trigger immediate mid-turn auto-compaction divider');
    assert.equal(autoMsg?.blocks[0]?.kind, 'compaction');
    if (autoMsg?.blocks[0]?.kind === 'compaction') {
      assert.equal(autoMsg.blocks[0].compaction.trigger, 'auto');
      assert.equal(autoMsg.blocks[0].compaction.afterTokens, 42_000);
    }

    resolvePrompt3!();
    await turnAuto.completion;
    const snapAutoEnd = await mgr.loadOrGetSession(sidLive, wsDir, false);
    assert.equal(snapAutoEnd.messages.filter((m) => m.id === 'msg_compact_60').length, 1);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('P3-3 historical media hydration: restores PDF/image/audio/video from USER_INPUT.media across restarts while blocking spoofed MIME and traversal', async () => {
  const { EventEmitter } = await import('node:events');
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-webui-hist-media-'));
  const wsDir = path.join(tmpDir, 'ws');
  const brainDir = path.join(tmpDir, 'brain');
  const uploadsDir = path.join(tmpDir, 'uploads');
  const sid = '33333333-4444-4555-8666-777777777777';
  const sessionUploadDir = path.join(brainDir, sid, '.user_uploaded');
  const logsDir = path.join(brainDir, sid, '.system_generated', 'logs');
  const outsideFile = path.join(tmpDir, 'outside.pdf');
  await fs.mkdir(wsDir, { recursive: true });
  await fs.mkdir(sessionUploadDir, { recursive: true });
  await fs.mkdir(logsDir, { recursive: true });

  const pdfFile = path.join(sessionUploadDir, 'uploaded_media_0_1797793294826.pdf');
  const jpgFile = path.join(sessionUploadDir, 'uploaded_media_1_1797793294826.jpg');
  const mp3File = path.join(sessionUploadDir, 'uploaded_media_2_1797793294826.mp3');
  const mp4File = path.join(sessionUploadDir, 'uploaded_media_3_1797793294826.mp4');
  const spoofFile = path.join(sessionUploadDir, 'uploaded_media_4_1797793294826.pdf');
  const htmlFile = path.join(sessionUploadDir, 'uploaded_media_5_1797793294826.html');
  await fs.writeFile(pdfFile, Buffer.from('%PDF-1.4\n%%EOF'));
  await fs.writeFile(jpgFile, Buffer.from([0xff, 0xd8, 0xff, 0xd9]));
  await fs.writeFile(mp3File, Buffer.from('ID3-audio'));
  await fs.writeFile(mp4File, Buffer.from('00000018667479706d703432', 'hex'));
  await fs.writeFile(spoofFile, Buffer.from('<script>alert(1)</script>'));
  await fs.writeFile(htmlFile, Buffer.from('<script>alert(1)</script>'));
  await fs.writeFile(outsideFile, Buffer.from('%PDF-1.4\n%%EOF'));

  const toPosix = (p: string) => p.replace(/\\/g, '/');
  await fs.writeFile(
    path.join(logsDir, 'transcript.jsonl'),
    [
      JSON.stringify({
        step_index: 134,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        status: 'DONE',
        created_at: '2026-12-20T19:01:49Z',
        content: [
          '<USER_REQUEST>',
          '本条消息为测试消息，包含多模态附件。',
          '</USER_REQUEST>',
          '<ADDITIONAL_METADATA>',
          'The user has uploaded 1 image(s):',
          `- ${toPosix(jpgFile)}`,
          'You can embed this image in an artifact if you need the USER to review it.',
          '</ADDITIONAL_METADATA>',
        ].join('\n'),
        media: [
          { mime_type: 'application/pdf', uri: toPosix(pdfFile) },
          { mime_type: 'image/jpeg', uri: toPosix(jpgFile) },
          { mime_type: 'audio/mpeg', uri: toPosix(mp3File) },
          { mime_type: 'video/mp4', uri: toPosix(mp4File) },
          { mime_type: 'text/html', uri: toPosix(spoofFile) },
          { mime_type: 'text/html', uri: toPosix(htmlFile) },
          { mime_type: 'application/pdf', uri: toPosix(outsideFile) },
        ],
      }),
    ].join('\n') + '\n',
    'utf8'
  );

  const attachments = new AttachmentStore(uploadsDir);
  try {
    const emitter = new EventEmitter();
    const fakeAcp = Object.assign(emitter, {
      getStatus: () => ({ connected: true, serverName: 'mock', version: '1.6.1', stderrTail: [] }),
      getPromptCapabilities: () => ({ image: true, audio: true, embeddedContext: true }),
      notify: async () => {},
      request: async (method: string, params?: Record<string, unknown>) => {
        if (method === 'session/load' && params?.sessionId === sid) {
          // Real agy acp omits all uploaded media blocks during session/load replay
          emitter.emit('notification', {
            method: 'session/update',
            params: {
              sessionId: sid,
              update: {
                sessionUpdate: 'user_message_chunk',
                content: { type: 'text', text: '本条消息为测试消息，包含多模态附件。' },
              },
            },
          });
          emitter.emit('notification', {
            method: 'session/update',
            params: {
              sessionId: sid,
              update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '收到！' } },
            },
          });
          return { modes: { currentModeId: 'default', availableModes: [{ id: 'default', name: 'Default' }] }, configOptions: [] };
        }
        return {};
      },
    });

    const cfg = {
      host: '127.0.0.1',
      port: 0,
      authToken: 'test-token-hist-media-01',
      authTokenFile: path.join(tmpDir, '.token'),
      allowedOrigins: [],
      trustProxy: 'off' as const,
      authGlobalMaxFailures: 60,
      authGlobalWindowMs: 60_000,
      agyBin: 'agy',
      agySettingsPath: path.join(tmpDir, 'no-settings.json'),
      applyCliPermissions: true,
      extraWorkspaces: [wsDir],
      extraLogDirs: [],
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
    const mgr = new SessionManager(fakeAcp as unknown as AcpClient, workspaces, {
      initialMetaWaitMs: 0,
      attachments,
      brainRoots: [brainDir],
    });

    const snap = await mgr.loadOrGetSession(sid, wsDir, true);
    const userMsg = snap.messages.find((m) => m.role === 'user');
    assert.ok(userMsg);
    // 1 text block + 4 valid media blocks (pdf, jpg, mp3, mp4) in exact order; jpg NOT duplicated; spoof/html/outside rejected
    assert.equal(userMsg.blocks.length, 5);
    assert.deepEqual(
      userMsg.blocks.slice(1).map((b) =>
        b.kind === 'image' || b.kind === 'file' ? { kind: b.kind, mimeType: b.mimeType, name: b.name } : b.kind
      ),
      [
        { kind: 'file', mimeType: 'application/pdf', name: 'uploaded_media_0_1797793294826.pdf' },
        { kind: 'image', mimeType: 'image/jpeg', name: 'uploaded_media_1_1797793294826.jpg' },
        { kind: 'file', mimeType: 'audio/mpeg', name: 'uploaded_media_2_1797793294826.mp3' },
        { kind: 'file', mimeType: 'video/mp4', name: 'uploaded_media_3_1797793294826.mp4' },
      ]
    );

    // Every restored read-only attachment is readable via openReadableTarget without copying or deleting source files on dispose
    for (const blk of userMsg.blocks.slice(1)) {
      if (blk.kind === 'image' || blk.kind === 'file') {
        assert.ok(blk.attachmentId);
        const target = await attachments.openReadableTarget(blk.attachmentId!);
        assert.ok(target && target.size > 0);
        assert.equal(target.meta.owned, false);
        assert.equal(target.meta.sessionId, sid);
      }
    }
    // Revoking session clears all 4 read-only registrations without unlinking source files
    assert.equal(attachments.revokeBySession(sid), 4);
    assert.equal(await fs.access(pdfFile).then(() => true).catch(() => false), true);
    assert.equal(await fs.access(mp3File).then(() => true).catch(() => false), true);
    assert.equal(await fs.access(mp4File).then(() => true).catch(() => false), true);
  } finally {
    attachments.dispose();
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('Auto-compaction mid-turn replay splitting, post-turn fallback placement, and adaptive tail pairing', async () => {
  // 1) Pure findReverseBlockSplitIndex edge cases
  const sampleBlocks: ChatMessage['blocks'] = [
    { id: 'b0', kind: 'thought', text: 'before thought' },
    { id: 'b1', kind: 'tool', tool: { toolCallId: 't1', name: 'read_file', title: 'read_file', status: 'completed' } },
    { id: 'b2', kind: 'plan', entries: [{ content: 'step 1', status: 'completed' }] },
    { id: 'b3', kind: 'thought', text: 'after thought' },
    { id: 'b4', kind: 'text', text: 'final answer' },
  ];
  // Exact split: keeps plan(b2) on the BEFORE side when afterQuota={0,1,1}
  assert.equal(findReverseBlockSplitIndex(sampleBlocks, sampleBlocks.length, { tools: 0, thoughts: 1, texts: 1 }), 3);
  // Missing/dropped thought guard: stops at pre-checkpoint tool(b1) without pulling plan(b2) across
  const droppedThoughtBlocks: ChatMessage['blocks'] = [sampleBlocks[0], sampleBlocks[1], sampleBlocks[2], sampleBlocks[4]];
  assert.equal(
    findReverseBlockSplitIndex(droppedThoughtBlocks, droppedThoughtBlocks.length, { tools: 0, thoughts: 1, texts: 1 }),
    3
  );
  // Plan block emitted INSIDE the post-checkpoint segment stays on the AFTER side
  const planInsideAfter: ChatMessage['blocks'] = [sampleBlocks[1], sampleBlocks[3], sampleBlocks[2], sampleBlocks[4]];
  assert.equal(
    findReverseBlockSplitIndex(planInsideAfter, planInsideAfter.length, { tools: 0, thoughts: 1, texts: 1 }),
    1
  );
  // Fully truncated pre-checkpoint blocks: returns 0 (caller must not emit empty pre-assistant)
  assert.equal(
    findReverseBlockSplitIndex([sampleBlocks[3], sampleBlocks[4]], 2, { tools: 0, thoughts: 1, texts: 1 }),
    0
  );

  // 2) Full SessionManager replay tests: mid-turn single split, head-truncated split, multi-compaction split,
  //    fully-truncated fallback, end-of-turn auto-compaction, and pre-step-1 manual/auto preservation
  const { EventEmitter } = await import('node:events');
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-webui-autocompact-split-'));
  const wsDir = path.join(tmpDir, 'ws');
  const brainDir = path.join(tmpDir, 'brain');
  await fs.mkdir(wsDir, { recursive: true });

  const sidHist = '44444444-5555-4666-8777-888888888881';
  const histLogsDir = path.join(brainDir, sidHist, '.system_generated', 'logs');
  await fs.mkdir(histLogsDir, { recursive: true });
  await fs.writeFile(
    path.join(histLogsDir, 'transcript.jsonl'),
    [
      // Turn 0: mid-turn single auto-compaction (before: 1 thought + 1 tool + 1 intermediate text; after: 1 thought + 1 tool + 1 final text)
      JSON.stringify({
        step_index: 10,
        type: 'USER_INPUT',
        source: 'USER_EXPLICIT',
        status: 'DONE',
        created_at: '2026-12-21T08:09:54Z',
        content: '<USER_REQUEST>\n落地\n</USER_REQUEST>',
      }),
      JSON.stringify({
        step_index: 11,
        type: 'PLANNER_RESPONSE',
        source: 'MODEL',
        status: 'DONE',
        created_at: '2026-12-21T08:10:00Z',
        thinking: '先改文件',
        content: '正在执行修改',
        tool_calls: [{ name: 'write_file', args: {} }],
      }),
      JSON.stringify({
        step_index: 20,
        type: 'CHECKPOINT',
        source: 'SYSTEM',
        status: 'DONE',
        created_at: '2026-12-21T08:11:58Z',
        input_tokens: 5000,
        cache_read_tokens: 245000,
        output_tokens: 3200,
        content: '# Resuming from a compaction',
      }),
      JSON.stringify({
        step_index: 21,
        type: 'PLANNER_RESPONSE',
        source: 'MODEL',
        status: 'DONE',
        created_at: '2026-12-21T08:12:15Z',
        input_tokens: 24000,
        cache_read_tokens: 0,
        thinking: '继续验证',
        tool_calls: [{ name: 'manage_task', args: {} }],
      }),
      JSON.stringify({
        step_index: 22,
        type: 'PLANNER_RESPONSE',
        source: 'MODEL',
        status: 'DONE',
        created_at: '2026-12-21T08:14:27Z',
        content: '全部完成。',
      }),

      // Turn 1: head-truncated replay (transcript has 3 tools before CP 30, ACP replays only last 1 tool before + 1 thought + 1 text after)
      JSON.stringify({
        step_index: 25,
        type: 'USER_INPUT',
        source: 'USER_EXPLICIT',
        status: 'DONE',
        created_at: '2026-12-21T08:20:00Z',
        content: '<USER_REQUEST>\n超长回合\n</USER_REQUEST>',
      }),
      JSON.stringify({
        step_index: 26,
        type: 'PLANNER_RESPONSE',
        source: 'MODEL',
        status: 'DONE',
        created_at: '2026-12-21T08:20:10Z',
        tool_calls: [{ name: 'read_file' }, { name: 'run_command' }, { name: 'update_steps' }],
      }),
      JSON.stringify({
        step_index: 30,
        type: 'CHECKPOINT',
        source: 'SYSTEM',
        status: 'DONE',
        created_at: '2026-12-21T08:21:00Z',
        input_tokens: 4000,
        cache_read_tokens: 220000,
        output_tokens: 2800,
        content: '# Resuming from a compaction',
      }),
      JSON.stringify({
        step_index: 31,
        type: 'PLANNER_RESPONSE',
        source: 'MODEL',
        status: 'DONE',
        created_at: '2026-12-21T08:21:20Z',
        input_tokens: 21000,
        cache_read_tokens: 0,
        thinking: '总结结果',
        content: '超长回合完成。',
      }),

      // Turn 2: two mid-turn auto-compactions in a single turn (CP 42 and CP 45)
      JSON.stringify({
        step_index: 40,
        type: 'USER_INPUT',
        source: 'USER_EXPLICIT',
        status: 'DONE',
        created_at: '2026-12-21T08:30:00Z',
        content: '<USER_REQUEST>\n双压缩回合\n</USER_REQUEST>',
      }),
      JSON.stringify({
        step_index: 41,
        type: 'PLANNER_RESPONSE',
        source: 'MODEL',
        status: 'DONE',
        created_at: '2026-12-21T08:30:05Z',
        tool_calls: [{ name: 'read_file' }],
      }),
      JSON.stringify({
        step_index: 42,
        type: 'CHECKPOINT',
        source: 'SYSTEM',
        status: 'DONE',
        created_at: '2026-12-21T08:30:20Z',
        input_tokens: 3000,
        cache_read_tokens: 200000,
        output_tokens: 2000,
        content: '# Resuming',
      }),
      JSON.stringify({
        step_index: 43,
        type: 'PLANNER_RESPONSE',
        source: 'MODEL',
        status: 'DONE',
        created_at: '2026-12-21T08:30:30Z',
        input_tokens: 20000,
        cache_read_tokens: 0,
        tool_calls: [{ name: 'edit_file' }],
      }),
      JSON.stringify({
        step_index: 45,
        type: 'CHECKPOINT',
        source: 'SYSTEM',
        status: 'DONE',
        created_at: '2026-12-21T08:30:40Z',
        input_tokens: 3000,
        cache_read_tokens: 205000,
        output_tokens: 2100,
        content: '# Resuming',
      }),
      JSON.stringify({
        step_index: 46,
        type: 'PLANNER_RESPONSE',
        source: 'MODEL',
        status: 'DONE',
        created_at: '2026-12-21T08:30:55Z',
        input_tokens: 22000,
        cache_read_tokens: 0,
        content: '两次压缩后收尾。',
      }),

      // Turn 3: end-of-turn auto-compaction (before > 0, after === 0)
      JSON.stringify({
        step_index: 50,
        type: 'USER_INPUT',
        source: 'USER_EXPLICIT',
        status: 'DONE',
        created_at: '2026-12-21T08:40:00Z',
        content: '<USER_REQUEST>\n末尾压缩\n</USER_REQUEST>',
      }),
      JSON.stringify({
        step_index: 51,
        type: 'PLANNER_RESPONSE',
        source: 'MODEL',
        status: 'DONE',
        created_at: '2026-12-21T08:40:08Z',
        content: '已处理完毕。',
      }),
      JSON.stringify({
        step_index: 52,
        type: 'CHECKPOINT',
        source: 'SYSTEM',
        status: 'DONE',
        created_at: '2026-12-21T08:40:12Z',
        input_tokens: 3000,
        cache_read_tokens: 210000,
        output_tokens: 2000,
        content: '# Resuming',
      }),

      // Turn 4: pre-step-1 manual /compact <question> (before === 0, after > 0) -> must stay directly below user
      JSON.stringify({
        step_index: 60,
        type: 'USER_INPUT',
        source: 'USER_EXPLICIT',
        status: 'DONE',
        created_at: '2026-12-21T08:45:00Z',
        content: '<USER_REQUEST>\n/compact 继续检查\n</USER_REQUEST>',
      }),
      JSON.stringify({
        step_index: 61,
        type: 'CHECKPOINT',
        source: 'SYSTEM',
        status: 'DONE',
        created_at: '2026-12-21T08:45:05Z',
        input_tokens: 2500,
        cache_read_tokens: 180000,
        output_tokens: 1800,
        content: '# Resuming',
      }),
      JSON.stringify({
        step_index: 62,
        type: 'PLANNER_RESPONSE',
        source: 'MODEL',
        status: 'DONE',
        created_at: '2026-12-21T08:45:10Z',
        input_tokens: 19000,
        cache_read_tokens: 0,
        content: '压缩后继续检查完成。',
      }),

      // Turn 5: ACP truncated ALL pre-checkpoint blocks -> no empty assistant segment emitted
      JSON.stringify({
        step_index: 70,
        type: 'USER_INPUT',
        source: 'USER_EXPLICIT',
        status: 'DONE',
        created_at: '2026-12-21T08:50:00Z',
        content: '<USER_REQUEST>\n前段全裁\n</USER_REQUEST>',
      }),
      JSON.stringify({
        step_index: 71,
        type: 'PLANNER_RESPONSE',
        source: 'MODEL',
        status: 'DONE',
        created_at: '2026-12-21T08:50:02Z',
        tool_calls: [{ name: 'read_file' }],
      }),
      JSON.stringify({
        step_index: 72,
        type: 'CHECKPOINT',
        source: 'SYSTEM',
        status: 'DONE',
        created_at: '2026-12-21T08:50:05Z',
        input_tokens: 2000,
        cache_read_tokens: 150000,
        output_tokens: 1500,
        content: '# Resuming',
      }),
      JSON.stringify({
        step_index: 73,
        type: 'PLANNER_RESPONSE',
        source: 'MODEL',
        status: 'DONE',
        created_at: '2026-12-21T08:50:10Z',
        input_tokens: 16000,
        cache_read_tokens: 0,
        content: '仅剩后段回复。',
      }),
    ].join('\n') + '\n',
    'utf8'
  );

  // Also test incremental cursor + post-turn fallback scan (Cause 2)
  const sidLive = '44444444-5555-4666-8777-888888888882';
  const liveLogsDir = path.join(brainDir, sidLive, '.system_generated', 'logs');
  await fs.mkdir(liveLogsDir, { recursive: true });
  const liveTranscriptPath = path.join(liveLogsDir, 'transcript.jsonl');

  const emitter = new EventEmitter();
  const emitUpdate = (sessionId: string, update: Record<string, unknown>) => {
    emitter.emit('notification', { method: 'session/update', params: { sessionId, update } });
  };

  const waitUntil = async (predicate: () => boolean, timeoutMs = 2000): Promise<void> => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (predicate()) return;
      await new Promise((r) => setTimeout(r, 10));
    }
    throw new Error(`waitUntil timed out after ${timeoutMs}ms`);
  };
  const mgrHolder: { current: SessionManager | null } = { current: null };
  let promptStep = 0;
  const fakeAcp = Object.assign(emitter, {
    getStatus: () => ({ connected: true, serverName: 'mock', version: '1.6.1', stderrTail: [] }),
    recycle: async () => {},
    async request(method: string, params: Record<string, unknown>) {
      if (method === 'session/load' && params.sessionId === sidHist) {
        // Turn 0 (full replay, single merged assistant)
        emitUpdate(sidHist, { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: '落地' } });
        emitUpdate(sidHist, { sessionUpdate: 'agent_thought_chunk', messageId: 'step-11', content: { type: 'text', text: '先改文件' } });
        emitUpdate(sidHist, { sessionUpdate: 'agent_message_chunk', messageId: 'step-11', content: { type: 'text', text: '正在执行修改' } });
        emitUpdate(sidHist, { sessionUpdate: 'tool_call', toolCallId: 'tc_write', name: 'write_file', title: 'write_file', status: 'completed' });
        emitUpdate(sidHist, { sessionUpdate: 'agent_thought_chunk', messageId: 'step-21', content: { type: 'text', text: '继续验证' } });
        emitUpdate(sidHist, { sessionUpdate: 'tool_call', toolCallId: 'tc_manage', name: 'manage_task', title: 'manage_task', status: 'completed' });
        emitUpdate(sidHist, { sessionUpdate: 'agent_message_chunk', messageId: 'step-22', content: { type: 'text', text: '全部完成。' } });

        // Turn 1 (head-truncated replay: only last tool update_steps before CP + thought + text after CP)
        emitUpdate(sidHist, { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: '超长回合' } });
        emitUpdate(sidHist, { sessionUpdate: 'tool_call', toolCallId: 'tc_steps', name: 'update_steps', title: 'update_steps', status: 'completed' });
        emitUpdate(sidHist, { sessionUpdate: 'agent_thought_chunk', messageId: 'step-31', content: { type: 'text', text: '总结结果' } });
        emitUpdate(sidHist, { sessionUpdate: 'agent_message_chunk', messageId: 'step-31', content: { type: 'text', text: '超长回合完成。' } });

        // Turn 2 (two mid-turn compactions)
        emitUpdate(sidHist, { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: '双压缩回合' } });
        emitUpdate(sidHist, { sessionUpdate: 'tool_call', toolCallId: 'tc_r1', name: 'read_file', title: 'read_file', status: 'completed' });
        emitUpdate(sidHist, { sessionUpdate: 'tool_call', toolCallId: 'tc_e1', name: 'edit_file', title: 'edit_file', status: 'completed' });
        emitUpdate(sidHist, { sessionUpdate: 'agent_message_chunk', messageId: 'step-46', content: { type: 'text', text: '两次压缩后收尾。' } });

        // Turn 3 (end-of-turn compaction)
        emitUpdate(sidHist, { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: '末尾压缩' } });
        emitUpdate(sidHist, { sessionUpdate: 'agent_message_chunk', messageId: 'step-51', content: { type: 'text', text: '已处理完毕。' } });

        // Turn 4 (manual /compact <question>)
        emitUpdate(sidHist, { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: '/compact 继续检查' } });
        emitUpdate(sidHist, { sessionUpdate: 'agent_message_chunk', messageId: 'step-62', content: { type: 'text', text: '压缩后继续检查完成。' } });

        // Turn 5 (ACP truncated all pre-CP blocks, only final text remains)
        emitUpdate(sidHist, { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: '前段全裁' } });
        emitUpdate(sidHist, { sessionUpdate: 'agent_message_chunk', messageId: 'step-73', content: { type: 'text', text: '仅剩后段回复。' } });

        return { configOptions: [], modes: { currentModeId: 'default', availableModes: [{ id: 'default', name: 'Default' }] } };
      }
      if (method === 'session/new') {
        return { sessionId: sidLive, configOptions: [], modes: { currentModeId: 'default', availableModes: [{ id: 'default', name: 'Default' }] } };
      }
      if (method === 'session/prompt' && params.sessionId === sidLive) {
        promptStep += 1;
        if (promptStep === 1) {
          // Simulate a mid-turn auto-compaction NOT caught by usage_update drop (usage stays <= 100k)
          emitUpdate(sidLive, { sessionUpdate: 'usage_update', used: 80_000, size: 1_000_000 });
          emitUpdate(sidLive, { sessionUpdate: 'tool_call', toolCallId: 'tc_live_1', name: 'read_file', title: 'read_file', status: 'completed' });
          await fs.writeFile(
            liveTranscriptPath,
            [
              JSON.stringify({
                step_index: 100,
                type: 'USER_INPUT',
                source: 'USER_EXPLICIT',
                status: 'DONE',
                created_at: new Date().toISOString(),
                content: '<USER_REQUEST>\n低水位自动压缩\n</USER_REQUEST>',
              }),
              JSON.stringify({
                step_index: 101,
                type: 'PLANNER_RESPONSE',
                source: 'MODEL',
                status: 'DONE',
                created_at: new Date().toISOString(),
                tool_calls: [{ name: 'read_file' }],
              }),
            ].join('\n') + '\n',
            'utf8'
          );
          // Advance transcriptCursor mid-turn BEFORE CHECKPOINT is written (exercises incremental cursor continuity!)
          const partial = await readTranscriptTailCheckpoints(liveTranscriptPath, null);
          assert.deepEqual(partial.cursor.turnBlocksSinceLastUser, { tools: 1, thoughts: 0, texts: 0 });

          await fs.appendFile(
            liveTranscriptPath,
            [
              JSON.stringify({
                step_index: 105,
                type: 'CHECKPOINT',
                source: 'SYSTEM',
                status: 'DONE',
                created_at: new Date().toISOString(),
                input_tokens: 4000,
                cache_read_tokens: 76000,
                output_tokens: 1800,
                content: '# Resuming',
              }),
              JSON.stringify({
                step_index: 106,
                type: 'PLANNER_RESPONSE',
                source: 'MODEL',
                status: 'DONE',
                created_at: new Date().toISOString(),
                input_tokens: 18000,
                cache_read_tokens: 0,
                content: '低水位自动压缩后的回答。',
              }),
            ].join('\n') + '\n',
            'utf8'
          );
          emitUpdate(sidLive, {
            sessionUpdate: 'agent_message_chunk',
            messageId: 'step-106',
            content: { type: 'text', text: '低水位自动压缩后的回答。' },
          });
          return { stopReason: 'end_turn' };
        }
        if (promptStep === 2) {
          // P2-02: /compact <long task> triggers opening manual compact AND later triggers mid-turn auto-compaction in the SAME turn
          await new Promise((r) => setTimeout(r, 25));
          await fs.appendFile(
            liveTranscriptPath,
            [
              JSON.stringify({
                step_index: 120,
                type: 'USER_INPUT',
                source: 'USER_EXPLICIT',
                status: 'DONE',
                created_at: new Date().toISOString(),
                content: '<USER_REQUEST>\n/compact 执行长任务\n</USER_REQUEST>',
              }),
              JSON.stringify({
                step_index: 121,
                type: 'CHECKPOINT',
                source: 'SYSTEM',
                status: 'DONE',
                created_at: new Date().toISOString(),
                input_tokens: 4000,
                cache_read_tokens: 180000,
                output_tokens: 2000,
                content: '# Resuming manual compact',
              }),
            ].join('\n') + '\n',
            'utf8'
          );
          emitUpdate(sidLive, { sessionUpdate: 'usage_update', used: 22_000, size: 1_000_000 });
          emitUpdate(sidLive, {
            sessionUpdate: 'tool_call',
            toolCallId: 'tc_live_2a',
            name: 'read_file',
            title: 'read_file',
            status: 'completed',
          });
          // Wait deterministically for opening mid-turn manual compact scan before triggering subsequent auto-compaction
          await waitUntil(() =>
            Boolean(mgrHolder.current?.getCachedSnapshot(sidLive, 0)?.messages.some((m) => m.id === 'msg_compact_121'))
          );

          // Grow context > 100k, emit planner + auto CHECKPOINT, then drop usage < 60%
          emitUpdate(sidLive, { sessionUpdate: 'usage_update', used: 220_000, size: 1_000_000 });
          await fs.appendFile(
            liveTranscriptPath,
            [
              JSON.stringify({
                step_index: 122,
                type: 'PLANNER_RESPONSE',
                source: 'MODEL',
                status: 'DONE',
                created_at: new Date().toISOString(),
                input_tokens: 22000,
                cache_read_tokens: 0,
                tool_calls: [{ name: 'read_file' }],
              }),
              JSON.stringify({
                step_index: 130,
                type: 'CHECKPOINT',
                source: 'SYSTEM',
                status: 'DONE',
                created_at: new Date().toISOString(),
                input_tokens: 5000,
                cache_read_tokens: 215000,
                output_tokens: 2500,
                content: '# Resuming mid-turn auto compact',
              }),
            ].join('\n') + '\n',
            'utf8'
          );
          emitUpdate(sidLive, { sessionUpdate: 'usage_update', used: 35_000, size: 1_000_000 });
          // Wait deterministically for live mid-turn auto scan BEFORE emitting post-compaction reply
          await waitUntil(() =>
            Boolean(mgrHolder.current?.getCachedSnapshot(sidLive, 0)?.messages.some((m) => m.id === 'msg_compact_130'))
          );

          await fs.appendFile(
            liveTranscriptPath,
            JSON.stringify({
              step_index: 131,
              type: 'PLANNER_RESPONSE',
              source: 'MODEL',
              status: 'DONE',
              created_at: new Date().toISOString(),
              input_tokens: 35000,
              cache_read_tokens: 0,
              content: '长任务执行完毕。',
            }) + '\n',
            'utf8'
          );
          emitUpdate(sidLive, {
            sessionUpdate: 'agent_message_chunk',
            messageId: 'step-131',
            content: { type: 'text', text: '长任务执行完毕。' },
          });
          return { stopReason: 'end_turn' };
        }
      }
      return {};
    },
  });

  const cfg = {
    host: '127.0.0.1',
    port: 0,
    authToken: 'test-token',
    authTokenFile: path.join(tmpDir, '.token'),
    allowedOrigins: [],
    trustProxy: 'off' as const,
    authGlobalMaxFailures: 60,
    authGlobalWindowMs: 60_000,
    agyBin: 'agy',
    agySettingsPath: path.join(tmpDir, 'no-settings.json'),
    applyCliPermissions: true,
    extraWorkspaces: [wsDir],
    extraLogDirs: [],
    processPerSession: false,
    quotaCacheTtlMs: 300_000,
    updateCheckCacheTtlMs: 1_800_000,
    sessionSizeWaitMs: 0,
    sessionSizeRefreshWaitMs: 0,
    enableSelfUpdate: false,
    selfUpdateRestartMode: 'exit' as const,
    projectRoot: wsDir,
    runtimeRoot: wsDir,
  } as unknown as ServerConfig;

  const workspaces = new WorkspaceService(cfg);
  const mgr = new SessionManager(fakeAcp as unknown as AcpClient, workspaces, {
    initialMetaWaitMs: 0,
    compactRetryDelaysMs: [10],
    brainRoots: [brainDir],
  });
  mgrHolder.current = mgr;

  try {
    const snap = await mgr.loadOrGetSession(sidHist, wsDir, true, undefined, 0);
    const describe = (msgs: ChatMessage[]) =>
      msgs.map((m) => {
        if (m.role === 'system') return `sys:${m.id}`;
        const blkDesc = m.blocks
          .map((b) => (b.kind === 'tool' ? `tool:${b.tool.name}` : `${b.kind}:${b.kind === 'text' || b.kind === 'thought' ? b.text : ''}`))
          .join(',');
        return `${m.role}[${blkDesc}]`;
      });

    assert.deepEqual(describe(snap.messages), [
      // Turn 0: split between write_file and continuing thought/manage_task/final answer
      'user[text:落地]',
      'assistant[thought:先改文件,text:正在执行修改,tool:write_file]',
      'sys:msg_compact_20',
      'assistant[thought:继续验证,tool:manage_task,text:全部完成。]',
      // Turn 1: head-truncated split between update_steps and final thought/text
      'user[text:超长回合]',
      'assistant[tool:update_steps]',
      'sys:msg_compact_30',
      'assistant[thought:总结结果,text:超长回合完成。]',
      // Turn 2: two mid-turn compactions split into 3 assistant segments
      'user[text:双压缩回合]',
      'assistant[tool:read_file]',
      'sys:msg_compact_42',
      'assistant[tool:edit_file]',
      'sys:msg_compact_45',
      'assistant[text:两次压缩后收尾。]',
      // Turn 3: end-of-turn auto-compaction placed AFTER assistant
      'user[text:末尾压缩]',
      'assistant[text:已处理完毕。]',
      'sys:msg_compact_52',
      // Turn 4: manual /compact <question> (before===0) stays directly below user
      'user[text:/compact 继续检查]',
      'sys:msg_compact_61',
      'assistant[text:压缩后继续检查完成。]',
      // Turn 5: fully truncated pre-CP blocks -> no empty assistant segment, divider placed before assistant
      'user[text:前段全裁]',
      'sys:msg_compact_72',
      'assistant[text:仅剩后段回复。]',
    ]);

    // Verify turn-level metadata & acpMessageId remain ONLY on final split segment while per-block timestamp stays on pre-segment
    const turn0Pre = snap.messages[1];
    const turn0Final = snap.messages[3];
    assert.notEqual(turn0Pre.id, turn0Final.id);
    assert.equal(turn0Pre.completedAt, undefined);
    assert.equal(turn0Pre.durationMs, undefined);
    assert.equal(turn0Pre.waitMs, undefined);
    assert.equal(turn0Pre.turnStatus, undefined);
    assert.equal(turn0Pre.timingSource, undefined);
    assert.equal(turn0Pre.acpMessageId, undefined);
    const turn0PreText = turn0Pre.blocks.find((b) => b.kind === 'text');
    assert.ok(turn0PreText && turn0PreText.kind === 'text');
    assert.equal(turn0PreText.timestamp, '2026-12-21T08:10:00Z');
    assert.equal(turn0PreText.isTurnFinal, false);

    assert.equal(turn0Final.acpMessageId, 'step-22');
    assert.equal(turn0Final.completedAt, '2026-12-21T08:14:27Z');
    assert.equal(turn0Final.turnStatus, 'completed');
    assert.equal(turn0Final.timingSource, 'transcript');
    assert.ok(typeof turn0Final.durationMs === 'number' && turn0Final.durationMs > 0);

    // Reloading is idempotent (no duplicate dividers, stable IDs)
    const snapReload = await mgr.loadOrGetSession(sidHist, wsDir, true, undefined, 0);
    assert.deepEqual(
      snapReload.messages.map((m) => m.id),
      snap.messages.map((m) => m.id)
    );

    // 3) Cause 2: post-turn fallback scan catches mid-turn auto-compaction (before > 0) -> appends AFTER assistant, not under user
    await mgr.createSession(wsDir);
    const liveTurn = await mgr.acceptAndStartPrompt(sidLive, '低水位自动压缩', [], [], wsDir);
    await liveTurn.completion;
    const liveSnap = await mgr.loadOrGetSession(sidLive, wsDir, false, undefined, 0);
    const liveRoles = liveSnap.messages.map((m) => (m.role === 'system' ? `sys:${m.id}` : m.role));
    assert.deepEqual(liveRoles, ['user', 'assistant', 'sys:msg_compact_105']);

    // 3b) REVIEW_20261221_03 P2-02: /compact <long task> with a subsequent mid-turn auto-compaction in the SAME turn
    const compactLongTurn = await mgr.acceptAndStartPrompt(sidLive, '/compact 执行长任务', [], [], wsDir);
    await compactLongTurn.completion;
    const liveSnap2 = await mgr.loadOrGetSession(sidLive, wsDir, false, undefined, 0);
    const turn2Slice = liveSnap2.messages.slice(3);
    assert.deepEqual(
      turn2Slice.map((m) => (m.role === 'system' ? `sys:${m.id}` : m.role)),
      ['user', 'sys:msg_compact_121', 'assistant', 'sys:msg_compact_130', 'assistant']
    );
    const manualBlock = turn2Slice[1].blocks[0];
    const autoBlock = turn2Slice[3].blocks[0];
    assert.equal(manualBlock?.kind, 'compaction');
    assert.equal(autoBlock?.kind, 'compaction');
    if (manualBlock?.kind === 'compaction' && autoBlock?.kind === 'compaction') {
      assert.equal(manualBlock.compaction.trigger, 'manual');
      assert.ok(typeof manualBlock.compaction.durationMs === 'number' && manualBlock.compaction.durationMs >= 15);
      assert.equal(autoBlock.compaction.trigger, 'auto');
      assert.equal(autoBlock.compaction.durationMs, undefined, 'mid-turn auto compact must not inherit opening manual durationMs');
      assert.equal(autoBlock.compaction.afterTokens, 35_000);
    }

    // 4) selectAdaptiveTailMessages walks back across split [assistantPre, system, assistantFinal] to include opening user prompt
    const oldHistory: ChatMessage[] = [];
    for (let i = 0; i < 10; i += 1) {
      oldHistory.push({ id: `u_${i}`, role: 'user', blocks: [{ id: `ub_${i}`, kind: 'text', text: 'x'.repeat(240) }] });
      oldHistory.push({ id: `a_${i}`, role: 'assistant', blocks: [{ id: `ab_${i}`, kind: 'text', text: 'y'.repeat(240) }] });
    }
    const splitTailHistory: ChatMessage[] = [
      ...oldHistory,
      { id: 'split_u', role: 'user', blocks: [{ id: 'su', kind: 'text', text: '落地' }] },
      { id: 'split_a1', role: 'assistant', blocks: [{ id: 'sa1', kind: 'text', text: 'a'.repeat(1600) }] },
      { id: 'split_sys', role: 'system', blocks: [{ id: 'ss', kind: 'compaction', compaction: { trigger: 'auto' } }] },
      { id: 'split_a2', role: 'assistant', blocks: [{ id: 'sa2', kind: 'text', text: 'b'.repeat(2400) }] },
    ];
    const mobileTail = selectAdaptiveTailMessages(splitTailHistory, 'mobile');
    assert.deepEqual(
      mobileTail.map((m) => m.id),
      ['split_u', 'split_a1', 'split_sys', 'split_a2']
    );

    // Still respects maxCount cap when a single split turn exceeds mobile maxCount (10)
    const oversizedSplitTurn: ChatMessage[] = [
      ...oldHistory,
      { id: 'huge_u', role: 'user', blocks: [{ id: 'hu', kind: 'text', text: 'huge' }] },
    ];
    for (let i = 0; i < 6; i += 1) {
      oversizedSplitTurn.push(
        { id: `ha_${i}`, role: 'assistant', blocks: [{ id: `hab_${i}`, kind: 'text', text: 'm'.repeat(1500) }] },
        { id: `hs_${i}`, role: 'system', blocks: [{ id: `hsb_${i}`, kind: 'compaction', compaction: { trigger: 'auto' } }] }
      );
    }
    oversizedSplitTurn.push({
      id: 'ha_final',
      role: 'assistant',
      blocks: [{ id: 'haf', kind: 'text', text: 'z'.repeat(2500) }],
    });
    const boundedTail = selectAdaptiveTailMessages(oversizedSplitTurn, 'mobile');
    assert.ok(boundedTail.length <= 10, `expected bounded tail <= 10, got ${boundedTail.length}`);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('REVIEW_20261222_01: SessionManager auth broadcast, turn token isolation, closeSession cleanup, compaction_update delta, fork/preferredMode fail-closed, replay ref-note merge, and slash aliases', async () => {
  const { EventEmitter } = await import('node:events');
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-rev22-sm-'));
  const wsA = path.join(tmpDir, 'ws-a');
  const wsB = path.join(tmpDir, 'ws-b');
  const brainDir = path.join(tmpDir, 'brain');
  const uploadDir = path.join(tmpDir, 'uploads');
  await fs.mkdir(wsA, { recursive: true });
  await fs.mkdir(wsB, { recursive: true });

  const settingsPath = path.join(tmpDir, 'settings.json');
  await fs.writeFile(settingsPath, JSON.stringify({ approvalMode: 'auto-edit' }), 'utf8');

  // 1) P2-05: mergeSlashCommands deduplicates WebUI aliases (clear/quota/settings/updates)
  const mergedCmds = mergeSlashCommands([
    { name: 'clear', description: 'ACP clear', source: 'acp' },
    { name: 'quota', description: 'ACP quota', source: 'acp' },
    { name: 'compact', description: 'ACP compact', source: 'acp' },
  ]);
  assert.equal(mergedCmds.filter((c) => c.name === 'clear' || c.name === 'new').length, 1);
  assert.equal(mergedCmds.filter((c) => c.name === 'quota' || c.name === 'usage').length, 1);
  assert.equal(mergedCmds.find((c) => c.name === 'new')?.source, 'webui');
  assert.equal(mergedCmds.find((c) => c.name === 'compact')?.source, 'acp');

  // 2) P2-03 + P1-03: replay merges uploaded-attachment ref notes without splitting userTurnIndex, while still splitting pure `/compact`, and dedupes/binds inline media
  const attachments = new AttachmentStore(uploadDir);
  const pngB64 = Buffer.from('89504e470d0a1a0a0000000d494844520000000100000001', 'hex').toString('base64');
  const makeReplayState = () => ({
    sessionId: 'sess-replay-p203',
    cwd: wsA,
    title: 'Replay',
    isRunning: false,
    stateVersion: 0,
    activePromptCount: 0,
    isReplaying: true,
    silentRehydrate: false,
    pendingLocalPromptTexts: [],
    lastActiveAt: Date.now(),
    usage: null,
    configOptions: [],
    modes: null,
    acpCommands: [],
    messages: [] as ChatMessage[],
    pendingPermissions: new Map(),
    pendingElicitations: new Map(),
    subscribers: new Set<WebSocket>(),
    lastError: null,
  });
  const replayState = makeReplayState();
  applyAcpSessionUpdate(replayState, {
    sessionUpdate: 'user_message_chunk',
    content: { type: 'text', text: '请帮我看这个大文件' },
  }, attachments);
  applyAcpSessionUpdate(replayState, {
    sessionUpdate: 'user_message_chunk',
    content: {
      type: 'text',
      text: '[用户上传了附件「big.bin」（application/octet-stream，12.0 MB），已保存至临时路径：/tmp/big.bin。如需查看或分析该文件内容，请使用 read_file 或合适工具读取。]',
    },
  }, attachments);
  applyAcpSessionUpdate(replayState, {
    sessionUpdate: 'user_message_chunk',
    content: { type: 'image', data: pngB64, mimeType: 'image/png' },
  }, attachments);
  assert.equal(replayState.messages.length, 1, 'attachment ref note must merge into same user turn');
  assert.equal(replayState.messages[0].blocks.length, 3);
  const imgBlk1 = replayState.messages[0].blocks[2];
  assert.equal(imgBlk1.kind, 'image');
  assert.ok(imgBlk1.attachmentId);
  assert.equal(attachments.get(imgBlk1.attachmentId!)?.workspacePath, wsA);

  // Replaying identical image again reuses dedupeKey instead of allocating a second temp file
  const replayState2 = makeReplayState();
  applyAcpSessionUpdate(replayState2, {
    sessionUpdate: 'user_message_chunk',
    content: { type: 'image', data: pngB64, mimeType: 'image/png' },
  }, attachments);
  const imgBlk2 = replayState2.messages[0].blocks[0];
  assert.equal(imgBlk2.kind, 'image');
  assert.equal(imgBlk2.attachmentId, imgBlk1.attachmentId);

  // Pure /compact followed by an attachment-only next turn MUST still split into 2 user turns
  const pureCompactReplay = makeReplayState();
  applyAcpSessionUpdate(pureCompactReplay, {
    sessionUpdate: 'user_message_chunk',
    content: { type: 'text', text: '/compact' },
  });
  applyAcpSessionUpdate(pureCompactReplay, {
    sessionUpdate: 'user_message_chunk',
    content: {
      type: 'text',
      text: '[用户上传了附件「big.bin」（application/octet-stream，12.0 MB），已保存至临时路径：/tmp/big.bin。如需查看或分析该文件内容，请使用 read_file 或合适工具读取。]',
    },
  });
  assert.equal(pureCompactReplay.messages.length, 2);

  // 3) P3-01: AcpClient.notifyIfConnected does not spawn child when disconnected
  const acpDisconnected = new AcpClient({ agyBin: 'nonexistent-agy-bin' });
  assert.equal(acpDisconnected.notifyIfConnected('session/cancel', { sessionId: 's-1' }), false);

  // 4) Full SessionManager verification: P1-01, P1-05, P1-06, P1-07, P1-08, P1-09, P2-01, P2-02
  const emitter = new EventEmitter();
  let acpConnected = true;
  const turn1Gate: { release: (() => void) | null } = { release: null };
  const closeLoadGate: { release: (() => void) | null } = { release: null };
  let failNextForkLoad = false;
  let forkCallCount = 0;
  const closedInAcp: string[] = [];
  const cancelledInAcp: string[] = [];
  const setModesInAcp: Array<{ sessionId: string; modeId: string }> = [];
  let promptCounter = 0;

  const sidMain = 'aaaaaaaa-1111-4111-8111-111111111111';
  const sidForked = 'bbbbbbbb-2222-4222-8222-222222222222';
  const sidCloseRace = 'cccccccc-3333-4333-8333-333333333333';
  const sidPreUsage = 'dddddddd-4444-4444-8444-444444444444';

  const fakeAcp = Object.assign(emitter, {
    getStatus: () => ({ connected: acpConnected, serverName: 'fake', version: '1.6.1' }),
    getPromptCapabilities: () => ({ image: true, audio: true, embeddedContext: true }),
    async recycle() {},
    notifyIfConnected(method: string, params: Record<string, unknown>) {
      if (!acpConnected) return false;
      if (method === 'session/cancel') cancelledInAcp.push(String(params.sessionId));
      return true;
    },
    async notify(method: string, params: Record<string, unknown>) {
      if (method === 'session/cancel') cancelledInAcp.push(String(params.sessionId));
    },
    async request(method: string, params: Record<string, unknown>) {
      if (method === 'session/list') {
        return {
          sessions: [
            { sessionId: sidMain, cwd: wsA, title: 'Main Session' },
            { sessionId: sidForked, cwd: wsA, title: 'Forked Session' },
            { sessionId: sidCloseRace, cwd: wsA, title: 'Close Race' },
            { sessionId: sidPreUsage, cwd: wsA, title: 'Pre Usage Compact' },
          ],
        };
      }
      if (method === 'session/close') {
        closedInAcp.push(String(params.sessionId));
        return {};
      }
      if (method === 'session/set_mode') {
        setModesInAcp.push({ sessionId: String(params.sessionId), modeId: String(params.modeId) });
        return {};
      }
      if (method === 'session/set_config_option') {
        return {
          configOptions: [
            {
              id: 'model',
              category: 'model',
              type: 'select',
              currentValue: String(params.value),
              options: [
                { value: 'model-a', name: 'Model A' },
                { value: 'model-b', name: 'Model B' },
              ],
            },
          ],
        };
      }
      if (method === 'session/fork') {
        forkCallCount += 1;
        return {
          sessionId: sidForked,
          modes: {
            currentModeId: 'plan',
            availableModes: [
              { id: 'default', name: 'Default' },
              { id: 'plan', name: 'Plan' },
              { id: 'auto_edit', name: 'Auto Edit' },
            ],
          },
          configOptions: [
            {
              id: 'model',
              category: 'model',
              type: 'select',
              currentValue: 'model-a',
              options: [
                { value: 'model-a', name: 'Model A' },
                { value: 'model-b', name: 'Model B' },
              ],
            },
          ],
        };
      }
      if (method === 'session/load') {
        const sid = String(params.sessionId);
        if (sid === sidForked && failNextForkLoad) {
          failNextForkLoad = false;
          throw new Error('transient load failure');
        }
        if (sid === sidCloseRace) {
          await new Promise<void>((resolve) => {
            closeLoadGate.release = resolve;
          });
        }
        if (sid === sidForked) {
          // Return empty metadata so session/fork fallbackMeta (P1-09) is exercised
          return { sessionId: sid };
        }
        return {
          sessionId: sid,
          modes: {
            currentModeId: 'default',
            availableModes: [
              { id: 'default', name: 'Default' },
              { id: 'plan', name: 'Plan' },
              { id: 'auto_edit', name: 'Auto Edit' },
            ],
          },
          configOptions: [
            {
              id: 'model',
              category: 'model',
              type: 'select',
              currentValue: 'model-a',
              options: [
                { value: 'model-a', name: 'Model A' },
                { value: 'model-b', name: 'Model B' },
              ],
            },
          ],
        };
      }
      if (method === 'session/prompt') {
        const sid = String(params.sessionId);
        promptCounter += 1;
        if (sid === sidMain && promptCounter === 1) {
          await new Promise<void>((resolve) => {
            turn1Gate.release = resolve;
          });
          return { stopReason: 'end_turn' };
        }
        if (sid === sidPreUsage) {
          // Simulate multi-step turn: pre-compaction usage_update (240K), then trailing auto CHECKPOINT without post-compact PLANNER_RESPONSE
          emitter.emit('notification', {
            method: 'session/update',
            params: { sessionId: sid, update: { sessionUpdate: 'usage_update', used: 240_000, size: 1_000_000 } },
          });
          emitter.emit('notification', {
            method: 'session/update',
            params: {
              sessionId: sid,
              update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Working...' } },
            },
          });
          const logFile = path.join(brainDir, sid, '.system_generated', 'logs', 'transcript.jsonl');
          await fs.mkdir(path.dirname(logFile), { recursive: true });
          await fs.writeFile(
            logFile,
            [
              JSON.stringify({
                step_index: 1,
                type: 'USER_INPUT',
                source: 'USER_EXPLICIT',
                created_at: new Date().toISOString(),
                content: '<USER_REQUEST>\nLong task\n</USER_REQUEST>',
              }),
              JSON.stringify({
                step_index: 2,
                type: 'PLANNER_RESPONSE',
                source: 'MODEL',
                status: 'DONE',
                created_at: new Date().toISOString(),
                input_tokens: 240000,
                cache_read_tokens: 0,
                content: 'Working...',
              }),
              JSON.stringify({
                step_index: 3,
                type: 'CHECKPOINT',
                source: 'SYSTEM',
                status: 'DONE',
                created_at: new Date().toISOString(),
                input_tokens: 240000,
                cache_read_tokens: 0,
                output_tokens: 2000,
              }),
            ].join('\n') + '\n',
            'utf8'
          );
          return { stopReason: 'end_turn' };
        }
        return { stopReason: 'end_turn' };
      }
      return {};
    },
  });

  let revokedSocketAllowed = true;
  const revokedSent: string[] = [];
  let revokedClosedCode: number | null = null;
  const makeFakeWs = (authorizedRef?: () => boolean) => {
    const sent: string[] = [];
    const ws = Object.assign(new EventEmitter(), {
      OPEN: 1,
      readyState: 1,
      send(data: string) {
        sent.push(data);
        if (authorizedRef) revokedSent.push(data);
      },
      close(code?: number) {
        ws.readyState = 3;
        if (authorizedRef) revokedClosedCode = code ?? 1000;
      },
    });
    return { ws: ws as unknown as WebSocket, sent };
  };

  const cfg = {
    host: '127.0.0.1',
    port: 0,
    authToken: 'test-token-rev22-sm-0001',
    allowedOrigins: [],
    trustProxy: 'off' as const,
    authGlobalMaxFailures: 60,
    authGlobalWindowMs: 60_000,
    agyBin: 'agy',
    agySettingsPath: settingsPath,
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
    projectRoot: tmpDir,
    runtimeRoot: tmpDir,
  } as unknown as ServerConfig;
  const workspaces = new WorkspaceService(cfg);
  const { ws: revokedWs } = makeFakeWs(() => revokedSocketAllowed);
  const { ws: goodWs, sent: goodSent } = makeFakeWs();
  const mgr = new SessionManager(fakeAcp as unknown as AcpClient, workspaces, {
    initialMetaWaitMs: 0,
    compactRetryDelaysMs: [10],
    brainRoots: [brainDir],
    attachments,
    isSocketAuthorized: (ws) => (ws === revokedWs ? revokedSocketAllowed : true),
  });

  try {
    // P1-01: loadSessionFromAcp reload broadcast MUST check canSendToSocket and close revoked sockets
    await mgr.subscribe(revokedWs, sidMain, false);
    await mgr.subscribe(goodWs, sidMain, false);
    revokedSent.length = 0;
    goodSent.length = 0;
    revokedSocketAllowed = false;
    await mgr.loadOrGetSession(sidMain, wsA, true);
    assert.equal(revokedSent.length, 0, 'revoked socket must NOT receive reload snapshot');
    assert.equal(revokedClosedCode, 4001);
    assert.equal(goodSent.length, 1);

    // P1-05: ACP disconnect while Turn 1 is in flight must not let late Turn 1 finally kill Turn 2
    const t1 = await mgr.acceptAndStartPrompt(sidMain, 'Turn 1');
    acpConnected = false;
    emitter.emit('status', { connected: false, version: '1.6.1', error: 'dropped' });
    acpConnected = true;
    emitter.emit('status', { connected: true, version: '1.6.1' });
    // Now start Turn 2 (blocking? no, Turn 2 finishes normally only after we check Turn 1 settling doesn't clobber)
    const oldRelease = turn1Gate.release;
    assert.ok(oldRelease);
    const t2 = await mgr.acceptAndStartPrompt(sidMain, 'Turn 2');
    oldRelease(); // Let orphaned Turn 1 resolve concurrently with Turn 2
    await t1.completion;
    await t2.completion;
    const snapAfterDisconnect = mgr.getCachedSnapshot(sidMain, 0);
    assert.ok(snapAfterDisconnect);
    assert.equal(snapAfterDisconnect.lastError, null);

    // P1-06: closeSession while loadSessionFromAcp is in flight must NOT resurrect session
    const loadingCloseRace = mgr.loadOrGetSession(sidCloseRace, wsA, false);
    await new Promise((r) => setTimeout(r, 15));
    await mgr.closeSession(sidCloseRace);
    closeLoadGate.release?.();
    await assert.rejects(() => loadingCloseRace, /closed while loading/i);
    assert.equal(mgr.getCachedSnapshot(sidCloseRace, 0), null);

    // P1-08: pre-compaction usage_update (240K) must NOT pollute afterTokens and MUST mark staleAfterCompact: true
    await mgr.loadOrGetSession(sidPreUsage, wsA, false);
    const preUsageTurn = await mgr.acceptAndStartPrompt(sidPreUsage, 'Long task');
    await preUsageTurn.completion;
    const snapPreUsage = mgr.getCachedSnapshot(sidPreUsage, 0);
    assert.ok(snapPreUsage);
    const autoCpMsg = snapPreUsage.messages.find((m) => m.id === 'msg_compact_3');
    assert.ok(autoCpMsg);
    const autoCpBlk = autoCpMsg.blocks[0];
    assert.equal(autoCpBlk.kind, 'compaction');
    assert.equal(autoCpBlk.compaction.afterTokens, undefined, 'pre-compaction 240K must not fill afterTokens');
    assert.equal(snapPreUsage.usage?.staleAfterCompact, true, 'trailing auto compact without post-compact usage must be stale');

    // P1-07: fallback compaction reconciliation broadcasts `compaction_update` WS delta
    const sidFb = 'eeeeeeee-5555-4555-8555-555555555555';
    const { ws: fbWs, sent: fbSent } = makeFakeWs();
    await mgr.loadOrGetSession(sidFb, wsA, false);
    await mgr.subscribe(fbWs, sidFb, true);
    const fbTurn1 = await mgr.acceptAndStartPrompt(sidFb, '/compact');
    await fbTurn1.completion;
    // Write delayed CHECKPOINT before a second /compact (consecutive /compact scenario!)
    const fbLog = path.join(brainDir, sidFb, '.system_generated', 'logs', 'transcript.jsonl');
    await fs.mkdir(path.dirname(fbLog), { recursive: true });
    await fs.writeFile(
      fbLog,
      [
        JSON.stringify({
          step_index: 10,
          type: 'USER_INPUT',
          source: 'USER_EXPLICIT',
          created_at: new Date().toISOString(),
          content: '<USER_REQUEST>\n/compact\n</USER_REQUEST>',
        }),
        JSON.stringify({
          step_index: 11,
          type: 'CHECKPOINT',
          source: 'SYSTEM',
          status: 'DONE',
          created_at: '2026-12-22T01:05:00Z',
          input_tokens: 80000,
          cache_read_tokens: 0,
          output_tokens: 1200,
        }),
        JSON.stringify({
          step_index: 12,
          type: 'USER_INPUT',
          source: 'USER_EXPLICIT',
          created_at: new Date().toISOString(),
          content: '<USER_REQUEST>\n/compact\n</USER_REQUEST>',
        }),
      ].join('\n') + '\n',
      'utf8'
    );
    fbSent.length = 0;
    const fbTurn2 = await mgr.acceptAndStartPrompt(sidFb, '/compact');
    await fbTurn2.completion;
    const parsedFbDeltas = fbSent
      .map((raw) => JSON.parse(raw) as { type: string; patch?: SessionDeltaPatch })
      .filter((m) => m.type === 'session_delta' && m.patch)
      .map((m) => m.patch!);
    const updatePatch = parsedFbDeltas.find((p) => p.kind === 'compaction_update');
    assert.ok(updatePatch && updatePatch.kind === 'compaction_update', 'reconciled fallback must broadcast compaction_update delta');
    assert.equal(updatePatch.compaction.beforeTokens, 80_000);

    // P1-09 + P2-01 + P2-02: fork validates opts.cwd on cache hit, rolls back with session/close on load error,
    // retries idempotently without re-calling session/fork, preserves `plan` without syncSessionModeFromSettings override,
    // and enforces strict preferredMode fail-closed.
    await assert.rejects(() => mgr.forkSession(sidMain, { cwd: wsB }), /workspace mismatch/i);

    failNextForkLoad = true;
    const reqId = 'fork-idem-20261222';
    await assert.rejects(
      () => mgr.forkSession(sidMain, { cwd: wsA, mode: 'plan', model: 'model-b', clientRequestId: reqId }),
      /transient load failure/
    );
    assert.equal(forkCallCount, 1);
    assert.ok(closedInAcp.includes(sidForked), 'failed fork load must best-effort close orphaned ACP session');

    setModesInAcp.length = 0;
    const forkedSnap = await mgr.forkSession(sidMain, { cwd: wsA, mode: 'plan', model: 'model-b', clientRequestId: reqId });
    assert.equal(forkCallCount, 1, 'idempotent retry after fork_created must reuse sessionId without calling session/fork twice');
    assert.equal(forkedSnap.modes?.currentModeId, 'plan', 'preserved plan mode must NOT be overwritten by settings.json auto-edit');
    assert.equal(
      setModesInAcp.some((m) => m.sessionId === sidForked && m.modeId === 'auto_edit'),
      false,
      'must not downgrade preserved plan mode to auto_edit'
    );
    assert.equal(
      forkedSnap.configOptions.find((o) => o.id === 'model')?.currentValue,
      'model-b',
      'fallbackMeta must populate configOptions before applyPreferredConfigOptions'
    );

    // P2-01: preferredMode fail-closed when requested mode is unsupported
    await assert.rejects(
      () => mgr.acceptAndStartPrompt(sidForked, 'hi', [], [], wsA, undefined, undefined, 'nonexistent_mode'),
      /不支持请求的安全模式/
    );

    // P1-03: cross-workspace attachment reuse blocked with 403
    const wsAAtt = await attachments.saveBuffer(
      Buffer.from('hello ws-a', 'utf8'),
      'a.txt',
      'text/plain',
      { workspacePath: wsA }
    );
    const sidWsB = 'ffffffff-6666-4666-8666-666666666666';
    await mgr.loadOrGetSession(sidWsB, wsB, false);
    await assert.rejects(
      () => mgr.acceptAndStartPrompt(sidWsB, 'steal', [], [wsAAtt.attachmentId], wsB),
      /禁止跨工作区引用/
    );
  } finally {
    attachments.dispose();
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('REVIEW_20261222_02: turnEpoch isolation in post-turn scan window, fork close/load serialization & eviction, fallback userTurnIndex match, rehydrate liveness, and unsubscribe snapshot reset', async () => {
  const { EventEmitter } = await import('node:events');
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-rev22-r2-sm-'));
  const wsA = path.join(tmpDir, 'ws-a');
  const brainDir = path.join(tmpDir, 'brain');
  await fs.mkdir(wsA, { recursive: true });
  await fs.mkdir(brainDir, { recursive: true });

  const cfg = {
    host: '127.0.0.1',
    port: 0,
    authToken: 'test-token-rev22-r2-sm',
    allowedOrigins: [],
    trustProxy: 'off' as const,
    authGlobalMaxFailures: 60,
    authGlobalWindowMs: 60_000,
    agyBin: 'agy',
    agySettingsPath: path.join(tmpDir, 'settings.json'),
    applyCliPermissions: true,
    extraWorkspaces: [wsA],
    extraLogDirs: [],
    processPerSession: false,
    quotaCacheTtlMs: 300_000,
    updateCheckCacheTtlMs: 1_800_000,
    sessionSizeWaitMs: 0,
    sessionSizeRefreshWaitMs: 0,
    enableSelfUpdate: false,
    selfUpdateRestartMode: 'exit',
    projectRoot: tmpDir,
    runtimeRoot: tmpDir,
  } as unknown as ServerConfig;
  const ws = new WorkspaceService(cfg);
  const attachments = new AttachmentStore(path.join(tmpDir, 'att'));

  const emitter = new EventEmitter();
  const events: string[] = [];
  let forkSeq = 0;
  let loadMode: 'ok' | 'transient' | 'not_found' | 'missing_plan' = 'ok';
  let slowCloseMs = 0;
  let promptBehavior: 'ok' | 'fail' = 'ok';
  let holdConfigSetGate: { resolve: () => void } | null = null;
  let onConfigSetEntered: (() => void) | null = null;

  const fakeAcp = {
    on: emitter.on.bind(emitter),
    off: emitter.off.bind(emitter),
    getStatus: () => ({ connected: true, version: '1.6.1' }),
    getPromptCapabilities: () => ({ image: true, audio: false, embeddedContext: true }),
    recycle: async () => {},
    notify: async () => {},
    notifyIfConnected: () => true,
    request: async (method: string, params?: Record<string, unknown>) => {
      if (method === 'session/fork') {
        forkSeq += 1;
        return {
          sessionId: `fork-r2-${forkSeq}`,
          modes:
            loadMode === 'missing_plan'
              ? { currentModeId: 'default', availableModes: [{ id: 'default', name: 'Default' }] }
              : {
                  currentModeId: 'plan',
                  availableModes: [
                    { id: 'default', name: 'Default' },
                    { id: 'plan', name: 'Plan' },
                  ],
                },
          configOptions: [
            {
              id: 'model',
              name: 'Model',
              category: 'model',
              type: 'select',
              currentValue: 'model-a',
              options: [{ value: 'model-a', name: 'Model A' }],
            },
          ],
        };
      }
      if (method === 'session/close') {
        const sid = String(params?.sessionId || '');
        events.push(`close:start:${sid}`);
        if (slowCloseMs > 0) {
          await new Promise((r) => setTimeout(r, slowCloseMs));
        }
        events.push(`close:end:${sid}`);
        return {};
      }
      if (method === 'session/load') {
        const sid = String(params?.sessionId || '');
        events.push(`load:start:${sid}`);
        if (sid.startsWith('fork-r2-')) {
          if (loadMode === 'transient') {
            loadMode = 'ok';
            throw new Error('transient load failure');
          }
          if (loadMode === 'not_found') {
            loadMode = 'ok';
            throw new Error('ACP error (-32002): Session not found');
          }
        }
        return {
          sessionId: sid,
          modes:
            loadMode === 'missing_plan'
              ? { currentModeId: 'default', availableModes: [{ id: 'default', name: 'Default' }] }
              : {
                  currentModeId: 'default',
                  availableModes: [
                    { id: 'default', name: 'Default' },
                    { id: 'plan', name: 'Plan' },
                  ],
                },
          configOptions: [
            {
              id: 'model',
              name: 'Model',
              category: 'model',
              type: 'select',
              currentValue: holdConfigSetGate ? 'model-b' : 'model-a',
              options: [
                { value: 'model-a', name: 'Model A' },
                { value: 'model-b', name: 'Model B' },
              ],
            },
          ],
        };
      }
      if (method === 'session/set_config_option') {
        onConfigSetEntered?.();
        if (holdConfigSetGate) {
          await new Promise<void>((resolve) => {
            holdConfigSetGate = { resolve };
          });
        }
        return {};
      }
      if (method === 'session/set_mode') {
        return {};
      }
      if (method === 'session/prompt') {
        const sid = String(params?.sessionId || '');
        events.push(`prompt:${sid}`);
        if (promptBehavior === 'fail') {
          throw new Error('turn2 immediate boom');
        }
        return { stopReason: 'end_turn' };
      }
      return {};
    },
  } as unknown as AcpClient;

  const finishedHooks: string[] = [];
  const mgr = new SessionManager(fakeAcp, ws, {
    attachments,
    brainRoots: [brainDir],
    initialMetaWaitMs: 0,
    compactRetryDelaysMs: [70],
    onTurnFinished: (sid) => finishedHooks.push(sid),
  });

  const makeFakeWs = () => {
    const sent: string[] = [];
    const sock = Object.assign(new EventEmitter(), {
      OPEN: 1,
      readyState: 1,
      send: (data: string) => sent.push(data),
      close: () => {},
    }) as unknown as WebSocket;
    return { ws: sock, sent };
  };

  try {
    // 1) P1-01: Turn 2 arriving during Turn 1 post-turn compaction window advances turnEpoch so Turn 1's
    // finally & staleAfterCompact do NOT clobber Turn 2's failed status, usage, or double-fire onTurnFinished.
    const sidEpoch = '11111111-2222-4333-8444-555555555555';
    const { ws: globalWs, sent: globalSent } = makeFakeWs();
    mgr.registerSocket(globalWs);
    await mgr.loadOrGetSession(sidEpoch, wsA, false);
    await mgr.subscribe(globalWs, sidEpoch, true);

    promptBehavior = 'ok';
    const turn1 = await mgr.acceptAndStartPrompt(sidEpoch, '/compact');
    // Wait until Turn 1 finished session/prompt and entered its 70ms post-turn compaction retry window
    await new Promise((r) => setTimeout(r, 15));

    // Launch Turn 2 while Turn 1 is still inside detectAndEmitPostTurnCompaction; Turn 2 reports fresh usage and fails
    promptBehavior = 'fail';
    const turn2 = await mgr.acceptAndStartPrompt(sidEpoch, 'Turn 2 fast failure');
    emitter.emit('notification', {
      method: 'session/update',
      params: {
        sessionId: sidEpoch,
        update: { sessionUpdate: 'usage_update', used: 18_500, size: 1_000_000 },
      },
    });
    await Promise.all([turn1.completion, turn2.completion]);

    const runFalseEvents = globalSent
      .map((raw) => JSON.parse(raw) as { type: string; isRunning?: boolean; turnStatus?: string })
      .filter((m) => m.type === 'session_run_state' && m.isRunning === false);
    assert.equal(runFalseEvents.length, 1, 'only Turn 2 must emit session_run_state(false)');
    assert.equal(runFalseEvents[0].turnStatus, 'failed', 'final run state must preserve Turn 2 failed status');
    assert.equal(finishedHooks.length, 0, 'failed Turn 2 must not trigger onTurnFinished');
    const epochSnap = await mgr.loadOrGetSession(sidEpoch, wsA, false);
    assert.equal(epochSnap.usage?.used, 18_500);
    assert.equal(epochSnap.usage?.staleAfterCompact, undefined, 'Turn 1 must not clobber Turn 2 fresh usage with staleAfterCompact');

    // 2) P1-02: Failed hydrateForkedSession registers session/close in closingPromises so retry load waits for close;
    // -32002 / 409 evict fork_created idempotency entry instead of looping forever on a dead sessionId.
    const sidForkSrc = '22222222-2222-4333-8444-555555555555';
    await mgr.loadOrGetSession(sidForkSrc, wsA, false);
    events.length = 0;
    slowCloseMs = 45;
    loadMode = 'transient';
    await assert.rejects(
      () => mgr.forkSession(sidForkSrc, { cwd: wsA, clientRequestId: 'r2-idem-serial' }),
      /transient load failure/
    );
    // Immediately retry while session/close is still running (~45ms)
    const retriedFork = await mgr.forkSession(sidForkSrc, { cwd: wsA, clientRequestId: 'r2-idem-serial' });
    assert.equal(retriedFork.sessionId, 'fork-r2-1');
    const closeEndIdx = events.indexOf('close:end:fork-r2-1');
    const retryLoadIdx = events.lastIndexOf('load:start:fork-r2-1');
    assert.ok(closeEndIdx >= 0 && retryLoadIdx > closeEndIdx, `retry load must wait for tracked close: ${JSON.stringify(events)}`);

    // If retry hits -32002 (branch destroyed on close), idemKey must be evicted so next attempt creates a new fork
    slowCloseMs = 0;
    loadMode = 'transient';
    await assert.rejects(
      () => mgr.forkSession(sidForkSrc, { cwd: wsA, clientRequestId: 'r2-idem-notfound' }),
      /transient load failure/
    );
    loadMode = 'not_found';
    await assert.rejects(
      () => mgr.forkSession(sidForkSrc, { cwd: wsA, clientRequestId: 'r2-idem-notfound' }),
      /Session not found/
    );
    const freshForkAfterNotFound = await mgr.forkSession(sidForkSrc, {
      cwd: wsA,
      clientRequestId: 'r2-idem-notfound',
    });
    assert.notEqual(freshForkAfterNotFound.sessionId, 'fork-r2-2', 'evicted -32002 idemKey must allow a fresh fork');

    // Non-retryable 409 strictPreservedMode error on first attempt must NOT cache fork_created
    loadMode = 'missing_plan';
    await assert.rejects(
      () => mgr.forkSession(sidForkSrc, { cwd: wsA, mode: 'plan', clientRequestId: 'r2-idem-409' }),
      /不支持请求的安全模式/
    );
    loadMode = 'ok';
    const forkAfter409 = await mgr.forkSession(sidForkSrc, {
      cwd: wsA,
      mode: 'plan',
      clientRequestId: 'r2-idem-409',
    });
    assert.equal(forkAfter409.modes?.currentModeId, 'plan');

    // 3) P2-03: Fallback compaction matches exact userTurnIndex and prunes dead earlier empty-session placeholder
    const sidFbIdx = '33333333-2222-4333-8444-555555555555';
    await mgr.loadOrGetSession(sidFbIdx, wsA, false);
    promptBehavior = 'ok';
    // Turn 0: empty-session /compact -> fallback #0 (never writes a CHECKPOINT)
    const t0 = await mgr.acceptAndStartPrompt(sidFbIdx, '/compact');
    await t0.completion;
    // Turn 1: normal prompt (still no transcript yet)
    const t1 = await mgr.acceptAndStartPrompt(sidFbIdx, 'hello turn 1');
    await t1.completion;
    // Turn 2: real /compact -> fallback #2 (checkpoint delayed)
    const t2 = await mgr.acceptAndStartPrompt(sidFbIdx, '/compact');
    await t2.completion;
    // Transcript flushes with Turn 0, Turn 1, Turn 2 + CHECKPOINT (afterUserTurnIndex = 2) + Turn 3
    const fbIdxLog = path.join(brainDir, sidFbIdx, '.system_generated', 'logs', 'transcript.jsonl');
    await fs.mkdir(path.dirname(fbIdxLog), { recursive: true });
    await fs.writeFile(
      fbIdxLog,
      [
        JSON.stringify({ step_index: 1, type: 'USER_INPUT', source: 'USER_EXPLICIT', created_at: '2026-12-22T02:00:00Z', content: '<USER_REQUEST>\n/compact\n</USER_REQUEST>' }),
        JSON.stringify({ step_index: 2, type: 'USER_INPUT', source: 'USER_EXPLICIT', created_at: '2026-12-22T02:00:05Z', content: '<USER_REQUEST>\nhello turn 1\n</USER_REQUEST>' }),
        JSON.stringify({ step_index: 3, type: 'USER_INPUT', source: 'USER_EXPLICIT', created_at: '2026-12-22T02:00:10Z', content: '<USER_REQUEST>\n/compact\n</USER_REQUEST>' }),
        JSON.stringify({ step_index: 4, type: 'CHECKPOINT', source: 'SYSTEM', status: 'DONE', created_at: '2026-12-22T02:00:12Z', input_tokens: 99_000, cache_read_tokens: 0, output_tokens: 1_500 }),
        JSON.stringify({ step_index: 5, type: 'USER_INPUT', source: 'USER_EXPLICIT', created_at: '2026-12-22T02:00:20Z', content: '<USER_REQUEST>\nhello turn 3\n</USER_REQUEST>' }),
      ].join('\n') + '\n',
      'utf8'
    );
    const t3 = await mgr.acceptAndStartPrompt(sidFbIdx, 'hello turn 3');
    await t3.completion;
    const snapFbIdx = await mgr.loadOrGetSession(sidFbIdx, wsA, false);
    const t0Idx = snapFbIdx.messages.findIndex((m) => m.id === t0.message.id);
    const t2Idx = snapFbIdx.messages.findIndex((m) => m.id === t2.message.id);
    const t0Sys = snapFbIdx.messages[t0Idx + 1];
    const t2Sys = snapFbIdx.messages[t2Idx + 1];
    assert.equal(t0Sys?.role, 'system');
    assert.equal(t2Sys?.role, 'system');
    assert.equal(
      t0Sys.blocks[0].kind === 'compaction' ? t0Sys.blocks[0].compaction.beforeTokens : undefined,
      undefined,
      'Turn 0 dead fallback must NOT steal Turn 2 checkpoint stats'
    );
    assert.equal(
      t2Sys.blocks[0].kind === 'compaction' ? t2Sys.blocks[0].compaction.beforeTokens : undefined,
      99_000,
      'Turn 2 fallback must be reconciled with Turn 2 checkpoint stats'
    );

    // 4) P2-04: unsubscribe() clears lastReloadSnapshotSent so re-subscribe sends fresh snapshot;
    // closeSession during ensureSessionLoadedInAcp config re-apply aborts before sending ghost session/prompt.
    const sidUnsub = '44444444-2222-4333-8444-555555555555';
    const { ws: subWs, sent: subSent } = makeFakeWs();
    await mgr.loadOrGetSession(sidUnsub, wsA, false);
    await mgr.subscribe(subWs, sidUnsub, false);
    await mgr.loadOrGetSession(sidUnsub, wsA, true); // triggers reload snapshot broadcast recording lastReloadSnapshotSent
    subSent.length = 0;
    mgr.unsubscribe(subWs, sidUnsub);
    await mgr.subscribe(subWs, sidUnsub, false);
    const reSubSnaps = subSent
      .map((raw) => JSON.parse(raw) as { type: string })
      .filter((m) => m.type === 'session_snapshot');
    assert.equal(reSubSnaps.length, 1, 're-subscribe after unsubscribe must receive a fresh session_snapshot');

    // Simulate ACP disconnect so next prompt must rehydrate via ensureSessionLoadedInAcp, then close mid-config-apply
    const sidRehyd = '55555555-2222-4333-8444-555555555555';
    await mgr.loadOrGetSession(sidRehyd, wsA, false);
    emitter.emit('status', { connected: false });
    emitter.emit('status', { connected: true });
    events.length = 0;
    let configEnteredResolve!: () => void;
    const configEntered = new Promise<void>((r) => {
      configEnteredResolve = r;
    });
    holdConfigSetGate = { resolve: () => {} };
    onConfigSetEntered = () => configEnteredResolve();

    const promptPromise = mgr.acceptAndStartPrompt(sidRehyd, 'should not run after close');
    await configEntered;
    await mgr.closeSession(sidRehyd);
    holdConfigSetGate.resolve();
    holdConfigSetGate = null;
    onConfigSetEntered = null;

    await assert.rejects(() => promptPromise, /closed/i);
    assert.equal(
      events.some((e) => e === `prompt:${sidRehyd}`),
      false,
      'must not send ghost session/prompt after closeSession during rehydrate'
    );

    // 5) REVIEW_20261227_05 P2-03: Delayed checkpoint flush two turns later (after Turn 0 USER_INPUT already flushed)
    // must reconcile Turn 0's fallback placeholder in-place without duplicating or misplacing a divider on Turn 2.
    const sidDelayed2 = '66666666-2222-4333-8444-555555555555';
    const delayed2Log = path.join(brainDir, sidDelayed2, '.system_generated', 'logs', 'transcript.jsonl');
    await fs.mkdir(path.dirname(delayed2Log), { recursive: true });
    await mgr.loadOrGetSession(sidDelayed2, wsA, false);
    promptBehavior = 'ok';
    // Turn 0: /compact flushes its own USER_INPUT during Turn 0, while CHECKPOINT is not written yet -> fallback placeholder
    await fs.writeFile(
      delayed2Log,
      JSON.stringify({
        step_index: 1,
        type: 'USER_INPUT',
        source: 'USER_EXPLICIT',
        created_at: '2026-12-27T02:00:00Z',
        content: '<USER_REQUEST>\n/compact\n</USER_REQUEST>',
      }) + '\n',
      'utf8'
    );
    const d0 = await mgr.acceptAndStartPrompt(sidDelayed2, '/compact');
    await d0.completion;
    // Turn 1: normal prompt finishes while transcript still has not flushed CHECKPOINT or Turn 1 USER_INPUT
    const d1 = await mgr.acceptAndStartPrompt(sidDelayed2, 'turn 1 question');
    await d1.completion;
    // Turn 2: transcript finally flushes Turn 0 CHECKPOINT + Turn 1 USER_INPUT + Turn 2 USER_INPUT in order
    await fs.appendFile(
      delayed2Log,
      [
        JSON.stringify({
          step_index: 2,
          type: 'CHECKPOINT',
          source: 'SYSTEM',
          status: 'DONE',
          created_at: '2026-12-27T02:00:03Z',
          input_tokens: 99_000,
          cache_read_tokens: 0,
          output_tokens: 1_500,
        }),
        JSON.stringify({
          step_index: 3,
          type: 'USER_INPUT',
          source: 'USER_EXPLICIT',
          created_at: '2026-12-27T02:00:10Z',
          content: '<USER_REQUEST>\nturn 1 question\n</USER_REQUEST>',
        }),
        JSON.stringify({
          step_index: 4,
          type: 'USER_INPUT',
          source: 'USER_EXPLICIT',
          created_at: '2026-12-27T02:00:20Z',
          content: '<USER_REQUEST>\nturn 2 question\n</USER_REQUEST>',
        }),
      ].join('\n') + '\n',
      'utf8'
    );
    const d2 = await mgr.acceptAndStartPrompt(sidDelayed2, 'turn 2 question');
    await d2.completion;
    const snapDelayed2 = await mgr.loadOrGetSession(sidDelayed2, wsA, false);
    const allCompactsD2 = snapDelayed2.messages.filter(
      (m) => m.role === 'system' && m.blocks.some((b) => b.kind === 'compaction')
    );
    assert.equal(allCompactsD2.length, 1, 'Delayed checkpoint must reconcile Turn 0 placeholder without creating a duplicate divider');
    const d0Idx = snapDelayed2.messages.findIndex((m) => m.id === d0.message.id);
    const d0Sys = snapDelayed2.messages[d0Idx + 1];
    assert.equal(d0Sys?.id, allCompactsD2[0].id, 'Compaction divider must stay anchored right after Turn 0');
    assert.equal(
      d0Sys?.blocks[0].kind === 'compaction' ? d0Sys.blocks[0].compaction.beforeTokens : undefined,
      99_000,
      'Turn 0 placeholder must be enriched with delayed 99,000 token stats'
    );

    // 6) Verify dead empty-session placeholder IS evicted once transcript advances past its USER_INPUT without a CHECKPOINT
    const sidDeadAdv = '77777777-2222-4333-8444-555555555555';
    const deadAdvLog = path.join(brainDir, sidDeadAdv, '.system_generated', 'logs', 'transcript.jsonl');
    await fs.mkdir(path.dirname(deadAdvLog), { recursive: true });
    await fs.writeFile(
      deadAdvLog,
      JSON.stringify({
        step_index: 1,
        type: 'USER_INPUT',
        source: 'USER_EXPLICIT',
        created_at: '2026-12-27T03:00:00Z',
        content: '<USER_REQUEST>\n/compact\n</USER_REQUEST>',
      }) + '\n',
      'utf8'
    );
    await mgr.loadOrGetSession(sidDeadAdv, wsA, false);
    const e0 = await mgr.acceptAndStartPrompt(sidDeadAdv, '/compact');
    await e0.completion;
    // Turn 1 advances transcript past Turn 0 with no CHECKPOINT -> proves Turn 0 will never receive a CHECKPOINT
    await fs.appendFile(
      deadAdvLog,
      JSON.stringify({
        step_index: 2,
        type: 'USER_INPUT',
        source: 'USER_EXPLICIT',
        created_at: '2026-12-27T03:00:10Z',
        content: '<USER_REQUEST>\nnormal turn 1\n</USER_REQUEST>',
      }) + '\n',
      'utf8'
    );
    const e1 = await mgr.acceptAndStartPrompt(sidDeadAdv, 'normal turn 1');
    await e1.completion;
    // Turn 2 runs a real /compact with CHECKPOINT -> must NOT reconcile into dead Turn 0 placeholder
    await fs.appendFile(
      deadAdvLog,
      [
        JSON.stringify({
          step_index: 3,
          type: 'USER_INPUT',
          source: 'USER_EXPLICIT',
          created_at: '2026-12-27T03:00:20Z',
          content: '<USER_REQUEST>\n/compact\n</USER_REQUEST>',
        }),
        JSON.stringify({
          step_index: 4,
          type: 'CHECKPOINT',
          source: 'SYSTEM',
          status: 'DONE',
          created_at: '2026-12-27T03:00:22Z',
          input_tokens: 77_000,
          cache_read_tokens: 0,
          output_tokens: 1_200,
        }),
      ].join('\n') + '\n',
      'utf8'
    );
    const e2 = await mgr.acceptAndStartPrompt(sidDeadAdv, '/compact');
    await e2.completion;
    const snapDeadAdv = await mgr.loadOrGetSession(sidDeadAdv, wsA, false);
    const e0Idx = snapDeadAdv.messages.findIndex((m) => m.id === e0.message.id);
    const e2Idx = snapDeadAdv.messages.findIndex((m) => m.id === e2.message.id);
    const b0 = snapDeadAdv.messages[e0Idx + 1]?.blocks[0];
    const b2 = snapDeadAdv.messages[e2Idx + 1]?.blocks[0];
    assert.equal(
      b0?.kind === 'compaction' ? b0.compaction.beforeTokens : undefined,
      undefined,
      'Dead Turn 0 placeholder evicted once transcript advanced must NOT steal Turn 2 stats'
    );
    assert.equal(
      b2?.kind === 'compaction' ? b2.compaction.beforeTokens : undefined,
      77_000,
      'Turn 2 /compact must display its own 77,000 token stats'
    );

    // Scenario C (REVIEW_20261228_01 P2-03): Consecutive `/compact` turns where Turn 0's `/compact`
    // flushed USER_INPUT + CHECKPOINT, Turn 1's `/compact` finishes before either record flushes (creating
    // a fallback), and Turn 1's records + Turn 2's normal USER_INPUT flush together before Turn 2 ends.
    // Turn 1's fallback must NOT bind to Turn 0's already-checkpointed transcriptTurnIndex; instead it
    // reconciles in place with 42,000 tokens without emitting a duplicate divider under Turn 2.
    const sidConsec = '77777777-2222-4222-8222-222222222223';
    const consecLog = path.join(brainDir, sidConsec, '.system_generated', 'logs', 'transcript.jsonl');
    await fs.mkdir(path.dirname(consecLog), { recursive: true });
    await mgr.loadOrGetSession(sidConsec, wsA, false);

    // Turn 0: `/compact` writes both USER_INPUT (turn 0) and CHECKPOINT (step 1) immediately
    await fs.writeFile(
      consecLog,
      [
        JSON.stringify({
          step_index: 0,
          type: 'USER_INPUT',
          source: 'USER_EXPLICIT',
          created_at: '2026-12-28T01:00:00Z',
          content: '<USER_REQUEST>\n/compact\n</USER_REQUEST>',
        }),
        JSON.stringify({
          step_index: 1,
          type: 'CHECKPOINT',
          source: 'SYSTEM',
          status: 'DONE',
          created_at: '2026-12-28T01:00:02Z',
          input_tokens: 60_000,
          cache_read_tokens: 0,
          output_tokens: 1_000,
        }),
      ].join('\n') + '\n',
      'utf8'
    );
    const c0 = await mgr.acceptAndStartPrompt(sidConsec, '/compact');
    await c0.completion;

    // Turn 1: consecutive `/compact` completes before either USER_INPUT or CHECKPOINT flushes -> fallback created
    const c1 = await mgr.acceptAndStartPrompt(sidConsec, '/compact');
    await c1.completion;

    // Before Turn 2 ends, Turn 1's USER_INPUT + CHECKPOINT (42,000) and Turn 2's normal USER_INPUT flush in order
    await fs.appendFile(
      consecLog,
      [
        JSON.stringify({
          step_index: 2,
          type: 'USER_INPUT',
          source: 'USER_EXPLICIT',
          created_at: '2026-12-28T01:00:10Z',
          content: '<USER_REQUEST>\n/compact\n</USER_REQUEST>',
        }),
        JSON.stringify({
          step_index: 3,
          type: 'CHECKPOINT',
          source: 'SYSTEM',
          status: 'DONE',
          created_at: '2026-12-28T01:00:12Z',
          input_tokens: 42_000,
          cache_read_tokens: 0,
          output_tokens: 900,
        }),
        JSON.stringify({
          step_index: 4,
          type: 'USER_INPUT',
          source: 'USER_EXPLICIT',
          created_at: '2026-12-28T01:00:20Z',
          content: '<USER_REQUEST>\nnormal turn after consecutive compact\n</USER_REQUEST>',
        }),
      ].join('\n') + '\n',
      'utf8'
    );
    const c2 = await mgr.acceptAndStartPrompt(sidConsec, 'normal turn after consecutive compact');
    await c2.completion;

    const snapConsec = await mgr.loadOrGetSession(sidConsec, wsA, false);
    const consecCompacts = snapConsec.messages.filter((m) => m.blocks.some((b) => b.kind === 'compaction'));
    assert.equal(consecCompacts.length, 2, 'Consecutive /compact must have exactly 2 compaction dividers (no duplicate on Turn 2)');
    const c0Idx = snapConsec.messages.findIndex((m) => m.id === c0.message.id);
    const c1Idx = snapConsec.messages.findIndex((m) => m.id === c1.message.id);
    const c2Idx = snapConsec.messages.findIndex((m) => m.id === c2.message.id);
    const cb0 = snapConsec.messages[c0Idx + 1]?.blocks[0];
    const cb1 = snapConsec.messages[c1Idx + 1]?.blocks[0];
    const cb2 = snapConsec.messages[c2Idx + 1]?.blocks[0];
    assert.equal(cb0?.kind === 'compaction' ? cb0.compaction.beforeTokens : undefined, 60_000);
    assert.equal(
      cb1?.kind === 'compaction' ? cb1.compaction.beforeTokens : undefined,
      42_000,
      'Turn 1 fallback placeholder must reconcile in-place with 42,000 tokens'
    );
    assert.notEqual(
      cb2?.kind,
      'compaction',
      'Turn 2 normal prompt must NOT receive a duplicate misplaced compaction divider'
    );

    // Scenario D (REVIEW_20261228_02 P2-03): Turn 0 `/compact` flushed USER_INPUT only (creating exact
    // fallback F0 with transcriptTurnIndex=0). During Turn 1 `/compact`, ONLY Turn 0's delayed CHECKPOINT
    // (99,000) arrives while Turn 1's USER_INPUT has NOT flushed yet. Turn 0's CHECKPOINT must reconcile
    // into F0 (NOT steal Turn 1's slot), AND Turn 1 must still create its own fallback F1 so Turn 1's
    // delayed records (42,000) reconcile into Turn 1 on Turn 2 instead of spilling into Turn 2's normal turn.
    const sidStaggered = '77777777-2222-4222-8222-222222222224';
    const staggeredLog = path.join(brainDir, sidStaggered, '.system_generated', 'logs', 'transcript.jsonl');
    await fs.mkdir(path.dirname(staggeredLog), { recursive: true });
    await mgr.loadOrGetSession(sidStaggered, wsA, false);

    // Turn 0: `/compact` flushes only USER_INPUT -> creates fallback F0 with exact transcriptTurnIndex=0
    await fs.writeFile(
      staggeredLog,
      JSON.stringify({
        step_index: 0,
        type: 'USER_INPUT',
        source: 'USER_EXPLICIT',
        created_at: '2026-12-28T02:00:00Z',
        content: '<USER_REQUEST>\n/compact\n</USER_REQUEST>',
      }) + '\n',
      'utf8'
    );
    const s0 = await mgr.acceptAndStartPrompt(sidStaggered, '/compact');
    await s0.completion;

    // Before Turn 1 completes, ONLY Turn 0's delayed CHECKPOINT (99,000) flushes (Turn 1 USER_INPUT still missing)
    await fs.appendFile(
      staggeredLog,
      JSON.stringify({
        step_index: 1,
        type: 'CHECKPOINT',
        source: 'SYSTEM',
        status: 'DONE',
        created_at: '2026-12-28T02:00:03Z',
        input_tokens: 99_000,
        cache_read_tokens: 0,
        output_tokens: 1_100,
      }) + '\n',
      'utf8'
    );
    const s1 = await mgr.acceptAndStartPrompt(sidStaggered, '/compact');
    await s1.completion;

    // Before Turn 2 completes, Turn 1's USER_INPUT + CHECKPOINT (42,000) and Turn 2's normal USER_INPUT flush
    await fs.appendFile(
      staggeredLog,
      [
        JSON.stringify({
          step_index: 2,
          type: 'USER_INPUT',
          source: 'USER_EXPLICIT',
          created_at: '2026-12-28T02:00:10Z',
          content: '<USER_REQUEST>\n/compact\n</USER_REQUEST>',
        }),
        JSON.stringify({
          step_index: 3,
          type: 'CHECKPOINT',
          source: 'SYSTEM',
          status: 'DONE',
          created_at: '2026-12-28T02:00:12Z',
          input_tokens: 42_000,
          cache_read_tokens: 0,
          output_tokens: 800,
        }),
        JSON.stringify({
          step_index: 4,
          type: 'USER_INPUT',
          source: 'USER_EXPLICIT',
          created_at: '2026-12-28T02:00:20Z',
          content: '<USER_REQUEST>\nnormal turn after staggered compacts\n</USER_REQUEST>',
        }),
      ].join('\n') + '\n',
      'utf8'
    );
    const s2 = await mgr.acceptAndStartPrompt(sidStaggered, 'normal turn after staggered compacts');
    await s2.completion;

    const snapStaggered = await mgr.loadOrGetSession(sidStaggered, wsA, false);
    const staggeredCompacts = snapStaggered.messages.filter((m) => m.blocks.some((b) => b.kind === 'compaction'));
    assert.equal(staggeredCompacts.length, 2, 'Staggered consecutive /compact must have exactly 2 compaction dividers');
    const s0Idx = snapStaggered.messages.findIndex((m) => m.id === s0.message.id);
    const s1Idx = snapStaggered.messages.findIndex((m) => m.id === s1.message.id);
    const s2Idx = snapStaggered.messages.findIndex((m) => m.id === s2.message.id);
    const sb0 = snapStaggered.messages[s0Idx + 1]?.blocks[0];
    const sb1 = snapStaggered.messages[s1Idx + 1]?.blocks[0];
    const sb2 = snapStaggered.messages[s2Idx + 1]?.blocks[0];
    assert.equal(
      sb0?.kind === 'compaction' ? sb0.compaction.beforeTokens : undefined,
      99_000,
      'Turn 0 fallback must reconcile with Turn 0 delayed 99,000 tokens'
    );
    assert.equal(
      sb1?.kind === 'compaction' ? sb1.compaction.beforeTokens : undefined,
      42_000,
      'Turn 1 must keep its own fallback and reconcile with Turn 1 delayed 42,000 tokens'
    );
    assert.notEqual(
      sb2?.kind,
      'compaction',
      'Turn 2 normal prompt must NOT inherit Turn 1 compaction divider'
    );
  } finally {
    attachments.dispose();
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('RunningQuotaRefresher & CliBridge: mid-turn periodic refresh, Option B turn-end settle, idle/no-client gating, & SessionManager wiring', async () => {
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
  const makeUsage = (pct: number, fetchedAt = new Date().toISOString()) => ({
    fetchedAt,
    groups: [
      {
        name: 'Gemini',
        buckets: [
          {
            id: 'gemini-5h',
            name: '5h',
            window: '5h',
            remainingFraction: pct / 100,
            remainingPercent: pct,
            resetTime: '2026-12-28T10:00:00Z',
          },
        ],
      },
    ],
  });

  // 1) Short turn (< intervalMs): never refreshes mid-turn; onTurnFinished uses standard TTL (no minCooldownMs)
  {
    const running = new Set<string>();
    const refreshCalls: Array<{ minCooldownMs?: number } | undefined> = [];
    const broadcasts: number[] = [];
    const refresher = new RunningQuotaRefresher({
      intervalMs: 120,
      turnEndSettleCooldownMs: 40,
      getRunningSessionIds: () => Array.from(running),
      hasActiveClients: () => true,
      isMaintenanceActive: () => false,
      getNextRefreshDelayMs: () => 0,
      refreshUsage: async (opts) => {
        refreshCalls.push(opts);
        return makeUsage(95);
      },
      broadcastUsage: (u) => broadcasts.push(u.groups[0].buckets[0].remainingPercent),
    });
    try {
      running.add('s-short');
      refresher.syncRunningState();
      // Calling onClientActive() during a short turn when no tick was skipped must NOT spawn a spurious fetch
      refresher.onClientActive();
      await sleep(35);
      assert.equal(refreshCalls.length, 0, 'Short turn must not refresh before first interval');

      running.delete('s-short');
      refresher.onTurnFinished('s-short');
      await sleep(20);
      assert.equal(refreshCalls.length, 1);
      assert.equal(refreshCalls[0], undefined, 'Short turn finish must use standard TTL (no Option B override)');
      assert.deepEqual(broadcasts, [95]);

      // After idle, no further periodic refreshes should ever run
      await sleep(160);
      assert.equal(refreshCalls.length, 1, 'Idle refresher must not fire after turn finishes');
    } finally {
      refresher.dispose();
    }
  }

  // 2) Long turn (>= intervalMs): refreshes periodically mid-turn, then Option B passes turnEndSettleCooldownMs on finish
  {
    const running = new Set<string>(['s-long']);
    const refreshCalls: Array<{ minCooldownMs?: number } | undefined> = [];
    const broadcasts: number[] = [];
    let pct = 90;
    const refresher = new RunningQuotaRefresher({
      intervalMs: 45,
      turnEndSettleCooldownMs: 25,
      getRunningSessionIds: () => Array.from(running),
      hasActiveClients: () => true,
      isMaintenanceActive: () => false,
      getNextRefreshDelayMs: () => 0,
      refreshUsage: async (opts) => {
        refreshCalls.push(opts);
        pct -= 5;
        return makeUsage(pct);
      },
      broadcastUsage: (u) => broadcasts.push(u.groups[0].buckets[0].remainingPercent),
    });
    try {
      refresher.syncRunningState();
      await sleep(115);
      assert.ok(refreshCalls.length >= 2, `Expected >=2 mid-turn refreshes, got ${refreshCalls.length}`);
      assert.ok(refreshCalls.every((c) => c === undefined), 'Mid-turn ticks must use standard passive TTL');

      const midCount = refreshCalls.length;
      running.delete('s-long');
      refresher.onTurnFinished('s-long');
      await sleep(20);
      assert.equal(refreshCalls.length, midCount + 1);
      assert.deepEqual(
        refreshCalls[midCount],
        { minCooldownMs: 25 },
        'Long turn with mid-turn refreshes must trigger Option B settle cooldown on finish'
      );
      assert.equal(broadcasts.length, midCount + 1);
    } finally {
      refresher.dispose();
    }
  }

  // 3) No active WS clients skips CLI calls during unattended run; client reconnect/sync_quota catches up immediately
  {
    const running = new Set<string>(['s-unattended']);
    let hasClients = false;
    let refreshCount = 0;
    const broadcasts: number[] = [];
    const refresher = new RunningQuotaRefresher({
      intervalMs: 40,
      turnEndSettleCooldownMs: 20,
      getRunningSessionIds: () => Array.from(running),
      hasActiveClients: () => hasClients,
      isMaintenanceActive: () => false,
      getNextRefreshDelayMs: () => 0,
      refreshUsage: async () => {
        refreshCount += 1;
        return makeUsage(70);
      },
      broadcastUsage: (u) => broadcasts.push(u.groups[0].buckets[0].remainingPercent),
    });
    try {
      refresher.syncRunningState();
      await sleep(105);
      assert.equal(refreshCount, 0, 'Unattended run with 0 active WS clients must skip CLI refresh');

      hasClients = true;
      refresher.onClientActive();
      await sleep(20);
      assert.equal(refreshCount, 1, 'Client reconnect after skipped tick must catch up immediately');
      assert.deepEqual(broadcasts, [70]);
    } finally {
      refresher.dispose();
    }
  }

  // 4) Manual refresh alignment, maintenance skip, and dispose safety during in-flight fetch
  {
    const running = new Set<string>(['s-align']);
    let maintenance = true;
    let remainingDelay = 50;
    let refreshCount = 0;
    let resolveInFlight: (u: ReturnType<typeof makeUsage> | null) => void = () => {};
    const broadcasts: number[] = [];
    const refresher = new RunningQuotaRefresher({
      intervalMs: 35,
      getRunningSessionIds: () => Array.from(running),
      hasActiveClients: () => true,
      isMaintenanceActive: () => maintenance,
      getNextRefreshDelayMs: () => remainingDelay,
      refreshUsage: async () => {
        refreshCount += 1;
        return new Promise((resolve) => {
          resolveInFlight = resolve;
        });
      },
      broadcastUsage: (u) => broadcasts.push(u.groups[0].buckets[0].remainingPercent),
    });
    try {
      refresher.syncRunningState();
      await sleep(55);
      assert.equal(refreshCount, 0, 'Maintenance mode must skip mid-turn refresh');

      maintenance = false;
      // Next tick sees remainingDelay=50 (simulating recent manual refresh) -> defers instead of calling refreshUsage
      await sleep(45);
      assert.equal(refreshCount, 0, 'Tick must defer when cache cooldown remains');

      remainingDelay = 0;
      await sleep(75);
      assert.equal(refreshCount, 1, 'Tick must run once remaining manual-refresh cooldown expires');

      // Dispose while in-flight -> late resolution must NOT broadcast or reschedule
      refresher.dispose();
      resolveInFlight(makeUsage(50));
      await sleep(25);
      assert.equal(broadcasts.length, 0, 'Disposed refresher must suppress late broadcast');
    } finally {
      refresher.dispose();
    }
  }

  // 5) CliBridge.refreshUsageIfStale({ minCooldownMs }) & getNextPassiveUsageRefreshDelayMs()
  {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-webui-running-quota-cli-'));
    try {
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
        applyCliPermissions: false,
        extraWorkspaces: [tmpDir],
        processPerSession: false,
        quotaCacheTtlMs: 300_000,
        projectRoot: tmpDir,
        childEnv: process.env,
        proxySummary: 'none',
      };
      const cli = new CliBridge(cfg);
      let nextMode: 'ok' | 'err' = 'ok';
      let pct = 100;
      const calls: Array<{ inc: boolean; force: boolean }> = [];
      (
        cli as unknown as { fetchUsageAndCredits: (inc?: boolean, force?: boolean) => Promise<unknown> }
      ).fetchUsageAndCredits = async (inc = true, force = false) => {
        calls.push({ inc, force });
        if (nextMode === 'err') {
          return { fetchedAt: new Date().toISOString(), groups: [], error: 'upstream 503' };
        }
        pct -= 10;
        return makeUsage(pct);
      };

      // Initial passive fetch succeeds (includeCredits=false)
      const u1 = await cli.refreshUsageIfStale();
      assert.equal(u1?.groups[0].buckets[0].remainingPercent, 90);
      assert.deepEqual(calls, [{ inc: false, force: false }]);
      assert.ok(cli.getNextPassiveUsageRefreshDelayMs() > 250_000);

      // Only 30s elapsed -> even Option B (60s) must return null
      const thirtySecAgo = Date.now() - 30_000;
      (cli as unknown as { lastUsageAttemptAt: number }).lastUsageAttemptAt = thirtySecAgo;
      (cli as unknown as { cachedUsage: { value: { fetchedAt: string }; expiresAt: number } }).cachedUsage.value.fetchedAt =
        new Date(thirtySecAgo).toISOString();
      assert.equal(await cli.refreshUsageIfStale({ minCooldownMs: 60_000 }), null);
      assert.equal(calls.length, 1);

      // 90s elapsed (< 5m TTL, >= 60s Option B cooldown) -> standard skips, Option B refreshes /usage only!
      const ninetySecAgo = Date.now() - 90_000;
      (cli as unknown as { lastUsageAttemptAt: number }).lastUsageAttemptAt = ninetySecAgo;
      (cli as unknown as { cachedUsage: { value: { fetchedAt: string }; expiresAt: number } }).cachedUsage.value.fetchedAt =
        new Date(ninetySecAgo).toISOString();
      assert.equal(await cli.refreshUsageIfStale(), null, 'Standard passive refresh still honors 5-min TTL');
      const u2 = await cli.refreshUsageIfStale({ minCooldownMs: 60_000 });
      assert.equal(u2?.groups[0].buckets[0].remainingPercent, 80);
      assert.equal(calls.length, 2);
      assert.deepEqual(calls[1], { inc: false, force: true });

      // Upstream error -> Option B must NOT bypass full 5-min error backoff!
      nextMode = 'err';
      const sixMinAgo = Date.now() - 360_000;
      (cli as unknown as { lastUsageAttemptAt: number }).lastUsageAttemptAt = sixMinAgo;
      (cli as unknown as { cachedUsage: { expiresAt: number } }).cachedUsage.expiresAt = Date.now() - 1;
      const errRes = await cli.refreshUsageIfStale();
      assert.equal(errRes?.error, 'upstream 503');
      // Advance 90s past error & expire 15s negative cache -> Option B must STILL back off full 5 min
      (cli as unknown as { lastUsageAttemptAt: number }).lastUsageAttemptAt = Date.now() - 90_000;
      (cli as unknown as { cachedUsage: { expiresAt: number } }).cachedUsage.expiresAt = Date.now() - 1;
      assert.equal(
        await cli.refreshUsageIfStale({ minCooldownMs: 60_000 }),
        null,
        'Option B must keep full TTL backoff after upstream error'
      );
      assert.equal(calls.length, 3);
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  }

  // 6) Integration: real SessionManager + RunningQuotaRefresher preserves Option B across normal turn finish
  {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-webui-running-quota-sm-'));
    const wsDir = path.join(tmpDir, 'ws');
    await fs.mkdir(wsDir, { recursive: true });
    const settingsPath = path.join(tmpDir, 'settings.json');
    await fs.writeFile(settingsPath, JSON.stringify({ trustedWorkspaces: [wsDir] }), 'utf8');
    const attachments = new AttachmentStore(path.join(tmpDir, 'uploads'));
    let releasePrompt: () => void = () => {};
    const fakeAcp = {
      on: () => {},
      getStatus: () => ({ connected: true, version: '0.1.0' }),
      ensureStarted: async () => {},
      request: async (method: string) => {
        if (method === 'session/new') return { sessionId: '88888888-1111-4111-8111-111111111111' };
        if (method === 'session/load') return {};
        if (method === 'session/prompt') {
          await new Promise<void>((r) => {
            releasePrompt = r;
          });
          return { stopReason: 'end_turn' };
        }
        return {};
      },
      notify: async () => {},
    } as unknown as AcpClient;

    const wsSvc = new WorkspaceService({
      agySettingsPath: settingsPath,
      extraWorkspaces: [],
    } as unknown as ServerConfig);

    const refreshCalls: Array<{ minCooldownMs?: number } | undefined> = [];
    const mgr = new SessionManager(fakeAcp, wsSvc, {
      agySettingsPath: settingsPath,
      applyCliPermissions: false,
      attachments,
      brainRoots: [path.join(tmpDir, 'brain')],
      bootId: 'boot-rq',
      onTurnFinished: (sid) => refresher.onTurnFinished(sid),
      onRunningStateChanged: () => refresher.syncRunningState(),
    });
    const refresher = new RunningQuotaRefresher({
      intervalMs: 45,
      turnEndSettleCooldownMs: 25,
      getRunningSessionIds: () => mgr.getRunningSessionIds(),
      hasActiveClients: () => true,
      isMaintenanceActive: () => false,
      getNextRefreshDelayMs: () => 0,
      refreshUsage: async (opts) => {
        refreshCalls.push(opts);
        return makeUsage(85);
      },
      broadcastUsage: () => {},
    });
    try {
      const sid = '88888888-1111-4111-8111-111111111111';
      await mgr.loadOrGetSession(sid, wsDir, false);
      const started = await mgr.acceptAndStartPrompt(sid, 'run a long job');
      await sleep(75);
      assert.ok(refreshCalls.length >= 1, 'Mid-turn periodic refresh must fire while SessionManager turn is running');
      const midCount = refreshCalls.length;
      releasePrompt();
      await started.completion;
      await sleep(25);
      assert.equal(refreshCalls.length, midCount + 1, 'Turn end must invoke Option B final settle');
      assert.deepEqual(
        refreshCalls[midCount],
        { minCooldownMs: 25 },
        'SessionManager normal finish order must preserve midTurnRefreshedSessions for Option B'
      );
    } finally {
      refresher.dispose();
      attachments.dispose();
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  }

  // 7) REVIEW_20261228_02 P2-01: Deferred coalesced turn-end final settle when a long turn finishes
  // inside the 60s cooldown window OR while the periodic mid-turn refresh is still in flight,
  // plus unattended client-reconnect catch-up for deferred settle.
  {
    // 7a) Finish inside cooldown window + two sessions coalesced into a single deferred final settle
    const running = new Set<string>(['s-cool-1', 's-cool-2']);
    let lastRefreshAtMs = 0;
    let cached: ReturnType<typeof makeUsage> | null = null;
    const broadcasts: number[] = [];
    const responses = [75, 60];
    let respIdx = 0;
    let refreshCount = 0;
    const refresher = new RunningQuotaRefresher({
      intervalMs: 50,
      turnEndSettleCooldownMs: 140,
      getRunningSessionIds: () => Array.from(running),
      hasActiveClients: () => true,
      isMaintenanceActive: () => false,
      getNextRefreshDelayMs: (opts) => {
        if (!lastRefreshAtMs) return 0;
        const win = opts?.minCooldownMs ?? 50;
        return Math.max(0, lastRefreshAtMs + win - Date.now());
      },
      getCachedUsage: () => cached,
      refreshUsage: async (opts) => {
        const win = opts?.minCooldownMs ?? 50;
        if (lastRefreshAtMs && Date.now() - lastRefreshAtMs < win) {
          return null;
        }
        refreshCount += 1;
        lastRefreshAtMs = Date.now();
        cached = makeUsage(responses[Math.min(respIdx++, responses.length - 1)]);
        return cached;
      },
      broadcastUsage: (u) => broadcasts.push(u.groups[0].buckets[0].remainingPercent),
    });
    try {
      refresher.syncRunningState();
      // Wait for first mid-turn refresh -> 75%
      await sleep(75);
      assert.deepEqual(broadcasts, [75]);

      // Both long sessions finish INSIDE the 140ms settle cooldown -> must coalesce into ONE deferred settle!
      running.delete('s-cool-1');
      refresher.onTurnFinished('s-cool-1');
      await sleep(15);
      running.delete('s-cool-2');
      refresher.onTurnFinished('s-cool-2');
      assert.equal(refreshCount, 1, 'Inside cooldown, final settle must be deferred rather than fired immediately');

      // Once cooldown elapses, ONE deferred final settle fetches & broadcasts 60%, then stays completely idle
      await sleep(170);
      assert.deepEqual(broadcasts, [75, 60], 'Deferred settle must broadcast final 60% usage after cooldown');
      assert.equal(refreshCount, 2, 'Multiple finishing sessions must coalesce into a single settle fetch');
      await sleep(150);
      assert.equal(refreshCount, 2, 'No further polling after deferred final settle completes');
    } finally {
      refresher.dispose();
    }

    // 7b) Turn finishes while the FIRST periodic mid-turn fetch is still in flight -> must still schedule final settle
    const runningInFlight = new Set<string>(['s-inflight']);
    let lastAt = 0;
    let cachedInFlight: ReturnType<typeof makeUsage> | null = null;
    const broadcastsInFlight: number[] = [];
    let fetchCalls = 0;
    let releaseFirstFetch: () => void = () => {};
    const refresherInFlight = new RunningQuotaRefresher({
      intervalMs: 30,
      turnEndSettleCooldownMs: 55,
      getRunningSessionIds: () => Array.from(runningInFlight),
      hasActiveClients: () => true,
      isMaintenanceActive: () => false,
      getNextRefreshDelayMs: (opts) => {
        if (!lastAt) return 0;
        const win = opts?.minCooldownMs ?? 30;
        return Math.max(0, lastAt + win - Date.now());
      },
      getCachedUsage: () => cachedInFlight,
      refreshUsage: async (opts) => {
        const win = opts?.minCooldownMs ?? 30;
        if (lastAt && Date.now() - lastAt < win) return null;
        fetchCalls += 1;
        if (fetchCalls === 1) {
          await new Promise<void>((r) => {
            releaseFirstFetch = r;
          });
          lastAt = Date.now();
          cachedInFlight = makeUsage(75);
          return cachedInFlight;
        }
        lastAt = Date.now();
        cachedInFlight = makeUsage(60);
        return cachedInFlight;
      },
      broadcastUsage: (u) => broadcastsInFlight.push(u.groups[0].buckets[0].remainingPercent),
    });
    try {
      refresherInFlight.syncRunningState();
      await sleep(50);
      assert.equal(fetchCalls, 1, 'First periodic fetch should now be in flight');

      // Turn finishes BEFORE first periodic fetch resolves
      runningInFlight.delete('s-inflight');
      refresherInFlight.onTurnFinished('s-inflight');
      await sleep(10);
      // Now the pre-finish periodic fetch resolves with stale 75% (stamped with current Date.now()!)
      releaseFirstFetch();
      await sleep(20);
      assert.deepEqual(broadcastsInFlight, [75]);

      // After settle cooldown expires, deferred final settle MUST run and broadcast final 60%
      await sleep(85);
      assert.deepEqual(
        broadcastsInFlight,
        [75, 60],
        'Turn ending during in-flight periodic fetch must still settle final 60% after cooldown'
      );
    } finally {
      refresherInFlight.dispose();
    }

    // 7c) Unattended client disconnect during settle cooldown -> zero idle fetch until client reconnects
    const runningAway = new Set<string>(['s-away']);
    let clientsOnline = true;
    let awayLastAt = 0;
    let awayCached: ReturnType<typeof makeUsage> | null = null;
    const awayBroadcasts: number[] = [];
    let awayCalls = 0;
    const refresherAway = new RunningQuotaRefresher({
      intervalMs: 30,
      turnEndSettleCooldownMs: 45,
      getRunningSessionIds: () => Array.from(runningAway),
      hasActiveClients: () => clientsOnline,
      isMaintenanceActive: () => false,
      getNextRefreshDelayMs: (opts) => {
        if (!awayLastAt) return 0;
        const win = opts?.minCooldownMs ?? 30;
        return Math.max(0, awayLastAt + win - Date.now());
      },
      getCachedUsage: () => awayCached,
      refreshUsage: async (opts) => {
        const win = opts?.minCooldownMs ?? 30;
        if (awayLastAt && Date.now() - awayLastAt < win) return null;
        awayCalls += 1;
        awayLastAt = Date.now();
        awayCached = makeUsage(awayCalls === 1 ? 75 : 60);
        return awayCached;
      },
      broadcastUsage: (u) => awayBroadcasts.push(u.groups[0].buckets[0].remainingPercent),
    });
    try {
      refresherAway.syncRunningState();
      await sleep(50);
      assert.deepEqual(awayBroadcasts, [75]);

      // Client disconnects, then turn finishes inside cooldown
      clientsOnline = false;
      runningAway.delete('s-away');
      refresherAway.onTurnFinished('s-away');
      await sleep(80);
      assert.equal(awayCalls, 1, 'Deferred settle must NOT run while 0 authorized clients are connected');

      // Client reconnects after cooldown -> immediately settles 60%
      clientsOnline = true;
      refresherAway.onClientActive();
      await sleep(25);
      assert.deepEqual(awayBroadcasts, [75, 60], 'Reconnecting client must trigger deferred final settle immediately');
    } finally {
      refresherAway.dispose();
    }

    // 7d) REVIEW_20261228_03 P2-01: Session B ends AFTER Session A's deferred settle request has already
    // been dispatched (still in flight). The earlier settle response (65%) must NOT clear Session B's
    // newer settle requirement; Session B's final 60% must still settle once cooldown elapses.
    const runningOverlap = new Set<string>(['s-ov-a', 's-ov-b']);
    let ovLastAt = 0;
    let ovCached: ReturnType<typeof makeUsage> | null = null;
    const ovBroadcasts: number[] = [];
    let ovCalls = 0;
    let releaseSettleA: () => void = () => {};
    let settleAEnteredResolve: () => void = () => {};
    const settleAEntered = new Promise<void>((r) => {
      settleAEnteredResolve = r;
    });
    const refresherOverlap = new RunningQuotaRefresher({
      intervalMs: 40,
      turnEndSettleCooldownMs: 90,
      getRunningSessionIds: () => Array.from(runningOverlap),
      hasActiveClients: () => true,
      isMaintenanceActive: () => false,
      getNextRefreshDelayMs: (opts) => {
        if (!ovLastAt) return 0;
        const win = opts?.minCooldownMs ?? 40;
        return Math.max(0, ovLastAt + win - Date.now());
      },
      getCachedUsage: () => ovCached,
      refreshUsage: async (opts) => {
        const win = opts?.minCooldownMs ?? 40;
        if (ovLastAt && Date.now() - ovLastAt < win) return null;
        ovCalls += 1;
        if (ovCalls === 1) {
          ovLastAt = Date.now();
          ovCached = makeUsage(75);
          return ovCached;
        }
        if (ovCalls === 2) {
          settleAEnteredResolve();
          await new Promise<void>((r) => {
            releaseSettleA = r;
          });
          ovLastAt = Date.now();
          ovCached = makeUsage(65);
          return ovCached;
        }
        ovLastAt = Date.now();
        ovCached = makeUsage(60);
        return ovCached;
      },
      broadcastUsage: (u) => ovBroadcasts.push(u.groups[0].buckets[0].remainingPercent),
    });
    try {
      refresherOverlap.syncRunningState();
      // Mid-turn refresh covers both A and B -> 75%
      await sleep(65);
      assert.deepEqual(ovBroadcasts, [75]);

      // A finishes inside cooldown -> schedules settle for A
      runningOverlap.delete('s-ov-a');
      refresherOverlap.onTurnFinished('s-ov-a');
      // Wait until A's settle request has been dispatched and is in flight
      await settleAEntered;

      // B finishes AFTER A's settle request was already dispatched!
      runningOverlap.delete('s-ov-b');
      refresherOverlap.onTurnFinished('s-ov-b');
      await sleep(15);

      // Now A's earlier settle response resolves with 65%
      releaseSettleA();
      await sleep(25);
      assert.deepEqual(ovBroadcasts, [75, 65]);

      // After cooldown, B's follow-up settle MUST run and broadcast final 60%, then stay idle
      await sleep(130);
      assert.deepEqual(
        ovBroadcasts,
        [75, 65, 60],
        'Earlier settle response must NOT clear a turn that finished after that request started'
      );
      await sleep(130);
      assert.equal(ovCalls, 3, 'No further polling after final B settle completes');
    } finally {
      refresherOverlap.dispose();
    }
  }
});

test('REVIEW_20261228_04 P2-01: real CliBridge + RunningQuotaRefresher distinguishes pre-finish manual refresh (late /credits) vs post-finish manual refresh', async (t) => {
  const flushMicrotasks = async () => {
    for (let i = 0; i < 4; i++) {
      await new Promise<void>((r) => setImmediate(r));
    }
  };
  const makeUsageCmdRes = (pct: number) => ({
    command: 'usage',
    status: 'SUCCESS',
    data: {
      groups: [
        {
          name: 'Gemini',
          buckets: [
            {
              id: 'gemini-5h',
              name: '5h',
              window: '5h',
              remaining_fraction: pct / 100,
              reset_time: '2026-12-28T10:00:00Z',
            },
          ],
        },
      ],
    },
  });

  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-webui-rev2804-p201-'));
  try {
    t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.parse('2026-12-28T00:00:00.000Z') });

    const makeCfg = (): ServerConfig => ({
      host: '127.0.0.1',
      port: 3080,
      authToken: 'test-token-strong-12345',
      authTokenGenerated: false,
      authTokenWeak: false,
      authTokenFile: path.join(tmpDir, '.agy-webui.token'),
      allowedOrigins: [],
      agyBin: 'agy',
      agySettingsPath: path.join(tmpDir, 'nonexistent-settings.json'),
      applyCliPermissions: false,
      extraWorkspaces: [tmpDir],
      processPerSession: false,
      quotaCacheTtlMs: 300_000,
      projectRoot: tmpDir,
      childEnv: process.env,
      proxySummary: 'none',
    });

    // Case A: Pre-finish manual refresh whose `/usage` runs at t=365s (65%) and `/credits` resolves
    // late at t=370s (after turn ends at t=367s with 60%) MUST NOT cancel the deferred final settle.
    {
      const cli = new CliBridge(makeCfg());
      const usagePcts = [75, 65, 60];
      let usageIdx = 0;
      let usageExecCount = 0;
      let releaseLateCredits: () => void = () => {};
      (cli as unknown as { executeInfoCommand: (c: string) => Promise<unknown> }).executeInfoCommand = async (c) => {
        if (c === 'usage') {
          usageExecCount += 1;
          return makeUsageCmdRes(usagePcts[Math.min(usageIdx++, usagePcts.length - 1)]);
        }
        if (c === 'credits') {
          await new Promise<void>((r) => {
            releaseLateCredits = r;
          });
          return { command: 'credits', status: 'SUCCESS', data: { remaining_credits: 42 } };
        }
        return { command: c, status: 'SUCCESS', data: {} };
      };

      const running = new Set<string>(['s-late-credits']);
      const broadcasts: number[] = [];
      const refresher = new RunningQuotaRefresher({
        intervalMs: 300_000,
        getRunningSessionIds: () => Array.from(running),
        hasActiveClients: () => true,
        isMaintenanceActive: () => false,
        getNextRefreshDelayMs: (opts) => cli.getNextPassiveUsageRefreshDelayMs(opts),
        getCachedUsage: () => cli.getCachedUsage(),
        getCachedUsageSnapshot: () => cli.getCachedUsageSnapshot(),
        refreshUsage: (opts) => cli.refreshUsageIfStale(opts),
        broadcastUsage: (u) => broadcasts.push(u.groups[0].buckets[0].remainingPercent),
      });
      try {
        // t=0: Turn starts
        refresher.syncRunningState();
        // t=300s: Periodic refresh broadcasts 75%
        t.mock.timers.tick(300_000);
        await flushMicrotasks();
        assert.deepEqual(broadcasts, [75]);
        assert.equal(usageExecCount, 1);

        // t=365s: User triggers manual refresh (`GET /api/usage?force=1`); `/usage` returns 65% immediately,
        // while `/credits` remains pending until t=370s.
        t.mock.timers.tick(65_000);
        const manualPromise = cli.getUsage(true, true);
        await flushMicrotasks();
        assert.equal(usageExecCount, 2);

        // t=367s: Turn finishes with final consumption down to 60%
        t.mock.timers.tick(2_000);
        running.delete('s-late-credits');
        refresher.onTurnFinished('s-late-credits');
        await flushMicrotasks();

        // t=370s: Late `/credits` resolves; manual refresh writes cachedUsage with `fetchedAt = t=370s` (> 367s)
        // but `startedAtMs = t=365s` (< 367s)!
        t.mock.timers.tick(3_000);
        releaseLateCredits();
        const manualResult = await manualPromise;
        assert.equal(manualResult.groups[0].buckets[0].remainingPercent, 65);
        assert.equal(cli.getCachedUsageSnapshot()?.startedAtMs, Date.parse('2026-12-28T00:06:05.000Z'));

        // Advance through cooldown (55s -> t=425s -> 5s -> t=430s): deferred final settle MUST run & broadcast 60%!
        t.mock.timers.tick(55_000);
        await flushMicrotasks();
        t.mock.timers.tick(5_000);
        await flushMicrotasks();
        assert.deepEqual(
          broadcasts,
          [75, 60],
          'Late /credits on a pre-finish manual refresh must NOT suppress the post-turn final settle'
        );
        assert.equal(usageExecCount, 3);

        // Advancing another 10 minutes while idle triggers zero additional refreshes
        t.mock.timers.tick(600_000);
        await flushMicrotasks();
        assert.equal(usageExecCount, 3);
      } finally {
        refresher.dispose();
      }
    }

    // Case B: Manual refresh genuinely initiated AFTER the turn ended MUST satisfy the deferred settle
    // with zero duplicate `/usage` request.
    {
      const cli = new CliBridge(makeCfg());
      const usagePcts = [75, 60];
      let usageIdx = 0;
      let usageExecCount = 0;
      (cli as unknown as { executeInfoCommand: (c: string) => Promise<unknown> }).executeInfoCommand = async (c) => {
        if (c === 'usage') {
          usageExecCount += 1;
          return makeUsageCmdRes(usagePcts[Math.min(usageIdx++, usagePcts.length - 1)]);
        }
        return { command: c, status: 'SUCCESS', data: { remaining_credits: 42 } };
      };

      const running = new Set<string>(['s-post-manual']);
      let hasClients = true;
      const broadcasts: number[] = [];
      const refresher = new RunningQuotaRefresher({
        intervalMs: 300_000,
        getRunningSessionIds: () => Array.from(running),
        hasActiveClients: () => hasClients,
        isMaintenanceActive: () => false,
        getNextRefreshDelayMs: (opts) => cli.getNextPassiveUsageRefreshDelayMs(opts),
        getCachedUsage: () => cli.getCachedUsage(),
        getCachedUsageSnapshot: () => cli.getCachedUsageSnapshot(),
        refreshUsage: (opts) => cli.refreshUsageIfStale(opts),
        broadcastUsage: (u) => broadcasts.push(u.groups[0].buckets[0].remainingPercent),
      });
      try {
        refresher.syncRunningState();
        // t+300s: Periodic refresh broadcasts 75%
        t.mock.timers.tick(300_000);
        await flushMicrotasks();
        assert.deepEqual(broadcasts, [75]);
        assert.equal(usageExecCount, 1);

        // Client briefly disconnects while turn finishes inside cooldown (at +15s) -> settle deferred
        hasClients = false;
        t.mock.timers.tick(15_000);
        running.delete('s-post-manual');
        refresher.onTurnFinished('s-post-manual');
        await flushMicrotasks();

        // At +50s (65s after periodic refresh, strictly AFTER turn ended): user clicks manual refresh -> gets 60%!
        t.mock.timers.tick(50_000);
        const manualRes = await cli.getUsage(true, true);
        assert.equal(manualRes.groups[0].buckets[0].remainingPercent, 60);
        assert.equal(usageExecCount, 2);

        // Client reconnects -> `onClientActive()` sees `startedAtMs > pendingTurnEndAtMs` and skips duplicate settle!
        hasClients = true;
        refresher.onClientActive();
        await flushMicrotasks();
        t.mock.timers.tick(600_000);
        await flushMicrotasks();
        assert.equal(
          usageExecCount,
          2,
          'Manual refresh started after turn end must satisfy pending settle without a duplicate /usage fetch'
        );
        assert.deepEqual(broadcasts, [75]);
      } finally {
        refresher.dispose();
      }
    }
  } finally {
    t.mock.timers.reset();
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('P3-4: multi-directory session lifecycle (new/load/resume/fork/routes/trust-revocation/CSRF/capabilities)', async () => {
  const { EventEmitter } = await import('node:events');
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-p34-sess-'));
  const primaryDir = path.join(tmpDir, 'primary');
  const extraDirA = path.join(tmpDir, 'shared-a');
  const extraDirB = path.join(tmpDir, 'shared-b');
  const untrustedDir = path.join(tmpDir, 'untrusted');
  const settingsPath = path.join(tmpDir, 'settings.json');
  const dirsStorePath = path.join(tmpDir, SESSION_DIRS_FILE_NAME);
  await fs.mkdir(primaryDir, { recursive: true });
  await fs.mkdir(extraDirA, { recursive: true });
  await fs.mkdir(extraDirB, { recursive: true });
  await fs.mkdir(untrustedDir, { recursive: true });
  await fs.writeFile(path.join(primaryDir, 'main.ts'), 'export const m = 1;\n', 'utf8');
  await fs.writeFile(path.join(extraDirA, 'lib.ts'), 'export const l = 2;\n', 'utf8');
  await fs.writeFile(
    settingsPath,
    JSON.stringify({
      trustedWorkspaces: [primaryDir, extraDirA, extraDirB],
      permissions: {
        ask: ['read_file(../*)'],
        allow: ['read_file(*)'],
      },
    }),
    'utf8'
  );

  try {
    const rpcLog: Array<{ method: string; params: Record<string, unknown> }> = [];
    let sessionCaps = { additionalDirectories: true, resume: true, fork: true };
    let nextSid = 1;
    let promptGate: (() => void) | null = null;
    const knownSessions = new Map<string, string>();

    const fakeAcp = Object.assign(new EventEmitter(), {
      getStatus: () => ({ connected: true, serverName: 'Fake ACP', version: '1.6.4', stderrTail: [] }),
      getPromptCapabilities: () => ({ image: true, audio: true, embeddedContext: true }),
      getSessionCapabilities: () => ({ ...sessionCaps }),
      async recycle() {},
      notifyIfConnected() {
        return true;
      },
      async request(method: string, params: Record<string, unknown> = {}) {
        rpcLog.push({ method, params });
        if (method === 'session/new') {
          const sid = `sess-p34-${nextSid++}`;
          knownSessions.set(sid, String(params.cwd || primaryDir));
          return {
            sessionId: sid,
            modes: { currentModeId: 'default', availableModes: [{ id: 'default', name: 'Default' }] },
            configOptions: [],
          };
        }
        if (method === 'session/list') {
          return {
            sessions: Array.from(knownSessions.entries()).map(([sessionId, cwd]) => ({
              sessionId,
              cwd,
              title: 'Multi-dir test',
              updatedAt: new Date().toISOString(),
            })),
          };
        }
        if (method === 'session/load') {
          const sid = String(params.sessionId || '');
          return {
            sessionId: sid,
            modes: { currentModeId: 'default', availableModes: [{ id: 'default', name: 'Default' }] },
            configOptions: [],
          };
        }
        if (method === 'session/resume') {
          return {
            sessionId: String(params.sessionId || ''),
            modes: { currentModeId: 'default', availableModes: [{ id: 'default', name: 'Default' }] },
            configOptions: [],
          };
        }
        if (method === 'session/fork') {
          const newSid = `sess-p34-fork-${nextSid++}`;
          knownSessions.set(newSid, String(params.cwd || primaryDir));
          return {
            sessionId: newSid,
            modes: { currentModeId: 'default', availableModes: [{ id: 'default', name: 'Default' }] },
            configOptions: [],
          };
        }
        if (method === 'session/prompt') {
          await new Promise<void>((resolve) => {
            promptGate = resolve;
          });
          return { stopReason: 'end_turn' };
        }
        return {};
      },
    });

    const config = {
      agySettingsPath: settingsPath,
      extraWorkspaces: [],
      applyCliPermissions: true,
      processPerSession: false,
      projectRoot: tmpDir,
    } as unknown as ServerConfig;
    const workspaces = new WorkspaceService(config);
    const sessionDirs = new SessionDirsStore({ filePath: dirsStorePath });
    const manager = new SessionManager(fakeAcp as never, workspaces, {
      agySettingsPath: settingsPath,
      applyCliPermissions: true,
      sessionDirs,
      initialMetaWaitMs: 0,
    });

    const auth = new AuthService('p34-test-token-1234567890', 'off');
    const fakeCli = {
      getVersion: async () => '1.6.4',
      getDefaultSessionOptions: () => ({ configOptions: [], modes: { currentModeId: 'default', availableModes: [] } }),
      getCachedUsage: () => null,
    };
    const app = express();
    app.use(express.json());
    app.use(
      '/api',
      createApiRouter({
        config,
        auth,
        acp: fakeAcp as never,
        cli: fakeCli as never,
        workspaces,
        sessions: manager,
        snippets: { getSnippets: () => ({ snippets: [], updatedAt: null, isDefault: true }), saveSnippets: () => ({ snippets: [], updatedAt: null, isDefault: false }) } as never,
        appearance: { getAppearance: () => ({ config: {}, updatedAt: null, isDefault: true }), saveAppearance: () => ({ config: {}, updatedAt: null, isDefault: false }) } as never,
        bootId: 'boot-p34',
        webuiVersion: '0.3.4',
      })
    );

    const server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address();
    assert.ok(addr && typeof addr === 'object');
    const baseUrl = `http://127.0.0.1:${addr.port}`;
    const bearerHeaders = {
      Authorization: 'Bearer p34-test-token-1234567890',
      'Content-Type': 'application/json',
    };

    try {
      // 1. GET /api/status exposes session capabilities
      const statusRes = await fetch(`${baseUrl}/api/status`, { headers: bearerHeaders });
      assert.equal(statusRes.status, 200);
      const statusBody = (await statusRes.json()) as { capabilities?: { additionalDirectories?: boolean; resume?: boolean; fork?: boolean } };
      assert.deepEqual(statusBody.capabilities, { additionalDirectories: true, resume: true, fork: true });

      // 2. POST /api/sessions with additionalDirectories passes deduplicated dirs to session/new & persists
      const createRes = await fetch(`${baseUrl}/api/sessions`, {
        method: 'POST',
        headers: bearerHeaders,
        body: JSON.stringify({ cwd: primaryDir, additionalDirectories: [primaryDir, extraDirA, extraDirA] }),
      });
      assert.equal(createRes.status, 201);
      const created = (await createRes.json()) as { sessionId: string; additionalDirectories?: string[] };
      assert.deepEqual(created.additionalDirectories, [extraDirA]);
      const newRpc = rpcLog.find((r) => r.method === 'session/new');
      assert.deepEqual(newRpc?.params.additionalDirectories, [extraDirA]);
      assert.deepEqual(sessionDirs.get(created.sessionId), [extraDirA]);

      // 3. PUT /api/sessions/:id/directories updates live via session/resume and broadcasts delta
      const wsEvents: ServerWsMessage[] = [];
      const fakeWs = {
        readyState: 1,
        OPEN: 1,
        send: (raw: string) => {
          wsEvents.push(JSON.parse(raw) as ServerWsMessage);
        },
        on: () => {},
      } as unknown as WebSocket;
      manager.registerSocket(fakeWs);
      await manager.subscribe(fakeWs, created.sessionId, true);

      const updateRes = await fetch(`${baseUrl}/api/sessions/${created.sessionId}/directories`, {
        method: 'PUT',
        headers: bearerHeaders,
        body: JSON.stringify({ additionalDirectories: [extraDirA, extraDirB] }),
      });
      assert.equal(updateRes.status, 200);
      const updated = (await updateRes.json()) as { additionalDirectories?: string[] };
      assert.deepEqual(updated.additionalDirectories, [extraDirA, extraDirB]);
      const resumeRpc = rpcLog.find((r) => r.method === 'session/resume');
      assert.deepEqual(resumeRpc?.params.additionalDirectories, [extraDirA, extraDirB]);
      assert.ok(
        wsEvents.some(
          (e) =>
            e.type === 'session_delta' &&
            e.patch.kind === 'metadata_update' &&
            Array.isArray(e.patch.additionalDirectories) &&
            e.patch.additionalDirectories.length === 2
        )
      );

      // 4. PUT /api/sessions/:id/directories enforces Cookie CSRF (403 on evil Origin) & untrusted dir (403)
      const loginRes = await fetch(`${baseUrl}/api/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ token: 'p34-test-token-1234567890' }),
      });
      assert.equal(loginRes.status, 200);
      const setCookie = loginRes.headers.get('set-cookie') || '';
      const cookieHeader = setCookie.split(';')[0];
      const csrfRes = await fetch(`${baseUrl}/api/sessions/${created.sessionId}/directories`, {
        method: 'PUT',
        headers: {
          Cookie: cookieHeader,
          Origin: 'https://evil.example',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ additionalDirectories: [] }),
      });
      assert.equal(csrfRes.status, 403);

      const untrustedUpdateRes = await fetch(`${baseUrl}/api/sessions/${created.sessionId}/directories`, {
        method: 'PUT',
        headers: bearerHeaders,
        body: JSON.stringify({ additionalDirectories: [untrustedDir] }),
      });
      assert.equal(untrustedUpdateRes.status, 403);

      // 5. GET /api/workspaces/files supports multi-directory search and rejects untrusted extraCwd
      const searchUrl = new URL(`${baseUrl}/api/workspaces/files`);
      searchUrl.searchParams.set('cwd', primaryDir);
      searchUrl.searchParams.append('extraCwd', extraDirA);
      const multiSearchRes = await fetch(searchUrl, { headers: bearerHeaders });
      assert.equal(multiSearchRes.status, 200);
      const multiSearchBody = (await multiSearchRes.json()) as {
        entries?: Array<{ path: string; cwd?: string }>;
      };
      assert.ok(multiSearchBody.entries?.some((e) => e.path === 'main.ts' && e.cwd === primaryDir));
      assert.ok(multiSearchBody.entries?.some((e) => e.path === 'lib.ts' && e.cwd === extraDirA));

      const badSearchUrl = new URL(`${baseUrl}/api/workspaces/files`);
      badSearchUrl.searchParams.set('cwd', primaryDir);
      badSearchUrl.searchParams.append('extraCwd', untrustedDir);
      const badSearchRes = await fetch(badSearchUrl, { headers: bearerHeaders });
      assert.equal(badSearchRes.status, 403);

      // 6. Fork inherits parent's additionalDirectories into session/fork & hydrated forked session
      const forkRes = await fetch(`${baseUrl}/api/sessions/${created.sessionId}/fork`, {
        method: 'POST',
        headers: bearerHeaders,
        body: JSON.stringify({}),
      });
      assert.equal(forkRes.status, 201);
      const forked = (await forkRes.json()) as { sessionId: string; additionalDirectories?: string[] };
      assert.deepEqual(forked.additionalDirectories, [extraDirA, extraDirB]);
      const forkRpc = rpcLog.find((r) => r.method === 'session/fork');
      assert.deepEqual(forkRpc?.params.additionalDirectories, [extraDirA, extraDirB]);

      // 7. Simulated server restart reloads stored additionalDirectories onto session/load
      const reloadedStore = new SessionDirsStore({ filePath: dirsStorePath });
      const manager2 = new SessionManager(fakeAcp as never, workspaces, {
        agySettingsPath: settingsPath,
        applyCliPermissions: true,
        sessionDirs: reloadedStore,
        initialMetaWaitMs: 0,
      });
      rpcLog.length = 0;
      const reloadedSnap = await manager2.loadOrGetSession(created.sessionId, primaryDir, false);
      assert.deepEqual(reloadedSnap.additionalDirectories, [extraDirA, extraDirB]);
      const reloadRpc = rpcLog.find((r) => r.method === 'session/load');
      assert.deepEqual(reloadRpc?.params.additionalDirectories, [extraDirA, extraDirB]);

      // 8. Permission auto-allow covers attached extraDirA, and revoking extraDirA from trustedWorkspaces
      // immediately fails closed on permission checks AND tightens ACP on next prompt
      let permOutcome: unknown = null;
      fakeAcp.emit('serverRequest', {
        id: 'perm-1',
        method: 'session/request_permission',
        params: {
          sessionId: created.sessionId,
          toolCall: {
            toolCallId: 'tc-1',
            name: 'read_file',
            kind: 'read',
            rawInput: { Path: path.join(extraDirA, 'lib.ts') },
          },
          options: [
            { optionId: 'allow_once', name: 'Allow once', kind: 'allow_once' },
            { optionId: 'reject_once', name: 'Reject', kind: 'reject_once' },
          ],
        },
        respond: (res: unknown) => {
          permOutcome = res;
        },
        reject: () => {},
      });
      assert.deepEqual(permOutcome, { outcome: { outcome: 'selected', optionId: 'allow_once' } });

      // Revoke extraDirA from trustedWorkspaces
      await fs.writeFile(
        settingsPath,
        JSON.stringify({
          trustedWorkspaces: [primaryDir, extraDirB],
          permissions: {
            ask: ['read_file(../*)'],
            allow: ['read_file(*)'],
          },
        }),
        'utf8'
      );

      let revokedPermOutcome: unknown = null;
      fakeAcp.emit('serverRequest', {
        id: 'perm-2',
        method: 'session/request_permission',
        params: {
          sessionId: created.sessionId,
          toolCall: {
            toolCallId: 'tc-2',
            name: 'read_file',
            kind: 'read',
            rawInput: { Path: path.join(extraDirA, 'lib.ts') },
          },
          options: [{ optionId: 'allow_once', name: 'Allow once', kind: 'allow_once' }],
        },
        respond: (res: unknown) => {
          revokedPermOutcome = res;
        },
        reject: () => {},
      });
      // Must NOT auto-allow after revocation (queued for manual approval instead)
      assert.equal(revokedPermOutcome, null);

      // Running prompt rejects concurrent directory updates (409) and tightens revoked dirs via session/resume
      rpcLog.length = 0;
      const promptRes = await fetch(`${baseUrl}/api/sessions/${created.sessionId}/prompt`, {
        method: 'POST',
        headers: bearerHeaders,
        body: JSON.stringify({ text: 'hello' }),
      });
      assert.equal(promptRes.status, 202);
      assert.ok(
        rpcLog.some(
          (r) =>
            r.method === 'session/resume' &&
            Array.isArray(r.params.additionalDirectories) &&
            r.params.additionalDirectories.length === 1 &&
            r.params.additionalDirectories[0] === extraDirB
        ),
        'Prompt start must tighten ACP additionalDirectories when a directory was revoked from trustedWorkspaces'
      );

      const busyRes = await fetch(`${baseUrl}/api/sessions/${created.sessionId}/directories`, {
        method: 'PUT',
        headers: bearerHeaders,
        body: JSON.stringify({ additionalDirectories: [] }),
      });
      assert.equal(busyRes.status, 409);

      if (promptGate) (promptGate as () => void)();
      await new Promise((r) => setTimeout(r, 40));

      // 9. Older CLI without additionalDirectories capability returns 501 cleanly
      sessionCaps = { additionalDirectories: false, resume: true, fork: true };
      const unsupportedRes = await fetch(`${baseUrl}/api/sessions/${created.sessionId}/directories`, {
        method: 'PUT',
        headers: bearerHeaders,
        body: JSON.stringify({ additionalDirectories: [] }),
      });
      assert.equal(unsupportedRes.status, 501);

      // 10. Client delta reducer updates and clears additionalDirectories cleanly
      const baseSnap: ClientSessionSnapshot = {
        sessionId: created.sessionId,
        cwd: primaryDir,
        additionalDirectories: [extraDirA],
        title: 'Test',
        isRunning: false,
        usage: null,
        configOptions: [],
        modes: null,
        availableCommands: [],
        messages: [],
        pendingPermissions: [],
        pendingElicitations: [],
      };
      const deltaAdded = applySessionDelta(baseSnap, {
        kind: 'metadata_update',
        additionalDirectories: [extraDirA, extraDirB],
      });
      assert.deepEqual(deltaAdded.additionalDirectories, [extraDirA, extraDirB]);
      const deltaCleared = applySessionDelta(deltaAdded, {
        kind: 'metadata_update',
        additionalDirectories: [],
      });
      assert.deepEqual(deltaCleared.additionalDirectories, []);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('P3-4 (P1-01, P1-02): mid-turn revocation blocks stale steering, syncs on next idle turn with retry, and createSession idempotency separates changed dirs', async () => {
  const { EventEmitter } = await import('node:events');
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-p34-p1-'));
  const primaryDir = path.join(tmpDir, 'primary');
  const alphaDir = path.join(tmpDir, 'alpha');
  const betaDir = path.join(tmpDir, 'beta');
  const settingsPath = path.join(tmpDir, 'settings.json');
  const dirsStorePath = path.join(tmpDir, SESSION_DIRS_FILE_NAME);
  await fs.mkdir(primaryDir, { recursive: true });
  await fs.mkdir(alphaDir, { recursive: true });
  await fs.mkdir(betaDir, { recursive: true });
  await fs.writeFile(settingsPath, JSON.stringify({ trustedWorkspaces: [primaryDir, alphaDir, betaDir] }), 'utf8');

  try {
    const config = {
      agySettingsPath: settingsPath,
      extraWorkspaces: [],
    } as unknown as ServerConfig;
    const workspaces = new WorkspaceService(config);
    const sessionDirs = new SessionDirsStore({ filePath: dirsStorePath });

    let nextSid = 1;
    const rpcLog: Array<{ method: string; params: Record<string, unknown> }> = [];
    let failNextResume = false;
    let promptGate: (() => void) | null = null;
    let holdPrompts = false;
    let sessionCaps = { additionalDirectories: true, resume: true, fork: true };

    const emitter = new EventEmitter();
    const fakeAcp = Object.assign(emitter, {
      getStatus: () => ({ connected: true, serverName: 'ACP', version: '1.6.4', stderrTail: [] }),
      getPromptCapabilities: () => ({ image: true, audio: false, embeddedContext: true }),
      getSessionCapabilities: () => ({ ...sessionCaps }),
      async request(method: string, params: Record<string, unknown>) {
        rpcLog.push({ method, params: structuredClone(params) });
        if (method === 'session/new') {
          const sid = `10000000-0000-4000-8000-00000000000${nextSid++}`;
          return { sessionId: sid, configOptions: [], modes: { currentModeId: 'default', availableModes: [{ id: 'default', name: 'Default' }] } };
        }
        if (method === 'session/resume') {
          if (failNextResume) {
            failNextResume = false;
            throw new Error('ACP transient resume failure');
          }
          return { sessionId: params.sessionId };
        }
        if (method === 'session/load') {
          return { sessionId: params.sessionId, configOptions: [], modes: { currentModeId: 'default', availableModes: [{ id: 'default', name: 'Default' }] } };
        }
        if (method === 'session/prompt') {
          if (holdPrompts) {
            await new Promise<void>((resolve) => {
              promptGate = resolve;
            });
          }
          return { stopReason: 'end_turn' };
        }
        return {};
      },
      async notify() {},
      notifyIfConnected: () => true,
      async recycle() {},
    });

    const mgr = new SessionManager(fakeAcp as never, workspaces, {
      agySettingsPath: settingsPath,
      sessionDirs,
      initialMetaWaitMs: 0,
    });

    // --- P1-02: createSession idempotency distinguishes unchanged vs cleared vs swapped dirs ---
    const s1 = await mgr.createSession(primaryDir, { additionalDirectories: [alphaDir] }, 'req-idem-1');
    const s1Retry = await mgr.createSession(primaryDir, { additionalDirectories: [alphaDir] }, 'req-idem-1');
    assert.equal(s1Retry.sessionId, s1.sessionId, 'same clientRequestId + same dirs must stay idempotent');
    assert.equal(rpcLog.filter((r) => r.method === 'session/new').length, 1);

    const s2Empty = await mgr.createSession(primaryDir, { additionalDirectories: [] }, 'req-idem-1');
    assert.notEqual(s2Empty.sessionId, s1.sessionId, 'removing draft dirs must not reuse session mounted with alpha');
    assert.equal(s2Empty.additionalDirectories, undefined);

    const s3Beta = await mgr.createSession(primaryDir, { additionalDirectories: [betaDir] }, 'req-idem-1');
    assert.notEqual(s3Beta.sessionId, s1.sessionId);
    assert.notEqual(s3Beta.sessionId, s2Empty.sessionId);
    assert.deepEqual(s3Beta.additionalDirectories, [betaDir]);

    // --- P1-01: mid-turn revocation blocks steering, fails closed on resume error, syncs on retry ---
    rpcLog.length = 0;
    holdPrompts = true;
    const turn1 = await mgr.acceptAndStartPrompt(s1.sessionId, 'turn-1');
    assert.equal(rpcLog.filter((r) => r.method === 'session/prompt').length, 1);

    // Revoke alpha from trustedWorkspaces while turn-1 is still running
    await fs.writeFile(settingsPath, JSON.stringify({ trustedWorkspaces: [primaryDir, betaDir] }), 'utf8');

    // Attempt mid-turn steering -> MUST be rejected 409 without issuing session/prompt
    await assert.rejects(
      () => mgr.acceptAndStartPrompt(s1.sessionId, 'steer-while-revoked'),
      (err: unknown) => err instanceof SessionOperationError && err.statusCode === 409
    );
    assert.equal(rpcLog.filter((r) => r.method === 'session/prompt').length, 1);
    assert.equal(mgr.getCachedSnapshot(s1.sessionId)?.additionalDirectories, undefined);
    assert.deepEqual(sessionDirs.get(s1.sessionId), []);

    // Finish turn-1 so session becomes idle
    holdPrompts = false;
    (promptGate as (() => void) | null)?.();
    await turn1.completion;

    // First idle turn after revocation: fail session/resume once -> MUST block prompt & keep pending sync
    failNextResume = true;
    await assert.rejects(() => mgr.acceptAndStartPrompt(s1.sessionId, 'turn-2-fail-sync'), /transient resume failure/);
    assert.equal(
      rpcLog.filter((r) => r.method === 'session/resume').length,
      1,
      'idle turn after mid-turn revocation must attempt session/resume([])'
    );
    assert.equal(
      rpcLog.filter((r) => r.method === 'session/prompt').length,
      1,
      'failed directory shrink must block dispatching session/prompt'
    );

    // Retry idle turn: session/resume([]) now succeeds -> prompt proceeds AFTER resume([])
    const turn2 = await mgr.acceptAndStartPrompt(s1.sessionId, 'turn-2-retry');
    await turn2.completion;
    const postRevokeMethods = rpcLog.map((r) => r.method);
    assert.deepEqual(postRevokeMethods, ['session/prompt', 'session/resume', 'session/resume', 'session/prompt']);
    assert.deepEqual(rpcLog[2].params.additionalDirectories, []);

    // Fallback when ACP lacks `resume`: revoking beta triggers session/close + session/load without beta before prompt
    rpcLog.length = 0;
    sessionCaps = { additionalDirectories: true, resume: false, fork: true };
    await fs.writeFile(settingsPath, JSON.stringify({ trustedWorkspaces: [primaryDir] }), 'utf8');
    const turnBeta = await mgr.acceptAndStartPrompt(s3Beta.sessionId, 'turn-after-beta-revoke');
    await turnBeta.completion;
    const betaMethods = rpcLog.map((r) => r.method);
    assert.deepEqual(betaMethods, ['session/close', 'session/load', 'session/prompt']);
    assert.equal(rpcLog[1].params.additionalDirectories, undefined);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('P3-4 (P2-01, P2-02, P2-03, P2-05, P3-01): serialized dir/prompt ordering, ACP restart mode restore, legacy capability isolation, versioning, and acp_status capabilities', async () => {
  const { EventEmitter } = await import('node:events');
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-p34-p2-'));
  const primaryDir = path.join(tmpDir, 'primary');
  const alphaDir = path.join(tmpDir, 'alpha');
  const betaDir = path.join(tmpDir, 'beta');
  const settingsPath = path.join(tmpDir, 'settings.json');
  const dirsStorePath = path.join(tmpDir, SESSION_DIRS_FILE_NAME);
  await fs.mkdir(primaryDir, { recursive: true });
  await fs.mkdir(alphaDir, { recursive: true });
  await fs.mkdir(betaDir, { recursive: true });
  await fs.writeFile(
    settingsPath,
    JSON.stringify({
      trustedWorkspaces: [primaryDir, alphaDir, betaDir],
      permissions: { ask: ['read_file(../*)'], allow: ['read_file(*)'] },
    }),
    'utf8'
  );

  try {
    const config = {
      agySettingsPath: settingsPath,
      extraWorkspaces: [],
    } as unknown as ServerConfig;
    const workspaces = new WorkspaceService(config);
    const sessionDirs = new SessionDirsStore({ filePath: dirsStorePath });

    let nextSid = 1;
    let sessionCaps = { additionalDirectories: true, resume: true, fork: true };
    const timeline: string[] = [];
    const rpcLog: Array<{ method: string; params: Record<string, unknown> }> = [];
    let resumeGate: (() => void) | null = null;
    let pauseNextResume = false;
    let promptResolvers: Array<() => void> = [];
    let holdPrompts = false;
    let loadReturnsMode = 'default';
    let resumeReturnsMode: string | null = null;
    let rejectSetMode = false;

    const availableModes = [
      { id: 'default', name: 'Default' },
      { id: 'plan', name: 'Plan' },
    ];

    const emitter = new EventEmitter();
    const fakeAcp = Object.assign(emitter, {
      getStatus: () => ({ connected: true, serverName: 'ACP', version: '1.6.4', stderrTail: [] }),
      getPromptCapabilities: () => ({ image: true, audio: false, embeddedContext: true }),
      getSessionCapabilities: () => ({ ...sessionCaps }),
      async request(method: string, params: Record<string, unknown>) {
        rpcLog.push({ method, params: structuredClone(params) });
        if (method === 'session/new') {
          return {
            sessionId: `20000000-0000-4000-8000-00000000000${nextSid++}`,
            configOptions: [],
            modes: { currentModeId: 'default', availableModes },
          };
        }
        if (method === 'session/fork') {
          return {
            sessionId: `20000000-0000-4000-8000-00000000000${nextSid++}`,
            configOptions: [],
            modes: { currentModeId: 'default', availableModes },
          };
        }
        if (method === 'session/load') {
          timeline.push(`load:${JSON.stringify(params.additionalDirectories ?? null)}`);
          return {
            sessionId: params.sessionId,
            configOptions: [],
            modes: { currentModeId: loadReturnsMode, availableModes },
          };
        }
        if (method === 'session/resume') {
          const dirsTag = JSON.stringify(params.additionalDirectories ?? null);
          timeline.push(`resume-start:${dirsTag}`);
          if (pauseNextResume) {
            pauseNextResume = false;
            await new Promise<void>((resolve) => {
              resumeGate = resolve;
            });
          }
          timeline.push(`resume-end:${dirsTag}`);
          return {
            sessionId: params.sessionId,
            ...(resumeReturnsMode ? { modes: { currentModeId: resumeReturnsMode, availableModes } } : {}),
          };
        }
        if (method === 'session/set_mode') {
          timeline.push(`set_mode:${String(params.modeId)}`);
          if (rejectSetMode) {
            throw new Error('ACP rejected mode change');
          }
          return {};
        }
        if (method === 'session/prompt') {
          const text = ((params.prompt as Array<{ text?: string }>) || [])[0]?.text || '';
          timeline.push(`prompt:${text}`);
          if (holdPrompts) {
            await new Promise<void>((resolve) => {
              promptResolvers.push(resolve);
            });
          }
          return { stopReason: 'end_turn' };
        }
        return {};
      },
      async notify() {},
      notifyIfConnected: () => true,
      async recycle() {},
    });

    const mgr = new SessionManager(fakeAcp as never, workspaces, {
      agySettingsPath: settingsPath,
      applyCliPermissions: true,
      sessionDirs,
      initialMetaWaitMs: 0,
    });

    const wsEvents: ServerWsMessage[] = [];
    const fakeWs = {
      readyState: 1,
      OPEN: 1,
      send: (raw: string) => wsEvents.push(JSON.parse(raw) as ServerWsMessage),
      on: () => {},
    } as unknown as WebSocket;
    mgr.registerSocket(fakeWs);

    // --- P3-01: acp_status broadcast includes capabilities ---
    emitter.emit('status', {
      connected: true,
      version: '1.6.4',
      capabilities: { additionalDirectories: true, resume: true, fork: true },
    });
    const statusEvt = wsEvents.find((e) => e.type === 'acp_status');
    assert.ok(statusEvt && statusEvt.type === 'acp_status');
    assert.deepEqual(statusEvt.capabilities, { additionalDirectories: true, resume: true, fork: true });

    // --- P2-01 (Case A): concurrent prompts during paused auto-shrink wait until resume([]) finishes ---
    const sA = await mgr.createSession(primaryDir, { additionalDirectories: [alphaDir] });
    await mgr.subscribe(fakeWs, sA.sessionId, true);
    await fs.writeFile(
      settingsPath,
      JSON.stringify({
        trustedWorkspaces: [primaryDir, betaDir],
        permissions: { ask: ['read_file(../*)'], allow: ['read_file(*)'] },
      }),
      'utf8'
    );
    timeline.length = 0;
    pauseNextResume = true;
    holdPrompts = true;
    const p1Promise = mgr.acceptAndStartPrompt(sA.sessionId, 'p1');
    const p2Promise = mgr.acceptAndStartPrompt(sA.sessionId, 'p2');
    await new Promise((r) => setTimeout(r, 25));
    assert.deepEqual(
      timeline,
      ['resume-start:[]'],
      'second concurrent prompt must NOT bypass paused auto-shrink session/resume([])'
    );
    (resumeGate as (() => void) | null)?.();
    const [p1, p2] = await Promise.all([p1Promise, p2Promise]);
    assert.deepEqual(timeline, ['resume-start:[]', 'resume-end:[]', 'prompt:p1', 'prompt:p2']);
    for (const r of promptResolvers) r();
    promptResolvers = [];
    await Promise.all([p1.completion, p2.completion]);

    // --- P2-01 (Case B): paused PUT1 -> queued prompt -> queued PUT2 must NOT overlap PUT2 with prompt ---
    timeline.length = 0;
    pauseNextResume = true;
    holdPrompts = true;
    const put1Promise = mgr.setSessionAdditionalDirectories(sA.sessionId, [betaDir]);
    await new Promise((r) => setTimeout(r, 15));
    const promptAfterPut1Promise = mgr.acceptAndStartPrompt(sA.sessionId, 'after-put1');
    const put2Promise = mgr.setSessionAdditionalDirectories(sA.sessionId, []);
    await new Promise((r) => setTimeout(r, 15));
    assert.deepEqual(timeline, [`resume-start:${JSON.stringify([betaDir])}`]);

    (resumeGate as (() => void) | null)?.();
    const put1Snap = await put1Promise;
    const startedAfterPut1 = await promptAfterPut1Promise;
    await assert.rejects(
      () => put2Promise,
      (err: unknown) => err instanceof SessionOperationError && err.statusCode === 409
    );
    assert.deepEqual(
      timeline,
      [
        `resume-start:${JSON.stringify([betaDir])}`,
        `resume-end:${JSON.stringify([betaDir])}`,
        'prompt:after-put1',
      ],
      'PUT2 queued behind prompt must reject 409 instead of calling session/resume while prompt is running'
    );

    // Normal mid-turn steering when dirs are unchanged still dispatches while turn is running
    const steerDuringRunning = await mgr.acceptAndStartPrompt(sA.sessionId, 'steer-ok');
    assert.equal(timeline[timeline.length - 1], 'prompt:steer-ok');
    for (const r of promptResolvers) r();
    promptResolvers = [];
    await Promise.all([startedAfterPut1.completion, steerDuringRunning.completion]);

    // --- P2-05: monotonic additionalDirectoriesVersion across PUT add / clear ---
    const putClearSnap = await mgr.setSessionAdditionalDirectories(sA.sessionId, []);
    assert.equal(putClearSnap.additionalDirectories, undefined);
    assert.ok(
      typeof putClearSnap.additionalDirectoriesVersion === 'number' &&
        typeof put1Snap.additionalDirectoriesVersion === 'number' &&
        putClearSnap.additionalDirectoriesVersion > put1Snap.additionalDirectoriesVersion
    );
    const dirDeltas = wsEvents.filter(
      (e): e is Extract<ServerWsMessage, { type: 'session_delta' }> =>
        e.type === 'session_delta' &&
        e.sessionId === sA.sessionId &&
        e.patch.kind === 'metadata_update' &&
        e.patch.additionalDirectories !== undefined
    );
    assert.ok(dirDeltas.length >= 2);
    const lastDirPatch = dirDeltas[dirDeltas.length - 1].patch;
    const lastDeltaVer =
      lastDirPatch.kind === 'metadata_update'
        ? lastDirPatch.additionalDirectoriesVersion
        : undefined;
    assert.equal(lastDeltaVer, putClearSnap.additionalDirectoriesVersion);

    // --- P2-02: ACP restart + PUT /directories runs ensureSessionLoadedInAcp & reconciles resume mode ---
    await fs.writeFile(
      settingsPath,
      JSON.stringify({
        trustedWorkspaces: [primaryDir, alphaDir, betaDir],
        permissions: { ask: ['read_file(../*)'], allow: ['read_file(*)'] },
      }),
      'utf8'
    );
    holdPrompts = false;
    await mgr.setMode(sA.sessionId, 'plan');
    assert.equal(mgr.getCachedSnapshot(sA.sessionId)?.modes?.currentModeId, 'plan');

    // Simulate ACP process restart where both load and resume return 'default'
    emitter.emit('status', { connected: false, version: '1.6.4' });
    loadReturnsMode = 'default';
    resumeReturnsMode = 'default';
    rejectSetMode = false;
    timeline.length = 0;

    const afterRestartPut = await mgr.setSessionAdditionalDirectories(sA.sessionId, [alphaDir]);
    assert.equal(afterRestartPut.modes?.currentModeId, 'plan');
    assert.equal(timeline[0], 'load:null', 'cold PUT after ACP restart must rehydrate via session/load first');
    assert.ok(timeline.includes(`resume-start:${JSON.stringify([alphaDir])}`));
    assert.ok(timeline.includes('set_mode:plan'), 'mode drift to default on cold load/resume must restore plan');

    // Now simulate restart where set_mode('plan') FAILS -> snapshot must reflect 'default' and strict preferredMode:'plan' must fail closed
    emitter.emit('status', { connected: false, version: '1.6.4' });
    rejectSetMode = true;
    timeline.length = 0;
    const afterFailedRestorePut = await mgr.setSessionAdditionalDirectories(sA.sessionId, [betaDir]);
    assert.equal(
      afterFailedRestorePut.modes?.currentModeId,
      'default',
      'when ACP returns default and set_mode fails, snapshot must NOT lie that plan is active'
    );
    await assert.rejects(
      () => mgr.acceptAndStartPrompt(sA.sessionId, 'strict-plan-check', [], [], undefined, undefined, undefined, 'plan'),
      /ACP rejected mode change/
    );
    assert.ok(
      !timeline.some((t) => t.startsWith('prompt:')),
      'preferredMode:plan must stop sending when ACP cannot confirm plan mode'
    );

    // --- P2-03: legacy ACP (additionalDirectories: false) keeps snapshot, permissions, and default fork empty while preserving SessionDirsStore ---
    rejectSetMode = false;
    resumeReturnsMode = null;
    sessionDirs.set(sA.sessionId, [alphaDir]);
    sessionCaps = { additionalDirectories: false, resume: true, fork: true };
    emitter.removeAllListeners();
    const legacyMgr = new SessionManager(fakeAcp as never, workspaces, {
      agySettingsPath: settingsPath,
      applyCliPermissions: true,
      sessionDirs,
      initialMetaWaitMs: 0,
    });
    rpcLog.length = 0;
    const legacySnap = await legacyMgr.loadOrGetSession(sA.sessionId, primaryDir, false);
    assert.equal(legacySnap.additionalDirectories, undefined, 'legacy ACP snapshot must not claim unmounted dirs');
    const legacyLoadRpc = rpcLog.find((r) => r.method === 'session/load');
    assert.equal(legacyLoadRpc?.params.additionalDirectories, undefined);
    // Stored preference must remain intact on disk for future upgrade
    assert.deepEqual(sessionDirs.get(sA.sessionId), [alphaDir]);

    // Permission check on alphaDir must NOT auto-allow on legacy ACP
    let legacyPermOutcome: unknown = null;
    fakeAcp.emit('serverRequest', {
      id: 'legacy-perm-1',
      method: 'session/request_permission',
      params: {
        sessionId: sA.sessionId,
        toolCall: {
          toolCallId: 'tc-legacy-1',
          name: 'read_file',
          kind: 'read',
          rawInput: { Path: path.join(alphaDir, 'secret.ts') },
        },
        options: [{ optionId: 'allow_once', name: 'Allow once', kind: 'allow_once' }],
      },
      respond: (res: unknown) => {
        legacyPermOutcome = res;
      },
      reject: () => {},
    });
    assert.equal(legacyPermOutcome, null, 'legacy ACP must not auto-allow unmounted additionalDirectories');
    const queuedLegacyPerm = legacyMgr
      .getAllPendingInteractions()
      .permissions.find((p) => p.sessionId === sA.sessionId);
    assert.ok(queuedLegacyPerm, 'unmounted dir permission must be queued for manual approval');
    assert.equal(legacyMgr.respondPermission(sA.sessionId, queuedLegacyPerm.requestId, 'cancelled'), true);

    // Default inherited fork on legacy ACP omits additionalDirectories and stays empty
    rpcLog.length = 0;
    const legacyFork = await legacyMgr.forkSession(sA.sessionId, {});
    assert.equal(legacyFork.additionalDirectories, undefined);
    const legacyForkRpc = rpcLog.find((r) => r.method === 'session/fork');
    assert.equal(legacyForkRpc?.params.additionalDirectories, undefined);

    // Restoring capability and reloading restores the preserved [alphaDir] from SessionDirsStore
    sessionCaps = { additionalDirectories: true, resume: true, fork: true };
    rpcLog.length = 0;
    const upgradedSnap = await legacyMgr.loadOrGetSession(sA.sessionId, primaryDir, true);
    assert.deepEqual(upgradedSnap.additionalDirectories, [alphaDir]);
    const upgradedLoadRpc = rpcLog.find((r) => r.method === 'session/load');
    assert.deepEqual(upgradedLoadRpc?.params.additionalDirectories, [alphaDir]);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('P3-4 (R07 P1-01, P2-02, new P2-01 & P2-02): mid-load/mid-resume revocation convergence, omitted-modes cold confirm, closeSession queue invalidation, and auto-shrink busy guard', async () => {
  const { EventEmitter } = await import('node:events');
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-p34-r07-'));
  const primaryDir = path.join(tmpDir, 'primary');
  const alphaDir = path.join(tmpDir, 'alpha');
  const betaDir = path.join(tmpDir, 'beta');
  const settingsPath = path.join(tmpDir, 'settings.json');
  const dirsStorePath = path.join(tmpDir, SESSION_DIRS_FILE_NAME);
  await fs.mkdir(primaryDir, { recursive: true });
  await fs.mkdir(alphaDir, { recursive: true });
  await fs.mkdir(betaDir, { recursive: true });
  await fs.writeFile(
    settingsPath,
    JSON.stringify({ trustedWorkspaces: [primaryDir, alphaDir, betaDir] }),
    'utf8'
  );

  try {
    const workspaces = new WorkspaceService({
      agySettingsPath: settingsPath,
      extraWorkspaces: [],
    } as unknown as ServerConfig);
    const sessionDirs = new SessionDirsStore({ filePath: dirsStorePath });

    let nextSid = 1;
    const timeline: string[] = [];
    let recycleCount = 0;
    let omitLoadModes = false;
    let omitResumeModes = false;
    let rejectSetMode = false;
    let failNextResume = false;
    let pauseNextLoad = false;
    let pauseNextResume = false;
    let loadGate: (() => void) | null = null;
    let resumeGate: (() => void) | null = null;
    const createdCwdBySid = new Map<string, string>();
    const availableModes = [
      { id: 'default', name: 'Default' },
      { id: 'plan', name: 'Plan' },
    ];

    const emitter = new EventEmitter();
    const fakeAcp = Object.assign(emitter, {
      getStatus: () => ({ connected: true, serverName: 'ACP', version: '1.6.4', stderrTail: [] }),
      getPromptCapabilities: () => ({ image: true, audio: false, embeddedContext: true }),
      getSessionCapabilities: () => ({ additionalDirectories: true, resume: true, fork: true }),
      async request(method: string, params: Record<string, unknown>) {
        if (method === 'session/list') {
          timeline.push('list');
          return {
            sessions: Array.from(createdCwdBySid.entries()).map(([sessionId, cwd]) => ({
              sessionId,
              cwd,
              title: 'Test',
              updatedAt: new Date().toISOString(),
            })),
          };
        }
        if (method === 'session/new') {
          const sid = `30000000-0000-4000-8000-00000000000${nextSid++}`;
          createdCwdBySid.set(sid, String(params.cwd || primaryDir));
          return {
            sessionId: sid,
            configOptions: [],
            modes: { currentModeId: 'default', availableModes },
          };
        }
        if (method === 'session/load') {
          const tag = JSON.stringify(params.additionalDirectories ?? null);
          timeline.push(`load-start:${tag}`);
          if (pauseNextLoad) {
            pauseNextLoad = false;
            await new Promise<void>((resolve) => {
              loadGate = resolve;
            });
          }
          timeline.push(`load-end:${tag}`);
          return {
            sessionId: params.sessionId,
            configOptions: [],
            ...(omitLoadModes ? {} : { modes: { currentModeId: 'default', availableModes } }),
          };
        }
        if (method === 'session/resume') {
          const tag = JSON.stringify(params.additionalDirectories ?? null);
          timeline.push(`resume-start:${tag}`);
          if (pauseNextResume) {
            pauseNextResume = false;
            await new Promise<void>((resolve) => {
              resumeGate = resolve;
            });
          }
          if (failNextResume) {
            failNextResume = false;
            timeline.push(`resume-fail:${tag}`);
            throw new Error('ACP resume failed');
          }
          timeline.push(`resume-end:${tag}`);
          return {
            sessionId: params.sessionId,
            ...(omitResumeModes ? {} : { modes: { currentModeId: 'default', availableModes } }),
          };
        }
        if (method === 'session/set_mode') {
          timeline.push(`set_mode:${String(params.modeId)}`);
          if (rejectSetMode) {
            throw new Error('set_mode rejected');
          }
          return {};
        }
        if (method === 'session/prompt') {
          const text = ((params.prompt as Array<{ text?: string }>) || [])[0]?.text || '';
          timeline.push(`prompt:${text}`);
          return { stopReason: 'end_turn' };
        }
        if (method === 'session/close') {
          timeline.push(`close:${String(params.sessionId)}`);
          return {};
        }
        return {};
      },
      async notify() {},
      notifyIfConnected: () => true,
      async recycle() {
        recycleCount += 1;
      },
    });

    const mgr = new SessionManager(fakeAcp as never, workspaces, {
      agySettingsPath: settingsPath,
      sessionDirs,
      initialMetaWaitMs: 0,
    });

    const wsEvents: ServerWsMessage[] = [];
    const fakeWs = {
      readyState: 1,
      OPEN: 1,
      send: (raw: string) => wsEvents.push(JSON.parse(raw) as ServerWsMessage),
      on: () => {},
    } as unknown as WebSocket;
    mgr.registerSocket(fakeWs);

    // -------------------------------------------------------------------------
    // 1. R06 P1-01 Case A: revoke alpha DURING paused session/load([alpha])
    // -------------------------------------------------------------------------
    const s1 = await mgr.createSession(primaryDir, { additionalDirectories: [alphaDir] });
    emitter.emit('status', { connected: false, version: '1.6.4' });
    timeline.length = 0;
    pauseNextLoad = true;
    const pLoadRevoke = mgr.acceptAndStartPrompt(s1.sessionId, 'after-mid-load-revoke');
    await new Promise((r) => setTimeout(r, 20));
    assert.deepEqual(timeline, [`load-start:${JSON.stringify([alphaDir])}`]);

    // Revoke alpha while session/load([alpha]) is waiting!
    await fs.writeFile(settingsPath, JSON.stringify({ trustedWorkspaces: [primaryDir, betaDir] }), 'utf8');
    (loadGate as (() => void) | null)?.();
    const res1 = await pLoadRevoke;
    await res1.completion;
    assert.deepEqual(
      timeline,
      [
        `load-start:${JSON.stringify([alphaDir])}`,
        `load-end:${JSON.stringify([alphaDir])}`,
        'resume-start:[]',
        'resume-end:[]',
        'prompt:after-mid-load-revoke',
      ],
      'revocation during session/load must trigger resume([]) BEFORE prompt'
    );
    assert.deepEqual(sessionDirs.get(s1.sessionId), []);

    // If post-load tightening resume([]) fails, prompt MUST fail closed with ZERO local user message added
    await fs.writeFile(
      settingsPath,
      JSON.stringify({ trustedWorkspaces: [primaryDir, alphaDir, betaDir] }),
      'utf8'
    );
    const s1Fail = await mgr.createSession(primaryDir, { additionalDirectories: [alphaDir] });
    emitter.emit('status', { connected: false, version: '1.6.4' });
    timeline.length = 0;
    pauseNextLoad = true;
    failNextResume = true;
    const pLoadFail = mgr.acceptAndStartPrompt(s1Fail.sessionId, 'should-not-write-msg');
    await new Promise((r) => setTimeout(r, 20));
    await fs.writeFile(settingsPath, JSON.stringify({ trustedWorkspaces: [primaryDir, betaDir] }), 'utf8');
    (loadGate as (() => void) | null)?.();
    await assert.rejects(() => pLoadFail, /ACP resume failed/);
    assert.equal(mgr.getCachedSnapshot(s1Fail.sessionId)?.messages.length, 0);
    assert.ok(!timeline.some((t) => t.startsWith('prompt:')));

    // -------------------------------------------------------------------------
    // 2. R06 P1-01 Case B: revoke beta DURING paused session/resume([beta])
    // -------------------------------------------------------------------------
    await fs.writeFile(
      settingsPath,
      JSON.stringify({ trustedWorkspaces: [primaryDir, alphaDir, betaDir] }),
      'utf8'
    );
    const s2 = await mgr.createSession(primaryDir, { additionalDirectories: [alphaDir, betaDir] });
    // Revoke alpha first so prompt starts resume([beta])
    await fs.writeFile(settingsPath, JSON.stringify({ trustedWorkspaces: [primaryDir, betaDir] }), 'utf8');
    timeline.length = 0;
    pauseNextResume = true;
    const pResumeRevoke = mgr.acceptAndStartPrompt(s2.sessionId, 'after-mid-resume-revoke');
    await new Promise((r) => setTimeout(r, 20));
    assert.deepEqual(timeline, [`resume-start:${JSON.stringify([betaDir])}`]);

    // R07 P2-02 check: during paused auto-shrink resume, hasAnyActiveWork() MUST be true,
    // real UpdateService.startCliUpdate() MUST reject 409, and other session forceReload must NOT recycle ACP
    assert.equal(mgr.hasAnyActiveWork(), true, 'hasAnyActiveWork must be true during auto-shrink resume');
    const { UpdateError, UpdateService } = await import('../server/update-service.js');
    const updateSvc = new UpdateService(
      {
        projectRoot: tmpDir,
        agyBin: 'agy',
        selfUpdateEnabled: false,
        selfUpdateRestartMode: 'exit',
        childEnv: process.env,
      } as unknown as ServerConfig,
      fakeAcp as never,
      { getVersion: async () => '1.6.4' } as never,
      mgr
    );
    await assert.rejects(
      () => updateSvc.startCliUpdate(),
      (err: unknown) => err instanceof UpdateError && err.statusCode === 409
    );
    const sOther = await mgr.createSession(primaryDir);
    const prevRecycleCount = recycleCount;
    await mgr.loadOrGetSession(sOther.sessionId, primaryDir, true);
    assert.equal(recycleCount, prevRecycleCount, 'other session forceReload must NOT recycle ACP while auto-shrink is active');

    // Now revoke beta while resume([beta]) is STILL waiting!
    await fs.writeFile(settingsPath, JSON.stringify({ trustedWorkspaces: [primaryDir] }), 'utf8');
    (resumeGate as (() => void) | null)?.();
    const res2 = await pResumeRevoke;
    await res2.completion;
    const s2Timeline = timeline.filter(
      (entry) =>
        entry.startsWith('resume-') || entry.startsWith('prompt:')
    );
    assert.deepEqual(
      s2Timeline,
      [
        `resume-start:${JSON.stringify([betaDir])}`,
        `resume-end:${JSON.stringify([betaDir])}`,
        'resume-start:[]',
        'resume-end:[]',
        'prompt:after-mid-resume-revoke',
      ],
      'revocation during resume([beta]) must tighten to [] BEFORE prompt'
    );
    assert.deepEqual(sessionDirs.get(s2.sessionId), []);
    assert.equal(mgr.hasAnyActiveWork(), false, 'hasAnyActiveWork must release cleanly after turn finishes');

    // -------------------------------------------------------------------------
    // 3. R06 P1-01 Case C: cold PUT([beta]) where beta is revoked during session/load OR during session/resume
    // -------------------------------------------------------------------------
    await fs.writeFile(
      settingsPath,
      JSON.stringify({ trustedWorkspaces: [primaryDir, alphaDir, betaDir] }),
      'utf8'
    );
    const s3 = await mgr.createSession(primaryDir);
    await mgr.subscribe(fakeWs, s3.sessionId, true);
    emitter.emit('status', { connected: false, version: '1.6.4' });
    timeline.length = 0;
    wsEvents.length = 0;
    pauseNextLoad = true;
    const coldPut = mgr.setSessionAdditionalDirectories(s3.sessionId, [betaDir]);
    await new Promise((r) => setTimeout(r, 20));
    await fs.writeFile(settingsPath, JSON.stringify({ trustedWorkspaces: [primaryDir, alphaDir] }), 'utf8');
    (loadGate as (() => void) | null)?.();
    await assert.rejects(() => coldPut, (err: unknown) => err instanceof WorkspaceError && err.statusCode === 403);
    assert.ok(!timeline.some((t) => t.startsWith('resume-')), 'cold PUT must NOT call session/resume([beta]) after beta was revoked during load');
    assert.deepEqual(sessionDirs.get(s3.sessionId), []);
    assert.ok(
      !wsEvents.some(
        (e) =>
          e.type === 'session_delta' &&
          e.patch.kind === 'metadata_update' &&
          e.patch.additionalDirectories?.includes(betaDir)
      ),
      'revoked beta must never be broadcast'
    );

    // Warm PUT([beta]) where beta is revoked DURING session/resume([beta])
    await fs.writeFile(
      settingsPath,
      JSON.stringify({ trustedWorkspaces: [primaryDir, alphaDir, betaDir] }),
      'utf8'
    );
    timeline.length = 0;
    wsEvents.length = 0;
    pauseNextResume = true;
    const warmPut = mgr.setSessionAdditionalDirectories(s3.sessionId, [betaDir]);
    await new Promise((r) => setTimeout(r, 20));
    await fs.writeFile(settingsPath, JSON.stringify({ trustedWorkspaces: [primaryDir, alphaDir] }), 'utf8');
    (resumeGate as (() => void) | null)?.();
    await assert.rejects(() => warmPut, (err: unknown) => err instanceof WorkspaceError && err.statusCode === 403);
    assert.deepEqual(sessionDirs.get(s3.sessionId), []);
    assert.ok(
      !wsEvents.some(
        (e) =>
          e.type === 'session_delta' &&
          e.patch.kind === 'metadata_update' &&
          e.patch.additionalDirectories?.includes(betaDir)
      ),
      'beta revoked during resume must never be broadcast or persisted'
    );

    // -------------------------------------------------------------------------
    // 4. R06 P2-02: cold recovery where BOTH load and resume OMIT optional modes
    // -------------------------------------------------------------------------
    await fs.writeFile(
      settingsPath,
      JSON.stringify({ trustedWorkspaces: [primaryDir, alphaDir, betaDir] }),
      'utf8'
    );
    const sMode = await mgr.createSession(primaryDir);
    await mgr.setMode(sMode.sessionId, 'plan');
    assert.equal(mgr.getCachedSnapshot(sMode.sessionId)?.modes?.currentModeId, 'plan');

    // Case 4a: new ACP omits modes on load & resume, accepts set_mode('plan')
    emitter.emit('status', { connected: false, version: '1.6.4' });
    omitLoadModes = true;
    omitResumeModes = true;
    rejectSetMode = false;
    timeline.length = 0;
    await mgr.setSessionAdditionalDirectories(sMode.sessionId, [alphaDir]);
    const strictTurnOk = await mgr.acceptAndStartPrompt(
      sMode.sessionId,
      'strict-plan-omitted-modes-ok',
      [],
      [],
      undefined,
      undefined,
      undefined,
      'plan'
    );
    await strictTurnOk.completion;
    assert.ok(
      timeline.includes('set_mode:plan'),
      'cold load/resume omitting modes MUST explicitly confirm plan via session/set_mode before prompt'
    );
    assert.ok(
      timeline.indexOf('set_mode:plan') < timeline.indexOf('prompt:strict-plan-omitted-modes-ok'),
      'session/set_mode(plan) must occur BEFORE prompt'
    );

    // Case 4b: new ACP omits modes on load & resume AND rejects set_mode('plan') -> strict prompt MUST fail closed!
    emitter.emit('status', { connected: false, version: '1.6.4' });
    rejectSetMode = true;
    timeline.length = 0;
    await mgr.setSessionAdditionalDirectories(sMode.sessionId, [betaDir]);
    const msgCountBeforeStrict = mgr.getCachedSnapshot(sMode.sessionId)?.messages.length ?? 0;
    await assert.rejects(
      () =>
        mgr.acceptAndStartPrompt(
          sMode.sessionId,
          'strict-plan-must-block',
          [],
          [],
          undefined,
          undefined,
          undefined,
          'plan'
        ),
      /set_mode rejected/
    );
    assert.ok(!timeline.some((t) => t.startsWith('prompt:')), 'unconfirmed plan mode must NOT dispatch prompt');
    assert.equal(
      mgr.getCachedSnapshot(sMode.sessionId)?.messages.length,
      msgCountBeforeStrict,
      'rejected strict-mode prompt must not write a local user message'
    );

    omitLoadModes = false;
    omitResumeModes = false;
    rejectSetMode = false;

    // -------------------------------------------------------------------------
    // 5. R07 P2-01: closeSession invalidates queued prompt & queued PUT without re-opening session
    // -------------------------------------------------------------------------
    const sClose1 = await mgr.createSession(primaryDir, { additionalDirectories: [alphaDir] });
    timeline.length = 0;
    pauseNextResume = true;
    const firstPut1 = mgr.setSessionAdditionalDirectories(sClose1.sessionId, [betaDir]);
    await new Promise((r) => setTimeout(r, 15));
    const queuedPrompt = mgr.acceptAndStartPrompt(sClose1.sessionId, 'must-not-reopen');
    await mgr.closeSession(sClose1.sessionId);
    assert.equal(mgr.getCachedSnapshot(sClose1.sessionId), null);

    timeline.length = 0;
    (resumeGate as (() => void) | null)?.();
    await assert.rejects(() => firstPut1, (err: unknown) => err instanceof SessionOperationError && err.statusCode === 409);
    await assert.rejects(() => queuedPrompt, (err: unknown) => err instanceof SessionOperationError && err.statusCode === 409);
    assert.deepEqual(
      timeline,
      [`resume-end:${JSON.stringify([betaDir])}`],
      'queued prompt after closeSession must NOT trigger list/load/prompt'
    );
    assert.equal(mgr.getCachedSnapshot(sClose1.sessionId), null, 'closed session must stay absent from cache');
    assert.equal(mgr.hasAnyActiveWork(), false, 'hasAnyActiveWork must release cleanly after close');

    // Same with queued second PUT([]) -> must NOT re-open or clear persisted [alphaDir]
    const sClose2 = await mgr.createSession(primaryDir, { additionalDirectories: [alphaDir] });
    assert.deepEqual(sessionDirs.get(sClose2.sessionId), [alphaDir]);
    pauseNextResume = true;
    const firstPut2 = mgr.setSessionAdditionalDirectories(sClose2.sessionId, [betaDir]);
    await new Promise((r) => setTimeout(r, 15));
    const queuedPut2 = mgr.setSessionAdditionalDirectories(sClose2.sessionId, []);
    await mgr.closeSession(sClose2.sessionId);

    timeline.length = 0;
    (resumeGate as (() => void) | null)?.();
    await assert.rejects(() => firstPut2, (err: unknown) => err instanceof SessionOperationError && err.statusCode === 409);
    await assert.rejects(() => queuedPut2, (err: unknown) => err instanceof SessionOperationError && err.statusCode === 409);
    assert.deepEqual(
      timeline,
      [`resume-end:${JSON.stringify([betaDir])}`],
      'queued PUT after closeSession must NOT trigger list/load/resume'
    );
    assert.deepEqual(sessionDirs.get(sClose2.sessionId), [alphaDir], 'queued PUT after close must NOT wipe persisted dirs');
    assert.equal(mgr.getCachedSnapshot(sClose2.sessionId), null);

    // Fresh user prompt AFTER closeSession completes CAN still intentionally re-open the session
    const reopenTurn = await mgr.acceptAndStartPrompt(sClose2.sessionId, 'intentional-reopen');
    await reopenTurn.completion;
    assert.ok(mgr.getCachedSnapshot(sClose2.sessionId), 'post-close fresh prompt should still be allowed to reopen session');
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('P3-4 (R08 P2-01, P2-02, P2-03): rollback preserves pre-update mounts & respects closeSession, reconciles second resume mode, and guards attachment read window', async () => {
  const { EventEmitter } = await import('node:events');
  const { UpdateError, UpdateService } = await import('../server/update-service.js');
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-p34-r08-'));
  const primaryDir = path.join(tmpDir, 'primary');
  const alphaDir = path.join(tmpDir, 'alpha');
  const betaDir = path.join(tmpDir, 'beta');
  const gammaDir = path.join(tmpDir, 'gamma');
  const settingsPath = path.join(tmpDir, 'settings.json');
  const dirsStorePath = path.join(tmpDir, SESSION_DIRS_FILE_NAME);
  await fs.mkdir(primaryDir, { recursive: true });
  await fs.mkdir(alphaDir, { recursive: true });
  await fs.mkdir(betaDir, { recursive: true });
  await fs.mkdir(gammaDir, { recursive: true });
  await fs.writeFile(
    settingsPath,
    JSON.stringify({ trustedWorkspaces: [primaryDir, alphaDir, betaDir, gammaDir] }),
    'utf8'
  );

  const attachments = new AttachmentStore();
  try {
    const workspaces = new WorkspaceService({
      agySettingsPath: settingsPath,
      extraWorkspaces: [],
    } as unknown as ServerConfig);
    const sessionDirs = new SessionDirsStore({ filePath: dirsStorePath });

    let nextSid = 1;
    const createdCwdBySid = new Map<string, string>();
    const timeline: string[] = [];
    const resumeModesQueue: Array<string | null> = [];
    const resumePauseQueue: Array<boolean> = [];
    let resumeGate: (() => void) | null = null;
    let rejectSetMode = false;
    const availableModes = [
      { id: 'default', name: 'Default' },
      { id: 'plan', name: 'Plan' },
    ];

    const emitter = new EventEmitter();
    const fakeAcp = Object.assign(emitter, {
      getStatus: () => ({ connected: true, serverName: 'ACP', version: '1.6.4', stderrTail: [] }),
      getPromptCapabilities: () => ({ image: true, audio: false, embeddedContext: true }),
      getSessionCapabilities: () => ({ additionalDirectories: true, resume: true, fork: true }),
      async request(method: string, params: Record<string, unknown>) {
        if (method === 'session/list') {
          timeline.push('list');
          return {
            sessions: Array.from(createdCwdBySid.entries()).map(([sessionId, cwd]) => ({
              sessionId,
              cwd,
              title: 'R08 Test',
              updatedAt: new Date().toISOString(),
            })),
          };
        }
        if (method === 'session/new') {
          const sid = `40000000-0000-4000-8000-00000000000${nextSid++}`;
          createdCwdBySid.set(sid, String(params.cwd || primaryDir));
          return {
            sessionId: sid,
            configOptions: [],
            modes: { currentModeId: 'default', availableModes },
          };
        }
        if (method === 'session/load') {
          timeline.push(`load:${JSON.stringify(params.additionalDirectories ?? null)}`);
          return {
            sessionId: params.sessionId,
            configOptions: [],
            modes: { currentModeId: 'default', availableModes },
          };
        }
        if (method === 'session/resume') {
          const tag = JSON.stringify(params.additionalDirectories ?? null);
          timeline.push(`resume-start:${tag}`);
          const shouldPause = resumePauseQueue.shift() === true;
          if (shouldPause) {
            await new Promise<void>((resolve) => {
              resumeGate = resolve;
            });
          }
          timeline.push(`resume-end:${tag}`);
          const retMode = resumeModesQueue.length > 0 ? resumeModesQueue.shift() : 'default';
          return {
            sessionId: params.sessionId,
            ...(retMode ? { modes: { currentModeId: retMode, availableModes } } : {}),
          };
        }
        if (method === 'session/set_mode') {
          timeline.push(`set_mode:${String(params.modeId)}`);
          if (rejectSetMode) {
            throw new Error('ACP rejected set_mode');
          }
          return {};
        }
        if (method === 'session/prompt') {
          const text = ((params.prompt as Array<{ text?: string }>) || [])[0]?.text || '';
          timeline.push(`prompt:${text}`);
          return { stopReason: 'end_turn' };
        }
        if (method === 'session/close') {
          timeline.push(`close:${String(params.sessionId)}`);
          return {};
        }
        return {};
      },
      async notify() {},
      notifyIfConnected: () => true,
      async recycle() {},
    });

    const mgr = new SessionManager(fakeAcp as never, workspaces, {
      agySettingsPath: settingsPath,
      sessionDirs,
      attachments,
      initialMetaWaitMs: 0,
    });

    const wsEvents: ServerWsMessage[] = [];
    const fakeWs = {
      readyState: 1,
      OPEN: 1,
      send: (raw: string) => wsEvents.push(JSON.parse(raw) as ServerWsMessage),
      on: () => {},
    } as unknown as WebSocket;
    mgr.registerSocket(fakeWs);

    // -------------------------------------------------------------------------
    // 1. R08 P2-01(a): original [alpha], request [beta], revoke only beta during 1st resume
    //    -> 403, rollback restores [alpha], disk/snapshot/WS keep [alpha] untouched
    // -------------------------------------------------------------------------
    const s1 = await mgr.createSession(primaryDir, { additionalDirectories: [alphaDir] });
    await mgr.subscribe(fakeWs, s1.sessionId, true);
    timeline.length = 0;
    wsEvents.length = 0;
    resumePauseQueue.push(true, false);
    const put1 = mgr.setSessionAdditionalDirectories(s1.sessionId, [betaDir]);
    await new Promise((r) => setTimeout(r, 20));
    // Revoke ONLY beta; alpha remains trusted!
    await fs.writeFile(
      settingsPath,
      JSON.stringify({ trustedWorkspaces: [primaryDir, alphaDir, gammaDir] }),
      'utf8'
    );
    (resumeGate as (() => void) | null)?.();
    await assert.rejects(() => put1, (err: unknown) => err instanceof WorkspaceError && err.statusCode === 403);
    assert.deepEqual(
      timeline,
      [
        `resume-start:${JSON.stringify([betaDir])}`,
        `resume-end:${JSON.stringify([betaDir])}`,
        `resume-start:${JSON.stringify([alphaDir])}`,
        `resume-end:${JSON.stringify([alphaDir])}`,
      ],
      'cancelled replacement PUT must roll back ACP to pre-update [alpha], NOT []'
    );
    assert.deepEqual(mgr.getCachedSnapshot(s1.sessionId)?.additionalDirectories, [alphaDir]);
    assert.deepEqual(new SessionDirsStore({ filePath: dirsStorePath }).get(s1.sessionId), [alphaDir]);
    assert.ok(
      !wsEvents.some(
        (e) => e.type === 'session_delta' && e.patch.kind === 'metadata_update' && e.patch.additionalDirectories !== undefined
      ),
      'untouched [alpha] must not emit a spurious empty directory broadcast'
    );

    // -------------------------------------------------------------------------
    // 2. R08 P2-01(b): pause 2nd rollback resume, closeSession -> must throw 409,
    //    NEVER overwrite disk [alpha], and re-opening keeps [alpha]
    // -------------------------------------------------------------------------
    await fs.writeFile(
      settingsPath,
      JSON.stringify({ trustedWorkspaces: [primaryDir, alphaDir, betaDir, gammaDir] }),
      'utf8'
    );
    timeline.length = 0;
    wsEvents.length = 0;
    resumePauseQueue.push(true, true);
    const putClose = mgr.setSessionAdditionalDirectories(s1.sessionId, [betaDir]);
    await new Promise((r) => setTimeout(r, 20));
    await fs.writeFile(
      settingsPath,
      JSON.stringify({ trustedWorkspaces: [primaryDir, alphaDir, gammaDir] }),
      'utf8'
    );
    // Release 1st resume so 2nd rollback resume pauses
    const gate1 = resumeGate as (() => void) | null;
    resumeGate = null;
    gate1?.();
    await new Promise((r) => setTimeout(r, 20));
    assert.ok(timeline.includes(`resume-start:${JSON.stringify([alphaDir])}`));

    // Close session while 2nd resume is paused!
    await mgr.closeSession(s1.sessionId);
    assert.equal(mgr.getCachedSnapshot(s1.sessionId), null);
    (resumeGate as (() => void) | null)?.();
    await assert.rejects(() => putClose, (err: unknown) => err instanceof SessionOperationError && err.statusCode === 409);
    assert.deepEqual(
      new SessionDirsStore({ filePath: dirsStorePath }).get(s1.sessionId),
      [alphaDir],
      'closing during rollback resume must NEVER alter persisted [alpha]'
    );
    const reopenedS1 = await mgr.loadOrGetSession(s1.sessionId, primaryDir, false);
    assert.deepEqual(reopenedS1.additionalDirectories, [alphaDir]);

    // -------------------------------------------------------------------------
    // 3. R08 P2-01(c): sequential revocation across both resumes ([alpha,beta] -> revoke alpha, then beta)
    //    -> disk/WS/snapshot must NEVER persist or broadcast revoked [beta]
    // -------------------------------------------------------------------------
    await fs.writeFile(
      settingsPath,
      JSON.stringify({ trustedWorkspaces: [primaryDir, alphaDir, betaDir, gammaDir] }),
      'utf8'
    );
    const sSeq = await mgr.createSession(primaryDir, { additionalDirectories: [alphaDir, betaDir] });
    await mgr.subscribe(fakeWs, sSeq.sessionId, true);
    timeline.length = 0;
    wsEvents.length = 0;
    resumePauseQueue.push(true, true);
    const putSeq = mgr.setSessionAdditionalDirectories(sSeq.sessionId, [alphaDir, betaDir, gammaDir]);
    await new Promise((r) => setTimeout(r, 20));
    // Revoke alpha & gamma during 1st resume -> rollbackTargetDirs = [beta]
    await fs.writeFile(settingsPath, JSON.stringify({ trustedWorkspaces: [primaryDir, betaDir] }), 'utf8');
    const seqGate1 = resumeGate as (() => void) | null;
    resumeGate = null;
    seqGate1?.();
    await new Promise((r) => setTimeout(r, 20));
    assert.ok(timeline.includes(`resume-start:${JSON.stringify([betaDir])}`));

    // Now revoke beta during 2nd resume([beta])!
    await fs.writeFile(settingsPath, JSON.stringify({ trustedWorkspaces: [primaryDir] }), 'utf8');
    (resumeGate as (() => void) | null)?.();
    await assert.rejects(() => putSeq, (err: unknown) => err instanceof WorkspaceError && err.statusCode === 403);
    assert.deepEqual(
      new SessionDirsStore({ filePath: dirsStorePath }).get(sSeq.sessionId),
      [],
      'disk store must record [] (never already-revoked [beta])'
    );
    assert.equal(mgr.getCachedSnapshot(sSeq.sessionId)?.additionalDirectories, undefined);
    assert.ok(
      !wsEvents.some(
        (e) =>
          e.type === 'session_delta' &&
          e.patch.kind === 'metadata_update' &&
          e.patch.additionalDirectories?.includes(betaDir)
      ),
      'subscribers must never receive already-revoked [beta]'
    );
    // Next prompt sees pending sync (ACP had [beta], live is []) and tightens via resume([]) BEFORE prompt!
    timeline.length = 0;
    const turnAfterSeq = await mgr.acceptAndStartPrompt(sSeq.sessionId, 'after-seq-revoke');
    await turnAfterSeq.completion;
    assert.deepEqual(timeline, ['resume-start:[]', 'resume-end:[]', 'prompt:after-seq-revoke']);

    // -------------------------------------------------------------------------
    // 4. R08 P2-02: 2nd rollback resume explicitly returns 'default' on a 'plan' session
    //    (a) set_mode('plan') succeeds -> restored to plan; (b) set_mode('plan') rejects -> strict prompt blocked
    // -------------------------------------------------------------------------
    await fs.writeFile(
      settingsPath,
      JSON.stringify({ trustedWorkspaces: [primaryDir, alphaDir, betaDir] }),
      'utf8'
    );
    const sPlan = await mgr.createSession(primaryDir, { additionalDirectories: [alphaDir] });
    await mgr.subscribe(fakeWs, sPlan.sessionId, true);
    await mgr.setMode(sPlan.sessionId, 'plan');

    // (a) 1st resume returns 'plan', 2nd rollback resume returns 'default', set_mode('plan') SUCCEEDS
    timeline.length = 0;
    rejectSetMode = false;
    resumePauseQueue.push(true, false);
    resumeModesQueue.push('plan', 'default');
    const putPlanRecover = mgr.setSessionAdditionalDirectories(sPlan.sessionId, [betaDir]);
    await new Promise((r) => setTimeout(r, 20));
    await fs.writeFile(settingsPath, JSON.stringify({ trustedWorkspaces: [primaryDir, alphaDir] }), 'utf8');
    (resumeGate as (() => void) | null)?.();
    await assert.rejects(() => putPlanRecover, (err: unknown) => err instanceof WorkspaceError && err.statusCode === 403);
    assert.ok(timeline.includes('set_mode:plan'), '2nd rollback resume returning default must restore plan via set_mode');
    assert.equal(mgr.getCachedSnapshot(sPlan.sessionId)?.modes?.currentModeId, 'plan');
    const strictOk = await mgr.acceptAndStartPrompt(
      sPlan.sessionId,
      'strict-after-recover',
      [],
      [],
      undefined,
      undefined,
      undefined,
      'plan'
    );
    await strictOk.completion;

    // (b) 1st resume returns 'plan', 2nd rollback resume returns 'default', set_mode('plan') REJECTS
    await fs.writeFile(
      settingsPath,
      JSON.stringify({ trustedWorkspaces: [primaryDir, alphaDir, betaDir] }),
      'utf8'
    );
    timeline.length = 0;
    wsEvents.length = 0;
    rejectSetMode = true;
    resumePauseQueue.push(true, false);
    resumeModesQueue.push('plan', 'default');
    const putPlanFail = mgr.setSessionAdditionalDirectories(sPlan.sessionId, [betaDir]);
    await new Promise((r) => setTimeout(r, 20));
    await fs.writeFile(settingsPath, JSON.stringify({ trustedWorkspaces: [primaryDir, alphaDir] }), 'utf8');
    (resumeGate as (() => void) | null)?.();
    await assert.rejects(() => putPlanFail, (err: unknown) => err instanceof WorkspaceError && err.statusCode === 403);
    assert.equal(
      mgr.getCachedSnapshot(sPlan.sessionId)?.modes?.currentModeId,
      'default',
      'when 2nd resume returns default and set_mode fails, snapshot must honestly reflect default'
    );
    assert.ok(
      wsEvents.some(
        (e) => e.type === 'session_delta' && e.patch.kind === 'metadata_update' && e.patch.modes?.currentModeId === 'default'
      ),
      'mode drift to default during rollback must be broadcast to subscribers'
    );
    const msgsBeforeBlockedStrict = mgr.getCachedSnapshot(sPlan.sessionId)?.messages.length ?? 0;
    timeline.length = 0;
    await assert.rejects(
      () =>
        mgr.acceptAndStartPrompt(
          sPlan.sessionId,
          'strict-must-not-send',
          [],
          [],
          undefined,
          undefined,
          undefined,
          'plan'
        ),
      /ACP rejected set_mode/
    );
    assert.ok(!timeline.some((t) => t.startsWith('prompt:')), 'strict plan prompt must NOT dispatch after rollback left ACP in default');
    assert.equal(
      mgr.getCachedSnapshot(sPlan.sessionId)?.messages.length,
      msgsBeforeBlockedStrict,
      'rejected strict prompt must not append local user message'
    );
    rejectSetMode = false;

    // -------------------------------------------------------------------------
    // 5. R08 P2-03: closeSession during paused AttachmentStore.readBuffer
    //    -> busy guard blocks UpdateService (409), close invalidates prompt (409) with 0 RPCs,
    //       releases busy count & pins, and post-close fresh prompt can still reopen
    // -------------------------------------------------------------------------
    await fs.writeFile(
      settingsPath,
      JSON.stringify({ trustedWorkspaces: [primaryDir, alphaDir] }),
      'utf8'
    );
    const sAtt = await mgr.createSession(primaryDir, { additionalDirectories: [alphaDir] });
    const storedAtt = await attachments.saveBuffer(Buffer.from('hello attachment', 'utf8'), 'note.txt', 'text/plain', {
      workspacePath: primaryDir,
    });

    const origReadBuffer = attachments.readBuffer.bind(attachments);
    let releaseReadBuffer: (() => void) | null = null;
    let pauseReadBufferOnce = true;
    attachments.readBuffer = async (id: string) => {
      const buf = await origReadBuffer(id);
      if (pauseReadBufferOnce) {
        pauseReadBufferOnce = false;
        await new Promise<void>((resolve) => {
          releaseReadBuffer = resolve;
        });
      }
      return buf;
    };

    const updateSvc = new UpdateService(
      {
        projectRoot: tmpDir,
        agyBin: 'agy',
        selfUpdateEnabled: false,
        selfUpdateRestartMode: 'exit',
        childEnv: process.env,
      } as unknown as ServerConfig,
      fakeAcp as never,
      { getVersion: async () => '1.6.4' } as never,
      mgr
    );

    const promptDuringRead = mgr.acceptAndStartPrompt(sAtt.sessionId, 'with attachment', [], [storedAtt.attachmentId]);
    await new Promise((r) => setTimeout(r, 25));
    assert.equal(mgr.hasAnyActiveWork(), true, 'hasAnyActiveWork must be true during async attachment read');
    await assert.rejects(
      () => updateSvc.startCliUpdate(),
      (err: unknown) => err instanceof UpdateError && err.statusCode === 409
    );

    await mgr.closeSession(sAtt.sessionId);
    assert.equal(mgr.getCachedSnapshot(sAtt.sessionId), null);
    timeline.length = 0;

    (releaseReadBuffer as (() => void) | null)?.();
    await assert.rejects(
      () => promptDuringRead,
      (err: unknown) => err instanceof SessionOperationError && err.statusCode === 409
    );
    assert.deepEqual(timeline, [], 'prompt invalidated during attachment read must emit ZERO ACP RPCs');
    assert.equal(mgr.getCachedSnapshot(sAtt.sessionId), null, 'closed session must stay absent from cache');
    assert.equal(mgr.hasAnyActiveWork(), false, 'busy count must release after close during attachment read');

    // Missing attachment error also releases busy count cleanly
    await assert.rejects(
      () => mgr.acceptAndStartPrompt(sAtt.sessionId, 'missing att', [], ['att-does-not-exist']),
      (err: unknown) => err instanceof AttachmentError && err.statusCode === 400
    );
    assert.equal(mgr.hasAnyActiveWork(), false, 'busy count must release after missing-attachment error');

    // Fresh prompt initiated AFTER closeSession completes still reopens session cleanly
    attachments.readBuffer = origReadBuffer;
    const reopenAfterAttClose = await mgr.acceptAndStartPrompt(sAtt.sessionId, 'fresh-reopen');
    await reopenAfterAttClose.completion;
    assert.ok(mgr.getCachedSnapshot(sAtt.sessionId));
    assert.equal(mgr.hasAnyActiveWork(), false);
  } finally {
    attachments.dispose();
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('P3-5: PATCH /api/sessions/:id/meta enforces CSRF, live trust, custom-title precedence, restore, and WS broadcast', async () => {
  const { EventEmitter } = await import('node:events');
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-webui-p35-meta-route-'));
  const trustedDir = path.join(tmpDir, 'trusted-ws');
  const untrustedDir = path.join(tmpDir, 'untrusted-ws');
  await fs.mkdir(trustedDir, { recursive: true });
  await fs.mkdir(untrustedDir, { recursive: true });
  const settingsPath = path.join(tmpDir, 'settings.json');
  await fs.writeFile(settingsPath, JSON.stringify({ trustedWorkspaces: [trustedDir] }), 'utf8');

  const sessionMeta = new SessionMetaStore({ filePath: path.join(tmpDir, SESSION_META_FILE_NAME) });
  const emitter = new EventEmitter();
  const acpSessions = [
    { sessionId: 'sess-meta-trusted-01', cwd: trustedDir, title: 'Original ACP Title', updatedAt: '2026-12-28T10:00:00Z' },
    { sessionId: 'sess-meta-untrusted-02', cwd: untrustedDir, title: 'Secret Untrusted', updatedAt: '2026-12-28T09:00:00Z' },
  ];
  const fakeAcp = Object.assign(emitter, {
    getStatus: () => ({
      connected: true,
      serverName: 'Fake ACP',
      version: '1.6.4',
      capabilities: { additionalDirectories: true, resume: true, fork: true },
    }),
    async recycle() {},
    notifyIfConnected() {
      return true;
    },
    async request(method: string, params?: Record<string, unknown>) {
      if (method === 'session/list') {
        return { sessions: acpSessions };
      }
      if (method === 'session/load') {
        const sid = String(params?.sessionId || '');
        return { sessionId: sid, configOptions: [], modes: { currentModeId: 'default', availableModes: [{ id: 'default', name: 'Default' }] } };
      }
      return {};
    },
  });

  const config: ServerConfig = {
    host: '127.0.0.1',
    port: 0,
    authToken: 'p35-meta-test-token-1234567890',
    authTokenFile: path.join(tmpDir, '.token'),
    authTokenGenerated: false,
    authTokenWeak: false,
    agyBin: 'agy',
    agySettingsPath: settingsPath,
    applyCliPermissions: false,
    extraWorkspaces: [],
    extraLogDirs: [],
    processPerSession: false,
    quotaCacheTtlMs: 300_000,
    updateCheckCacheTtlMs: 1_800_000,
    enableSelfUpdate: false,
    selfUpdateRestartMode: 'exit',
    projectRoot: tmpDir,
    childEnv: process.env,
    proxySummary: 'direct',
    allowedOrigins: [],
    trustProxy: 'off',
    authGlobalMaxFailures: 60,
    authGlobalWindowMs: 60_000,
  };
  const auth = new AuthService(config.authToken, 'off');
  const workspaces = new WorkspaceService(config);
  const mgr = new SessionManager(fakeAcp as never, workspaces, {
    initialMetaWaitMs: 0,
    sessionMeta,
    bootId: 'boot-p35-meta',
  });

  const wsMessages: ServerWsMessage[] = [];
  const fakeWs = {
    OPEN: WebSocket.OPEN,
    readyState: WebSocket.OPEN,
    on() {},
    send(payload: string) {
      wsMessages.push(JSON.parse(payload) as ServerWsMessage);
    },
  } as unknown as WebSocket;
  mgr.registerSocket(fakeWs);

  const app = express();
  app.use(express.json());
  app.use(
    '/api',
    createApiRouter({
      config,
      auth,
      acp: fakeAcp as never,
      cli: { getConversationSizes: async () => new Map() } as never,
      workspaces,
      sessions: mgr,
      bootId: 'boot-p35-meta',
    })
  );
  const srv = http.createServer(app);
  await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve));
  const port = (srv.address() as { port: number }).port;
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    // Login to get HttpOnly session cookie
    const loginRes = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: config.authToken }),
    });
    assert.equal(loginRes.status, 200);
    const cookieHeader = (loginRes.headers.get('set-cookie') || '').split(';')[0];
    assert.ok(cookieHeader);

    // 1. Cookie write with cross-origin is rejected by CSRF guard (403)
    const csrfRes = await fetch(`${baseUrl}/api/sessions/sess-meta-trusted-01/meta`, {
      method: 'PATCH',
      headers: {
        'Content-Type': 'application/json',
        Cookie: cookieHeader,
        Origin: 'https://evil.example',
      },
      body: JSON.stringify({ title: 'Hacked' }),
    });
    assert.equal(csrfRes.status, 403);

    // 2. Untrusted workspace session returns 403; unknown session returns 404
    const untrustedRes = await fetch(`${baseUrl}/api/sessions/sess-meta-untrusted-02/meta`, {
      method: 'PATCH',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${config.authToken}`,
      },
      body: JSON.stringify({ title: 'Nope' }),
    });
    assert.equal(untrustedRes.status, 403);

    const missingRes = await fetch(`${baseUrl}/api/sessions/sess-does-not-exist/meta`, {
      method: 'PATCH',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${config.authToken}`,
      },
      body: JSON.stringify({ pinned: true }),
    });
    assert.equal(missingRes.status, 404);

    // 3. Load session, then rename + pin + archive via same-origin cookie
    await mgr.loadOrGetSession('sess-meta-trusted-01', trustedDir);
    const patchRes = await fetch(`${baseUrl}/api/sessions/sess-meta-trusted-01/meta`, {
      method: 'PATCH',
      headers: {
        'Content-Type': 'application/json',
        Cookie: cookieHeader,
        Origin: baseUrl,
      },
      body: JSON.stringify({ title: '我的主线会话', pinned: true, archived: true }),
    });
    assert.equal(patchRes.status, 200);
    const patchJson = (await patchRes.json()) as {
      ok: boolean;
      title: string;
      customTitle: string | null;
      originalTitle?: string;
      pinned: boolean;
      archived: boolean;
    };
    assert.equal(patchJson.ok, true);
    assert.equal(patchJson.title, '我的主线会话');
    assert.equal(patchJson.customTitle, '我的主线会话');
    assert.equal(patchJson.originalTitle, 'Original ACP Title');
    assert.equal(patchJson.pinned, true);
    assert.equal(patchJson.archived, true);

    const metaWsEvt = wsMessages.find((m) => m.type === 'session_meta_updated');
    assert.ok(metaWsEvt && metaWsEvt.type === 'session_meta_updated');
    assert.equal(metaWsEvt.title, '我的主线会话');
    assert.equal(metaWsEvt.pinned, true);
    assert.equal(metaWsEvt.archived, true);

    // 4. Subsequent ACP session_info_update updates originalTitle WITHOUT overwriting customTitle
    wsMessages.length = 0;
    emitter.emit('notification', {
      method: 'session/update',
      params: {
        sessionId: 'sess-meta-trusted-01',
        update: { sessionUpdate: 'session_info_update', title: 'Auto Renamed By ACP' },
      },
    });
    const snapAfterAcpUpdate = mgr.getCachedSnapshot('sess-meta-trusted-01');
    assert.equal(snapAfterAcpUpdate?.title, '我的主线会话', 'ACP auto title must not overwrite user custom title');
    assert.equal(snapAfterAcpUpdate?.originalTitle, 'Auto Renamed By ACP');
    assert.equal(
      wsMessages.some((m) => m.type === 'session_delta' && m.patch.kind === 'metadata_update' && 'title' in m.patch),
      false
    );

    // 5. GET /api/sessions merges customTitle, originalTitle, pinned, archived
    const listRes = await fetch(`${baseUrl}/api/sessions`, {
      headers: { Authorization: `Bearer ${config.authToken}` },
    });
    assert.equal(listRes.status, 200);
    const listJson = (await listRes.json()) as {
      sessions: Array<{
        sessionId: string;
        title: string;
        customTitle?: string;
        originalTitle?: string;
        pinned?: boolean;
        archived?: boolean;
      }>;
    };
    const item = listJson.sessions.find((s) => s.sessionId === 'sess-meta-trusted-01');
    assert.ok(item);
    assert.equal(item.title, '我的主线会话');
    assert.equal(item.customTitle, '我的主线会话');
    assert.equal(item.originalTitle, 'Original ACP Title');
    assert.equal(item.pinned, true);
    assert.equal(item.archived, true);

    // 6. Clearing title restores latest ACP title cleanly
    const clearRes = await fetch(`${baseUrl}/api/sessions/sess-meta-trusted-01/meta`, {
      method: 'PATCH',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${config.authToken}`,
      },
      body: JSON.stringify({ title: null, archived: false }),
    });
    assert.equal(clearRes.status, 200);
    const clearJson = (await clearRes.json()) as { title: string; customTitle: string | null; archived: boolean };
    assert.equal(clearJson.title, 'Original ACP Title');
    assert.equal(clearJson.customTitle, null);
    assert.equal(clearJson.archived, false);
  } finally {
    await new Promise<void>((resolve) => srv.close(() => resolve()));
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('P3-5: DELETE /api/sessions/:id/permanent enforces exact confirmSessionId, CSRF, running/permission 409, cleanup, failure rollback, and tombstone', async () => {
  const { EventEmitter } = await import('node:events');
  const { ConversationCliError } = await import('../server/cli-bridge.js');
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-webui-p35-del-route-'));
  const trustedDir = path.join(tmpDir, 'trusted-ws');
  const untrustedDir = path.join(tmpDir, 'untrusted-ws');
  await fs.mkdir(trustedDir, { recursive: true });
  await fs.mkdir(untrustedDir, { recursive: true });
  const settingsPath = path.join(tmpDir, 'settings.json');
  await fs.writeFile(settingsPath, JSON.stringify({ trustedWorkspaces: [trustedDir] }), 'utf8');

  const sessionMeta = new SessionMetaStore({ filePath: path.join(tmpDir, SESSION_META_FILE_NAME) });
  const sessionDirs = new SessionDirsStore({ filePath: path.join(tmpDir, SESSION_DIRS_FILE_NAME) });
  const turnMetrics = new TurnMetricsStore({ filePath: path.join(tmpDir, TURN_METRICS_FILE_NAME) });
  const attachments = new AttachmentStore();

  const sidIdle = '55555555-aaaa-4bbb-8ccc-111111111111';
  const sidRunning = '66666666-aaaa-4bbb-8ccc-222222222222';
  const sidUntrusted = '77777777-aaaa-4bbb-8ccc-333333333333';

  const eventsTimeline: string[] = [];
  let releasePrompt: (() => void) | null = null;
  let releaseDeleteCli: (() => void) | null = null;
  let failDeleteOnce = true;

  const emitter = new EventEmitter();
  // Fake ACP intentionally keeps deleted session in `session/list` to test RAM-cache tombstone filtering!
  const fakeAcpSessions = [
    { sessionId: sidIdle, cwd: trustedDir, title: 'Idle To Delete', updatedAt: '2026-12-28T10:00:00Z' },
    { sessionId: sidRunning, cwd: trustedDir, title: 'Running Session', updatedAt: '2026-12-28T11:00:00Z' },
    { sessionId: sidUntrusted, cwd: untrustedDir, title: 'Untrusted Session', updatedAt: '2026-12-28T09:00:00Z' },
  ];
  const fakeAcp = Object.assign(emitter, {
    getStatus: () => ({
      connected: true,
      serverName: 'Fake ACP',
      version: '1.6.4',
      capabilities: { additionalDirectories: true, resume: true, fork: true },
    }),
    async recycle() {},
    notifyIfConnected() {
      return true;
    },
    async request(method: string, params?: Record<string, unknown>) {
      if (method === 'session/list') {
        return { sessions: fakeAcpSessions };
      }
      if (method === 'session/load') {
        return {
          sessionId: String(params?.sessionId || ''),
          configOptions: [],
          modes: { currentModeId: 'default', availableModes: [{ id: 'default', name: 'Default' }] },
        };
      }
      if (method === 'session/close') {
        eventsTimeline.push(`close:${String(params?.sessionId || '')}`);
        return {};
      }
      if (method === 'session/prompt') {
        await new Promise<void>((resolve) => {
          releasePrompt = resolve;
        });
        return { stopReason: 'end_turn' };
      }
      return {};
    },
  });

  const config: ServerConfig = {
    host: '127.0.0.1',
    port: 0,
    authToken: 'p35-del-test-token-1234567890',
    authTokenFile: path.join(tmpDir, '.token'),
    authTokenGenerated: false,
    authTokenWeak: false,
    agyBin: 'agy',
    agySettingsPath: settingsPath,
    applyCliPermissions: false,
    extraWorkspaces: [],
    extraLogDirs: [],
    processPerSession: false,
    quotaCacheTtlMs: 300_000,
    updateCheckCacheTtlMs: 1_800_000,
    enableSelfUpdate: false,
    selfUpdateRestartMode: 'exit',
    projectRoot: tmpDir,
    childEnv: process.env,
    proxySummary: 'direct',
    allowedOrigins: [],
    trustProxy: 'off',
    authGlobalMaxFailures: 60,
    authGlobalWindowMs: 60_000,
  };
  const auth = new AuthService(config.authToken, 'off');
  const workspaces = new WorkspaceService(config);
  const mgr = new SessionManager(fakeAcp as never, workspaces, {
    initialMetaWaitMs: 0,
    attachments,
    sessionMeta,
    sessionDirs,
    turnMetrics,
    bootId: 'boot-p35-del',
    deleteConversationFn: async (sid: string) => {
      eventsTimeline.push(`cli-delete:${sid}`);
      if (failDeleteOnce) {
        failDeleteOnce = false;
        throw new ConversationCliError('模拟磁盘锁定失败', 502);
      }
      await new Promise<void>((resolve) => {
        releaseDeleteCli = resolve;
      });
    },
  });

  const wsMessages: ServerWsMessage[] = [];
  const fakeWs = {
    OPEN: WebSocket.OPEN,
    readyState: WebSocket.OPEN,
    on() {},
    send(payload: string) {
      wsMessages.push(JSON.parse(payload) as ServerWsMessage);
    },
  } as unknown as WebSocket;
  mgr.registerSocket(fakeWs);

  const app = express();
  app.use(express.json());
  app.use(
    '/api',
    createApiRouter({
      config,
      auth,
      acp: fakeAcp as never,
      cli: { getConversationSizes: async () => new Map() } as never,
      workspaces,
      sessions: mgr,
      attachments,
      bootId: 'boot-p35-del',
    })
  );
  const srv = http.createServer(app);
  await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve));
  const port = (srv.address() as { port: number }).port;
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    const loginRes = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: config.authToken }),
    });
    const cookieHeader = (loginRes.headers.get('set-cookie') || '').split(';')[0];

    // Seed metadata, dirs, turn metrics, and load idle session
    sessionMeta.patch(sidIdle, { title: 'Custom Idle Title', pinned: true });
    sessionDirs.set(sidIdle, [trustedDir]);
    turnMetrics.recordTurn({
      sessionId: sidIdle,
      userTurnIndex: 0,
      textHash: 'abc',
      sentAt: '2026-12-28T10:00:00Z',
      completedAt: '2026-12-28T10:00:05Z',
      durationMs: 5000,
      waitMs: 0,
      status: 'completed',
      textBlocks: [],
    });
    await mgr.loadOrGetSession(sidIdle, trustedDir);

    // 1. CSRF check on Cookie DELETE
    const csrfDel = await fetch(`${baseUrl}/api/sessions/${sidIdle}/permanent`, {
      method: 'DELETE',
      headers: {
        'Content-Type': 'application/json',
        Cookie: cookieHeader,
        Origin: 'https://evil.example',
      },
      body: JSON.stringify({ confirmSessionId: sidIdle }),
    });
    assert.equal(csrfDel.status, 403);

    // 2. Mismatched or missing confirmSessionId is blocked (400)
    const badConfirm = await fetch(`${baseUrl}/api/sessions/${sidIdle}/permanent`, {
      method: 'DELETE',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${config.authToken}` },
      body: JSON.stringify({ confirmSessionId: sidIdle.slice(0, 8) }),
    });
    assert.equal(badConfirm.status, 400);

    // 3. Flag-injection ID is blocked (400)
    const flagId = await fetch(`${baseUrl}/api/sessions/-y/permanent`, {
      method: 'DELETE',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${config.authToken}` },
      body: JSON.stringify({ confirmSessionId: '-y' }),
    });
    assert.equal(flagId.status, 400);

    // 4. Untrusted workspace session is blocked (403)
    const untrustedDel = await fetch(`${baseUrl}/api/sessions/${sidUntrusted}/permanent`, {
      method: 'DELETE',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${config.authToken}` },
      body: JSON.stringify({ confirmSessionId: sidUntrusted }),
    });
    assert.equal(untrustedDel.status, 403);

    // 5. Running session cannot be deleted (409)
    const runningTurn = await mgr.acceptAndStartPrompt(sidRunning, 'keep running');
    const runningDel = await fetch(`${baseUrl}/api/sessions/${sidRunning}/permanent`, {
      method: 'DELETE',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${config.authToken}` },
      body: JSON.stringify({ confirmSessionId: sidRunning }),
    });
    assert.equal(runningDel.status, 409);
    (releasePrompt as (() => void) | null)?.();
    await runningTurn.completion;

    // 6. CLI failure returns 502 and preserves SessionMetaStore/SessionDirsStore without tombstone
    const failRes = await fetch(`${baseUrl}/api/sessions/${sidIdle}/permanent`, {
      method: 'DELETE',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${config.authToken}` },
      body: JSON.stringify({ confirmSessionId: sidIdle }),
    });
    assert.equal(failRes.status, 502);
    assert.equal(sessionMeta.get(sidIdle)?.title, 'Custom Idle Title', 'failed delete must not wipe session meta');
    assert.equal(sessionDirs.get(sidIdle).length, 1, 'failed delete must not wipe session dirs');

    // 7. Successful delete: forceReload re-attaches ACP after Step 6 unloaded it, then delete closes ACP first, marks hasAnyActiveWork during delete, cleans all stores, sets tombstone, broadcasts WS
    await mgr.loadOrGetSession(sidIdle, trustedDir, true);
    eventsTimeline.length = 0;
    const delPromise = fetch(`${baseUrl}/api/sessions/${sidIdle}/permanent`, {
      method: 'DELETE',
      headers: { 'Content-Type': 'application/json', Cookie: cookieHeader, Origin: baseUrl },
      body: JSON.stringify({ confirmSessionId: sidIdle }),
    });
    await new Promise((r) => setTimeout(r, 25));
    assert.equal(mgr.hasAnyActiveWork(), true, 'in-flight deletion must report active work');
    assert.deepEqual(eventsTimeline, [`close:${sidIdle}`, `cli-delete:${sidIdle}`]);

    // Concurrent load/meta while deleting fails fast with 409
    const midDelLoad = await fetch(`${baseUrl}/api/sessions/${sidIdle}`, {
      headers: { Authorization: `Bearer ${config.authToken}` },
    });
    assert.equal(midDelLoad.status, 409);

    (releaseDeleteCli as (() => void) | null)?.();
    const okDel = await delPromise;
    assert.equal(okDel.status, 200);
    const okJson = (await okDel.json()) as { ok: boolean; deleted?: boolean; sessionId: string };
    assert.equal(okJson.ok, true);
    assert.equal(okJson.deleted, true);
    assert.equal(okJson.sessionId, sidIdle);

    // Stores cleaned up & WS broadcast emitted
    assert.equal(sessionMeta.get(sidIdle), null);
    assert.deepEqual(sessionDirs.get(sidIdle), []);
    assert.equal(turnMetrics.getSessionMetrics(sidIdle).length, 0);
    assert.equal(wsMessages.some((m) => m.type === 'session_deleted' && m.sessionId === sidIdle), true);
    assert.equal(mgr.hasAnyActiveWork(), false);

    // Tombstone hides deleted session from GET /api/sessions even though fake ACP still returns it, and blocks reload/meta
    const listAfter = await fetch(`${baseUrl}/api/sessions`, {
      headers: { Authorization: `Bearer ${config.authToken}` },
    });
    const listAfterJson = (await listAfter.json()) as { sessions: Array<{ sessionId: string }> };
    assert.equal(listAfterJson.sessions.some((s) => s.sessionId === sidIdle), false);

    const loadAfter = await fetch(`${baseUrl}/api/sessions/${sidIdle}`, {
      headers: { Authorization: `Bearer ${config.authToken}` },
    });
    assert.equal(loadAfter.status, 404);

    const metaAfter = await fetch(`${baseUrl}/api/sessions/${sidIdle}/meta`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${config.authToken}` },
      body: JSON.stringify({ pinned: true }),
    });
    assert.equal(metaAfter.status, 404);
  } finally {
    (releasePrompt as (() => void) | null)?.();
    (releaseDeleteCli as (() => void) | null)?.();
    attachments.dispose();
    srv.closeAllConnections?.();
    await new Promise<void>((resolve) => srv.close(() => resolve()));
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('REVIEW_20261229_01 (P1-01/P1-02/P2-01/P2-02/P2-09/P3-01/P3-04): delete safety, failure preservation, list freshness, maintenance lock, route split, and fork title', async () => {
  const { EventEmitter } = await import('node:events');
  const { ConversationCliError } = await import('../server/cli-bridge.js');
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-rev20261229-'));
  const trustedDir = path.join(tmpDir, 'ws-trusted');
  await fs.mkdir(trustedDir, { recursive: true });
  const settingsPath = path.join(tmpDir, 'settings.json');
  await fs.writeFile(settingsPath, JSON.stringify({ trustedWorkspaces: [trustedDir] }), 'utf8');

  const sidA = '20261229-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const sidB = '20261229-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
  const sidFork = '20261229-cccc-4ccc-8ccc-cccccccccccc';
  const sidTimeout = '20261229-dddd-4ddd-8ddd-dddddddddddd';

  let pauseCloseFor: string | null = null;
  let releasePausedClose: (() => void) | null = null;
  let closeShouldTimeoutFor: string | null = null;
  let pauseListOnce = false;
  let releasePausedList: (() => void) | null = null;
  let pauseSizeOnce = false;
  let releasePausedSize: (() => void) | null = null;
  let failDeleteWith: Error | null = null;
  let promptCalls = 0;
  let maintenanceActive = false;
  const deletedCalls: string[] = [];

  const acpSessions = new Map<string, { sessionId: string; cwd: string; title: string; updatedAt: string }>([
    [sidA, { sessionId: sidA, cwd: trustedDir, title: 'Original A', updatedAt: '2026-12-29T00:00:00Z' }],
    [sidB, { sessionId: sidB, cwd: trustedDir, title: 'Original B', updatedAt: '2026-12-29T00:00:01Z' }],
    [sidTimeout, { sessionId: sidTimeout, cwd: trustedDir, title: 'Timeout Session', updatedAt: '2026-12-29T00:00:02Z' }],
  ]);

  const fakeAcp = Object.assign(new EventEmitter(), {
    getStatus: () => ({
      connected: true,
      version: '1.6.4',
      capabilities: { additionalDirectories: true, resume: true, fork: true },
    }),
    getSessionCapabilities: () => ({ additionalDirectories: true, resume: true, fork: true }),
    notify: async () => {},
    notifyIfConnected: () => true,
    request: async (method: string, params: Record<string, unknown>) => {
      if (method === 'session/list') {
        if (pauseListOnce) {
          pauseListOnce = false;
          await new Promise<void>((resolve) => {
            releasePausedList = resolve;
          });
        }
        return { sessions: Array.from(acpSessions.values()) };
      }
      if (method === 'session/load') {
        return {
          sessionId: params.sessionId,
          configOptions: [],
          modes: { currentModeId: 'default', availableModes: [{ id: 'default', name: 'Default' }] },
        };
      }
      if (method === 'session/fork') {
        acpSessions.set(sidFork, { sessionId: sidFork, cwd: trustedDir, title: '', updatedAt: '2026-12-29T00:01:00Z' });
        return { sessionId: sidFork };
      }
      if (method === 'session/close') {
        const target = String(params.sessionId || '');
        if (closeShouldTimeoutFor === target) {
          throw new Error('ACP request session/close timed out');
        }
        if (pauseCloseFor === target) {
          pauseCloseFor = null;
          await new Promise<void>((resolve) => {
            releasePausedClose = resolve;
          });
        }
        return {};
      }
      if (method === 'session/prompt') {
        promptCalls += 1;
        return { stopReason: 'end_turn' };
      }
      return {};
    },
  });

  const sessionMeta = new SessionMetaStore({ filePath: path.join(tmpDir, '.meta.json') });
  const sessionDirs = new SessionDirsStore({ filePath: path.join(tmpDir, '.dirs.json') });
  const turnMetrics = new TurnMetricsStore({ filePath: path.join(tmpDir, '.metrics.json') });
  const attachments = new AttachmentStore();
  const config: ServerConfig = {
    host: '127.0.0.1',
    port: 0,
    authToken: 'rev20261229-test-token-1234567890',
    authTokenFile: path.join(tmpDir, '.token'),
    authTokenGenerated: false,
    authTokenWeak: false,
    agyBin: 'agy',
    agySettingsPath: settingsPath,
    applyCliPermissions: false,
    extraWorkspaces: [],
    extraLogDirs: [],
    processPerSession: false,
    quotaCacheTtlMs: 300_000,
    updateCheckCacheTtlMs: 1_800_000,
    enableSelfUpdate: false,
    selfUpdateRestartMode: 'exit',
    projectRoot: tmpDir,
    childEnv: process.env,
    proxySummary: 'direct',
    allowedOrigins: [],
    trustProxy: 'off',
    authGlobalMaxFailures: 60,
    authGlobalWindowMs: 60_000,
  };
  const auth = new AuthService(config.authToken, 'off');
  const workspaces = new WorkspaceService(config);
  const mgr = new SessionManager(fakeAcp as never, workspaces, {
    initialMetaWaitMs: 0,
    attachments,
    sessionMeta,
    sessionDirs,
    turnMetrics,
    bootId: 'boot-rev-29',
    deleteConversationFn: async (sid: string) => {
      deletedCalls.push(sid);
      if (failDeleteWith) {
        const err = failDeleteWith;
        failDeleteWith = null;
        throw err;
      }
    },
  });

  const makeFakeWs = () => {
    const msgs: ServerWsMessage[] = [];
    const ws = {
      OPEN: WebSocket.OPEN,
      readyState: WebSocket.OPEN,
      on() {},
      send(payload: string) {
        msgs.push(JSON.parse(payload) as ServerWsMessage);
      },
    } as unknown as WebSocket;
    mgr.registerSocket(ws);
    return { ws, msgs };
  };
  const sub1 = makeFakeWs();
  const sub2 = makeFakeWs();

  const fakeUpdates = {
    isUpdating: () => maintenanceActive,
    isCliMaintenanceActive: () => maintenanceActive,
  };

  const app = express();
  app.use(express.json());
  app.use(
    '/api',
    createApiRouter({
      config,
      auth,
      acp: fakeAcp as never,
      cli: {
        getConversationSizes: async () => {
          if (pauseSizeOnce) {
            pauseSizeOnce = false;
            await new Promise<void>((resolve) => {
              releasePausedSize = resolve;
            });
          }
          return new Map<string, string>([[sidA, '12 KB'], [sidB, '8 KB']]);
        },
      } as never,
      workspaces,
      sessions: mgr,
      attachments,
      updates: fakeUpdates as never,
      bootId: 'boot-rev-29',
    })
  );
  const srv = http.createServer(app);
  await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${(srv.address() as { port: number }).port}`;
  const authHeaders = { 'Content-Type': 'application/json', Authorization: `Bearer ${config.authToken}` };

  try {
    // --- P1-01 (a): Revoking workspace while awaiting session/close aborts BEFORE CLI delete ---
    await mgr.loadOrGetSession(sidA, trustedDir);
    pauseCloseFor = sidA;
    const revokeDelPromise = fetch(`${baseUrl}/api/sessions/${sidA}/permanent`, {
      method: 'DELETE',
      headers: authHeaders,
      body: JSON.stringify({ confirmSessionId: sidA }),
    });
    await new Promise((r) => setTimeout(r, 25));
    await fs.writeFile(settingsPath, JSON.stringify({ trustedWorkspaces: [] }), 'utf8');
    (releasePausedClose as (() => void) | null)?.();
    const revokeDelRes = await revokeDelPromise;
    assert.equal(revokeDelRes.status, 403, 'P1-01: workspace revoked during close must abort with 403');
    assert.deepEqual(deletedCalls, [], 'P1-01: CLI delete must NOT be called when workspace revoked during close');
    assert.equal(sub1.msgs.some((m) => m.type === 'session_deleted' && m.sessionId === sidA), false);
    // Restore trust for remaining tests
    await fs.writeFile(settingsPath, JSON.stringify({ trustedWorkspaces: [trustedDir] }), 'utf8');

    // --- P1-01 (b): ACP session/close timeout aborts permanent deletion (503) ---
    await mgr.loadOrGetSession(sidTimeout, trustedDir);
    closeShouldTimeoutFor = sidTimeout;
    const timeoutDelRes = await fetch(`${baseUrl}/api/sessions/${sidTimeout}/permanent`, {
      method: 'DELETE',
      headers: authHeaders,
      body: JSON.stringify({ confirmSessionId: sidTimeout }),
    });
    assert.equal(timeoutDelRes.status, 503, 'P1-01: unknown ACP close outcome must abort with 503');
    assert.deepEqual(deletedCalls, [], 'P1-01: CLI delete must NOT be called when session/close times out');
    assert.equal(sub1.msgs.some((m) => m.type === 'session_deleted' && m.sessionId === sidTimeout), false);
    closeShouldTimeoutFor = null;

    // --- P1-02: Definite CLI failure (502) preserves attachments, BOTH subscribers, and prompt idempotency ---
    await mgr.loadOrGetSession(sidA, trustedDir);
    await mgr.subscribe(sub1.ws, sidA, true);
    await mgr.subscribe(sub2.ws, sidA, true);
    const att = attachments.saveTextSync('hello-att', 'note.txt', 'text/plain', {
      workspacePath: trustedDir,
      sessionId: sidA,
    });
    assert.ok(att, 'attachment should be saved');
    const idemId = 'idem-msg-20261229';
    const firstTurn = await mgr.acceptAndStartPrompt(sidA, 'run once', [], [], trustedDir, undefined, idemId);
    await firstTurn.completion;
    assert.equal(promptCalls, 1);

    failDeleteWith = new ConversationCliError('simulated 502', 502);
    const failedDel = await fetch(`${baseUrl}/api/sessions/${sidA}/permanent`, {
      method: 'DELETE',
      headers: authHeaders,
      body: JSON.stringify({ confirmSessionId: sidA }),
    });
    assert.equal(failedDel.status, 502);
    assert.ok(attachments.get(att.attachmentId), 'P1-02: session attachment must survive failed delete');

    // Update metadata -> BOTH original subscribers still receive session_delta without re-subscribing
    sub1.msgs.length = 0;
    sub2.msgs.length = 0;
    const afterFailMeta = await mgr.updateSessionMeta(sidA, { title: 'Survived Title' });
    assert.equal(afterFailMeta.title, 'Survived Title');
    assert.equal(
      sub1.msgs.some((m) => m.type === 'session_delta' && m.sessionId === sidA && m.patch.kind === 'metadata_update'),
      true,
      'P1-02: subscriber 1 must still receive deltas after failed delete'
    );
    assert.equal(
      sub2.msgs.some((m) => m.type === 'session_delta' && m.sessionId === sidA && m.patch.kind === 'metadata_update'),
      true,
      'P1-02: subscriber 2 must still receive deltas after failed delete'
    );

    // Retrying same clientMessageId must deduplicate without executing session/prompt a second time
    const dupTurn = await mgr.acceptAndStartPrompt(sidA, 'run once', [], [], trustedDir, undefined, idemId);
    await dupTurn.completion;
    assert.equal(promptCalls, 1, 'P1-02: prompt idempotency must survive failed delete');
    assert.equal(dupTurn.message.id, firstTurn.message.id);

    // --- P3-04: Pinning an untitled fork preserves "(分支)" fallback title ---
    const forked = await mgr.forkSession(sidA, { cwd: trustedDir });
    assert.equal(forked.sessionId, sidFork);
    assert.equal(forked.title, 'Survived Title (分支)');
    const pinnedFork = await mgr.updateSessionMeta(sidFork, { pinned: true });
    assert.equal(pinnedFork.title, 'Survived Title (分支)', 'P3-04: pinning untitled fork must keep fallback branch title');
    assert.equal(pinnedFork.pinned, true);
    const customFork = await mgr.updateSessionMeta(sidFork, { title: 'My Custom Branch' });
    assert.equal(customFork.title, 'My Custom Branch');
    const restoredFork = await mgr.updateSessionMeta(sidFork, { title: null });
    assert.equal(restoredFork.title, 'Survived Title (分支)', 'P3-04: clearing custom title must restore branch fallback title');

    // --- P2-01 (server): Slow GET /api/sessions refreshes latest metadata & filters out sessions deleted during size query ---
    pauseSizeOnce = true;
    const slowListPromise = fetch(`${baseUrl}/api/sessions`, { headers: authHeaders });
    await new Promise((r) => setTimeout(r, 25));
    const patchA = await fetch(`${baseUrl}/api/sessions/${sidA}/meta`, {
      method: 'PATCH',
      headers: authHeaders,
      body: JSON.stringify({ title: 'Fresh Title A', pinned: true }),
    });
    assert.equal(patchA.status, 200);
    const patchAJson = (await patchA.json()) as { metaVersion?: number };
    assert.ok(typeof patchAJson.metaVersion === 'number' && patchAJson.metaVersion >= 1);

    const delB = await fetch(`${baseUrl}/api/sessions/${sidB}/permanent`, {
      method: 'DELETE',
      headers: authHeaders,
      body: JSON.stringify({ confirmSessionId: sidB }),
    });
    assert.equal(delB.status, 200);
    const delBJson = (await delB.json()) as { ok: boolean; deleted: boolean; sessionId: string };
    assert.equal(delBJson.deleted, true);

    (releasePausedSize as (() => void) | null)?.();
    const slowListRes = await slowListPromise;
    assert.equal(slowListRes.status, 200);
    const slowListJson = (await slowListRes.json()) as {
      bootId?: string;
      sessions: Array<{ sessionId: string; title: string; pinned?: boolean; metaVersion?: number }>;
    };
    assert.equal(slowListJson.bootId, 'boot-rev-29');
    assert.equal(slowListJson.sessions.some((s) => s.sessionId === sidB), false, 'P2-01: slow GET must filter deleted B');
    const itemA = slowListJson.sessions.find((s) => s.sessionId === sidA);
    assert.equal(itemA?.title, 'Fresh Title A', 'P2-01: slow GET must reflect latest title');
    assert.equal(itemA?.pinned, true, 'P2-01: slow GET must reflect latest pinned flag');

    // --- P2-02 (server): Reconnect subscribe on confirmed-deleted session emits session_deleted (not generic error) ---
    sub1.msgs.length = 0;
    await mgr.subscribe(sub1.ws, sidB, false);
    assert.equal(
      sub1.msgs.some((m) => m.type === 'session_deleted' && m.sessionId === sidB),
      true,
      'P2-02: subscribing to confirmed-deleted session must emit session_deleted'
    );
    assert.equal(sub1.msgs.some((m) => m.type === 'error' && m.sessionId === sidB), false);

    // --- P3-01: Legacy DELETE /api/sessions/:id only closes session (does not permanently delete) ---
    const deletedCountBeforeClose = deletedCalls.length;
    const legacyClose = await fetch(`${baseUrl}/api/sessions/${sidA}`, {
      method: 'DELETE',
      headers: authHeaders,
    });
    assert.equal(legacyClose.status, 200);
    const legacyJson = (await legacyClose.json()) as { ok: boolean; deleted?: boolean };
    assert.equal(legacyJson.ok, true);
    assert.equal(legacyJson.deleted, undefined);
    assert.equal(deletedCalls.length, deletedCountBeforeClose, 'P3-01: legacy DELETE /sessions/:id must NOT invoke permanent CLI delete');

    // --- P2-09: Cold lookup during PATCH/DELETE reports hasAnyActiveWork() === true & clears on error; maintenance blocks writes ---
    const sidCold = '20261229-eeee-4eee-8eee-eeeeeeeeeeee';
    acpSessions.set(sidCold, { sessionId: sidCold, cwd: trustedDir, title: 'Cold Session', updatedAt: '2026-12-29T00:02:00Z' });
    pauseListOnce = true;
    const coldPatchPromise = fetch(`${baseUrl}/api/sessions/${sidCold}/meta`, {
      method: 'PATCH',
      headers: authHeaders,
      body: JSON.stringify({ pinned: true }),
    });
    await new Promise((r) => setTimeout(r, 25));
    assert.equal(mgr.hasAnyActiveWork(), true, 'P2-09: cold PATCH lookup must mark active work so updates get 409');
    (releasePausedList as (() => void) | null)?.();
    const coldPatchRes = await coldPatchPromise;
    assert.equal(coldPatchRes.status, 200);
    assert.equal(mgr.hasAnyActiveWork(), false, 'P2-09: active work must clear after PATCH finishes');

    // When maintenance starts first, PATCH and DELETE reject with 503
    maintenanceActive = true;
    const maintPatch = await fetch(`${baseUrl}/api/sessions/${sidCold}/meta`, {
      method: 'PATCH',
      headers: authHeaders,
      body: JSON.stringify({ pinned: false }),
    });
    assert.equal(maintPatch.status, 503);
    const maintDel = await fetch(`${baseUrl}/api/sessions/${sidCold}/permanent`, {
      method: 'DELETE',
      headers: authHeaders,
      body: JSON.stringify({ confirmSessionId: sidCold }),
    });
    assert.equal(maintDel.status, 503);
    maintenanceActive = false;
    assert.equal(mgr.hasAnyActiveWork(), false);

    // Cold DELETE lookup also reports active work and clears on 404 lookup failure
    const sidMissing = '20261229-ffff-4fff-8fff-ffffffffffff';
    pauseListOnce = true;
    const coldDelPromise = fetch(`${baseUrl}/api/sessions/${sidMissing}/permanent`, {
      method: 'DELETE',
      headers: authHeaders,
      body: JSON.stringify({ confirmSessionId: sidMissing }),
    });
    await new Promise((r) => setTimeout(r, 25));
    assert.equal(mgr.hasAnyActiveWork(), true, 'P2-09: cold DELETE lookup must mark active work');
    (releasePausedList as (() => void) | null)?.();
    const coldDelRes = await coldDelPromise;
    assert.equal(coldDelRes.status, 404);
    assert.equal(mgr.hasAnyActiveWork(), false, 'P2-09: failed cold DELETE lookup must release active work');

    // Final confirmed permanent delete of sidA revokes attachment cleanly
    const okDelA = await fetch(`${baseUrl}/api/sessions/${sidA}/permanent`, {
      method: 'DELETE',
      headers: authHeaders,
      body: JSON.stringify({ confirmSessionId: sidA }),
    });
    assert.equal(okDelA.status, 200);
    assert.equal(attachments.get(att.attachmentId), undefined, 'P1-02: attachment must be revoked after confirmed permanent delete');
  } finally {
    (releasePausedClose as (() => void) | null)?.();
    (releasePausedList as (() => void) | null)?.();
    (releasePausedSize as (() => void) | null)?.();
    attachments.dispose();
    srv.closeAllConnections?.();
    await new Promise<void>((resolve) => srv.close(() => resolve()));
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('REVIEW_20261229_02: close -32601/eviction/reload fail-closed, 504 paginated verify, mode/config delete mutex, live auto-title metaVersion', async () => {
  const { EventEmitter } = await import('node:events');
  const { CliBridge, ConversationCliError } = await import('../server/cli-bridge.js');
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-rev20261229-02-'));
  const trustedDir = path.join(tmpDir, 'ws-main');
  await fs.mkdir(trustedDir, { recursive: true });
  const settingsPath = path.join(tmpDir, 'settings.json');
  await fs.writeFile(settingsPath, JSON.stringify({ trustedWorkspaces: [trustedDir] }), 'utf8');
  const config: ServerConfig = {
    host: '127.0.0.1',
    port: 0,
    authToken: 'rev20261229-02-test-token-1234567890',
    authTokenFile: path.join(tmpDir, '.token'),
    authTokenGenerated: false,
    authTokenWeak: false,
    agyBin: 'agy',
    agySettingsPath: settingsPath,
    applyCliPermissions: false,
    extraWorkspaces: [],
    extraLogDirs: [],
    processPerSession: false,
    quotaCacheTtlMs: 300_000,
    updateCheckCacheTtlMs: 1_800_000,
    enableSelfUpdate: false,
    selfUpdateRestartMode: 'exit',
    projectRoot: tmpDir,
    childEnv: process.env,
    proxySummary: 'direct',
    allowedOrigins: [],
    trustProxy: 'off',
    authGlobalMaxFailures: 60,
    authGlobalWindowMs: 60_000,
  };
  const wsService = new WorkspaceService(config);
  const metaStore = new SessionMetaStore({ filePath: path.join(tmpDir, 'session-meta.json') });
  const attachments = new AttachmentStore();

  const acpSessions = new Map<string, { sessionId: string; cwd: string; title: string; updatedAt: string }>();
  const sid32601 = '20261229-1001-4001-8001-000000000001';
  const sid32002 = '20261229-1002-4002-8002-000000000002';
  const sidEvict = '20261229-1003-4003-8003-000000000003';
  const sidFiller1 = '20261229-1004-4004-8004-000000000004';
  const sidFiller2 = '20261229-1005-4005-8005-000000000005';
  const sidReload = '20261229-1006-4006-8006-000000000006';
  const sidTimeoutOk = '20261229-1007-4007-8007-000000000007';
  const sidPaged = '20261229-1008-4008-8008-000000000008';
  const sidCyclic = '20261229-1009-4009-8009-000000000009';
  const sidMutex = '20261229-1010-4010-8010-000000000010';
  const sidTitle = '20261229-1011-4011-8011-000000000011';

  for (const [sid, title] of [
    [sid32601, 'Close -32601 Target'],
    [sid32002, 'Close -32002 Target'],
    [sidEvict, 'Evict Target'],
    [sidFiller1, 'Filler 1'],
    [sidFiller2, 'Filler 2'],
    [sidReload, 'Reload Target'],
    [sidTimeoutOk, 'Timeout Confirmed Target'],
    [sidPaged, 'Paged Target'],
    [sidCyclic, 'Cyclic Target'],
    [sidMutex, 'Mutex Target'],
    [sidTitle, 'Initial List Title'],
  ]) {
    acpSessions.set(sid, { sessionId: sid, cwd: trustedDir, title, updatedAt: '2026-12-29T00:00:00Z' });
  }

  const closeErrorsBySid = new Map<string, string[]>();
  const closeAttemptCounts = new Map<string, number>();
  const loadAttemptCounts = new Map<string, number>();
  let failLoadForSid: string | null = null;
  let setModeCalls = 0;
  let setConfigCalls = 0;
  let pagedListMode: 'none' | 'two-page-present' | 'cyclic-cursor' = 'none';
  let pauseListOnce = false;
  let releasePausedList: (() => void) | null = null;
  let listCallCount = 0;

  class MockAcpR2 extends EventEmitter {
    getStatus() {
      return { connected: true, version: '1.6.4' };
    }
    getSessionCapabilities() {
      return { additionalDirectories: true, resume: true, fork: true };
    }
    notifyIfConnected() {
      return true;
    }
    async recycle() {}
    async request(method: string, params: Record<string, unknown> = {}) {
      if (method === 'session/list') {
        listCallCount += 1;
        if (pauseListOnce) {
          pauseListOnce = false;
          const snapshot = Array.from(acpSessions.values()).map((s) => ({ ...s }));
          await new Promise<void>((r) => {
            releasePausedList = r;
          });
          return { sessions: snapshot };
        }
        if (pagedListMode === 'two-page-present') {
          const cursor = typeof params.cursor === 'string' ? params.cursor : undefined;
          if (!cursor) {
            return {
              sessions: [{ sessionId: sidFiller1, cwd: trustedDir, title: 'Filler 1', updatedAt: '2026-12-29T00:00:00Z' }],
              nextCursor: 'page-2',
            };
          }
          return {
            sessions: [{ sessionId: sidPaged, cwd: trustedDir, title: 'Paged Target', updatedAt: '2026-12-29T00:00:00Z' }],
            nextCursor: null,
          };
        }
        if (pagedListMode === 'cyclic-cursor') {
          return {
            sessions: [{ sessionId: sidFiller1, cwd: trustedDir, title: 'Filler 1', updatedAt: '2026-12-29T00:00:00Z' }],
            nextCursor: 'stuck-cursor',
          };
        }
        return { sessions: Array.from(acpSessions.values()).map((s) => ({ ...s })) };
      }
      if (method === 'session/load') {
        const sid = String(params.sessionId || '');
        loadAttemptCounts.set(sid, (loadAttemptCounts.get(sid) ?? 0) + 1);
        if (failLoadForSid === sid) {
          throw new Error('ACP session/load temporary failure');
        }
        return {
          sessionId: sid,
          modes: {
            currentModeId: 'default',
            availableModes: [
              { id: 'default', name: 'Default' },
              { id: 'plan', name: 'Plan' },
            ],
          },
          configOptions: [
            {
              id: 'model',
              category: 'model',
              name: 'Model',
              currentValue: 'm1',
              options: [
                { value: 'm1', name: 'Model 1' },
                { value: 'm2', name: 'Model 2' },
              ],
            },
          ],
        };
      }
      if (method === 'session/close') {
        const sid = String(params.sessionId || '');
        closeAttemptCounts.set(sid, (closeAttemptCounts.get(sid) ?? 0) + 1);
        const queue = closeErrorsBySid.get(sid);
        if (queue && queue.length > 0) {
          const nextErr = queue.shift()!;
          if (nextErr !== 'OK') {
            throw new Error(nextErr);
          }
        }
        return {};
      }
      if (method === 'session/set_mode') {
        setModeCalls += 1;
        return {};
      }
      if (method === 'session/set_config_option') {
        setConfigCalls += 1;
        return {
          configOptions: [
            {
              id: 'model',
              category: 'model',
              name: 'Model',
              currentValue: String(params.value || 'm2'),
              options: [
                { value: 'm1', name: 'Model 1' },
                { value: 'm2', name: 'Model 2' },
              ],
            },
          ],
        };
      }
      return {};
    }
  }

  const acp = new MockAcpR2();

  // Real CliBridge.deleteConversation with stubbed execAgy for authentic ConversationCliError(504) testing
  const realCliBridge = new CliBridge(config);

  const deletedCalls: string[] = [];
  let deleteBehavior: 'ok' | 'cli-timeout-removed' | 'cli-timeout-kept' | 'pause-then-502' | 'pause-then-ok' = 'ok';
  let releasePausedDelete: (() => void) | null = null;
  let onDeletePaused: (() => void) | null = null;

  (realCliBridge as unknown as { execAgy: (args: string[]) => Promise<{ stdout: string; stderr: string }> }).execAgy =
    async (args: string[]) => {
      const sid = args[args.length - 1];
      deletedCalls.push(sid);
      if (deleteBehavior === 'cli-timeout-removed') {
        acpSessions.delete(sid);
        const err = new Error('Command timed out') as Error & { killed?: boolean };
        err.killed = true;
        throw err;
      }
      if (deleteBehavior === 'cli-timeout-kept') {
        const err = new Error('Command timed out') as Error & { killed?: boolean };
        err.killed = true;
        throw err;
      }
      if (deleteBehavior === 'pause-then-502' || deleteBehavior === 'pause-then-ok') {
        const mode = deleteBehavior;
        await new Promise<void>((r) => {
          releasePausedDelete = r;
          onDeletePaused?.();
        });
        if (mode === 'pause-then-502') {
          throw new ConversationCliError('删除本地会话失败：disk busy', 502);
        }
      }
      acpSessions.delete(sid);
      return { stdout: '', stderr: '' };
    };

  const mgr = new SessionManager(acp as unknown as AcpClient, wsService, {
    initialMetaWaitMs: 0,
    maxIdleSessions: 2,
    attachments,
    sessionMeta: metaStore,
    deleteConversationFn: (sid) => realCliBridge.deleteConversation(sid),
    bootId: 'boot-rev-29-02',
  });

  const makeSocket = () => {
    const msgs: ServerWsMessage[] = [];
    const ws = {
      OPEN: 1,
      readyState: 1,
      send(raw: string) {
        msgs.push(JSON.parse(raw) as ServerWsMessage);
      },
      on() {},
    } as unknown as WebSocket;
    mgr.registerSocket(ws);
    return { ws, msgs };
  };
  const sub = makeSocket();

  const auth = new AuthService(config.authToken, 'off');
  const authHeaders = { Authorization: `Bearer ${config.authToken}`, 'Content-Type': 'application/json' };
  const app = express();
  app.use(express.json());
  app.use(
    '/api',
    createApiRouter({
      config,
      auth,
      acp: acp as unknown as AcpClient,
      cli: {
        getConversationSizes: async () => new Map<string, string>(),
        isMaintenanceBlocked: () => false,
      } as unknown as CliBridge,
      workspaces: wsService,
      sessions: mgr,
      attachments,
      updates: { isUpdating: () => false, isCliMaintenanceActive: () => false } as never,
      bootId: 'boot-rev-29-02',
    })
  );
  const srv = await new Promise<http.Server>((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const baseUrl = `http://127.0.0.1:${(srv.address() as { port: number }).port}/api`;

  try {
    // --- 上轮 P1-01 (1): ACP -32601 Method not found must NOT be misclassified as session-not-found ---
    await mgr.loadOrGetSession(sid32601, trustedDir, false);
    closeErrorsBySid.set(sid32601, ['ACP session/close error (-32601): Method not found']);
    sub.msgs.length = 0;
    const del32601 = await fetch(`${baseUrl}/sessions/${sid32601}/permanent`, {
      method: 'DELETE',
      headers: authHeaders,
      body: JSON.stringify({ confirmSessionId: sid32601 }),
    });
    assert.equal(del32601.status, 503, 'P1-01: -32601 Method not found must abort delete with 503');
    assert.equal(deletedCalls.includes(sid32601), false, 'P1-01: -32601 must not invoke CLI delete');
    assert.equal(
      sub.msgs.some((m) => m.type === 'session_deleted' && m.sessionId === sid32601),
      false,
      'P1-01: -32601 must not broadcast session_deleted'
    );
    const listAfter32601 = await mgr.listSessions(trustedDir, false);
    assert.equal(
      listAfter32601.some((s) => s.sessionId === sid32601),
      true,
      'P1-01: -32601 must not record a deletion tombstone'
    );

    // Contrast: ACP -32002 Session not found IS treated as already unloaded and allows CLI delete
    await mgr.loadOrGetSession(sid32002, trustedDir, false);
    closeErrorsBySid.set(sid32002, ['ACP session/close error (-32002): Session not found']);
    const del32002 = await fetch(`${baseUrl}/sessions/${sid32002}/permanent`, {
      method: 'DELETE',
      headers: authHeaders,
      body: JSON.stringify({ confirmSessionId: sid32002 }),
    });
    assert.equal(del32002.status, 200, 'P1-01: explicit -32002 session-not-found must proceed to CLI delete');
    assert.equal(deletedCalls.includes(sid32002), true);

    // --- 上轮 P1-01 (2): Idle eviction close timeout retains unknown close status ---
    closeErrorsBySid.set(sidEvict, ['Request timeout: session/close', 'Request timeout: session/close', 'OK']);
    await mgr.loadOrGetSession(sidEvict, trustedDir, false);
    // Load 2 more sessions exceeding maxIdleSessions (2) so sidEvict (oldest) is evicted & closed
    await mgr.loadOrGetSession(sidFiller1, trustedDir, false);
    await mgr.loadOrGetSession(sidFiller2, trustedDir, false);
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(closeAttemptCounts.get(sidEvict), 1, 'P1-01: idle eviction should have attempted first close');

    // Permanent delete MUST re-attempt close (2nd attempt times out -> 503, ZERO CLI deletes)
    sub.msgs.length = 0;
    const delEvictFail = await fetch(`${baseUrl}/sessions/${sidEvict}/permanent`, {
      method: 'DELETE',
      headers: authHeaders,
      body: JSON.stringify({ confirmSessionId: sidEvict }),
    });
    assert.equal(delEvictFail.status, 503, 'P1-01: post-eviction failed close must block delete with 503');
    assert.equal(closeAttemptCounts.get(sidEvict), 2, 'P1-01: delete must retry close after failed eviction close');
    assert.equal(deletedCalls.includes(sidEvict), false);
    assert.equal(sub.msgs.some((m) => m.type === 'session_deleted' && m.sessionId === sidEvict), false);

    // 3rd close succeeds -> delete succeeds
    const delEvictOk = await fetch(`${baseUrl}/sessions/${sidEvict}/permanent`, {
      method: 'DELETE',
      headers: authHeaders,
      body: JSON.stringify({ confirmSessionId: sidEvict }),
    });
    assert.equal(delEvictOk.status, 200);
    assert.equal(closeAttemptCounts.get(sidEvict), 3);

    // --- 上轮 P1-01 (3): Force reload close timeout retains unknown close status ---
    await mgr.loadOrGetSession(sidFiller1, trustedDir, false);
    const fillerState = (mgr as unknown as { sessions: Map<string, { isRunning: boolean }> }).sessions.get(sidFiller1);
    assert.ok(fillerState, 'sidFiller1 should be loaded to exercise non-recycle reload close branch');
    fillerState.isRunning = true;
    await mgr.loadOrGetSession(sidReload, trustedDir, false);
    await mgr.subscribe(sub.ws, sidReload, true);
    closeErrorsBySid.set(sidReload, ['Request timeout: session/close', 'Request timeout: session/close']);
    failLoadForSid = sidReload;
    await assert.rejects(() => mgr.loadOrGetSession(sidReload, trustedDir, true), /temporary failure/);
    failLoadForSid = null;
    fillerState.isRunning = false;
    assert.equal(closeAttemptCounts.get(sidReload), 1, 'P1-01: reload should attempt first close');

    const delReloadFail = await fetch(`${baseUrl}/sessions/${sidReload}/permanent`, {
      method: 'DELETE',
      headers: authHeaders,
      body: JSON.stringify({ confirmSessionId: sidReload }),
    });
    assert.equal(delReloadFail.status, 503, 'P1-01: post-reload failed close must block delete with 503');
    assert.equal(closeAttemptCounts.get(sidReload), 2);
    assert.equal(deletedCalls.includes(sidReload), false);

    // --- 上轮 P1-02 (1): Real CliBridge ConversationCliError(504) triggers session/list verification & cleans up ---
    await mgr.loadOrGetSession(sidTimeoutOk, trustedDir, false);
    await mgr.updateSessionMeta(sidTimeoutOk, { title: 'Timeout Meta', pinned: true });
    const attTimeout = attachments.saveTextSync('data', 't.txt', 'text/plain', {
      workspacePath: trustedDir,
      sessionId: sidTimeoutOk,
    });
    assert.ok(attTimeout);
    deleteBehavior = 'cli-timeout-removed';
    const listBefore504 = listCallCount;
    sub.msgs.length = 0;
    const delTimeoutOk = await fetch(`${baseUrl}/sessions/${sidTimeoutOk}/permanent`, {
      method: 'DELETE',
      headers: authHeaders,
      body: JSON.stringify({ confirmSessionId: sidTimeoutOk }),
    });
    deleteBehavior = 'ok';
    assert.equal(delTimeoutOk.status, 200, 'P1-02: real CliBridge 504 with verified absence must complete deletion');
    assert.equal(listCallCount > listBefore504, true, 'P1-02: 504 must trigger verification session/list');
    assert.equal(attachments.get(attTimeout.attachmentId), undefined, 'P1-02: verified timeout deletion must revoke attachments');
    assert.equal(metaStore.get(sidTimeoutOk), null, 'P1-02: verified timeout deletion must clear metadata');
    assert.equal(sub.msgs.some((m) => m.type === 'session_deleted' && m.sessionId === sidTimeoutOk), true);

    // --- 上轮 P1-02 (2): Paginated session/list with target on page 2 fails closed (no premature cleanup) ---
    await mgr.loadOrGetSession(sidPaged, trustedDir, false);
    await mgr.updateSessionMeta(sidPaged, { title: 'Paged Keep Me', pinned: true });
    const attPaged = attachments.saveTextSync('paged-data', 'p.txt', 'text/plain', {
      workspacePath: trustedDir,
      sessionId: sidPaged,
    });
    assert.ok(attPaged);
    deleteBehavior = 'cli-timeout-kept';
    pagedListMode = 'two-page-present';
    sub.msgs.length = 0;
    const delPaged = await fetch(`${baseUrl}/sessions/${sidPaged}/permanent`, {
      method: 'DELETE',
      headers: authHeaders,
      body: JSON.stringify({ confirmSessionId: sidPaged }),
    });
    pagedListMode = 'none';
    deleteBehavior = 'ok';
    assert.equal(delPaged.status, 504, 'P1-02: target on page 2 must NOT be misclassified as deleted');
    assert.notEqual(attachments.get(attPaged.attachmentId), undefined, 'P1-02: attachments must stay intact');
    assert.equal(metaStore.get(sidPaged)?.title, 'Paged Keep Me', 'P1-02: metadata must stay intact');
    assert.equal(sub.msgs.some((m) => m.type === 'session_deleted' && m.sessionId === sidPaged), false);
    assert.equal(
      (await mgr.listSessions(trustedDir, false)).some((s) => s.sessionId === sidPaged),
      true,
      'P1-02: target must not be tombstoned when still present on page 2'
    );

    // --- 上轮 P1-02 (3): Cyclic nextCursor fails closed ---
    await mgr.loadOrGetSession(sidCyclic, trustedDir, false);
    deleteBehavior = 'cli-timeout-kept';
    pagedListMode = 'cyclic-cursor';
    const delCyclic = await fetch(`${baseUrl}/sessions/${sidCyclic}/permanent`, {
      method: 'DELETE',
      headers: authHeaders,
      body: JSON.stringify({ confirmSessionId: sidCyclic }),
    });
    pagedListMode = 'none';
    deleteBehavior = 'ok';
    assert.equal(delCyclic.status, 504, 'P1-02: cyclic nextCursor must fail closed');
    assert.equal((await mgr.listSessions(trustedDir, false)).some((s) => s.sessionId === sidCyclic), true);

    // --- 本轮 P1-01: setMode & setConfigOption rejected during paused CLI delete (no session/load), then recover after 502 ---
    await mgr.loadOrGetSession(sidMutex, trustedDir, false);
    const loadsBeforeMutexDel = loadAttemptCounts.get(sidMutex) ?? 0;
    setModeCalls = 0;
    setConfigCalls = 0;
    deleteBehavior = 'pause-then-502';
    const deletePausedReady = new Promise<void>((resolve) => {
      onDeletePaused = resolve;
    });
    const delMutex502Promise = fetch(`${baseUrl}/sessions/${sidMutex}/permanent`, {
      method: 'DELETE',
      headers: authHeaders,
      body: JSON.stringify({ confirmSessionId: sidMutex }),
    });
    await deletePausedReady;
    onDeletePaused = null;

    // While CLI delete is paused (after ACP close), both HTTP POST /mode and WS setConfigOption MUST reject with 409 without loading ACP
    const modeDuringDel = await fetch(`${baseUrl}/sessions/${sidMutex}/mode`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ modeId: 'plan' }),
    });
    assert.equal(modeDuringDel.status, 409, '本轮 P1-01: POST /mode during deletion must fail with 409');
    await assert.rejects(
      () => mgr.setConfigOption(sidMutex, 'model', 'm2'),
      (err: unknown) => err instanceof SessionOperationError && err.statusCode === 409,
      '本轮 P1-01: setConfigOption during deletion must fail with 409'
    );
    assert.equal(
      loadAttemptCounts.get(sidMutex),
      loadsBeforeMutexDel,
      '本轮 P1-01: mode/config during deletion must NOT trigger session/load'
    );
    assert.equal(setModeCalls, 0);
    assert.equal(setConfigCalls, 0);

    // Release CLI delete with explicit 502 failure -> session recovers cleanly for mode & config operations
    (releasePausedDelete as (() => void) | null)?.();
    releasePausedDelete = null;
    deleteBehavior = 'ok';
    const delMutex502 = await delMutex502Promise;
    assert.equal(delMutex502.status, 502);

    const modeAfterFail = await fetch(`${baseUrl}/sessions/${sidMutex}/mode`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ modeId: 'plan' }),
    });
    assert.equal(modeAfterFail.status, 200, '本轮 P1-01: POST /mode must recover after failed delete');
    await mgr.setConfigOption(sidMutex, 'model', 'm2');
    assert.equal(setModeCalls, 1);
    assert.equal(setConfigCalls, 1);

    // Confirmed deletion -> subsequent mode/config fail with 404 and ZERO extra loads
    const delMutexOk = await fetch(`${baseUrl}/sessions/${sidMutex}/permanent`, {
      method: 'DELETE',
      headers: authHeaders,
      body: JSON.stringify({ confirmSessionId: sidMutex }),
    });
    assert.equal(delMutexOk.status, 200);
    const loadsAfterMutexDel = loadAttemptCounts.get(sidMutex) ?? 0;
    const modeAfterDel = await fetch(`${baseUrl}/sessions/${sidMutex}/mode`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ modeId: 'default' }),
    });
    assert.equal(modeAfterDel.status, 404);
    assert.equal(loadAttemptCounts.get(sidMutex), loadsAfterMutexDel);

    // --- 上轮 P2-01 (server): live ACP session_info_update bumps metaVersion & resists older in-flight session/list ---
    await mgr.loadOrGetSession(sidTitle, trustedDir, false);
    await mgr.subscribe(sub.ws, sidTitle, true);
    const pinMeta = await mgr.updateSessionMeta(sidTitle, { pinned: true });
    const pinVer = pinMeta.metaVersion ?? 0;

    // Pause an older session/list carrying "Initial List Title"
    pauseListOnce = true;
    const staleListPromise = mgr.listSessions(trustedDir, false);
    await new Promise((r) => setTimeout(r, 25));

    // Push live ACP auto-title update while old session/list is in flight
    sub.msgs.length = 0;
    acp.emit('notification', {
      method: 'session/update',
      params: {
        sessionId: sidTitle,
        update: { sessionUpdate: 'session_info_update', title: 'Live Auto Title' },
      },
    });
    const deltaMsg = sub.msgs.find(
      (m) => m.type === 'session_delta' && m.sessionId === sidTitle && m.patch.kind === 'metadata_update'
    );
    const metaEvent = sub.msgs.find(
      (m) => m.type === 'session_meta_updated' && m.sessionId === sidTitle
    );
    assert.ok(deltaMsg && deltaMsg.type === 'session_delta' && deltaMsg.patch.kind === 'metadata_update');
    assert.equal(deltaMsg.patch.title, 'Live Auto Title');
    assert.equal(typeof deltaMsg.patch.metaVersion, 'number');
    assert.ok((deltaMsg.patch.metaVersion ?? 0) > pinVer, 'P2-01: live auto-title must advance metaVersion');
    assert.ok(metaEvent && metaEvent.type === 'session_meta_updated');
    assert.equal(metaEvent.title, 'Live Auto Title');
    assert.equal(metaEvent.pinned, true, 'P2-01: auto-title broadcast must preserve live pinned flag');
    assert.equal(metaEvent.metaVersion, deltaMsg.patch.metaVersion);

    // Release the older in-flight session/list -> MUST NOT rewind knownTitles or summary back to "Initial List Title"
    (releasePausedList as (() => void) | null)?.();
    releasePausedList = null;
    const staleListRes = await staleListPromise;
    const titleItemAfterStale = staleListRes.find((s) => s.sessionId === sidTitle);
    assert.equal(
      titleItemAfterStale?.title,
      'Live Auto Title',
      'P2-01: in-flight older session/list must not rewind newer live auto-title'
    );

    // Setting and clearing customTitle must restore "Live Auto Title", NOT "Initial List Title"
    await mgr.updateSessionMeta(sidTitle, { title: 'Temp Custom' });
    const restoredMeta = await mgr.updateSessionMeta(sidTitle, { title: null });
    assert.equal(restoredMeta.title, 'Live Auto Title', 'P2-01: clearing custom title must restore live auto-title');

    // A NEWER session/list started AFTER the live update MUST still reflect external CLI /rename
    acpSessions.get(sidTitle)!.title = 'External CLI Renamed';
    const freshListRes = await mgr.listSessions(trustedDir, false);
    const titleItemAfterFresh = freshListRes.find((s) => s.sessionId === sidTitle);
    assert.equal(
      titleItemAfterFresh?.title,
      'External CLI Renamed',
      'P2-01: newer session/list must pick up external CLI rename'
    );
  } finally {
    (releasePausedList as (() => void) | null)?.();
    (releasePausedDelete as (() => void) | null)?.();
    attachments.dispose();
    srv.closeAllConnections?.();
    await new Promise<void>((resolve) => srv.close(() => resolve()));
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('REVIEW_20261229_03: strict close error classification (-32603), whitespace cursor/ID fail-closed, and close-seq guard on queued mode/config', async () => {
  const { EventEmitter } = await import('node:events');
  const { CliBridge } = await import('../server/cli-bridge.js');
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-rev20261229-03-'));
  const trustedDir = path.join(tmpDir, 'ws-main');
  const extraDir = path.join(tmpDir, 'ws-extra');
  await fs.mkdir(trustedDir, { recursive: true });
  await fs.mkdir(extraDir, { recursive: true });
  const settingsPath = path.join(tmpDir, 'settings.json');
  await fs.writeFile(settingsPath, JSON.stringify({ trustedWorkspaces: [trustedDir, extraDir] }), 'utf8');

  const config: ServerConfig = {
    host: '127.0.0.1',
    port: 0,
    authToken: 'rev20261229-03-test-token-1234567890',
    authTokenFile: path.join(tmpDir, '.token'),
    authTokenGenerated: false,
    authTokenWeak: false,
    agyBin: 'agy',
    agySettingsPath: settingsPath,
    applyCliPermissions: false,
    extraWorkspaces: [],
    extraLogDirs: [],
    processPerSession: false,
    quotaCacheTtlMs: 300_000,
    updateCheckCacheTtlMs: 1_800_000,
    enableSelfUpdate: false,
    selfUpdateRestartMode: 'exit',
    projectRoot: tmpDir,
    childEnv: process.env,
    proxySummary: 'direct',
    allowedOrigins: [],
    trustProxy: 'off',
    authGlobalMaxFailures: 60,
    authGlobalWindowMs: 60_000,
  };
  const wsService = new WorkspaceService(config);
  const metaStore = new SessionMetaStore({ filePath: path.join(tmpDir, 'session-meta.json') });
  const dirsStore = new SessionDirsStore({ filePath: path.join(tmpDir, 'session-dirs.json') });
  const attachments = new AttachmentStore();

  const sidWsErr = '20261229-2001-4001-8001-000000000001';
  const sidStateErr = '20261229-2002-4002-8002-000000000002';
  const sidPlainErr = '20261229-2003-4003-8003-000000000003';
  const sidBlankCursor = '20261229-2004-4004-8004-000000000004';
  const sidBlankId = '20261229-2005-4005-8005-000000000005';
  const sidPaddedId = '20261229-2006-4006-8006-000000000006';
  const sidVerbatimCur = '20261229-2007-4007-8007-000000000007';
  const sidQueueRace = '20261229-2008-4008-8008-000000000008';
  const sidOther = '20261229-2099-4099-8099-000000000099';

  const acpSessions = new Map<string, { sessionId: string; cwd: string; title: string; updatedAt: string }>();
  for (const [sid, title] of [
    [sidWsErr, 'WS Err Target'],
    [sidStateErr, 'State Err Target'],
    [sidPlainErr, 'Plain Err Target'],
    [sidBlankCursor, 'Blank Cursor Target'],
    [sidBlankId, 'Blank ID Target'],
    [sidPaddedId, 'Padded ID Target'],
    [sidVerbatimCur, 'Verbatim Cursor Target'],
    [sidQueueRace, 'Queue Race Target'],
    [sidOther, 'Other Session'],
  ]) {
    acpSessions.set(sid, { sessionId: sid, cwd: trustedDir, title, updatedAt: '2026-12-29T00:00:00Z' });
  }

  const closeErrorsBySid = new Map<string, string[]>();
  let listMode: 'normal' | 'blank-cursor' | 'blank-id' | 'padded-target-id' | 'verbatim-cursor' = 'normal';
  let paddedTargetId = '';
  const receivedCursors: Array<string | undefined> = [];
  let pauseResumeOnce = false;
  let releasePausedResume: (() => void) | null = null;
  let onResumePaused: (() => void) | null = null;
  let setModeCalls = 0;
  let setConfigCalls = 0;

  class MockAcpR3 extends EventEmitter {
    getStatus() {
      return { connected: true, version: '1.6.4' };
    }
    getSessionCapabilities() {
      return { additionalDirectories: true, resume: true, fork: true };
    }
    notifyIfConnected() {
      return true;
    }
    async recycle() {}
    async request(method: string, params: Record<string, unknown> = {}) {
      if (method === 'session/list') {
        const cur = typeof params.cursor === 'string' ? params.cursor : undefined;
        receivedCursors.push(cur);
        if (listMode === 'blank-cursor') {
          return {
            sessions: [{ sessionId: sidOther, cwd: trustedDir, title: 'Other', updatedAt: '2026-12-29T00:00:00Z' }],
            nextCursor: '   ',
          };
        }
        if (listMode === 'blank-id') {
          return {
            sessions: [{ sessionId: '   ', cwd: trustedDir, title: 'Blank', updatedAt: '2026-12-29T00:00:00Z' }],
          };
        }
        if (listMode === 'padded-target-id') {
          return {
            sessions: [
              { sessionId: ` ${paddedTargetId} `, cwd: trustedDir, title: 'Padded', updatedAt: '2026-12-29T00:00:00Z' },
            ],
          };
        }
        if (listMode === 'verbatim-cursor') {
          if (cur === undefined) {
            return {
              sessions: [{ sessionId: sidOther, cwd: trustedDir, title: 'Other', updatedAt: '2026-12-29T00:00:00Z' }],
              nextCursor: ' cursor-p2 ',
            };
          }
          if (cur === ' cursor-p2 ') {
            return {
              sessions: [{ sessionId: sidOther, cwd: trustedDir, title: 'Other', updatedAt: '2026-12-29T00:00:00Z' }],
              nextCursor: null,
            };
          }
          throw new Error(`Unexpected trimmed/altered cursor: ${JSON.stringify(cur)}`);
        }
        return { sessions: Array.from(acpSessions.values()).map((s) => ({ ...s })) };
      }
      if (method === 'session/load') {
        return {
          sessionId: String(params.sessionId || ''),
          modes: {
            currentModeId: 'default',
            availableModes: [
              { id: 'default', name: 'Default' },
              { id: 'plan', name: 'Plan' },
            ],
          },
          configOptions: [
            {
              id: 'model',
              category: 'model',
              name: 'Model',
              currentValue: 'm1',
              options: [
                { value: 'm1', name: 'Model 1' },
                { value: 'm2', name: 'Model 2' },
              ],
            },
          ],
        };
      }
      if (method === 'session/resume') {
        if (pauseResumeOnce) {
          pauseResumeOnce = false;
          await new Promise<void>((resolve) => {
            releasePausedResume = resolve;
            onResumePaused?.();
          });
        }
        return {
          modes: {
            currentModeId: 'default',
            availableModes: [
              { id: 'default', name: 'Default' },
              { id: 'plan', name: 'Plan' },
            ],
          },
          configOptions: [
            {
              id: 'model',
              category: 'model',
              name: 'Model',
              currentValue: 'm1',
              options: [
                { value: 'm1', name: 'Model 1' },
                { value: 'm2', name: 'Model 2' },
              ],
            },
          ],
        };
      }
      if (method === 'session/close') {
        const sid = String(params.sessionId || '');
        const queue = closeErrorsBySid.get(sid);
        if (queue && queue.length > 0) {
          throw new Error(queue.shift()!);
        }
        return {};
      }
      if (method === 'session/set_mode') {
        setModeCalls += 1;
        return {};
      }
      if (method === 'session/set_config_option') {
        setConfigCalls += 1;
        return {
          configOptions: [
            {
              id: 'model',
              category: 'model',
              name: 'Model',
              currentValue: String(params.value || 'm2'),
              options: [
                { value: 'm1', name: 'Model 1' },
                { value: 'm2', name: 'Model 2' },
              ],
            },
          ],
        };
      }
      return {};
    }
  }

  const acp = new MockAcpR3();
  const realCliBridge = new CliBridge(config);
  const cliDeleteCalls: string[] = [];
  let cliTimeoutMode: 'none' | 'timeout-kept' | 'timeout-removed' = 'none';

  (realCliBridge as unknown as { execAgy: (args: string[]) => Promise<{ stdout: string; stderr: string }> }).execAgy =
    async (args: string[]) => {
      const sid = args[args.length - 1];
      cliDeleteCalls.push(sid);
      if (cliTimeoutMode === 'timeout-kept' || cliTimeoutMode === 'timeout-removed') {
        if (cliTimeoutMode === 'timeout-removed') {
          acpSessions.delete(sid);
        }
        const err = new Error('Command timed out') as Error & { killed?: boolean };
        err.killed = true;
        throw err;
      }
      acpSessions.delete(sid);
      return { stdout: '', stderr: '' };
    };

  const mgr = new SessionManager(acp as unknown as AcpClient, wsService, {
    initialMetaWaitMs: 0,
    attachments,
    sessionMeta: metaStore,
    sessionDirs: dirsStore,
    deleteConversationFn: (sid) => realCliBridge.deleteConversation(sid),
    bootId: 'boot-rev-29-03',
  });

  const wsMsgs: ServerWsMessage[] = [];
  const fakeWs = {
    OPEN: 1,
    readyState: 1,
    send(raw: string) {
      wsMsgs.push(JSON.parse(raw) as ServerWsMessage);
    },
    on() {},
  } as unknown as WebSocket;
  mgr.registerSocket(fakeWs);

  const auth = new AuthService(config.authToken, 'off');
  const authHeaders = { Authorization: `Bearer ${config.authToken}`, 'Content-Type': 'application/json' };
  const app = express();
  app.use(express.json());
  app.use(
    '/api',
    createApiRouter({
      config,
      auth,
      acp: acp as unknown as AcpClient,
      cli: {
        getConversationSizes: async () => new Map<string, string>(),
        isMaintenanceBlocked: () => false,
      } as unknown as CliBridge,
      workspaces: wsService,
      sessions: mgr,
      attachments,
      updates: { isUpdating: () => false, isCliMaintenanceActive: () => false } as never,
      bootId: 'boot-rev-29-03',
    })
  );
  const srv = await new Promise<http.Server>((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const baseUrl = `http://127.0.0.1:${(srv.address() as { port: number }).port}/api`;

  try {
    // --- 第 01 轮 P1-01: -32603 Internal error / partial-prefix text must NEVER be treated as unloaded ---
    for (const [sid, errMsg, label] of [
      [sidWsErr, 'ACP session/close error (-32603): Internal error: workspace not loaded', '-32603 workspace not loaded'],
      [sidStateErr, 'ACP session/close error (-32603): Unknown session state', '-32603 Unknown session state'],
      [sidPlainErr, 'Unknown session state', 'plain Unknown session state'],
    ] as const) {
      await mgr.loadOrGetSession(sid, trustedDir, false);
      await mgr.updateSessionMeta(sid, { title: `Keep ${label}`, pinned: true });
      const att = attachments.saveTextSync('keep', 'k.txt', 'text/plain', { workspacePath: trustedDir, sessionId: sid });
      assert.ok(att);
      closeErrorsBySid.set(sid, [errMsg]);
      wsMsgs.length = 0;

      const res = await fetch(`${baseUrl}/sessions/${sid}/permanent`, {
        method: 'DELETE',
        headers: authHeaders,
        body: JSON.stringify({ confirmSessionId: sid }),
      });
      assert.equal(res.status, 503, `P1-01 (${label}): must abort with 503`);
      assert.equal(cliDeleteCalls.includes(sid), false, `P1-01 (${label}): must NOT call CLI delete`);
      assert.notEqual(attachments.get(att.attachmentId), undefined, `P1-01 (${label}): attachments must stay intact`);
      assert.equal(metaStore.get(sid)?.title, `Keep ${label}`, `P1-01 (${label}): metadata must stay intact`);
      assert.equal(
        wsMsgs.some((m) => m.type === 'session_deleted' && m.sessionId === sid),
        false,
        `P1-01 (${label}): must NOT broadcast session_deleted`
      );
    }

    // --- 第 01 轮 P1-02: whitespace-only nextCursor, whitespace-only sessionId, and padded target sessionId fail closed ---
    for (const [sid, mode, label] of [
      [sidBlankCursor, 'blank-cursor', 'whitespace-only nextCursor'],
      [sidBlankId, 'blank-id', 'whitespace-only sessionId'],
      [sidPaddedId, 'padded-target-id', 'padded target sessionId'],
    ] as const) {
      await mgr.loadOrGetSession(sid, trustedDir, false);
      await mgr.updateSessionMeta(sid, { title: `Preserve ${label}`, pinned: true });
      const att = attachments.saveTextSync('preserve', 'p.txt', 'text/plain', {
        workspacePath: trustedDir,
        sessionId: sid,
      });
      assert.ok(att);
      cliTimeoutMode = 'timeout-kept';
      listMode = mode;
      paddedTargetId = sid;
      wsMsgs.length = 0;

      const res = await fetch(`${baseUrl}/sessions/${sid}/permanent`, {
        method: 'DELETE',
        headers: authHeaders,
        body: JSON.stringify({ confirmSessionId: sid }),
      });
      listMode = 'normal';
      cliTimeoutMode = 'none';

      assert.equal(res.status, 504, `P1-02 (${label}): must fail closed with 504`);
      assert.notEqual(attachments.get(att.attachmentId), undefined, `P1-02 (${label}): attachment must stay intact`);
      assert.equal(metaStore.get(sid)?.title, `Preserve ${label}`, `P1-02 (${label}): metadata must stay intact`);
      assert.equal(
        wsMsgs.some((m) => m.type === 'session_deleted' && m.sessionId === sid),
        false,
        `P1-02 (${label}): must NOT broadcast session_deleted`
      );
    }

    // Contrast: valid cursor with spaces is forwarded verbatim without trimming
    await mgr.loadOrGetSession(sidVerbatimCur, trustedDir, false);
    receivedCursors.length = 0;
    cliTimeoutMode = 'timeout-removed';
    listMode = 'verbatim-cursor';
    const resVerbatim = await fetch(`${baseUrl}/sessions/${sidVerbatimCur}/permanent`, {
      method: 'DELETE',
      headers: authHeaders,
      body: JSON.stringify({ confirmSessionId: sidVerbatimCur }),
    });
    listMode = 'normal';
    cliTimeoutMode = 'none';
    assert.equal(resVerbatim.status, 200, 'P1-02: valid verbatim cursor pagination should confirm deletion');
    assert.deepEqual(receivedCursors, [undefined, ' cursor-p2 '], 'P1-02: cursor must be forwarded verbatim');

    // --- 本轮 P2-01: mode/config queued before normal closeSession must reject 409 & not mutate reopened session ---
    await mgr.loadOrGetSession(sidQueueRace, trustedDir, false);
    setModeCalls = 0;
    setConfigCalls = 0;
    pauseResumeOnce = true;
    const resumePausedReady = new Promise<void>((resolve) => {
      onResumePaused = resolve;
    });
    const putDirsPromise = fetch(`${baseUrl}/sessions/${sidQueueRace}/directories`, {
      method: 'PUT',
      headers: authHeaders,
      body: JSON.stringify({ additionalDirectories: [extraDir] }),
    });
    await resumePausedReady;
    onResumePaused = null;

    // Enqueue BOTH POST /mode and WS setConfigOption while PUT holds sessionControlChains
    const queuedModePromise = fetch(`${baseUrl}/sessions/${sidQueueRace}/mode`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ modeId: 'plan' }),
    });
    const queuedConfigPromise = mgr.setConfigOption(sidQueueRace, 'model', 'm2').then(
      () => ({ ok: true as const }),
      (err: unknown) => ({ ok: false as const, err })
    );
    await new Promise((r) => setTimeout(r, 25));

    // Normal close via DELETE /sessions/:id, then reopen the SAME sessionId via GET
    const closeRes = await fetch(`${baseUrl}/sessions/${sidQueueRace}`, {
      method: 'DELETE',
      headers: authHeaders,
    });
    assert.equal(closeRes.status, 200);

    const reopenRes = await fetch(`${baseUrl}/sessions/${sidQueueRace}`, {
      method: 'GET',
      headers: authHeaders,
    });
    assert.equal(reopenRes.status, 200);
    const reopenedSnap = (await reopenRes.json()) as {
      modes?: { currentModeId: string };
      configOptions?: Array<{ id: string; currentValue: string }>;
    };
    assert.equal(reopenedSnap.modes?.currentModeId, 'default');
    assert.equal(reopenedSnap.configOptions?.find((o) => o.id === 'model')?.currentValue, 'm1');

    // Release the old PUT -> old PUT, queued POST /mode, and queued setConfigOption MUST ALL fail with 409!
    (releasePausedResume as (() => void) | null)?.();
    releasePausedResume = null;

    const putDirsRes = await putDirsPromise;
    assert.equal(putDirsRes.status, 409, 'P2-01: old PUT /directories must return 409');
    const queuedModeRes = await queuedModePromise;
    assert.equal(queuedModeRes.status, 409, 'P2-01: mode queued before closeSession must return 409');
    const queuedConfigRes = await queuedConfigPromise;
    assert.equal(queuedConfigRes.ok, false, 'P2-01: config queued before closeSession must reject');
    assert.ok(
      queuedConfigRes.err instanceof SessionOperationError && queuedConfigRes.err.statusCode === 409,
      'P2-01: queued setConfigOption must fail with 409'
    );
    assert.equal(setModeCalls, 0, 'P2-01: stale queued mode must NOT send session/set_mode');
    assert.equal(setConfigCalls, 0, 'P2-01: stale queued config must NOT send session/set_config_option');

    // Verify reopened session kept default mode & m1 model (and sessionPreferredConfig was not polluted)
    const snapAfterDrain = mgr.getCachedSnapshot(sidQueueRace);
    assert.equal(snapAfterDrain?.modes?.currentModeId, 'default');
    assert.equal(snapAfterDrain?.configOptions.find((o) => o.id === 'model')?.currentValue, 'm1');

    // Fresh mode & config updates AFTER reopen MUST succeed normally
    const freshModeRes = await fetch(`${baseUrl}/sessions/${sidQueueRace}/mode`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ modeId: 'plan' }),
    });
    assert.equal(freshModeRes.status, 200, 'P2-01: fresh POST /mode after reopen must succeed');
    await mgr.setConfigOption(sidQueueRace, 'model', 'm2');
    assert.equal(setModeCalls, 1);
    assert.equal(setConfigCalls, 1);
    const snapAfterFresh = mgr.getCachedSnapshot(sidQueueRace);
    assert.equal(snapAfterFresh?.modes?.currentModeId, 'plan');
    assert.equal(snapAfterFresh?.configOptions.find((o) => o.id === 'model')?.currentValue, 'm2');
  } finally {
    (releasePausedResume as (() => void) | null)?.();
    attachments.dispose();
    srv.closeAllConnections?.();
    await new Promise<void>((resolve) => srv.close(() => resolve()));
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('REVIEW_20261229_04: force-reload mode broadcast guard, AcpClient structured -32002 conflicts, and empty-string nextCursor pagination', async () => {
  const { EventEmitter } = await import('node:events');
  const { AcpClient } = await import('../server/acp-client.js');
  const { CliBridge } = await import('../server/cli-bridge.js');
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-rev20261229-04-'));
  const trustedDir = path.join(tmpDir, 'ws-main');
  await fs.mkdir(trustedDir, { recursive: true });
  const settingsPath = path.join(tmpDir, 'settings.json');
  await fs.writeFile(settingsPath, JSON.stringify({ trustedWorkspaces: [trustedDir] }), 'utf8');

  const config: ServerConfig = {
    host: '127.0.0.1',
    port: 0,
    authToken: 'rev20261229-04-test-token-1234567890',
    authTokenFile: path.join(tmpDir, '.token'),
    authTokenGenerated: false,
    authTokenWeak: false,
    agyBin: 'agy',
    agySettingsPath: settingsPath,
    applyCliPermissions: false,
    extraWorkspaces: [],
    extraLogDirs: [],
    processPerSession: false,
    quotaCacheTtlMs: 300_000,
    updateCheckCacheTtlMs: 1_800_000,
    enableSelfUpdate: false,
    selfUpdateRestartMode: 'exit',
    projectRoot: tmpDir,
    childEnv: process.env,
    proxySummary: 'direct',
    allowedOrigins: [],
    trustProxy: 'off',
    authGlobalMaxFailures: 60,
    authGlobalWindowMs: 60_000,
  };
  const wsService = new WorkspaceService(config);
  const metaStore = new SessionMetaStore({ filePath: path.join(tmpDir, 'session-meta.json') });
  const attachments = new AttachmentStore();

  // Helper that parses a raw JSON-RPC error payload through the REAL AcpClient.handleLine implementation
  const { AcpRpcError } = await import('../server/acp-client.js');
  const parseThroughRealAcpClient = async (method: string, rpcError: Record<string, unknown>): Promise<Error> => {
    const client = new AcpClient({ agyBin: 'agy' });
    const fakeStdin = {
      writable: true,
      write: (chunk: string) => {
        const parsed = JSON.parse(chunk.trim()) as { id: number };
        queueMicrotask(() => {
          (client as unknown as { handleStdoutLine: (line: string) => void }).handleStdoutLine(
            JSON.stringify({ jsonrpc: '2.0', id: parsed.id, error: rpcError })
          );
        });
        return true;
      },
    };
    (client as unknown as { proc: unknown; connected: boolean }).proc = { stdin: fakeStdin, killed: false };
    (client as unknown as { connected: boolean }).connected = true;
    try {
      await client.request(method, { sessionId: 'sample-session' }, 5_000);
      throw new Error('Expected AcpClient.request to reject');
    } catch (err) {
      assert.ok(err instanceof AcpRpcError, `Expected AcpRpcError from AcpClient, got ${String(err)}`);
      return err;
    }
  };

  const sidReloadMode = '20261229-3001-4001-8001-000000000001';
  const sidBusyOther = '20261229-3002-4002-8002-000000000002';
  const sidAltData = '20261229-3003-4003-8003-000000000003';
  const sidUriData = '20261229-3004-4004-8004-000000000004';
  const sidAltText = '20261229-3005-4005-8005-000000000005';
  const sidPlain32002 = '20261229-3006-4006-8006-000000000006';
  const sidMatchData = '20261229-3007-4007-8007-000000000007';
  const sidMatchText = '20261229-3008-4008-8008-000000000008';
  const sidEmptyCurPresent = '20261229-3009-4009-8009-000000000009';
  const sidEmptyCurRepeat = '20261229-3010-4010-8010-000000000010';
  const sidEmptyCurReject = '20261229-3011-4011-8011-000000000011';
  const sidEmptyCurAbsent = '20261229-3012-4012-8012-000000000012';
  const sidOther = '20261229-3099-4099-8099-000000000099';

  const acpSessions = new Map<string, { sessionId: string; cwd: string; title: string; updatedAt: string }>();
  for (const sid of [
    sidReloadMode,
    sidBusyOther,
    sidAltData,
    sidUriData,
    sidAltText,
    sidPlain32002,
    sidMatchData,
    sidMatchText,
    sidEmptyCurPresent,
    sidEmptyCurRepeat,
    sidEmptyCurReject,
    sidEmptyCurAbsent,
    sidOther,
  ]) {
    acpSessions.set(sid, { sessionId: sid, cwd: trustedDir, title: `Title ${sid.slice(-4)}`, updatedAt: '2026-12-29T00:00:00Z' });
  }

  let pauseSetModeOnce = false;
  let releasePausedSetMode: (() => void) | null = null;
  let onSetModePaused: (() => void) | null = null;
  const closeRpcErrBySid = new Map<string, Record<string, unknown>>();
  let emptyCursorMode: 'none' | 'present-page2' | 'repeat-empty' | 'reject-page2' | 'absent-page2' = 'none';
  let emptyCursorTargetSid = '';
  const receivedCursors: Array<string | undefined> = [];

  class MockAcpR4 extends EventEmitter {
    getStatus() {
      return { connected: true, version: '1.6.4' };
    }
    getSessionCapabilities() {
      return { additionalDirectories: true, resume: true, fork: true };
    }
    notifyIfConnected() {
      return true;
    }
    async recycle() {}
    async request(method: string, params: Record<string, unknown> = {}) {
      if (method === 'session/list') {
        const cur = typeof params.cursor === 'string' ? params.cursor : undefined;
        receivedCursors.push(cur);
        if (emptyCursorMode !== 'none') {
          if (cur === undefined) {
            return {
              sessions: [{ sessionId: sidOther, cwd: trustedDir, title: 'Other', updatedAt: '2026-12-29T00:00:00Z' }],
              nextCursor: '',
            };
          }
          if (cur === '') {
            if (emptyCursorMode === 'present-page2') {
              return {
                sessions: [{ sessionId: emptyCursorTargetSid, cwd: trustedDir, title: 'Found on P2', updatedAt: '2026-12-29T00:00:00Z' }],
                nextCursor: null,
              };
            }
            if (emptyCursorMode === 'repeat-empty') {
              return {
                sessions: [{ sessionId: sidOther, cwd: trustedDir, title: 'Other', updatedAt: '2026-12-29T00:00:00Z' }],
                nextCursor: '',
              };
            }
            if (emptyCursorMode === 'reject-page2') {
              throw new Error('ACP session/list error (-32602): Invalid cursor');
            }
            if (emptyCursorMode === 'absent-page2') {
              return {
                sessions: [{ sessionId: sidOther, cwd: trustedDir, title: 'Other', updatedAt: '2026-12-29T00:00:00Z' }],
                nextCursor: null,
              };
            }
          }
        }
        return { sessions: Array.from(acpSessions.values()).map((s) => ({ ...s })) };
      }
      if (method === 'session/load') {
        return {
          sessionId: String(params.sessionId || ''),
          modes: {
            currentModeId: 'default',
            availableModes: [
              { id: 'default', name: 'Default' },
              { id: 'plan', name: 'Plan' },
            ],
          },
          configOptions: [],
        };
      }
      if (method === 'session/close') {
        const sid = String(params.sessionId || '');
        const rpcErr = closeRpcErrBySid.get(sid);
        if (rpcErr) {
          throw await parseThroughRealAcpClient('session/close', rpcErr);
        }
        return {};
      }
      if (method === 'session/set_mode') {
        if (pauseSetModeOnce) {
          pauseSetModeOnce = false;
          await new Promise<void>((resolve) => {
            releasePausedSetMode = resolve;
            onSetModePaused?.();
          });
        }
        return {};
      }
      return {};
    }
  }

  const acp = new MockAcpR4();
  const realCliBridge = new CliBridge(config);
  const cliDeleteCalls: string[] = [];
  let cliTimeoutMode: 'none' | 'timeout-kept' | 'timeout-removed' = 'none';

  (realCliBridge as unknown as { execAgy: (args: string[]) => Promise<{ stdout: string; stderr: string }> }).execAgy =
    async (args: string[]) => {
      const sid = args[args.length - 1];
      cliDeleteCalls.push(sid);
      if (cliTimeoutMode === 'timeout-kept' || cliTimeoutMode === 'timeout-removed') {
        if (cliTimeoutMode === 'timeout-removed') acpSessions.delete(sid);
        const err = new Error('Command timed out') as Error & { killed?: boolean };
        err.killed = true;
        throw err;
      }
      acpSessions.delete(sid);
      return { stdout: '', stderr: '' };
    };

  const mgr = new SessionManager(acp as unknown as AcpClient, wsService, {
    initialMetaWaitMs: 0,
    attachments,
    sessionMeta: metaStore,
    deleteConversationFn: (sid) => realCliBridge.deleteConversation(sid),
    bootId: 'boot-rev-29-04',
  });

  const wsMsgs: ServerWsMessage[] = [];
  const fakeWs = {
    OPEN: 1,
    readyState: 1,
    send(raw: string) {
      wsMsgs.push(JSON.parse(raw) as ServerWsMessage);
    },
    on() {},
  } as unknown as WebSocket;
  mgr.registerSocket(fakeWs);

  const auth = new AuthService(config.authToken, 'off');
  const authHeaders = { Authorization: `Bearer ${config.authToken}`, 'Content-Type': 'application/json' };
  const app = express();
  app.use(express.json());
  app.use(
    '/api',
    createApiRouter({
      config,
      auth,
      acp: acp as unknown as AcpClient,
      cli: {
        getConversationSizes: async () => new Map<string, string>(),
        isMaintenanceBlocked: () => false,
      } as unknown as CliBridge,
      workspaces: wsService,
      sessions: mgr,
      attachments,
      updates: { isUpdating: () => false, isCliMaintenanceActive: () => false } as never,
      bootId: 'boot-rev-29-04',
    })
  );
  const srv = await new Promise<http.Server>((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const baseUrl = `http://127.0.0.1:${(srv.address() as { port: number }).port}/api`;

  try {
    // --- 第 03 轮 P2-01: Force reload with preserved subscribers while POST /mode RPC is in flight ---
    await mgr.loadOrGetSession(sidBusyOther, trustedDir, false);
    const busyState = (mgr as unknown as { sessions: Map<string, { isRunning: boolean }> }).sessions.get(sidBusyOther);
    assert.ok(busyState);
    busyState.isRunning = true;

    await mgr.loadOrGetSession(sidReloadMode, trustedDir, false);
    await mgr.subscribe(fakeWs, sidReloadMode, true);

    pauseSetModeOnce = true;
    const setModePausedReady = new Promise<void>((resolve) => {
      onSetModePaused = resolve;
    });
    const staleModePromise = fetch(`${baseUrl}/sessions/${sidReloadMode}/mode`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ modeId: 'plan' }),
    });
    await setModePausedReady;
    onSetModePaused = null;

    // Force reload while session/set_mode is paused -> preserves subscriber & returns default mode
    wsMsgs.length = 0;
    const reloadRes = await fetch(`${baseUrl}/sessions/${sidReloadMode}?reload=1`, {
      method: 'GET',
      headers: authHeaders,
    });
    assert.equal(reloadRes.status, 200);
    const reloadedSnap = (await reloadRes.json()) as { modes?: { currentModeId: string } };
    assert.equal(reloadedSnap.modes?.currentModeId, 'default');
    assert.equal(
      wsMsgs.some((m) => m.type === 'session_snapshot' && m.snapshot.sessionId === sidReloadMode && m.snapshot.modes?.currentModeId === 'default'),
      true,
      'P2-01: reload should push fresh default snapshot to preserved subscriber'
    );

    // Release old set_mode RPC -> POST returns 409 AND subscriber receives ZERO stale plan broadcast!
    wsMsgs.length = 0;
    (releasePausedSetMode as (() => void) | null)?.();
    releasePausedSetMode = null;
    const staleModeRes = await staleModePromise;
    assert.equal(staleModeRes.status, 409, 'P2-01: pre-reload POST /mode must return 409');
    assert.equal(
      wsMsgs.some(
        (m) => m.type === 'session_delta' && m.sessionId === sidReloadMode && m.patch.kind === 'metadata_update' && m.patch.modes
      ),
      false,
      'P2-01: 409 pre-reload POST /mode must NOT broadcast stale plan mode to subscriber'
    );
    assert.equal(mgr.getCachedSnapshot(sidReloadMode)?.modes?.currentModeId, 'default');

    // Fresh POST /mode after reload succeeds and broadcasts plan normally
    const freshModeRes = await fetch(`${baseUrl}/sessions/${sidReloadMode}/mode`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ modeId: 'plan' }),
    });
    assert.equal(freshModeRes.status, 200);
    assert.equal(
      wsMsgs.some(
        (m) =>
          m.type === 'session_delta' &&
          m.sessionId === sidReloadMode &&
          m.patch.kind === 'metadata_update' &&
          m.patch.modes?.currentModeId === 'plan'
      ),
      true,
      'P2-01: fresh POST /mode after reload must broadcast plan to preserved subscriber'
    );
    busyState.isRunning = false;

    // --- 第 01 轮 P1-01: Real AcpClient -32002 with conflicting data.sessionId / data.uri / message ID -> 503 ---
    for (const [sid, rpcErr, label] of [
      [sidAltData, { code: -32002, message: 'Resource not found', data: { sessionId: 'sample-alt' } }, 'data.sessionId conflict'],
      [sidUriData, { code: -32002, message: 'Resource not found', data: { uri: 'file:///fake/checkpoint.json' } }, 'data.uri resource'],
      [sidAltText, { code: -32002, message: 'Session not found: sample-alt' }, 'message sessionId conflict'],
    ] as const) {
      await mgr.loadOrGetSession(sid, trustedDir, false);
      await mgr.updateSessionMeta(sid, { title: `Keep ${label}`, pinned: true });
      const att = attachments.saveTextSync('keep', 'k.txt', 'text/plain', { workspacePath: trustedDir, sessionId: sid });
      assert.ok(att);
      closeRpcErrBySid.set(sid, rpcErr);
      wsMsgs.length = 0;

      const res = await fetch(`${baseUrl}/sessions/${sid}/permanent`, {
        method: 'DELETE',
        headers: authHeaders,
        body: JSON.stringify({ confirmSessionId: sid }),
      });
      assert.equal(res.status, 503, `P1-01 (${label}): must abort with 503`);
      assert.equal(cliDeleteCalls.includes(sid), false, `P1-01 (${label}): must NOT call CLI delete`);
      assert.notEqual(attachments.get(att.attachmentId), undefined, `P1-01 (${label}): attachment must remain`);
      assert.equal(metaStore.get(sid)?.title, `Keep ${label}`, `P1-01 (${label}): metadata must remain`);
      assert.equal(wsMsgs.some((m) => m.type === 'session_deleted' && m.sessionId === sid), false);
    }

    // Positive controls: plain -32002, matching data.sessionId, and matching message sessionId all proceed to delete
    for (const [sid, rpcErr, label] of [
      [sidPlain32002, { code: -32002, message: 'Resource not found' }, 'plain -32002'],
      [sidMatchData, { code: -32002, message: 'Resource not found', data: { sessionId: sidMatchData } }, 'matching data.sessionId'],
      [sidMatchText, { code: -32002, message: `Session not found: ${sidMatchText}` }, 'matching message sessionId'],
    ] as const) {
      await mgr.loadOrGetSession(sid, trustedDir, false);
      closeRpcErrBySid.set(sid, rpcErr);
      const res = await fetch(`${baseUrl}/sessions/${sid}/permanent`, {
        method: 'DELETE',
        headers: authHeaders,
        body: JSON.stringify({ confirmSessionId: sid }),
      });
      assert.equal(res.status, 200, `P1-01 (${label}): valid -32002 should proceed to delete`);
      assert.equal(cliDeleteCalls.includes(sid), true);
    }

    // --- 第 01 轮 P1-02: Explicit nextCursor: "" must be forwarded as opaque cursor (never treated as end-of-list) ---
    for (const [sid, mode, label] of [
      [sidEmptyCurPresent, 'present-page2', 'target present behind empty-string cursor'],
      [sidEmptyCurRepeat, 'repeat-empty', 'repeated empty-string cursor cycle'],
      [sidEmptyCurReject, 'reject-page2', 'empty-string cursor rejected on page 2'],
    ] as const) {
      await mgr.loadOrGetSession(sid, trustedDir, false);
      await mgr.updateSessionMeta(sid, { title: `Keep ${label}`, pinned: true });
      const att = attachments.saveTextSync('keep', 'e.txt', 'text/plain', { workspacePath: trustedDir, sessionId: sid });
      assert.ok(att);
      receivedCursors.length = 0;
      emptyCursorMode = mode;
      emptyCursorTargetSid = sid;
      cliTimeoutMode = 'timeout-kept';
      wsMsgs.length = 0;

      const res = await fetch(`${baseUrl}/sessions/${sid}/permanent`, {
        method: 'DELETE',
        headers: authHeaders,
        body: JSON.stringify({ confirmSessionId: sid }),
      });
      emptyCursorMode = 'none';
      cliTimeoutMode = 'none';

      assert.equal(res.status, 504, `P1-02 (${label}): must fail closed with 504`);
      assert.deepEqual(receivedCursors, [undefined, ''], `P1-02 (${label}): must forward "" cursor to page 2`);
      assert.notEqual(attachments.get(att.attachmentId), undefined);
      assert.equal(metaStore.get(sid)?.title, `Keep ${label}`);
      assert.equal(wsMsgs.some((m) => m.type === 'session_deleted' && m.sessionId === sid), false);
    }

    // Positive control: empty-string cursor followed by page 2 ending in nextCursor: null with target absent -> 200
    await mgr.loadOrGetSession(sidEmptyCurAbsent, trustedDir, false);
    receivedCursors.length = 0;
    emptyCursorMode = 'absent-page2';
    emptyCursorTargetSid = sidEmptyCurAbsent;
    cliTimeoutMode = 'timeout-removed';
    const resAbsent = await fetch(`${baseUrl}/sessions/${sidEmptyCurAbsent}/permanent`, {
      method: 'DELETE',
      headers: authHeaders,
      body: JSON.stringify({ confirmSessionId: sidEmptyCurAbsent }),
    });
    emptyCursorMode = 'none';
    cliTimeoutMode = 'none';
    assert.equal(resAbsent.status, 200, 'P1-02: clean 2-page scan via "" cursor ending in null must confirm deletion');
    assert.deepEqual(receivedCursors, [undefined, '']);
  } finally {
    (releasePausedSetMode as (() => void) | null)?.();
    attachments.dispose();
    srv.closeAllConnections?.();
    await new Promise<void>((resolve) => srv.close(() => resolve()));
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('REVIEW_20261229_05: quoted session ID conflicts, "Session is not loaded" auxiliary verb, and malformed close RPC errors', async () => {
  const { EventEmitter } = await import('node:events');
  const { AcpClient, AcpRpcError } = await import('../server/acp-client.js');
  const { CliBridge } = await import('../server/cli-bridge.js');
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-rev20261229-05-'));
  const trustedDir = path.join(tmpDir, 'ws-main');
  await fs.mkdir(trustedDir, { recursive: true });
  const settingsPath = path.join(tmpDir, 'settings.json');
  await fs.writeFile(settingsPath, JSON.stringify({ trustedWorkspaces: [trustedDir] }), 'utf8');

  const config: ServerConfig = {
    host: '127.0.0.1',
    port: 0,
    authToken: 'rev20261229-05-test-token-1234567890',
    authTokenFile: path.join(tmpDir, '.token'),
    authTokenGenerated: false,
    authTokenWeak: false,
    agyBin: 'agy',
    agySettingsPath: settingsPath,
    applyCliPermissions: false,
    extraWorkspaces: [],
    extraLogDirs: [],
    processPerSession: false,
    quotaCacheTtlMs: 300_000,
    updateCheckCacheTtlMs: 1_800_000,
    enableSelfUpdate: false,
    selfUpdateRestartMode: 'exit',
    projectRoot: tmpDir,
    childEnv: process.env,
    proxySummary: 'direct',
    allowedOrigins: [],
    trustProxy: 'off',
    authGlobalMaxFailures: 60,
    authGlobalWindowMs: 60_000,
  };
  const wsService = new WorkspaceService(config);
  const metaStore = new SessionMetaStore({ filePath: path.join(tmpDir, 'session-meta.json') });
  const attachments = new AttachmentStore();

  const parseThroughRealAcpClient = async (method: string, rawError: unknown): Promise<Error> => {
    const client = new AcpClient({ agyBin: 'agy' });
    const fakeStdin = {
      writable: true,
      write: (chunk: string) => {
        const parsed = JSON.parse(chunk.trim()) as { id: number };
        queueMicrotask(() => {
          (client as unknown as { handleStdoutLine: (line: string) => void }).handleStdoutLine(
            JSON.stringify({ jsonrpc: '2.0', id: parsed.id, error: rawError })
          );
        });
        return true;
      },
    };
    (client as unknown as { proc: unknown; connected: boolean }).proc = { stdin: fakeStdin, killed: false };
    (client as unknown as { connected: boolean }).connected = true;
    try {
      await client.request(method, { sessionId: 'target' }, 5_000);
      throw new Error('Expected AcpClient.request to reject');
    } catch (err) {
      assert.ok(err instanceof AcpRpcError, `Expected AcpRpcError from AcpClient, got ${String(err)}`);
      return err;
    }
  };

  // Direct parser type-validation checks for malformed JSON-RPC error objects
  const malformedObjMsg = await parseThroughRealAcpClient('session/close', {
    code: -32002,
    message: { text: 'Resource not found' },
    data: { sessionId: '11111111-1111-4111-8111-111111111111' },
  });
  assert.ok(malformedObjMsg instanceof AcpRpcError);
  assert.equal(malformedObjMsg.malformed, true);
  assert.equal(typeof malformedObjMsg.rpcMessage, 'string');

  const malformedStrCode = await parseThroughRealAcpClient('session/close', {
    code: '-32002',
    message: 'Resource not found',
  });
  assert.ok(malformedStrCode instanceof AcpRpcError);
  assert.equal(malformedStrCode.malformed, true);
  assert.equal(malformedStrCode.code, undefined);

  const malformedPrimitiveErr = await parseThroughRealAcpClient('session/close', 'boom');
  assert.ok(malformedPrimitiveErr instanceof AcpRpcError);
  assert.equal(malformedPrimitiveErr.malformed, true);

  const otherUuid = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
  const makeUuid = (idx: number) => `aaaaaaaa-aaaa-4aaa-8aaa-${String(idx).padStart(12, '0')}`;

  const acpSessions = new Map<string, { sessionId: string; cwd: string; title: string; updatedAt: string }>();
  const registerSession = (sid: string) => {
    acpSessions.set(sid, {
      sessionId: sid,
      cwd: trustedDir,
      title: `Session ${sid.slice(-4)}`,
      updatedAt: '2026-12-29T00:00:00Z',
    });
  };

  const closeQueueBySid = new Map<string, Array<unknown>>();
  const closeCountBySid = new Map<string, number>();

  class MockAcpR5 extends EventEmitter {
    getStatus() {
      return { connected: true, version: '1.6.4' };
    }
    getSessionCapabilities() {
      return { additionalDirectories: true, resume: true, fork: true };
    }
    notifyIfConnected() {
      return true;
    }
    async recycle() {}
    async request(method: string, params: Record<string, unknown> = {}) {
      if (method === 'session/list') {
        return { sessions: Array.from(acpSessions.values()).map((s) => ({ ...s })) };
      }
      if (method === 'session/load') {
        return {
          sessionId: String(params.sessionId || ''),
          modes: { currentModeId: 'default', availableModes: [{ id: 'default', name: 'Default' }] },
          configOptions: [],
        };
      }
      if (method === 'session/close') {
        const sid = String(params.sessionId || '');
        closeCountBySid.set(sid, (closeCountBySid.get(sid) ?? 0) + 1);
        const queue = closeQueueBySid.get(sid);
        if (queue && queue.length > 0) {
          const next = queue.length > 1 ? queue.shift() : queue[0];
          if (next !== 'OK') {
            throw await parseThroughRealAcpClient('session/close', next);
          }
        }
        return {};
      }
      return {};
    }
  }

  const acp = new MockAcpR5();
  const realCliBridge = new CliBridge(config);
  const cliDeleteCalls: string[] = [];
  (realCliBridge as unknown as { execAgy: (args: string[]) => Promise<{ stdout: string; stderr: string }> }).execAgy =
    async (args: string[]) => {
      const sid = args[args.length - 1];
      cliDeleteCalls.push(sid);
      acpSessions.delete(sid);
      return { stdout: '', stderr: '' };
    };

  // Use default maxIdleSessions (15) so loading 16 sessions triggers default idle eviction
  const mgr = new SessionManager(acp as unknown as AcpClient, wsService, {
    initialMetaWaitMs: 0,
    attachments,
    sessionMeta: metaStore,
    deleteConversationFn: (sid) => realCliBridge.deleteConversation(sid),
    bootId: 'boot-rev-29-05',
  });

  const wsMsgs: ServerWsMessage[] = [];
  const fakeWs = {
    OPEN: 1,
    readyState: 1,
    send(raw: string) {
      wsMsgs.push(JSON.parse(raw) as ServerWsMessage);
    },
    on() {},
  } as unknown as WebSocket;
  mgr.registerSocket(fakeWs);

  const auth = new AuthService(config.authToken, 'off');
  const authHeaders = { Authorization: `Bearer ${config.authToken}`, 'Content-Type': 'application/json' };
  const app = express();
  app.use(express.json());
  app.use(
    '/api',
    createApiRouter({
      config,
      auth,
      acp: acp as unknown as AcpClient,
      cli: {
        getConversationSizes: async () => new Map<string, string>(),
        isMaintenanceBlocked: () => false,
      } as unknown as CliBridge,
      workspaces: wsService,
      sessions: mgr,
      attachments,
      updates: { isUpdating: () => false, isCliMaintenanceActive: () => false } as never,
      bootId: 'boot-rev-29-05',
    })
  );
  const srv = await new Promise<http.Server>((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const baseUrl = `http://127.0.0.1:${(srv.address() as { port: number }).port}/api`;

  const unhandledRejections: unknown[] = [];
  const onUnhandledRejection = (reason: unknown) => {
    unhandledRejections.push(reason);
  };
  process.on('unhandledRejection', onUnhandledRejection);

  try {
    let nextIdx = 1;

    // --- 第 01 轮 P1-01: Conflicting UUID B with quotes, bare form, and trailing periods -> ALWAYS 503 ---
    const conflictMessages: Array<[string, string]> = [
      [`Unknown session ${otherUuid}`, 'bare B'],
      [`Unknown session "${otherUuid}"`, 'double-quoted B'],
      [`Unknown session '${otherUuid}'`, 'single-quoted B'],
      [`Unknown session "${otherUuid}".`, 'double-quoted B with trailing period'],
      [`Unknown session '${otherUuid}'.`, 'single-quoted B with trailing period'],
      [`Unknown session ${otherUuid}.`, 'bare B with trailing period'],
      [`No such session "${otherUuid}"`, 'no such double-quoted B'],
      [`Session "${otherUuid}" is not loaded`, 'inline double-quoted B'],
      [`Session not found: "${otherUuid}".`, 'colon double-quoted B with period'],
      [`Unknown session "${otherUuid}'`, 'mismatched quotes around B'],
    ];
    for (const [message, label] of conflictMessages) {
      const sidA = makeUuid(nextIdx++);
      registerSession(sidA);
      await mgr.loadOrGetSession(sidA, trustedDir, false);
      await mgr.updateSessionMeta(sidA, { title: `Keep ${label}`, pinned: true });
      const att = attachments.saveTextSync('keep', 'p1.txt', 'text/plain', { workspacePath: trustedDir, sessionId: sidA });
      assert.ok(att);
      closeQueueBySid.set(sidA, [{ code: -32002, message }]);
      wsMsgs.length = 0;

      const res = await fetch(`${baseUrl}/sessions/${sidA}/permanent`, {
        method: 'DELETE',
        headers: authHeaders,
        body: JSON.stringify({ confirmSessionId: sidA }),
      });
      assert.equal(res.status, 503, `P1-01 (${label}): must fail closed with 503`);
      assert.equal(cliDeleteCalls.includes(sidA), false, `P1-01 (${label}): must NOT call CLI delete`);
      assert.notEqual(attachments.get(att.attachmentId), undefined, `P1-01 (${label}): attachment must remain`);
      assert.equal(metaStore.get(sidA)?.title, `Keep ${label}`, `P1-01 (${label}): metadata must remain`);
      assert.equal(wsMsgs.some((m) => m.type === 'session_deleted' && m.sessionId === sidA), false);
      // Clean up loaded state via successful close before moving on
      closeQueueBySid.set(sidA, ['OK']);
      await mgr.closeSession(sidA);
    }

    // Positive controls for target UUID A (bare, quoted, trailing period) -> ALWAYS 200
    const matchingTemplates: Array<[(sid: string) => string, string]> = [
      [(sid) => `Unknown session ${sid}`, 'bare A'],
      [(sid) => `Unknown session "${sid}"`, 'double-quoted A'],
      [(sid) => `Unknown session '${sid}'`, 'single-quoted A'],
      [(sid) => `Unknown session "${sid}".`, 'double-quoted A with period'],
      [(sid) => `Unknown session '${sid}'.`, 'single-quoted A with period'],
      [(sid) => `Unknown session ${sid}.`, 'bare A with period'],
      [(sid) => `Session "${sid}" is not loaded`, 'inline double-quoted A'],
    ];
    for (const [buildMsg, label] of matchingTemplates) {
      const sidA = makeUuid(nextIdx++);
      registerSession(sidA);
      await mgr.loadOrGetSession(sidA, trustedDir, false);
      closeQueueBySid.set(sidA, [{ code: -32002, message: buildMsg(sidA) }]);
      const res = await fetch(`${baseUrl}/sessions/${sidA}/permanent`, {
        method: 'DELETE',
        headers: authHeaders,
        body: JSON.stringify({ confirmSessionId: sidA }),
      });
      assert.equal(res.status, 200, `P1-01 (${label}): matching target UUID A must proceed to delete`);
      assert.equal(cliDeleteCalls.includes(sidA), true);
    }

    // --- 本轮 P2-01: Matching data.sessionId + "Session not loaded" / "Session is not loaded" -> 200 ---
    for (const [message, label] of [
      ['Session not loaded', 'without is'],
      ['Session is not loaded', 'with is'],
      ['Session is not loaded.', 'with is and trailing period'],
      ['Close failed: Session is not loaded', 'prefixed with is'],
      ['Session was not found', 'with was'],
    ] as const) {
      const sidA = makeUuid(nextIdx++);
      registerSession(sidA);
      await mgr.loadOrGetSession(sidA, trustedDir, false);
      closeQueueBySid.set(sidA, [{ code: -32002, message, data: { sessionId: sidA } }]);
      const res = await fetch(`${baseUrl}/sessions/${sidA}/permanent`, {
        method: 'DELETE',
        headers: authHeaders,
        body: JSON.stringify({ confirmSessionId: sidA }),
      });
      assert.equal(res.status, 200, `P2-01 (${label}): matching data.sessionId with English auxiliary must succeed`);
      assert.equal(cliDeleteCalls.includes(sidA), true);
    }

    // Conflict guard still holds when data.sessionId conflicts or message names B alongside "is"
    for (const [rpcErrBuilder, label] of [
      [(_sid: string) => ({ code: -32002, message: 'Session is not loaded', data: { sessionId: otherUuid } }), 'is + conflicting data.sessionId'],
      [(sid: string) => ({ code: -32002, message: `Session "${otherUuid}" is not loaded`, data: { sessionId: sid } }), 'is + conflicting message UUID B'],
    ] as const) {
      const sidA = makeUuid(nextIdx++);
      registerSession(sidA);
      await mgr.loadOrGetSession(sidA, trustedDir, false);
      await mgr.updateSessionMeta(sidA, { title: `Guard ${label}` });
      closeQueueBySid.set(sidA, [rpcErrBuilder(sidA)]);
      const res = await fetch(`${baseUrl}/sessions/${sidA}/permanent`, {
        method: 'DELETE',
        headers: authHeaders,
        body: JSON.stringify({ confirmSessionId: sidA }),
      });
      assert.equal(res.status, 503, `P2-01 (${label}): genuine ID conflict must still return 503`);
      assert.equal(cliDeleteCalls.includes(sidA), false);
      assert.equal(metaStore.get(sidA)?.title, `Guard ${label}`);
      closeQueueBySid.set(sidA, ['OK']);
      await mgr.closeSession(sidA);
    }

    // --- 本轮 P2-02 (a): Default idle eviction (16 sessions) with malformed object message -> no crash, retry on delete -> 503 ---
    const evictBatch: string[] = [];
    for (let i = 0; i < 16; i += 1) {
      const sid = makeUuid(100 + i);
      evictBatch.push(sid);
      registerSession(sid);
    }
    const sidEvicted = evictBatch[0];
    const malformedCloseErr = {
      code: -32002,
      message: { text: 'Resource not found' },
      data: { sessionId: sidEvicted },
    };
    closeQueueBySid.set(sidEvicted, [malformedCloseErr, malformedCloseErr]);
    await mgr.loadOrGetSession(sidEvicted, trustedDir, false);
    await mgr.updateSessionMeta(sidEvicted, { title: 'Keep Evicted Malformed', pinned: true });
    const attEvict = attachments.saveTextSync('keep-evict', 'evict.txt', 'text/plain', {
      workspacePath: trustedDir,
      sessionId: sidEvicted,
    });
    assert.ok(attEvict);

    for (let i = 1; i < 16; i += 1) {
      await mgr.loadOrGetSession(evictBatch[i], trustedDir, false);
    }
    // Wait for background eviction close promise to settle
    await new Promise((r) => setTimeout(r, 40));
    assert.deepEqual(unhandledRejections, [], 'P2-02: idle eviction with malformed close error must NOT cause unhandledRejection');
    assert.equal(closeCountBySid.get(sidEvicted), 1, 'P2-02: idle eviction should have issued first session/close');

    wsMsgs.length = 0;
    const delAfterEvict = await fetch(`${baseUrl}/sessions/${sidEvicted}/permanent`, {
      method: 'DELETE',
      headers: authHeaders,
      body: JSON.stringify({ confirmSessionId: sidEvicted }),
    });
    assert.equal(delAfterEvict.status, 503, 'P2-02: delete after malformed eviction close must retry and fail closed with 503');
    assert.equal(closeCountBySid.get(sidEvicted), 2, 'P2-02: delete must retry session/close because failure flag was persisted');
    assert.equal(cliDeleteCalls.includes(sidEvicted), false);
    assert.notEqual(attachments.get(attEvict.attachmentId), undefined);
    assert.equal(metaStore.get(sidEvicted)?.title, 'Keep Evicted Malformed');
    assert.equal(wsMsgs.some((m) => m.type === 'session_deleted' && m.sessionId === sidEvicted), false);

    // Once ACP returns a valid -32002 on retry, permanent delete succeeds
    closeQueueBySid.set(sidEvicted, [{ code: -32002, message: 'Session is not loaded', data: { sessionId: sidEvicted } }]);
    const delAfterEvictRecovered = await fetch(`${baseUrl}/sessions/${sidEvicted}/permanent`, {
      method: 'DELETE',
      headers: authHeaders,
      body: JSON.stringify({ confirmSessionId: sidEvicted }),
    });
    assert.equal(delAfterEvictRecovered.status, 200);
    assert.equal(closeCountBySid.get(sidEvicted), 3);
    assert.equal(cliDeleteCalls.includes(sidEvicted), true);

    // --- 本轮 P2-02 (b): Normal closeSession with malformed error must NOT 500 and MUST persist close-failure flag ---
    const sidNormalClose = makeUuid(200);
    registerSession(sidNormalClose);
    await mgr.loadOrGetSession(sidNormalClose, trustedDir, false);
    await mgr.updateSessionMeta(sidNormalClose, { title: 'Keep After Malformed Close', pinned: true });
    const malformedForClose = {
      code: -32002,
      message: { text: 'Resource not found' },
      data: { sessionId: sidNormalClose },
    };
    closeQueueBySid.set(sidNormalClose, [malformedForClose, malformedForClose]);

    const normalCloseRes = await fetch(`${baseUrl}/sessions/${sidNormalClose}`, {
      method: 'DELETE',
      headers: authHeaders,
    });
    assert.equal(normalCloseRes.status, 200, 'P2-02: normal close with malformed RPC error must not crash with 500');
    assert.equal(closeCountBySid.get(sidNormalClose), 1);

    wsMsgs.length = 0;
    const permAfterNormalClose = await fetch(`${baseUrl}/sessions/${sidNormalClose}/permanent`, {
      method: 'DELETE',
      headers: authHeaders,
      body: JSON.stringify({ confirmSessionId: sidNormalClose }),
    });
    assert.equal(permAfterNormalClose.status, 503, 'P2-02: permanent delete after malformed normal close must retry and return 503');
    assert.equal(closeCountBySid.get(sidNormalClose), 2, 'P2-02: permanent delete must NOT skip session/close retry');
    assert.equal(cliDeleteCalls.includes(sidNormalClose), false);
    assert.equal(metaStore.get(sidNormalClose)?.title, 'Keep After Malformed Close');
    assert.equal(wsMsgs.some((m) => m.type === 'session_deleted' && m.sessionId === sidNormalClose), false);
    assert.deepEqual(unhandledRejections, []);
  } finally {
    process.off('unhandledRejection', onUnhandledRejection);
    attachments.dispose();
    srv.closeAllConnections?.();
    await new Promise<void>((resolve) => srv.close(() => resolve()));
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('REVIEW_20261229_06: JSON-RPC missing/contradictory result+error responses and status-word-agnostic session ID conflict detection', async () => {
  const { EventEmitter } = await import('node:events');
  const { AcpClient, AcpRpcError } = await import('../server/acp-client.js');
  const { CliBridge } = await import('../server/cli-bridge.js');
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-rev20261229-06-'));
  const trustedDir = path.join(tmpDir, 'ws-main');
  await fs.mkdir(trustedDir, { recursive: true });
  const settingsPath = path.join(tmpDir, 'settings.json');
  await fs.writeFile(settingsPath, JSON.stringify({ trustedWorkspaces: [trustedDir] }), 'utf8');

  const config: ServerConfig = {
    host: '127.0.0.1',
    port: 0,
    authToken: 'rev20261229-06-test-token-1234567890',
    authTokenFile: path.join(tmpDir, '.token'),
    authTokenGenerated: false,
    authTokenWeak: false,
    agyBin: 'agy',
    agySettingsPath: settingsPath,
    applyCliPermissions: false,
    extraWorkspaces: [],
    extraLogDirs: [],
    processPerSession: false,
    quotaCacheTtlMs: 300_000,
    updateCheckCacheTtlMs: 1_800_000,
    enableSelfUpdate: false,
    selfUpdateRestartMode: 'exit',
    projectRoot: tmpDir,
    childEnv: process.env,
    proxySummary: 'direct',
    allowedOrigins: [],
    trustProxy: 'off',
    authGlobalMaxFailures: 60,
    authGlobalWindowMs: 60_000,
  };
  const wsService = new WorkspaceService(config);
  const metaStore = new SessionMetaStore({ filePath: path.join(tmpDir, 'session-meta.json') });
  const attachments = new AttachmentStore();

  // Sends a raw JSON-RPC response frame (arbitrary combination of result/error fields) through real AcpClient.request
  const runRawAcpCloseFrame = async (
    sessionId: string,
    frameBody: Record<string, unknown>
  ): Promise<unknown> => {
    const client = new AcpClient({ agyBin: 'agy' });
    const fakeStdin = {
      writable: true,
      write: (chunk: string) => {
        const parsed = JSON.parse(chunk.trim()) as { id: number };
        queueMicrotask(() => {
          (client as unknown as { handleStdoutLine: (line: string) => void }).handleStdoutLine(
            JSON.stringify({ jsonrpc: '2.0', id: parsed.id, ...frameBody })
          );
        });
        return true;
      },
    };
    (client as unknown as { proc: unknown; connected: boolean }).proc = { stdin: fakeStdin, killed: false };
    (client as unknown as { connected: boolean }).connected = true;
    return client.request('session/close', { sessionId }, 5_000);
  };

  // Direct AcpClient framing checks for missing result/error and contradictory result+error
  await assert.rejects(
    () => runRawAcpCloseFrame('target', {}),
    (err: unknown) => err instanceof AcpRpcError && err.malformed === true
  );
  await assert.rejects(
    () =>
      runRawAcpCloseFrame('target', {
        result: {},
        error: { code: -32002, message: 'Resource not found' },
      }),
    (err: unknown) => err instanceof AcpRpcError && err.malformed === true
  );
  await assert.rejects(
    () =>
      runRawAcpCloseFrame('target', {
        result: null,
        error: { code: -32002, message: 'Resource not found' },
      }),
    (err: unknown) => err instanceof AcpRpcError && err.malformed === true
  );
  assert.deepEqual(await runRawAcpCloseFrame('target', { result: {} }), {});

  const otherUuid = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
  const makeUuid = (idx: number) => `dddddddd-dddd-4ddd-8ddd-${String(idx).padStart(12, '0')}`;

  const acpSessions = new Map<string, { sessionId: string; cwd: string; title: string; updatedAt: string }>();
  const registerSession = (sid: string) => {
    acpSessions.set(sid, {
      sessionId: sid,
      cwd: trustedDir,
      title: `Session ${sid.slice(-4)}`,
      updatedAt: '2026-12-29T00:00:00Z',
    });
  };

  const closeFramesBySid = new Map<string, Array<Record<string, unknown>>>();
  const closeCountBySid = new Map<string, number>();

  class MockAcpR6 extends EventEmitter {
    getStatus() {
      return { connected: true, version: '1.6.4' };
    }
    getSessionCapabilities() {
      return { additionalDirectories: true, resume: true, fork: true };
    }
    notifyIfConnected() {
      return true;
    }
    async recycle() {}
    async request(method: string, params: Record<string, unknown> = {}) {
      if (method === 'session/list') {
        return { sessions: Array.from(acpSessions.values()).map((s) => ({ ...s })) };
      }
      if (method === 'session/load') {
        return {
          sessionId: String(params.sessionId || ''),
          modes: { currentModeId: 'default', availableModes: [{ id: 'default', name: 'Default' }] },
          configOptions: [],
        };
      }
      if (method === 'session/close') {
        const sid = String(params.sessionId || '');
        closeCountBySid.set(sid, (closeCountBySid.get(sid) ?? 0) + 1);
        const queue = closeFramesBySid.get(sid);
        const frame = queue && queue.length > 0 ? (queue.length > 1 ? queue.shift()! : queue[0]) : { result: {} };
        return runRawAcpCloseFrame(sid, frame);
      }
      return {};
    }
  }

  const acp = new MockAcpR6();
  const realCliBridge = new CliBridge(config);
  const cliDeleteCalls: string[] = [];
  (realCliBridge as unknown as { execAgy: (args: string[]) => Promise<{ stdout: string; stderr: string }> }).execAgy =
    async (args: string[]) => {
      const sid = args[args.length - 1];
      cliDeleteCalls.push(sid);
      acpSessions.delete(sid);
      return { stdout: '', stderr: '' };
    };

  const mgr = new SessionManager(acp as unknown as AcpClient, wsService, {
    initialMetaWaitMs: 0,
    attachments,
    sessionMeta: metaStore,
    deleteConversationFn: (sid) => realCliBridge.deleteConversation(sid),
    bootId: 'boot-rev-29-06',
  });

  const wsMsgs: ServerWsMessage[] = [];
  const fakeWs = {
    OPEN: 1,
    readyState: 1,
    send(raw: string) {
      wsMsgs.push(JSON.parse(raw) as ServerWsMessage);
    },
    on() {},
  } as unknown as WebSocket;
  mgr.registerSocket(fakeWs);

  const auth = new AuthService(config.authToken, 'off');
  const authHeaders = { Authorization: `Bearer ${config.authToken}`, 'Content-Type': 'application/json' };
  const app = express();
  app.use(express.json());
  app.use(
    '/api',
    createApiRouter({
      config,
      auth,
      acp: acp as unknown as AcpClient,
      cli: {
        getConversationSizes: async () => new Map<string, string>(),
        isMaintenanceBlocked: () => false,
      } as unknown as CliBridge,
      workspaces: wsService,
      sessions: mgr,
      attachments,
      updates: { isUpdating: () => false, isCliMaintenanceActive: () => false } as never,
      bootId: 'boot-rev-29-06',
    })
  );
  const srv = await new Promise<http.Server>((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const baseUrl = `http://127.0.0.1:${(srv.address() as { port: number }).port}/api`;

  try {
    let nextIdx = 1;

    // --- 1) Direct permanent delete: malformed frames + status-word-agnostic B conflicts -> ALWAYS 503 ---
    const directFailCases: Array<[Record<string, unknown>, string]> = [
      [{}, 'missing both result and error'],
      [{ result: {}, error: { code: -32002, message: 'Resource not found' } }, 'contradictory result + -32002 error'],
      [{ result: null, error: { code: -32002, message: 'Resource not found' } }, 'contradictory null result + -32002 error'],
      [{ error: { code: -32002, message: `Session "${otherUuid}" is not active` } }, 'quoted B is not active'],
      [{ error: { code: -32002, message: `Session "${otherUuid}" is already closed` } }, 'quoted B is already closed'],
      [{ error: { code: -32002, message: `Session '${otherUuid}' is not active.` } }, 'single-quoted B is not active.'],
      [{ error: { code: -32002, message: `Session ${otherUuid} is already closed` } }, 'bare B is already closed'],
      [{ error: { code: -32002, message: 'Session "sample-alt" is not active' } }, 'non-UUID slug B is not active'],
      [{ error: { code: -32002, message: 'Session sample-alt is already closed' } }, 'bare slug B is already closed'],
      [{ error: { code: -32002, message: `Session is not active: "${otherUuid}"` } }, 'colon suffix quoted B is not active'],
      [{ error: { code: -32002, message: `Session ("${otherUuid}") is already closed` } }, 'parenthesized quoted B is already closed'],
    ];

    for (const [frame, label] of directFailCases) {
      const sidA = makeUuid(nextIdx++);
      registerSession(sidA);
      await mgr.loadOrGetSession(sidA, trustedDir, false);
      await mgr.updateSessionMeta(sidA, { title: `Keep ${label}`, pinned: true });
      const att = attachments.saveTextSync('keep', 'r6.txt', 'text/plain', { workspacePath: trustedDir, sessionId: sidA });
      assert.ok(att);
      closeFramesBySid.set(sidA, [frame]);
      wsMsgs.length = 0;

      const res = await fetch(`${baseUrl}/sessions/${sidA}/permanent`, {
        method: 'DELETE',
        headers: authHeaders,
        body: JSON.stringify({ confirmSessionId: sidA }),
      });
      assert.equal(res.status, 503, `R6 direct (${label}): must fail closed with 503`);
      assert.equal(cliDeleteCalls.includes(sidA), false, `R6 direct (${label}): must NOT call CLI delete`);
      assert.notEqual(attachments.get(att.attachmentId), undefined, `R6 direct (${label}): attachment must remain`);
      assert.equal(metaStore.get(sidA)?.title, `Keep ${label}`, `R6 direct (${label}): metadata must remain`);
      assert.equal(wsMsgs.some((m) => m.type === 'session_deleted' && m.sessionId === sidA), false);

      // Clean recovery after valid close response
      closeFramesBySid.set(sidA, [{ result: {} }]);
      const recovered = await fetch(`${baseUrl}/sessions/${sidA}/permanent`, {
        method: 'DELETE',
        headers: authHeaders,
        body: JSON.stringify({ confirmSessionId: sidA }),
      });
      assert.equal(recovered.status, 200, `R6 direct (${label}): valid retry response must allow deletion`);
      assert.equal(cliDeleteCalls.includes(sidA), true);
    }

    // --- 2) Normal close followed by permanent delete: failure flag persisted -> retry -> 503 -> recover 200 ---
    const closeThenDeleteCases: Array<[Record<string, unknown>, string]> = [
      [{}, 'missing both result and error'],
      [{ result: {}, error: { code: -32002, message: 'Resource not found' } }, 'contradictory result + -32002 error'],
      [{ error: { code: -32002, message: `Session "${otherUuid}" is not active` } }, 'quoted B is not active'],
      [{ error: { code: -32002, message: `Session "${otherUuid}" is already closed` } }, 'quoted B is already closed'],
    ];

    for (const [frame, label] of closeThenDeleteCases) {
      const sidA = makeUuid(nextIdx++);
      registerSession(sidA);
      await mgr.loadOrGetSession(sidA, trustedDir, false);
      await mgr.updateSessionMeta(sidA, { title: `CloseKeep ${label}`, pinned: true });
      closeFramesBySid.set(sidA, [frame, frame, { result: {} }]);

      const normalCloseRes = await fetch(`${baseUrl}/sessions/${sidA}`, {
        method: 'DELETE',
        headers: authHeaders,
      });
      assert.equal(normalCloseRes.status, 200, `R6 close-then-del (${label}): normal close must not throw 500`);
      assert.equal(closeCountBySid.get(sidA), 1);

      wsMsgs.length = 0;
      const permBlocked = await fetch(`${baseUrl}/sessions/${sidA}/permanent`, {
        method: 'DELETE',
        headers: authHeaders,
        body: JSON.stringify({ confirmSessionId: sidA }),
      });
      assert.equal(permBlocked.status, 503, `R6 close-then-del (${label}): permanent delete must retry and return 503`);
      assert.equal(closeCountBySid.get(sidA), 2, `R6 close-then-del (${label}): must NOT skip session/close retry`);
      assert.equal(cliDeleteCalls.includes(sidA), false);
      assert.equal(metaStore.get(sidA)?.title, `CloseKeep ${label}`);
      assert.equal(wsMsgs.some((m) => m.type === 'session_deleted' && m.sessionId === sidA), false);

      // Next attempt receives valid `{ result: {} }` and proceeds to delete
      const permRecovered = await fetch(`${baseUrl}/sessions/${sidA}/permanent`, {
        method: 'DELETE',
        headers: authHeaders,
        body: JSON.stringify({ confirmSessionId: sidA }),
      });
      assert.equal(permRecovered.status, 200, `R6 close-then-del (${label}): valid recovery must succeed`);
      assert.equal(closeCountBySid.get(sidA), 3);
      assert.equal(cliDeleteCalls.includes(sidA), true);
    }

    // --- 3) Positive controls: valid empty result, ID-less phrases, and matching A with new status wording -> 200 ---
    const positiveCases: Array<[(sid: string) => Record<string, unknown>, string]> = [
      [() => ({ result: {} }), 'valid empty result'],
      [() => ({ error: { code: -32002, message: 'Session is not active' } }), 'ID-less Session is not active'],
      [() => ({ error: { code: -32002, message: 'Session is already closed' } }), 'ID-less Session is already closed'],
      [
        (sid) => ({ error: { code: -32002, message: 'Close failed: Session is not active', data: { sessionId: sid } } }),
        'prefixed ID-less is not active + matching data.sessionId',
      ],
      [
        (sid) => ({ error: { code: -32002, message: `Session "${sid}" is not active` } }),
        'matching quoted A is not active',
      ],
      [
        (sid) => ({ error: { code: -32002, message: `Session "${sid}" is already closed` } }),
        'matching quoted A is already closed',
      ],
      [
        (sid) => ({ error: { code: -32002, message: `Session ${sid} is already closed.` } }),
        'matching bare A is already closed.',
      ],
      [
        (sid) => ({ error: { code: -32002, message: `Session is not active: "${sid}"` } }),
        'colon suffix matching quoted A is not active',
      ],
    ];

    for (const [buildFrame, label] of positiveCases) {
      const sidA = makeUuid(nextIdx++);
      registerSession(sidA);
      await mgr.loadOrGetSession(sidA, trustedDir, false);
      closeFramesBySid.set(sidA, [buildFrame(sidA)]);
      const res = await fetch(`${baseUrl}/sessions/${sidA}/permanent`, {
        method: 'DELETE',
        headers: authHeaders,
        body: JSON.stringify({ confirmSessionId: sidA }),
      });
      assert.equal(res.status, 200, `R6 positive (${label}): valid close response must allow delete`);
      assert.equal(cliDeleteCalls.includes(sidA), true);
    }
  } finally {
    attachments.dispose();
    srv.closeAllConnections?.();
    await new Promise<void>((resolve) => srv.close(() => resolve()));
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('REVIEW_20261229_07: diagnostic request/trace IDs in close errors do not trigger false session conflicts', async () => {
  const { EventEmitter } = await import('node:events');
  const { AcpClient } = await import('../server/acp-client.js');
  const { CliBridge } = await import('../server/cli-bridge.js');
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-rev20261229-07-'));
  const trustedDir = path.join(tmpDir, 'ws-main');
  await fs.mkdir(trustedDir, { recursive: true });
  const settingsPath = path.join(tmpDir, 'settings.json');
  await fs.writeFile(settingsPath, JSON.stringify({ trustedWorkspaces: [trustedDir] }), 'utf8');

  const config: ServerConfig = {
    host: '127.0.0.1',
    port: 0,
    authToken: 'rev20261229-07-test-token-1234567890',
    authTokenFile: path.join(tmpDir, '.token'),
    authTokenGenerated: false,
    authTokenWeak: false,
    agyBin: 'agy',
    agySettingsPath: settingsPath,
    applyCliPermissions: false,
    extraWorkspaces: [],
    extraLogDirs: [],
    processPerSession: false,
    quotaCacheTtlMs: 300_000,
    updateCheckCacheTtlMs: 1_800_000,
    enableSelfUpdate: false,
    selfUpdateRestartMode: 'exit',
    projectRoot: tmpDir,
    childEnv: process.env,
    proxySummary: 'direct',
    allowedOrigins: [],
    trustProxy: 'off',
    authGlobalMaxFailures: 60,
    authGlobalWindowMs: 60_000,
  };
  const wsService = new WorkspaceService(config);
  const metaStore = new SessionMetaStore({ filePath: path.join(tmpDir, 'session-meta.json') });
  const attachments = new AttachmentStore();

  const runRawAcpCloseFrame = async (
    sessionId: string,
    frameBody: Record<string, unknown>
  ): Promise<unknown> => {
    const client = new AcpClient({ agyBin: 'agy' });
    const fakeStdin = {
      writable: true,
      write: (chunk: string) => {
        const parsed = JSON.parse(chunk.trim()) as { id: number };
        queueMicrotask(() => {
          (client as unknown as { handleStdoutLine: (line: string) => void }).handleStdoutLine(
            JSON.stringify({ jsonrpc: '2.0', id: parsed.id, ...frameBody })
          );
        });
        return true;
      },
    };
    (client as unknown as { proc: unknown; connected: boolean }).proc = { stdin: fakeStdin, killed: false };
    (client as unknown as { connected: boolean }).connected = true;
    return client.request('session/close', { sessionId }, 5_000);
  };

  const diagUuidR = 'ffffffff-ffff-4fff-8fff-ffffffffffff';
  const conflictUuidB = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
  const makeUuid = (idx: number) => `abababab-abab-4aba-8aba-${String(idx).padStart(12, '0')}`;

  const acpSessions = new Map<string, { sessionId: string; cwd: string; title: string; updatedAt: string }>();
  const registerSession = (sid: string) => {
    acpSessions.set(sid, {
      sessionId: sid,
      cwd: trustedDir,
      title: `Session ${sid.slice(-4)}`,
      updatedAt: '2026-12-29T00:00:00Z',
    });
  };
  const closeFrameBySid = new Map<string, Record<string, unknown>>();

  class MockAcpR7 extends EventEmitter {
    getStatus() {
      return { connected: true, version: '1.6.4' };
    }
    getSessionCapabilities() {
      return { additionalDirectories: true, resume: true, fork: true };
    }
    notifyIfConnected() {
      return true;
    }
    async recycle() {}
    async request(method: string, params: Record<string, unknown> = {}) {
      if (method === 'session/list') {
        return { sessions: Array.from(acpSessions.values()).map((s) => ({ ...s })) };
      }
      if (method === 'session/load') {
        return {
          sessionId: String(params.sessionId || ''),
          modes: { currentModeId: 'default', availableModes: [{ id: 'default', name: 'Default' }] },
          configOptions: [],
        };
      }
      if (method === 'session/close') {
        const sid = String(params.sessionId || '');
        const frame = closeFrameBySid.get(sid) ?? { result: {} };
        return runRawAcpCloseFrame(sid, frame);
      }
      return {};
    }
  }

  const acp = new MockAcpR7();
  const realCliBridge = new CliBridge(config);
  const cliDeleteCalls: string[] = [];
  (realCliBridge as unknown as { execAgy: (args: string[]) => Promise<{ stdout: string; stderr: string }> }).execAgy =
    async (args: string[]) => {
      const sid = args[args.length - 1];
      cliDeleteCalls.push(sid);
      acpSessions.delete(sid);
      return { stdout: '', stderr: '' };
    };

  const mgr = new SessionManager(acp as unknown as AcpClient, wsService, {
    initialMetaWaitMs: 0,
    attachments,
    sessionMeta: metaStore,
    deleteConversationFn: (sid) => realCliBridge.deleteConversation(sid),
    bootId: 'boot-rev-29-07',
  });

  const wsMsgs: ServerWsMessage[] = [];
  const fakeWs = {
    OPEN: 1,
    readyState: 1,
    send(raw: string) {
      wsMsgs.push(JSON.parse(raw) as ServerWsMessage);
    },
    on() {},
  } as unknown as WebSocket;
  mgr.registerSocket(fakeWs);

  const auth = new AuthService(config.authToken, 'off');
  const authHeaders = { Authorization: `Bearer ${config.authToken}`, 'Content-Type': 'application/json' };
  const app = express();
  app.use(express.json());
  app.use(
    '/api',
    createApiRouter({
      config,
      auth,
      acp: acp as unknown as AcpClient,
      cli: {
        getConversationSizes: async () => new Map<string, string>(),
        isMaintenanceBlocked: () => false,
      } as unknown as CliBridge,
      workspaces: wsService,
      sessions: mgr,
      attachments,
      updates: { isUpdating: () => false, isCliMaintenanceActive: () => false } as never,
      bootId: 'boot-rev-29-07',
    })
  );
  const srv = await new Promise<http.Server>((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const baseUrl = `http://127.0.0.1:${(srv.address() as { port: number }).port}/api`;

  try {
    let nextIdx = 1;

    // 1) Matching A + independent diagnostic request/trace UUID R in various formats -> ALWAYS 200
    const diagnosticAllowedCases: Array<[(sidA: string) => string, string]> = [
      [(sidA) => `Session "${sidA}" is not active.`, 'no diagnostic suffix'],
      [(sidA) => `Session "${sidA}" is not active. RequestID: ${diagUuidR}`, 'RequestID: R'],
      [(sidA) => `Session "${sidA}" is not active. trace_id: ${diagUuidR}`, 'trace_id: R'],
      [(sidA) => `Session "${sidA}" is not active. Request ID: ${diagUuidR}`, 'Request ID: R'],
      [(sidA) => `Session "${sidA}" is not active. Request-ID: ${diagUuidR}`, 'Request-ID: R'],
      [(sidA) => `Session "${sidA}" is not active. Trace ID: ${diagUuidR}`, 'Trace ID: R'],
      [(sidA) => `Session "${sidA}" is not active. {"requestId":"${diagUuidR}"}`, 'JSON {"requestId":"R"}'],
      [() => `Session is not active (Request ID: ${diagUuidR})`, 'parenthesized Request ID: R'],
      [() => `Session is not active (Request-ID=${diagUuidR})`, 'parenthesized Request-ID=R'],
      [() => `Session is not active (Trace ID: ${diagUuidR})`, 'parenthesized Trace ID: R'],
      [() => `Session is not active ({"requestId":"${diagUuidR}"})`, 'parenthesized JSON requestId'],
    ];

    for (const [buildMessage, label] of diagnosticAllowedCases) {
      const sidA = makeUuid(nextIdx++);
      registerSession(sidA);
      await mgr.loadOrGetSession(sidA, trustedDir, false);
      closeFrameBySid.set(sidA, {
        error: {
          code: -32002,
          message: buildMessage(sidA),
          data: { sessionId: sidA },
        },
      });
      const res = await fetch(`${baseUrl}/sessions/${sidA}/permanent`, {
        method: 'DELETE',
        headers: authHeaders,
        body: JSON.stringify({ confirmSessionId: sidA }),
      });
      assert.equal(res.status, 200, `R7 P2-01 (${label}): diagnostic field must NOT cause false 503`);
      assert.equal(cliDeleteCalls.includes(sidA), true);
    }

    // 2) Genuine session conflicts alongside diagnostic UUID R -> ALWAYS 503
    const genuineConflictCases: Array<[(sidA: string) => Record<string, unknown>, string]> = [
      [
        (sidA) => ({
          error: {
            code: -32002,
            message: `Session "${conflictUuidB}" is not active. Request ID: ${diagUuidR}`,
            data: { sessionId: sidA },
          },
        }),
        'body session B conflict + Request ID: R',
      ],
      [
        (sidA) => ({
          error: {
            code: -32002,
            message: `Session "${conflictUuidB}" is already closed. {"requestId":"${diagUuidR}"}`,
            data: { sessionId: sidA },
          },
        }),
        'body session B already closed + JSON requestId',
      ],
      [
        (sidA) => ({
          error: {
            code: -32002,
            message: `Session is not active ({"sessionId":"${conflictUuidB}","requestId":"${diagUuidR}"})`,
            data: { sessionId: sidA },
          },
        }),
        'JSON sessionId B conflict alongside requestId R',
      ],
      [
        (sidA) => ({
          error: {
            code: -32002,
            message: `Session "${sidA}" is not active. Request ID: ${diagUuidR}`,
            data: { sessionId: conflictUuidB },
          },
        }),
        'structured data.sessionId B conflict alongside Request ID: R',
      ],
    ];

    for (const [buildFrame, label] of genuineConflictCases) {
      const sidA = makeUuid(nextIdx++);
      registerSession(sidA);
      await mgr.loadOrGetSession(sidA, trustedDir, false);
      await mgr.updateSessionMeta(sidA, { title: `Keep ${label}`, pinned: true });
      const att = attachments.saveTextSync('keep', 'r7.txt', 'text/plain', { workspacePath: trustedDir, sessionId: sidA });
      assert.ok(att);
      closeFrameBySid.set(sidA, buildFrame(sidA));
      wsMsgs.length = 0;

      const res = await fetch(`${baseUrl}/sessions/${sidA}/permanent`, {
        method: 'DELETE',
        headers: authHeaders,
        body: JSON.stringify({ confirmSessionId: sidA }),
      });
      assert.equal(res.status, 503, `R7 P2-01 (${label}): genuine conflict must still return 503`);
      assert.equal(cliDeleteCalls.includes(sidA), false);
      assert.notEqual(attachments.get(att.attachmentId), undefined);
      assert.equal(metaStore.get(sidA)?.title, `Keep ${label}`);
      assert.equal(wsMsgs.some((m) => m.type === 'session_deleted' && m.sessionId === sidA), false);
    }
  } finally {
    attachments.dispose();
    srv.closeAllConnections?.();
    await new Promise<void>((resolve) => srv.close(() => resolve()));
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('REVIEW_20261229_08: session-scoped "with ID" / "for ID" / "by ID" clauses catch conflicts without false-positiving diagnostic IDs', async () => {
  const { EventEmitter } = await import('node:events');
  const { AcpClient } = await import('../server/acp-client.js');
  const { CliBridge } = await import('../server/cli-bridge.js');
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-rev20261229-08-'));
  const trustedDir = path.join(tmpDir, 'ws-main');
  await fs.mkdir(trustedDir, { recursive: true });
  const settingsPath = path.join(tmpDir, 'settings.json');
  await fs.writeFile(settingsPath, JSON.stringify({ trustedWorkspaces: [trustedDir] }), 'utf8');

  const config: ServerConfig = {
    host: '127.0.0.1',
    port: 0,
    authToken: 'rev20261229-08-test-token-1234567890',
    authTokenFile: path.join(tmpDir, '.token'),
    authTokenGenerated: false,
    authTokenWeak: false,
    agyBin: 'agy',
    agySettingsPath: settingsPath,
    applyCliPermissions: false,
    extraWorkspaces: [],
    extraLogDirs: [],
    processPerSession: false,
    quotaCacheTtlMs: 300_000,
    updateCheckCacheTtlMs: 1_800_000,
    enableSelfUpdate: false,
    selfUpdateRestartMode: 'exit',
    projectRoot: tmpDir,
    childEnv: process.env,
    proxySummary: 'direct',
    allowedOrigins: [],
    trustProxy: 'off',
    authGlobalMaxFailures: 60,
    authGlobalWindowMs: 60_000,
  };
  const wsService = new WorkspaceService(config);
  const metaStore = new SessionMetaStore({ filePath: path.join(tmpDir, 'session-meta.json') });
  const attachments = new AttachmentStore();

  const runRawAcpCloseFrame = async (
    sessionId: string,
    frameBody: Record<string, unknown>
  ): Promise<unknown> => {
    const client = new AcpClient({ agyBin: 'agy' });
    const fakeStdin = {
      writable: true,
      write: (chunk: string) => {
        const parsed = JSON.parse(chunk.trim()) as { id: number };
        queueMicrotask(() => {
          (client as unknown as { handleStdoutLine: (line: string) => void }).handleStdoutLine(
            JSON.stringify({ jsonrpc: '2.0', id: parsed.id, ...frameBody })
          );
        });
        return true;
      },
    };
    (client as unknown as { proc: unknown; connected: boolean }).proc = { stdin: fakeStdin, killed: false };
    (client as unknown as { connected: boolean }).connected = true;
    return client.request('session/close', { sessionId }, 5_000);
  };

  const conflictUuidB = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
  const diagUuidR = 'ffffffff-ffff-4fff-8fff-ffffffffffff';
  const makeUuid = (idx: number) => `cdcdcdcd-cdcd-4cdc-8cdc-${String(idx).padStart(12, '0')}`;

  const acpSessions = new Map<string, { sessionId: string; cwd: string; title: string; updatedAt: string }>();
  const registerSession = (sid: string) => {
    acpSessions.set(sid, {
      sessionId: sid,
      cwd: trustedDir,
      title: `Session ${sid.slice(-4)}`,
      updatedAt: '2026-12-29T00:00:00Z',
    });
  };
  const closeQueueBySid = new Map<string, Array<Record<string, unknown>>>();
  const closeCountBySid = new Map<string, number>();

  class MockAcpR8 extends EventEmitter {
    getStatus() {
      return { connected: true, version: '1.6.4' };
    }
    getSessionCapabilities() {
      return { additionalDirectories: true, resume: true, fork: true };
    }
    notifyIfConnected() {
      return true;
    }
    async recycle() {}
    async request(method: string, params: Record<string, unknown> = {}) {
      if (method === 'session/list') {
        return { sessions: Array.from(acpSessions.values()).map((s) => ({ ...s })) };
      }
      if (method === 'session/load') {
        return {
          sessionId: String(params.sessionId || ''),
          modes: { currentModeId: 'default', availableModes: [{ id: 'default', name: 'Default' }] },
          configOptions: [],
        };
      }
      if (method === 'session/close') {
        const sid = String(params.sessionId || '');
        closeCountBySid.set(sid, (closeCountBySid.get(sid) ?? 0) + 1);
        const queue = closeQueueBySid.get(sid);
        const frame = queue && queue.length > 0 ? (queue.length > 1 ? queue.shift()! : queue[0]) : { result: {} };
        return runRawAcpCloseFrame(sid, frame);
      }
      return {};
    }
  }

  const acp = new MockAcpR8();
  const realCliBridge = new CliBridge(config);
  const cliDeleteCalls: string[] = [];
  (realCliBridge as unknown as { execAgy: (args: string[]) => Promise<{ stdout: string; stderr: string }> }).execAgy =
    async (args: string[]) => {
      const sid = args[args.length - 1];
      cliDeleteCalls.push(sid);
      acpSessions.delete(sid);
      return { stdout: '', stderr: '' };
    };

  const mgr = new SessionManager(acp as unknown as AcpClient, wsService, {
    initialMetaWaitMs: 0,
    attachments,
    sessionMeta: metaStore,
    deleteConversationFn: (sid) => realCliBridge.deleteConversation(sid),
    bootId: 'boot-rev-29-08',
  });

  const wsMsgs: ServerWsMessage[] = [];
  const fakeWs = {
    OPEN: 1,
    readyState: 1,
    send(raw: string) {
      wsMsgs.push(JSON.parse(raw) as ServerWsMessage);
    },
    on() {},
  } as unknown as WebSocket;
  mgr.registerSocket(fakeWs);

  const auth = new AuthService(config.authToken, 'off');
  const authHeaders = { Authorization: `Bearer ${config.authToken}`, 'Content-Type': 'application/json' };
  const app = express();
  app.use(express.json());
  app.use(
    '/api',
    createApiRouter({
      config,
      auth,
      acp: acp as unknown as AcpClient,
      cli: {
        getConversationSizes: async () => new Map<string, string>(),
        isMaintenanceBlocked: () => false,
      } as unknown as CliBridge,
      workspaces: wsService,
      sessions: mgr,
      attachments,
      updates: { isUpdating: () => false, isCliMaintenanceActive: () => false } as never,
      bootId: 'boot-rev-29-08',
    })
  );
  const srv = await new Promise<http.Server>((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const baseUrl = `http://127.0.0.1:${(srv.address() as { port: number }).port}/api`;

  try {
    let nextIdx = 1;

    // 1) Direct permanent delete: "with ID" / "for ID" / "by ID" pointing to B (with or without matching data.sessionId) -> 503, then recover -> 200
    const directConflictCases: Array<[(sidA: string) => Record<string, unknown>, string]> = [
      [() => ({ error: { code: -32002, message: `Session with ID ${conflictUuidB} not found` } }), 'Session with ID B not found (no data)'],
      [() => ({ error: { code: -32002, message: `No session found with ID ${conflictUuidB}` } }), 'No session found with ID B (no data)'],
      [
        () => ({ error: { code: -32002, message: `Session with ID "${conflictUuidB}" not found. Request ID: ${diagUuidR}` } }),
        'Session with ID "B" not found. Request ID: R (no data)',
      ],
      [
        (sidA) => ({
          error: { code: -32002, message: `Session with ID ${conflictUuidB} not found`, data: { sessionId: sidA } },
        }),
        'Session with ID B not found + matching data.sessionId A',
      ],
      [
        (sidA) => ({
          error: { code: -32002, message: `No session found with ID ${conflictUuidB}`, data: { sessionId: sidA } },
        }),
        'No session found with ID B + matching data.sessionId A',
      ],
      [
        () => ({ error: { code: -32002, message: `Session with ID '${conflictUuidB}' is not active.` } }),
        'single-quoted Session with ID B is not active.',
      ],
      [
        () => ({ error: { code: -32002, message: `No session found by ID "${conflictUuidB}". Trace ID: ${diagUuidR}` } }),
        'No session found by ID "B". Trace ID: R',
      ],
      [() => ({ error: { code: -32002, message: `Session not found for ID ${conflictUuidB}` } }), 'Session not found for ID B'],
    ];

    for (const [buildFrame, label] of directConflictCases) {
      const sidA = makeUuid(nextIdx++);
      registerSession(sidA);
      await mgr.loadOrGetSession(sidA, trustedDir, false);
      await mgr.updateSessionMeta(sidA, { title: `Keep ${label}`, pinned: true });
      const att = attachments.saveTextSync('keep', 'r8.txt', 'text/plain', { workspacePath: trustedDir, sessionId: sidA });
      assert.ok(att);
      closeQueueBySid.set(sidA, [buildFrame(sidA), { result: {} }]);
      wsMsgs.length = 0;

      const blocked = await fetch(`${baseUrl}/sessions/${sidA}/permanent`, {
        method: 'DELETE',
        headers: authHeaders,
        body: JSON.stringify({ confirmSessionId: sidA }),
      });
      assert.equal(blocked.status, 503, `R8 direct (${label}): must fail closed with 503`);
      assert.equal(cliDeleteCalls.filter((id) => id === sidA).length, 0);
      assert.notEqual(attachments.get(att.attachmentId), undefined);
      assert.equal(metaStore.get(sidA)?.title, `Keep ${label}`);
      assert.equal(wsMsgs.some((m) => m.type === 'session_deleted' && m.sessionId === sidA), false);

      // Once conflict clears, permanent delete runs exactly once
      const recovered = await fetch(`${baseUrl}/sessions/${sidA}/permanent`, {
        method: 'DELETE',
        headers: authHeaders,
        body: JSON.stringify({ confirmSessionId: sidA }),
      });
      assert.equal(recovered.status, 200, `R8 direct (${label}): recovery must succeed`);
      assert.equal(cliDeleteCalls.filter((id) => id === sidA).length, 1);
    }

    // 2) Normal close followed by permanent delete: close failure flag persisted -> retry -> 503 -> recover 200
    const closeThenDeleteMessages: Array<[string, string]> = [
      [`Session with ID ${conflictUuidB} not found`, 'Session with ID B not found'],
      [`No session found with ID ${conflictUuidB}`, 'No session found with ID B'],
      [`Session with ID "${conflictUuidB}" not found. Request ID: ${diagUuidR}`, 'Session with ID "B" + Request ID: R'],
    ];

    for (const [message, label] of closeThenDeleteMessages) {
      const sidA = makeUuid(nextIdx++);
      registerSession(sidA);
      await mgr.loadOrGetSession(sidA, trustedDir, false);
      await mgr.updateSessionMeta(sidA, { title: `CloseKeep ${label}`, pinned: true });
      const errFrame = { error: { code: -32002, message } };
      closeQueueBySid.set(sidA, [errFrame, errFrame, { result: {} }]);

      const normalCloseRes = await fetch(`${baseUrl}/sessions/${sidA}`, {
        method: 'DELETE',
        headers: authHeaders,
      });
      assert.equal(normalCloseRes.status, 200);
      assert.equal(closeCountBySid.get(sidA), 1);

      wsMsgs.length = 0;
      const permBlocked = await fetch(`${baseUrl}/sessions/${sidA}/permanent`, {
        method: 'DELETE',
        headers: authHeaders,
        body: JSON.stringify({ confirmSessionId: sidA }),
      });
      assert.equal(permBlocked.status, 503, `R8 close-then-del (${label}): must retry close and return 503`);
      assert.equal(closeCountBySid.get(sidA), 2, `R8 close-then-del (${label}): must NOT skip session/close retry`);
      assert.equal(cliDeleteCalls.filter((id) => id === sidA).length, 0);
      assert.equal(metaStore.get(sidA)?.title, `CloseKeep ${label}`);
      assert.equal(wsMsgs.some((m) => m.type === 'session_deleted' && m.sessionId === sidA), false);

      const permRecovered = await fetch(`${baseUrl}/sessions/${sidA}/permanent`, {
        method: 'DELETE',
        headers: authHeaders,
        body: JSON.stringify({ confirmSessionId: sidA }),
      });
      assert.equal(permRecovered.status, 200);
      assert.equal(closeCountBySid.get(sidA), 3);
      assert.equal(cliDeleteCalls.filter((id) => id === sidA).length, 1);
    }

    // 3) Positive controls: matching A with "with ID" / "by ID" and unrelated "with Request ID: R" -> ALWAYS 200
    const positiveCases: Array<[(sidA: string) => string, string]> = [
      [(sidA) => `Session with ID ${sidA} not found`, 'Session with ID A not found'],
      [(sidA) => `No session found with ID ${sidA}`, 'No session found with ID A'],
      [(sidA) => `Session with ID "${sidA}" not found. Request ID: ${diagUuidR}`, 'Session with ID "A" + Request ID: R'],
      [(sidA) => `No session found by ID "${sidA}". Trace ID: ${diagUuidR}`, 'No session found by ID "A" + Trace ID: R'],
      [() => `Session is not active with Request ID: ${diagUuidR}`, 'Session is not active with Request ID: R'],
    ];

    for (const [buildMsg, label] of positiveCases) {
      const sidA = makeUuid(nextIdx++);
      registerSession(sidA);
      await mgr.loadOrGetSession(sidA, trustedDir, false);
      closeQueueBySid.set(sidA, [{ error: { code: -32002, message: buildMsg(sidA) } }]);
      const res = await fetch(`${baseUrl}/sessions/${sidA}/permanent`, {
        method: 'DELETE',
        headers: authHeaders,
        body: JSON.stringify({ confirmSessionId: sidA }),
      });
      assert.equal(res.status, 200, `R8 positive (${label}): matching target A or diagnostic suffix must succeed`);
      assert.equal(cliDeleteCalls.filter((id) => id === sidA).length, 1);
    }
  } finally {
    attachments.dispose();
    srv.closeAllConnections?.();
    await new Promise<void>((resolve) => srv.close(() => resolve()));
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});
