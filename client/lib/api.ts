import type {
  AcpModesState,
  AppearanceConfig,
  AppearanceResponse,
  AttachmentMeta,
  ChatMessage,
  CliCommandResult,
  ClientWsMessage,
  DeleteSessionResponse,
  FilePreviewResponse,
  ForkSessionRequest,
  ForkSessionResponse,
  GitStatusSummary,
  McpListResponse,
  McpToggleResponse,
  PluginToggleResponse,
  PromptSnippet,
  PromptSnippetsResponse,
  ServerWsMessage,
  SessionMetaPatchRequest,
  SessionMetaUpdateResponse,
  SessionMessagesPage,
  SessionOutlineResponse,
  SessionSearchResponse,
  SessionSearchScope,
  SessionSnapshot,
  SessionSummary,
  SystemStatus,
  ToolCallItem,
  UpdateCheckResponse,
  UpdateJobStatus,
  UpdateStartResponse,
  UsageSummary,
  WorkspaceFilesSearchResponse,
  WorkspaceTreeResponse,
} from '@shared/protocol';

export class ApiError extends Error {
  readonly status: number;
  readonly logs?: string;
  readonly persisted?: boolean;
  constructor(message: string, status: number, logs?: string, persisted?: boolean) {
    super(message);
    this.status = status;
    this.logs = logs;
    this.persisted = persisted;
  }
}

function parseJsonOrErrorBody(text: string, status: number): unknown {
  if (!text) return {};
  try {
    return JSON.parse(text);
  } catch {
    const looksHtml = /^\s*<(?:!doctype|html|head|body)\b/i.test(text);
    return {
      error: looksHtml
        ? status === 404
          ? '服务端接口不存在（请确认后端服务已重启更新）'
          : `服务端返回异常页面 (HTTP ${status})`
        : text.slice(0, 300),
    };
  }
}

async function fetchJson<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, {
    credentials: 'same-origin',
    ...init,
    headers: {
      'Content-Type': 'application/json',
      ...(init?.headers || {}),
    },
  });
  const text = await res.text();
  const data = parseJsonOrErrorBody(text, res.status);
  if (!res.ok) {
    const msg =
      data && typeof data === 'object' && 'error' in data
        ? String((data as { error: unknown }).error)
        : `HTTP ${res.status}`;
    const logs =
      data && typeof data === 'object' && 'logs' in data && typeof (data as { logs: unknown }).logs === 'string'
        ? (data as { logs: string }).logs
        : undefined;
    const persisted =
      data && typeof data === 'object' && 'persisted' in data && typeof (data as { persisted: unknown }).persisted === 'boolean'
        ? (data as { persisted: boolean }).persisted
        : undefined;
    throw new ApiError(msg, res.status, logs, persisted);
  }
  return data as T;
}

export const api = {
  checkAuth: (signal?: AbortSignal) =>
    fetchJson<{ authenticated: boolean }>('/api/auth/me', signal ? { signal } : undefined),
  login: (token: string) =>
    fetchJson<{ ok: boolean }>('/api/auth/login', {
      method: 'POST',
      body: JSON.stringify({ token }),
    }),
  logout: async (
    scope: 'current' | 'all' = 'current',
    timeoutMs = 10_000,
    signal?: AbortSignal
  ): Promise<{ ok: boolean; scope?: 'current' | 'all' }> => {
    const controller = new AbortController();
    let timedOut = false;
    const timer = window.setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, timeoutMs);
    const onExternalAbort = () => controller.abort();
    if (signal) {
      if (signal.aborted) {
        controller.abort();
      } else {
        signal.addEventListener('abort', onExternalAbort, { once: true });
      }
    }
    try {
      return await fetchJson<{ ok: boolean; scope?: 'current' | 'all' }>('/api/auth/logout', {
        method: 'POST',
        body: JSON.stringify({ scope }),
        signal: controller.signal,
      });
    } catch (err) {
      if (err instanceof DOMException && err.name === 'AbortError' && timedOut) {
        throw new Error(
          scope === 'all'
            ? '退出所有设备请求超时，未能确认服务端已完成全局撤销（请检查网络后重试）'
            : '退出请求超时，未能确认服务端已撤销本次会话（请检查网络后重试）',
          { cause: err }
        );
      }
      throw err;
    } finally {
      window.clearTimeout(timer);
      signal?.removeEventListener('abort', onExternalAbort);
    }
  },
  getStatus: (signal?: AbortSignal) =>
    fetchJson<SystemStatus>('/api/status', signal ? { signal } : undefined),
  getUsage: (refresh = false) =>
    fetchJson<UsageSummary>(`/api/usage${refresh ? '?refresh=1' : ''}`),
  getConfig: () =>
    fetchJson<{ settingsPath: string; settings: Record<string, unknown> }>('/api/config'),
  getSnippets: () => fetchJson<PromptSnippetsResponse>('/api/snippets'),
  saveSnippets: (snippets: PromptSnippet[]) =>
    fetchJson<PromptSnippetsResponse>('/api/snippets', {
      method: 'PUT',
      body: JSON.stringify({ snippets }),
    }),
  getAppearance: () => fetchJson<AppearanceResponse>('/api/appearance'),
  saveAppearance: (config: AppearanceConfig) =>
    fetchJson<AppearanceResponse>('/api/appearance', {
      method: 'PUT',
      body: JSON.stringify({ config }),
    }),
  runCliCommand: (cmd: string, refresh = false, source?: 'cli') => {
    const params = new URLSearchParams();
    if (refresh) params.set('refresh', '1');
    if (source === 'cli') params.set('source', 'cli');
    const qs = params.toString();
    return fetchJson<CliCommandResult>(
      `/api/cli/${encodeURIComponent(cmd)}${qs ? `?${qs}` : ''}`
    );
  },
  setPluginEnabled: async (
    name: string,
    enabled: boolean,
    timeoutMs = 20_000
  ): Promise<PluginToggleResponse> => {
    const controller = new AbortController();
    const timer = window.setTimeout(() => controller.abort(), timeoutMs);
    try {
      return await fetchJson<PluginToggleResponse>(
        `/api/plugins/${encodeURIComponent(name)}/${enabled ? 'enable' : 'disable'}`,
        {
          method: 'POST',
          signal: controller.signal,
        }
      );
    } catch (err) {
      if (err instanceof DOMException && err.name === 'AbortError') {
        throw new Error(enabled ? '启用插件超时，请刷新确认状态' : '停用插件超时，请刷新确认状态', {
          cause: err,
        });
      }
      throw err;
    } finally {
      window.clearTimeout(timer);
    }
  },
  listMcpServers: async (refresh = false, timeoutMs = 20_000): Promise<McpListResponse> => {
    const controller = new AbortController();
    const timer = window.setTimeout(() => controller.abort(), timeoutMs);
    try {
      return await fetchJson<McpListResponse>(`/api/mcp${refresh ? '?refresh=1' : ''}`, {
        signal: controller.signal,
      });
    } catch (err) {
      if (err instanceof DOMException && err.name === 'AbortError') {
        throw new Error('读取 MCP 服务器列表超时，请稍后重试', { cause: err });
      }
      throw err;
    } finally {
      window.clearTimeout(timer);
    }
  },
  setMcpServerEnabled: async (
    name: string,
    enabled: boolean,
    timeoutMs = 20_000
  ): Promise<McpToggleResponse> => {
    const controller = new AbortController();
    const timer = window.setTimeout(() => controller.abort(), timeoutMs);
    try {
      return await fetchJson<McpToggleResponse>(
        `/api/mcp/${encodeURIComponent(name)}/${enabled ? 'enable' : 'disable'}`,
        {
          method: 'POST',
          signal: controller.signal,
        }
      );
    } catch (err) {
      if (err instanceof DOMException && err.name === 'AbortError') {
        throw new Error(enabled ? '启用 MCP 服务器超时，请刷新确认状态' : '停用 MCP 服务器超时，请刷新确认状态', {
          cause: err,
        });
      }
      throw err;
    } finally {
      window.clearTimeout(timer);
    }
  },
  listSessions: (workspace?: string, refresh = false) => {
    const params = new URLSearchParams();
    if (workspace) params.set('workspace', workspace);
    if (refresh) params.set('refresh', '1');
    const qs = params.toString();
    return fetchJson<{ sessions: SessionSummary[]; bootId?: string }>(`/api/sessions${qs ? `?${qs}` : ''}`);
  },
  createSession: (
    cwd: string,
    prefs?: { model?: string; thoughtLevel?: string; mode?: string; additionalDirectories?: string[] },
    clientRequestId?: string
  ) =>
    fetchJson<SessionSnapshot>('/api/sessions', {
      method: 'POST',
      body: JSON.stringify({
        cwd,
        ...(prefs || {}),
        ...(clientRequestId ? { clientRequestId } : {}),
      }),
    }),
  updateSessionDirectories: async (
    sessionId: string,
    additionalDirectories: string[],
    timeoutMs = 30_000
  ): Promise<SessionSnapshot> => {
    const controller = new AbortController();
    const timer = window.setTimeout(() => controller.abort(), timeoutMs);
    try {
      return await fetchJson<SessionSnapshot>(
        `/api/sessions/${encodeURIComponent(sessionId)}/directories`,
        {
          method: 'PUT',
          body: JSON.stringify({ additionalDirectories }),
          signal: controller.signal,
        }
      );
    } catch (err) {
      if (err instanceof DOMException && err.name === 'AbortError') {
        throw new Error('更新会话附加目录超时，请稍后重试', { cause: err });
      }
      throw err;
    } finally {
      window.clearTimeout(timer);
    }
  },
  updateSessionMeta: async (
    sessionId: string,
    patch: SessionMetaPatchRequest,
    timeoutMs = 15_000
  ): Promise<SessionMetaUpdateResponse> => {
    const controller = new AbortController();
    const timer = window.setTimeout(() => controller.abort(), timeoutMs);
    try {
      return await fetchJson<SessionMetaUpdateResponse>(
        `/api/sessions/${encodeURIComponent(sessionId)}/meta`,
        {
          method: 'PATCH',
          body: JSON.stringify(patch),
          signal: controller.signal,
        }
      );
    } catch (err) {
      if (err instanceof DOMException && err.name === 'AbortError') {
        throw new Error('更新会话信息超时，请稍后重试', { cause: err });
      }
      throw err;
    } finally {
      window.clearTimeout(timer);
    }
  },
  deleteSession: async (
    sessionId: string,
    confirmSessionId: string,
    timeoutMs = 35_000
  ): Promise<DeleteSessionResponse> => {
    const controller = new AbortController();
    const timer = window.setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await fetchJson<Partial<DeleteSessionResponse>>(
        `/api/sessions/${encodeURIComponent(sessionId)}/permanent`,
        {
          method: 'DELETE',
          body: JSON.stringify({ confirmSessionId }),
          signal: controller.signal,
        }
      );
      if (!res || res.ok !== true || res.deleted !== true || res.sessionId !== sessionId) {
        throw new Error('服务端未确认永久删除结果（可能版本过旧或不兼容），请升级或重启服务端后重试');
      }
      return res as DeleteSessionResponse;
    } catch (err) {
      if (err instanceof DOMException && err.name === 'AbortError') {
        throw new Error('删除会话超时，请刷新列表确认实际状态', { cause: err });
      }
      throw err;
    } finally {
      window.clearTimeout(timer);
    }
  },
  forkSession: (
    sessionId: string,
    payload: ForkSessionRequest = {},
    limit: number | 'auto' | 'auto-desktop' = 'auto'
  ) => {
    const params = new URLSearchParams();
    if (limit === 'auto' || limit === 'auto-desktop') {
      params.set('limit', limit);
    } else if (typeof limit === 'number' && limit >= 0) {
      params.set('limit', String(limit));
    }
    const qs = params.toString();
    return fetchJson<ForkSessionResponse>(
      `/api/sessions/${encodeURIComponent(sessionId)}/fork${qs ? `?${qs}` : ''}`,
      {
        method: 'POST',
        body: JSON.stringify(payload),
      }
    );
  },
  loadSession: (
    sessionId: string,
    cwd?: string,
    reload = false,
    prefs?: { model?: string; thoughtLevel?: string },
    limit: number | 'auto' | 'auto-desktop' = 'auto'
  ) => {
    const params = new URLSearchParams();
    if (cwd) params.set('cwd', cwd);
    if (reload) params.set('reload', '1');
    if (prefs?.model) params.set('model', prefs.model);
    if (prefs?.thoughtLevel) params.set('thoughtLevel', prefs.thoughtLevel);
    if (limit === 'auto' || limit === 'auto-desktop') {
      params.set('limit', limit);
    } else if (typeof limit === 'number' && limit >= 0) {
      params.set('limit', String(limit));
    }
    const qs = params.toString();
    return fetchJson<SessionSnapshot>(
      `/api/sessions/${encodeURIComponent(sessionId)}${qs ? `?${qs}` : ''}`
    );
  },
  getOlderMessages: (sessionId: string, before: string, limit = 10, cwd?: string) => {
    const params = new URLSearchParams({ before, limit: String(limit) });
    if (cwd) params.set('cwd', cwd);
    return fetchJson<SessionMessagesPage>(
      `/api/sessions/${encodeURIComponent(sessionId)}/messages?${params.toString()}`
    );
  },
  getNewerMessages: (sessionId: string, after: string, limit = 10, cwd?: string) => {
    const params = new URLSearchParams({ after, limit: String(limit) });
    if (cwd) params.set('cwd', cwd);
    return fetchJson<SessionMessagesPage>(
      `/api/sessions/${encodeURIComponent(sessionId)}/messages?${params.toString()}`
    );
  },
  getMessagesUntil: (
    sessionId: string,
    before: string,
    until: string,
    opts?: { after?: string; cwd?: string; signal?: AbortSignal }
  ) => {
    const params = new URLSearchParams({ until });
    if (before) params.set('before', before);
    if (opts?.after) params.set('after', opts.after);
    if (opts?.cwd) params.set('cwd', opts.cwd);
    return fetchJson<SessionMessagesPage>(
      `/api/sessions/${encodeURIComponent(sessionId)}/messages?${params.toString()}`,
      opts?.signal ? { signal: opts.signal } : undefined
    );
  },
  getSessionOutline: (sessionId: string, cwd?: string, signal?: AbortSignal) => {
    const qs = cwd ? `?cwd=${encodeURIComponent(cwd)}` : '';
    return fetchJson<SessionOutlineResponse>(
      `/api/sessions/${encodeURIComponent(sessionId)}/outline${qs}`,
      signal ? { signal } : undefined
    );
  },
  searchSessionMessages: (
    sessionId: string,
    q: string,
    opts?: { scope?: SessionSearchScope; limit?: number; cwd?: string; signal?: AbortSignal }
  ) => {
    const params = new URLSearchParams({ q });
    if (opts?.scope && opts.scope !== 'all') params.set('scope', opts.scope);
    if (typeof opts?.limit === 'number' && opts.limit > 0) params.set('limit', String(opts.limit));
    if (opts?.cwd) params.set('cwd', opts.cwd);
    return fetchJson<SessionSearchResponse>(
      `/api/sessions/${encodeURIComponent(sessionId)}/search?${params.toString()}`,
      opts?.signal ? { signal: opts.signal } : undefined
    );
  },
  getToolCallDetail: (sessionId: string, toolCallId: string, cwd?: string) => {
    const qs = cwd ? `?cwd=${encodeURIComponent(cwd)}` : '';
    return fetchJson<{ tool: ToolCallItem }>(
      `/api/sessions/${encodeURIComponent(sessionId)}/tools/${encodeURIComponent(toolCallId)}${qs}`
    );
  },
  sendPrompt: async (
    sessionId: string,
    payload: {
      text: string;
      attachmentIds?: string[];
      cwd?: string;
      preferredConfig?: { model?: string; thoughtLevel?: string };
      preferredMode?: string;
      clientMessageId?: string;
    },
    timeoutMs = 45_000,
    externalSignal?: AbortSignal
  ): Promise<{ ok: true; message: ChatMessage; reloaded?: boolean; stateVersion?: number; bootId?: string }> => {
    const controller = new AbortController();
    let timedOut = false;
    const onExternalAbort = () => controller.abort();
    if (externalSignal) {
      if (externalSignal.aborted) {
        controller.abort();
      } else {
        externalSignal.addEventListener('abort', onExternalAbort, { once: true });
      }
    }
    const timer = window.setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, timeoutMs);
    try {
      return await fetchJson<{
        ok: true;
        message: ChatMessage;
        reloaded?: boolean;
        stateVersion?: number;
        bootId?: string;
      }>(
        `/api/sessions/${encodeURIComponent(sessionId)}/prompt`,
        {
          method: 'POST',
          body: JSON.stringify(payload),
          signal: controller.signal,
        }
      );
    } catch (err) {
      if (err instanceof DOMException && err.name === 'AbortError') {
        if (timedOut) {
          throw new Error('发送超时，服务器未响应（内容已保留，请检查网络后重试）', { cause: err });
        }
        throw err;
      }
      throw err;
    } finally {
      window.clearTimeout(timer);
      externalSignal?.removeEventListener('abort', onExternalAbort);
    }
  },
  setMode: async (
    sessionId: string,
    modeId: string,
    timeoutMs = 15_000
  ): Promise<{ ok: true; modes: AcpModesState | null }> => {
    const controller = new AbortController();
    const timer = window.setTimeout(() => controller.abort(), timeoutMs);
    try {
      return await fetchJson<{ ok: true; modes: AcpModesState | null }>(
        `/api/sessions/${encodeURIComponent(sessionId)}/mode`,
        {
          method: 'POST',
          body: JSON.stringify({ modeId }),
          signal: controller.signal,
        }
      );
    } catch (err) {
      if (err instanceof DOMException && err.name === 'AbortError') {
        throw new Error('切换会话模式超时，请稍后重试', { cause: err });
      }
      throw err;
    } finally {
      window.clearTimeout(timer);
    }
  },
  cancelTurn: async (sessionId: string, timeoutMs = 15_000): Promise<{ ok: true }> => {
    const controller = new AbortController();
    const timer = window.setTimeout(() => controller.abort(), timeoutMs);
    try {
      return await fetchJson<{ ok: true }>(
        `/api/sessions/${encodeURIComponent(sessionId)}/cancel`,
        { method: 'POST', signal: controller.signal }
      );
    } catch (err) {
      if (err instanceof DOMException && err.name === 'AbortError') {
        throw new Error('中断请求超时，请检查网络后重试', { cause: err });
      }
      throw err;
    } finally {
      window.clearTimeout(timer);
    }
  },
  respondPermission: async (
    sessionId: string,
    requestId: string,
    outcome: 'selected' | 'cancelled',
    optionId?: string,
    timeoutMs = 15_000
  ): Promise<{ ok: true; resolved: boolean }> => {
    const controller = new AbortController();
    const timer = window.setTimeout(() => controller.abort(), timeoutMs);
    try {
      return await fetchJson<{ ok: true; resolved: boolean }>(
        `/api/sessions/${encodeURIComponent(sessionId)}/permissions/${encodeURIComponent(requestId)}`,
        {
          method: 'POST',
          body: JSON.stringify({ outcome, optionId }),
          signal: controller.signal,
        }
      );
    } catch (err) {
      if (err instanceof DOMException && err.name === 'AbortError') {
        throw new Error('权限响应超时，请检查网络后重试', { cause: err });
      }
      throw err;
    } finally {
      window.clearTimeout(timer);
    }
  },
  respondElicitation: async (
    sessionId: string,
    requestId: string,
    action: 'accept' | 'decline' | 'cancel',
    content?: Record<string, unknown>,
    timeoutMs = 15_000
  ): Promise<{ ok: true; resolved: boolean }> => {
    const controller = new AbortController();
    const timer = window.setTimeout(() => controller.abort(), timeoutMs);
    try {
      return await fetchJson<{ ok: true; resolved: boolean }>(
        `/api/sessions/${encodeURIComponent(sessionId)}/elicitations/${encodeURIComponent(requestId)}`,
        {
          method: 'POST',
          body: JSON.stringify({ action, content }),
          signal: controller.signal,
        }
      );
    } catch (err) {
      if (err instanceof DOMException && err.name === 'AbortError') {
        throw new Error('回答提交超时，请检查网络后重试', { cause: err });
      }
      throw err;
    } finally {
      window.clearTimeout(timer);
    }
  },
  uploadAttachment: async (file: File, timeoutMs = 60_000, workspacePath?: string): Promise<AttachmentMeta> => {
    const controller = new AbortController();
    const timer = window.setTimeout(() => controller.abort(), timeoutMs);
    try {
      const headers: Record<string, string> = {
        'Content-Type': 'application/octet-stream',
        'X-File-Name': encodeURIComponent(file.name || 'attachment'),
        'X-File-Mime': file.type || 'application/octet-stream',
      };
      if (workspacePath?.trim()) {
        headers['X-Workspace-Path'] = encodeURIComponent(workspacePath.trim());
      }
      const res = await fetch('/api/uploads', {
        method: 'POST',
        credentials: 'same-origin',
        signal: controller.signal,
        headers,
        body: file,
      });
      const text = await res.text();
      const data = parseJsonOrErrorBody(text, res.status);
      if (!res.ok) {
        const msg =
          data && typeof data === 'object' && 'error' in data
            ? String((data as { error: unknown }).error)
            : `上传失败 (HTTP ${res.status})`;
        throw new ApiError(msg, res.status);
      }
      return data as AttachmentMeta;
    } catch (err) {
      if (err instanceof DOMException && err.name === 'AbortError') {
        throw new Error('附件上传超时，请检查网络后重试', { cause: err });
      }
      throw err;
    } finally {
      window.clearTimeout(timer);
    }
  },
  getAttachmentPreview: (attachmentId: string, signal?: AbortSignal) =>
    fetchJson<FilePreviewResponse>(
      `/api/attachments/${encodeURIComponent(attachmentId)}?preview=1`,
      signal ? { signal } : undefined
    ),
  getAttachmentUrl: (attachmentId: string, download = false) =>
    `/api/attachments/${encodeURIComponent(attachmentId)}${download ? '?download=1' : ''}`,
  getGitStatus: (cwd: string) =>
    fetchJson<GitStatusSummary>(`/api/workspaces/git/status?cwd=${encodeURIComponent(cwd)}`),
  getGitDiff: (cwd: string, file?: string, signal?: AbortSignal) => {
    const params = new URLSearchParams({ cwd });
    if (file) params.set('file', file);
    return fetchJson<{ diff: string; stagedDiff: string }>(
      `/api/workspaces/git/diff?${params.toString()}`,
      signal ? { signal } : undefined
    );
  },
  searchFiles: (
    cwd: string,
    q: string,
    signal?: AbortSignal,
    extraCwds?: readonly string[]
  ) => {
    const params = new URLSearchParams({ cwd, q });
    if (extraCwds && extraCwds.length > 0) {
      for (const dir of extraCwds) {
        if (dir && dir.trim()) params.append('extraCwd', dir);
      }
    }
    return fetchJson<WorkspaceFilesSearchResponse>(
      `/api/workspaces/files?${params.toString()}`,
      signal ? { signal } : undefined
    );
  },
  getWorkspaceTree: (
    cwd: string,
    dir = '',
    opts?: { limit?: number; signal?: AbortSignal }
  ) => {
    const params = new URLSearchParams({ cwd });
    if (dir) params.set('dir', dir);
    if (typeof opts?.limit === 'number' && opts.limit > 0) {
      params.set('limit', String(opts.limit));
    }
    return fetchJson<WorkspaceTreeResponse>(
      `/api/workspaces/tree?${params.toString()}`,
      opts?.signal ? { signal: opts.signal } : undefined
    );
  },
  getFilePreview: (filePath: string, cwd?: string, signal?: AbortSignal) => {
    const params = new URLSearchParams({ path: filePath });
    if (cwd) params.set('cwd', cwd);
    return fetchJson<FilePreviewResponse>(
      `/api/workspaces/file?${params.toString()}`,
      signal ? { signal } : undefined
    );
  },
  getWorkspaceImageUrl: (filePath: string, cwd?: string) => {
    const params = new URLSearchParams({ path: filePath });
    if (cwd) params.set('cwd', cwd);
    return `/api/workspaces/image?${params.toString()}`;
  },
  getWorkspaceMediaUrl: (filePath: string, cwd?: string, download = false) => {
    const params = new URLSearchParams({ path: filePath });
    if (cwd) params.set('cwd', cwd);
    if (download) params.set('download', '1');
    return `/api/workspaces/media?${params.toString()}`;
  },
  checkUpdates: async (refresh = false, timeoutMs = 35_000): Promise<UpdateCheckResponse> => {
    const controller = new AbortController();
    const timer = window.setTimeout(() => controller.abort(), timeoutMs);
    try {
      return await fetchJson<UpdateCheckResponse>(
        `/api/updates/check${refresh ? '?refresh=1' : ''}`,
        { signal: controller.signal }
      );
    } catch (err) {
      if (err instanceof DOMException && err.name === 'AbortError') {
        throw new Error('检查更新超时，请检查网络或代理后重试', { cause: err });
      }
      throw err;
    } finally {
      window.clearTimeout(timer);
    }
  },
  getUpdateStatus: (signal?: AbortSignal) =>
    fetchJson<UpdateJobStatus>('/api/updates/status', signal ? { signal } : undefined),
  updateCli: async (timeoutMs = 30_000): Promise<UpdateStartResponse> => {
    const controller = new AbortController();
    const timer = window.setTimeout(() => controller.abort(), timeoutMs);
    try {
      return await fetchJson<UpdateStartResponse>('/api/updates/cli', {
        method: 'POST',
        signal: controller.signal,
      });
    } catch (err) {
      if (err instanceof DOMException && err.name === 'AbortError') {
        throw new Error('提交 CLI 更新请求超时，请检查网络后重试', { cause: err });
      }
      throw err;
    } finally {
      window.clearTimeout(timer);
    }
  },
  updateWebui: async (timeoutMs = 35_000): Promise<UpdateStartResponse> => {
    const controller = new AbortController();
    const timer = window.setTimeout(() => controller.abort(), timeoutMs);
    try {
      return await fetchJson<UpdateStartResponse>('/api/updates/webui', {
        method: 'POST',
        signal: controller.signal,
      });
    } catch (err) {
      if (err instanceof DOMException && err.name === 'AbortError') {
        throw new Error('提交 WebUI 更新请求超时，请检查网络或代理后重试', { cause: err });
      }
      throw err;
    } finally {
      window.clearTimeout(timer);
    }
  },
  confirmPendingWebuiCleanup: async (
    payload?: { jobId?: string; backupDirName?: string },
    timeoutMs = 15_000
  ): Promise<{ ok: true; cleaned: boolean; backupDirName?: string }> => {
    const controller = new AbortController();
    const timer = window.setTimeout(() => controller.abort(), timeoutMs);
    try {
      return await fetchJson<{ ok: true; cleaned: boolean; backupDirName?: string }>(
        '/api/updates/webui/confirm-pending',
        {
          method: 'POST',
          body: JSON.stringify(payload ?? {}),
          signal: controller.signal,
        }
      );
    } catch (err) {
      if (err instanceof DOMException && err.name === 'AbortError') {
        throw new Error('确认清理待处理备份超时，请稍后重试', { cause: err });
      }
      throw err;
    } finally {
      window.clearTimeout(timer);
    }
  },
};

export class ReconnectingWsClient {
  private ws: WebSocket | null = null;
  private closedManually = false;
  private reconnectAttempt = 0;
  private consecutiveFailures = 0;
  private reconnectTimer: number | null = null;
  private pingTimer: number | null = null;
  private pongTimer: number | null = null;
  private readonly onMessage: (msg: ServerWsMessage) => void;
  private readonly onStateChange: (connected: boolean) => void;
  private readonly onConsecutiveFailure?: () => void;

  constructor(
    onMessage: (msg: ServerWsMessage) => void,
    onStateChange: (connected: boolean) => void,
    onConsecutiveFailure?: () => void
  ) {
    this.onMessage = onMessage;
    this.onStateChange = onStateChange;
    this.onConsecutiveFailure = onConsecutiveFailure;
  }

  connect(): void {
    this.closedManually = false;
    this.openSocket();
  }

  /**
   * Checks socket liveness on tab wake / prompt submission:
   * - If OPEN: sends an immediate ping armed with a 10s pong timeout to detect half-open zombie links.
   * - If CLOSED/idle: cancels any sleeping backoff timer and reconnects immediately.
   */
  probeOrReconnect(): void {
    if (this.closedManually) return;
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.sendPing();
      return;
    }
    if (!this.ws || this.ws.readyState === WebSocket.CLOSED) {
      if (this.reconnectTimer !== null) {
        window.clearTimeout(this.reconnectTimer);
        this.reconnectTimer = null;
      }
      this.reconnectAttempt = 0;
      this.openSocket();
    }
  }

  private openSocket(): void {
    if (this.closedManually) return;
    if (this.ws && (this.ws.readyState === WebSocket.OPEN || this.ws.readyState === WebSocket.CONNECTING)) {
      return;
    }

    const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    const ws = new WebSocket(`${proto}//${window.location.host}/ws`);
    this.ws = ws;
    let opened = false;

    ws.onopen = () => {
      if (this.ws !== ws) return;
      opened = true;
      this.reconnectAttempt = 0;
      this.consecutiveFailures = 0;
      this.onStateChange(true);
      this.startPing();
    };

    ws.onmessage = (evt) => {
      if (this.ws !== ws) return;
      this.clearPongTimer();
      let parsed: ServerWsMessage;
      try {
        parsed = JSON.parse(String(evt.data)) as ServerWsMessage;
      } catch {
        // Ignore malformed frame
        return;
      }
      try {
        this.onMessage(parsed);
      } catch (err) {
        console.error('[ws] failed to handle incoming message:', err);
      }
    };

    ws.onclose = (evt) => {
      if (this.ws !== ws) return;
      this.ws = null;
      this.stopPing();
      this.onStateChange(false);
      if (!this.closedManually) {
        if (evt.code === 4001) {
          this.onConsecutiveFailure?.();
          return;
        }
        if (!opened) {
          this.consecutiveFailures += 1;
          if (this.consecutiveFailures >= 2) {
            this.onConsecutiveFailure?.();
          }
        }
        const delay = Math.min(800 * 2 ** this.reconnectAttempt, 8000);
        this.reconnectAttempt += 1;
        this.reconnectTimer = window.setTimeout(() => this.openSocket(), delay);
      }
    };

    ws.onerror = () => {
      // onclose will handle reconnect
    };
  }

  send(msg: ClientWsMessage): boolean {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return false;
    this.ws.send(JSON.stringify(msg));
    return true;
  }

  private sendPing(): void {
    if (!this.send({ type: 'ping' })) return;
    if (this.pongTimer !== null) return;
    this.pongTimer = window.setTimeout(() => {
      this.pongTimer = null;
      const stale = this.ws;
      if (!stale || stale.readyState !== WebSocket.OPEN) return;
      this.stopPing();
      // Detach dead half-open socket immediately so browser does not stall in CLOSING waiting for FIN
      stale.onopen = null;
      stale.onmessage = null;
      stale.onclose = null;
      stale.onerror = null;
      this.ws = null;
      try {
        stale.close();
      } catch {
        // ignore
      }
      this.onStateChange(false);
      if (!this.closedManually) {
        this.reconnectAttempt = 0;
        this.openSocket();
      }
    }, 10_000);
  }

  private clearPongTimer(): void {
    if (this.pongTimer !== null) {
      window.clearTimeout(this.pongTimer);
      this.pongTimer = null;
    }
  }

  private startPing(): void {
    this.stopPing();
    this.pingTimer = window.setInterval(() => {
      this.sendPing();
    }, 25_000);
  }

  private stopPing(): void {
    this.clearPongTimer();
    if (this.pingTimer !== null) {
      window.clearInterval(this.pingTimer);
      this.pingTimer = null;
    }
  }

  disconnect(): void {
    this.closedManually = true;
    this.stopPing();
    if (this.reconnectTimer !== null) {
      window.clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.ws) {
      this.ws.close();
      this.ws = null;
    }
  }
}
