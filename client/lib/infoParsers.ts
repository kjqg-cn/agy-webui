import type { CliCommandResult, PluginInfo } from '@shared/protocol';

export interface ParsedPermissionEntry {
  scope: string;
  rule: string;
}

export interface ParsedPermissionsData {
  ok: boolean;
  approvalMode: string;
  settingsPath?: string;
  deny: ParsedPermissionEntry[];
  ask: ParsedPermissionEntry[];
  allow: ParsedPermissionEntry[];
  totalCount: number;
}

export type SkillSourceKind = 'builtin' | 'plugin' | 'global' | 'workspace' | 'unknown';

export interface ParsedSkillItem {
  name: string;
  description: string;
  path?: string;
  plugin?: string;
  builtin: boolean;
  modelInvocable: boolean;
  sourceKind: SkillSourceKind;
  sourceLabel: string;
}

export interface ParsedSkillsData {
  ok: boolean;
  items: ParsedSkillItem[];
}

export interface ParsedHookAction {
  event: string;
  matcher?: string;
  type: string;
  command: string;
  timeoutSeconds?: number;
}

export interface ParsedHookItem {
  name: string;
  enabled: boolean;
  source?: string;
  plugin?: string;
  actions: ParsedHookAction[];
}

export interface ParsedHooksData {
  ok: boolean;
  items: ParsedHookItem[];
}

export interface ParsedPluginsData {
  ok: boolean;
  items: PluginInfo[];
  canToggle: boolean;
}

export interface ParsedAgentItem {
  name: string;
  description: string;
  source: 'global' | 'plugin' | 'cli';
  plugin?: string;
  model?: string;
  tools?: string[];
  path?: string;
}

export interface ParsedAgentsData {
  ok: boolean;
  items: ParsedAgentItem[];
}

export type ChangelogEntryKind = 'added' | 'improved' | 'fixed' | 'removed' | 'changed' | 'other';

export interface ParsedChangelogEntry {
  kind: ChangelogEntryKind;
  text: string;
}

export interface ParsedChangelogSection {
  version: string;
  entries: ParsedChangelogEntry[];
}

export interface ParsedChangelogData {
  ok: boolean;
  sections: ParsedChangelogSection[];
  totalEntries: number;
  truncated: boolean;
}

export interface ParsedHelpCommand {
  name: string;
  aliases: string[];
  description: string;
}

export interface ParsedHelpData {
  ok: boolean;
  commands: ParsedHelpCommand[];
}

export interface ParsedConfigPermissionsSummary {
  denyCount: number;
  askCount: number;
  allowCount: number;
  totalCount: number;
}

export interface ParsedConfigCommandEntry {
  key: 'statusLine' | 'title';
  label: string;
  type: string;
  command: string;
  enabled: boolean | null;
}

export type ParsedConfigNotifications =
  | { kind: 'boolean'; enabled: boolean }
  | { kind: 'string'; value: string };

export interface ParsedConfigData {
  model: string | null;
  approvalMode: string | null;
  notifications: ParsedConfigNotifications | null;
  permissions: ParsedConfigPermissionsSummary | null;
  commandHooks: ParsedConfigCommandEntry[];
  trustedWorkspaces: string[] | null;
  extra: Record<string, unknown>;
  extraKeyCount: number;
  isEmpty: boolean;
}

export interface InlineCodeSegment {
  code: boolean;
  text: string;
}

const EMPTY_PLACEHOLDER_RE = /^(?:\(无内容\)|none|no\s+(?:skills|hooks|agents|plugins|permissions)\b.*)\.?$/i;
const AGENT_NAME_LINE_RE = /^[A-Za-z0-9_][A-Za-z0-9._:@/-]{0,127}$/;

function isEmptyText(raw: string | undefined): boolean {
  const trimmed = (raw || '').trim();
  return !trimmed || EMPTY_PLACEHOLDER_RE.test(trimmed);
}

function toStrList(val: unknown): string[] {
  if (!Array.isArray(val)) return [];
  return val.filter((v): v is string => typeof v === 'string' && v.trim().length > 0);
}

export function matchesSearchQuery(
  query: string,
  fields: Array<string | string[] | undefined | null>
): boolean {
  const tokens = query
    .trim()
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean);
  if (tokens.length === 0) return true;
  const haystack = fields
    .flatMap((f) => (Array.isArray(f) ? f : f ? [f] : []))
    .join(' ')
    .toLowerCase();
  return tokens.every((tok) => haystack.includes(tok));
}

export function parsePermissionsResult(res: CliCommandResult): ParsedPermissionsData {
  const empty: ParsedPermissionsData = {
    ok: true,
    approvalMode: 'default',
    deny: [],
    ask: [],
    allow: [],
    totalCount: 0,
  };

  if (res.data && typeof res.data === 'object' && !Array.isArray(res.data)) {
    const obj = res.data as Record<string, unknown>;
    if (Array.isArray(obj.permissions)) {
      const deny: ParsedPermissionEntry[] = [];
      const ask: ParsedPermissionEntry[] = [];
      const allow: ParsedPermissionEntry[] = [];
      let validGroups = true;

      for (const group of obj.permissions) {
        if (!group || typeof group !== 'object') {
          validGroups = false;
          break;
        }
        const g = group as Record<string, unknown>;
        const scope = typeof g.scope === 'string' && g.scope.trim() ? g.scope.trim() : 'global';
        for (const r of toStrList(g.deny)) deny.push({ scope, rule: r });
        for (const r of toStrList(g.ask)) ask.push({ scope, rule: r });
        for (const r of toStrList(g.allow)) allow.push({ scope, rule: r });
      }

      if (validGroups) {
        return {
          ok: true,
          approvalMode: typeof obj.approvalMode === 'string' && obj.approvalMode.trim() ? obj.approvalMode.trim() : 'default',
          settingsPath: typeof obj.settingsPath === 'string' && obj.settingsPath.trim() ? obj.settingsPath.trim() : undefined,
          deny,
          ask,
          allow,
          totalCount: deny.length + ask.length + allow.length,
        };
      }
    }
  }

  if (isEmptyText(res.response)) {
    return empty;
  }

  const lines = res.response
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  const deny: ParsedPermissionEntry[] = [];
  const ask: ParsedPermissionEntry[] = [];
  const allow: ParsedPermissionEntry[] = [];

  for (const line of lines) {
    const parts = line.split('\t');
    if (parts.length < 3) {
      return { ...empty, ok: false };
    }
    const scope = parts[0].trim() || 'global';
    const action = parts[1].trim().toLowerCase();
    const rule = parts.slice(2).join('\t').trim();
    if (!rule) return { ...empty, ok: false };
    if (action === 'deny') deny.push({ scope, rule });
    else if (action === 'ask') ask.push({ scope, rule });
    else if (action === 'allow') allow.push({ scope, rule });
    else return { ...empty, ok: false };
  }

  return {
    ok: true,
    approvalMode: 'default',
    deny,
    ask,
    allow,
    totalCount: deny.length + ask.length + allow.length,
  };
}

function classifySkillSource(opts: {
  builtin?: boolean;
  plugin?: string;
  filePath?: string;
  name?: string;
}): { sourceKind: SkillSourceKind; sourceLabel: string; plugin?: string } {
  const inferredPlugin =
    opts.plugin?.trim() ||
    (!opts.builtin && opts.name && opts.name.includes(':') ? opts.name.split(':')[0].trim() : undefined);
  if (inferredPlugin) {
    return { sourceKind: 'plugin', sourceLabel: `插件: ${inferredPlugin}`, plugin: inferredPlugin };
  }
  if (opts.builtin) {
    return { sourceKind: 'builtin', sourceLabel: '内置' };
  }
  const normalizedPath = (opts.filePath || '').replace(/\\/g, '/').toLowerCase();
  if (normalizedPath.includes('/.gemini/config/')) {
    return { sourceKind: 'global', sourceLabel: '全局' };
  }
  if (normalizedPath.includes('/.agents/') || normalizedPath.includes('/.agent/')) {
    return { sourceKind: 'workspace', sourceLabel: '工作区' };
  }
  if (normalizedPath) {
    return { sourceKind: 'global', sourceLabel: '本地' };
  }
  return { sourceKind: 'unknown', sourceLabel: 'CLI' };
}

export function parseSkillsResult(res: CliCommandResult): ParsedSkillsData {
  if (res.data && typeof res.data === 'object' && !Array.isArray(res.data)) {
    const obj = res.data as Record<string, unknown>;
    if (Array.isArray(obj.skills)) {
      const items: ParsedSkillItem[] = [];
      for (const raw of obj.skills) {
        if (!raw || typeof raw !== 'object') {
          return { ok: false, items: [] };
        }
        const s = raw as Record<string, unknown>;
        const name = typeof s.name === 'string' ? s.name.trim() : '';
        if (!name) return { ok: false, items: [] };
        const description = typeof s.description === 'string' ? s.description.trim() : '';
        const filePath = typeof s.path === 'string' && s.path.trim() ? s.path.trim() : undefined;
        const builtin = s.builtin === true;
        const plugin = typeof s.plugin === 'string' && s.plugin.trim() ? s.plugin.trim() : undefined;
        const modelInvocable = s.model_invocable !== false;
        const classified = classifySkillSource({ builtin, plugin, filePath, name });
        items.push({
          name,
          description,
          path: filePath,
          plugin: classified.plugin,
          builtin,
          modelInvocable,
          sourceKind: classified.sourceKind,
          sourceLabel: classified.sourceLabel,
        });
      }
      return { ok: true, items };
    }
  }

  if (isEmptyText(res.response)) {
    return { ok: true, items: [] };
  }

  const lines = res.response
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  const items: ParsedSkillItem[] = [];
  for (const line of lines) {
    const tabIdx = line.indexOf('\t');
    if (tabIdx <= 0) return { ok: false, items: [] };
    const name = line.slice(0, tabIdx).trim();
    const description = line.slice(tabIdx + 1).trim();
    if (!name) return { ok: false, items: [] };
    const classified = classifySkillSource({ name });
    items.push({
      name,
      description,
      plugin: classified.plugin,
      builtin: false,
      modelInvocable: true,
      sourceKind: classified.sourceKind,
      sourceLabel: classified.sourceLabel,
    });
  }
  return { ok: true, items };
}

export function parseHooksResult(res: CliCommandResult): ParsedHooksData {
  if (res.data && typeof res.data === 'object' && !Array.isArray(res.data)) {
    const obj = res.data as Record<string, unknown>;
    if (Array.isArray(obj.hooks)) {
      const items: ParsedHookItem[] = [];
      for (const raw of obj.hooks) {
        if (!raw || typeof raw !== 'object') return { ok: false, items: [] };
        const h = raw as Record<string, unknown>;
        const name = typeof h.name === 'string' ? h.name.trim() : '';
        if (!name) return { ok: false, items: [] };
        const enabled = h.enabled !== false;
        const source = typeof h.source === 'string' && h.source.trim() ? h.source.trim() : undefined;
        const plugin = typeof h.plugin === 'string' && h.plugin.trim() ? h.plugin.trim() : undefined;
        const rawActions = Array.isArray(h.actions) ? h.actions : [];
        const actions: ParsedHookAction[] = [];
        for (const rawAct of rawActions) {
          if (!rawAct || typeof rawAct !== 'object') return { ok: false, items: [] };
          const a = rawAct as Record<string, unknown>;
          const event = typeof a.event === 'string' ? a.event.trim() : '';
          const command = typeof a.command === 'string' ? a.command.trim() : '';
          if (!event || !command) return { ok: false, items: [] };
          const matcher =
            typeof a.matcher === 'string' && a.matcher.trim() && a.matcher.trim() !== '-'
              ? a.matcher.trim()
              : undefined;
          const type = typeof a.type === 'string' && a.type.trim() ? a.type.trim() : 'command';
          const timeoutSeconds =
            typeof a.timeout_seconds === 'number' && Number.isFinite(a.timeout_seconds)
              ? a.timeout_seconds
              : typeof a.timeout === 'number' && Number.isFinite(a.timeout)
                ? a.timeout
                : undefined;
          actions.push({ event, matcher, type, command, timeoutSeconds });
        }
        items.push({ name, enabled, source, plugin, actions });
      }
      return { ok: true, items };
    }
  }

  if (isEmptyText(res.response)) {
    return { ok: true, items: [] };
  }

  const lines = res.response
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  const byName = new Map<string, ParsedHookItem>();

  for (const line of lines) {
    const parts = line.split('\t');
    if (parts.length < 6) return { ok: false, items: [] };
    const name = parts[0].trim();
    const statusRaw = parts[1].trim().toLowerCase();
    const event = parts[2].trim();
    const matcherRaw = parts[3].trim();
    const type = parts[4].trim();
    const command = parts.slice(5).join('\t').trim();
    if (!name || (statusRaw !== 'enabled' && statusRaw !== 'disabled')) {
      return { ok: false, items: [] };
    }
    let entry = byName.get(name);
    if (!entry) {
      entry = { name, enabled: statusRaw === 'enabled', actions: [] };
      byName.set(name, entry);
    }
    if (event && event !== '-' && command && command !== '-') {
      entry.actions.push({
        event,
        matcher: matcherRaw && matcherRaw !== '-' ? matcherRaw : undefined,
        type: type && type !== '-' ? type : 'command',
        command,
      });
    }
  }

  return { ok: true, items: [...byName.values()] };
}

export function parsePluginsResult(res: CliCommandResult): ParsedPluginsData {
  if (res.data && typeof res.data === 'object' && !Array.isArray(res.data)) {
    const obj = res.data as Record<string, unknown>;
    if (Array.isArray(obj.plugins)) {
      const items: PluginInfo[] = [];
      for (const raw of obj.plugins) {
        if (!raw || typeof raw !== 'object') return { ok: false, items: [], canToggle: false };
        const p = raw as Record<string, unknown>;
        const name = typeof p.name === 'string' ? p.name.trim() : '';
        if (!name) return { ok: false, items: [], canToggle: false };
        items.push({
          name,
          enabled: p.enabled !== false,
          version: typeof p.version === 'string' && p.version.trim() ? p.version.trim() : undefined,
          source: typeof p.source === 'string' && p.source.trim() ? p.source.trim() : undefined,
          path: typeof p.path === 'string' && p.path.trim() ? p.path.trim() : undefined,
          skills: toStrList(p.skills),
          agents: toStrList(p.agents),
          hooks: toStrList(p.hooks),
        });
      }
      return { ok: true, items, canToggle: true };
    }
  }

  if (isEmptyText(res.response)) {
    return { ok: true, items: [], canToggle: true };
  }

  // Plain-text fallback for `agy plugin list`
  const lines = res.response.split(/\r?\n/);
  const items: PluginInfo[] = [];
  let current: PluginInfo | null = null;
  let sawHeaderOrItem = false;

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    if (/^installed plugins:?$/i.test(trimmed)) {
      sawHeaderOrItem = true;
      continue;
    }
    const itemMatch = trimmed.match(/^-\s+(\S+)\s+\(([^)]+)\)$/);
    if (itemMatch) {
      sawHeaderOrItem = true;
      const metaParts = itemMatch[2].split(',').map((s) => s.trim());
      const statusToken = (metaParts[0] || '').toLowerCase();
      if (statusToken !== 'enabled' && statusToken !== 'disabled') {
        return { ok: false, items: [], canToggle: false };
      }
      current = {
        name: itemMatch[1],
        enabled: statusToken === 'enabled',
        version: metaParts[1] || undefined,
      };
      items.push(current);
      continue;
    }
    if (current && /^Source:\s*/i.test(trimmed)) {
      current.source = trimmed.replace(/^Source:\s*/i, '').trim() || undefined;
      continue;
    }
    if (current && /^Components:\s*/i.test(trimmed)) {
      continue;
    }
    return { ok: false, items: [], canToggle: false };
  }

  if (!sawHeaderOrItem) {
    return { ok: false, items: [], canToggle: false };
  }
  return { ok: true, items, canToggle: true };
}

export function parseAgentsResult(res: CliCommandResult): ParsedAgentsData {
  if (res.data && typeof res.data === 'object' && !Array.isArray(res.data)) {
    const obj = res.data as Record<string, unknown>;
    if (Array.isArray(obj.agents)) {
      const items: ParsedAgentItem[] = [];
      for (const raw of obj.agents) {
        if (!raw || typeof raw !== 'object') return { ok: false, items: [] };
        const a = raw as Record<string, unknown>;
        const name = typeof a.name === 'string' ? a.name.trim() : '';
        if (!name) return { ok: false, items: [] };
        const srcRaw = typeof a.source === 'string' ? a.source.trim().toLowerCase() : '';
        const source: ParsedAgentItem['source'] =
          srcRaw === 'plugin' ? 'plugin' : srcRaw === 'global' ? 'global' : 'cli';
        items.push({
          name,
          description: typeof a.description === 'string' ? a.description.trim() : '',
          source,
          plugin: typeof a.plugin === 'string' && a.plugin.trim() ? a.plugin.trim() : undefined,
          model: typeof a.model === 'string' && a.model.trim() ? a.model.trim() : undefined,
          tools: toStrList(a.tools),
          path: typeof a.path === 'string' && a.path.trim() ? a.path.trim() : undefined,
        });
      }
      return { ok: true, items };
    }
  }

  if (isEmptyText(res.response)) {
    return { ok: true, items: [] };
  }

  const lines = res.response
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  const items: ParsedAgentItem[] = [];
  for (const line of lines) {
    if (!AGENT_NAME_LINE_RE.test(line)) {
      return { ok: false, items: [] };
    }
    items.push({
      name: line,
      description: '',
      source: 'cli',
    });
  }
  return { ok: true, items };
}

const CHANGELOG_VERSION_RE = /^v?(\d+\.\d+\.\d+(?:[-+][A-Za-z0-9.-]+)?)\s*:$/;
const CHANGELOG_BULLET_RE = /^(?:[·•*-])\s+(.+)$/;
const CHANGELOG_TRUNCATED_RE = /^\.\.\.\s*\[已截断/;

function classifyChangelogEntry(text: string): ChangelogEntryKind {
  if (/^(?:added|add|new|introduced)\b/i.test(text)) return 'added';
  if (/^(?:improved|improve|enhanced|updated|optimized|upgraded)\b/i.test(text)) return 'improved';
  if (/^(?:fixed|fix|resolved|prevented)\b/i.test(text)) return 'fixed';
  if (/^(?:removed|remove|deprecated|dropped)\b/i.test(text)) return 'removed';
  if (/^(?:changed|change|renamed|moved)\b/i.test(text)) return 'changed';
  return 'other';
}

export function splitInlineCodeSegments(text: string): InlineCodeSegment[] {
  if (!text) return [];
  const segments: InlineCodeSegment[] = [];
  const re = /`([^`\n]+)`/g;
  let lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = re.exec(text)) !== null) {
    if (match.index > lastIndex) {
      segments.push({ code: false, text: text.slice(lastIndex, match.index) });
    }
    segments.push({ code: true, text: match[1] });
    lastIndex = match.index + match[0].length;
  }
  if (lastIndex < text.length) {
    segments.push({ code: false, text: text.slice(lastIndex) });
  }
  return segments;
}

export function parseChangelogResult(res: CliCommandResult): ParsedChangelogData {
  const empty: ParsedChangelogData = { ok: true, sections: [], totalEntries: 0, truncated: false };
  if (isEmptyText(res.response)) return empty;

  const lines = res.response.replace(/\r\n/g, '\n').split('\n');
  const sections: ParsedChangelogSection[] = [];
  let current: ParsedChangelogSection | null = null;
  let truncated = false;

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    if (CHANGELOG_TRUNCATED_RE.test(trimmed)) {
      truncated = true;
      continue;
    }
    const verMatch = trimmed.match(CHANGELOG_VERSION_RE);
    if (verMatch) {
      current = { version: verMatch[1], entries: [] };
      sections.push(current);
      continue;
    }
    if (!current) {
      return { ...empty, ok: false };
    }
    const bulletMatch = trimmed.match(CHANGELOG_BULLET_RE);
    if (bulletMatch) {
      const text = bulletMatch[1].trim();
      if (text) {
        current.entries.push({ kind: classifyChangelogEntry(text), text });
      }
      continue;
    }
    if (current.entries.length > 0) {
      const prev = current.entries[current.entries.length - 1];
      prev.text = `${prev.text} ${trimmed}`;
      continue;
    }
    return { ...empty, ok: false };
  }

  const totalEntries = sections.reduce((sum, s) => sum + s.entries.length, 0);
  if (sections.length === 0 || totalEntries === 0) {
    return { ...empty, ok: false };
  }
  return { ok: true, sections, totalEntries, truncated };
}

export function parseHelpResult(res: CliCommandResult): ParsedHelpData {
  if (res.data && typeof res.data === 'object' && !Array.isArray(res.data)) {
    const obj = res.data as Record<string, unknown>;
    if (Array.isArray(obj.commands)) {
      const commands: ParsedHelpCommand[] = [];
      for (const raw of obj.commands) {
        if (!raw || typeof raw !== 'object') return { ok: false, commands: [] };
        const c = raw as Record<string, unknown>;
        const rawName = typeof c.name === 'string' ? c.name.trim().replace(/^\/+/, '') : '';
        if (!rawName) return { ok: false, commands: [] };
        const aliases = toStrList(c.aliases).map((a) => a.trim().replace(/^\/+/, '')).filter(Boolean);
        const description = typeof c.description === 'string' ? c.description.trim() : '';
        commands.push({ name: rawName, aliases, description });
      }
      return { ok: true, commands };
    }
  }

  if (isEmptyText(res.response)) {
    return { ok: true, commands: [] };
  }

  const lines = res.response
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  const commands: ParsedHelpCommand[] = [];

  for (const line of lines) {
    const tabIdx = line.indexOf('\t');
    if (tabIdx <= 0) return { ok: false, commands: [] };
    const left = line.slice(0, tabIdx).trim();
    const description = line.slice(tabIdx + 1).trim();
    const cmdMatch = left.match(/^\/?([A-Za-z0-9_-]+)(?:\s*\(([^)]+)\))?$/);
    if (!cmdMatch) return { ok: false, commands: [] };
    const name = cmdMatch[1];
    const aliases = cmdMatch[2]
      ? cmdMatch[2]
          .split(/[,\s]+/)
          .map((a) => a.trim().replace(/^\/+/, ''))
          .filter(Boolean)
      : [];
    commands.push({ name, aliases, description });
  }

  return { ok: true, commands };
}

export type InfoToggleKind = 'mcp' | 'plugin';
export type PluginDependentTab = 'agents' | 'skills' | 'hooks';

export interface InfoToggleImpact {
  invalidateTabs: string[];
  clearCliCacheTabs: PluginDependentTab[];
  clearLoadingOnActiveTab: boolean;
  refreshActiveTab: PluginDependentTab | null;
}

/**
 * Determines which InfoModal tab requests/caches must be invalidated or refreshed
 * when an MCP or Plugin toggle completes, without cancelling unrelated in-flight tab loads (R32-03).
 */
export function getInfoToggleImpact(kind: InfoToggleKind, activeTab: string | null): InfoToggleImpact {
  if (kind === 'mcp') {
    return {
      invalidateTabs: ['mcp'],
      clearCliCacheTabs: [],
      clearLoadingOnActiveTab: activeTab === 'mcp',
      refreshActiveTab: null,
    };
  }
  const dependentTabs: PluginDependentTab[] = ['agents', 'skills', 'hooks'];
  const refreshActiveTab: PluginDependentTab | null =
    activeTab === 'agents' || activeTab === 'skills' || activeTab === 'hooks' ? activeTab : null;
  return {
    invalidateTabs: ['plugin', ...dependentTabs],
    clearCliCacheTabs: dependentTabs,
    clearLoadingOnActiveTab: activeTab === 'plugin',
    refreshActiveTab,
  };
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === 'string');
}

const CONFIG_COMMAND_HOOK_LABELS: Record<'statusLine' | 'title', string> = {
  statusLine: '状态栏 (statusLine)',
  title: '终端标题 (title)',
};

const CONFIG_COMMAND_HOOK_KEYS = new Set(['type', 'command', 'enabled']);

/**
 * Splits sanitized `settings.json` into structured display sections while preserving every
 * unrecognized or non-standard key in `extra` so no configuration field is ever hidden.
 */
export function parseConfigSettings(
  settings: Record<string, unknown> | null | undefined
): ParsedConfigData {
  const result: ParsedConfigData = {
    model: null,
    approvalMode: null,
    notifications: null,
    permissions: null,
    commandHooks: [],
    trustedWorkspaces: null,
    extra: {},
    extraKeyCount: 0,
    isEmpty: true,
  };

  if (!isPlainRecord(settings)) {
    return result;
  }

  const entries = Object.entries(settings);
  if (entries.length === 0) {
    return result;
  }
  result.isEmpty = false;

  for (const [key, value] of entries) {
    if (key === 'model') {
      if (typeof value === 'string' && value.trim()) {
        result.model = value.trim();
      } else {
        result.extra[key] = value;
      }
      continue;
    }

    if (key === 'approvalMode') {
      if (typeof value === 'string' && value.trim()) {
        result.approvalMode = value.trim();
      } else {
        result.extra[key] = value;
      }
      continue;
    }

    if (key === 'notifications') {
      if (typeof value === 'boolean') {
        result.notifications = { kind: 'boolean', enabled: value };
      } else if (typeof value === 'string' && value.trim()) {
        result.notifications = { kind: 'string', value: value.trim() };
      } else {
        result.extra[key] = value;
      }
      continue;
    }

    if (key === 'permissions') {
      if (isPlainRecord(value)) {
        const allowValid = value.allow === undefined || isStringArray(value.allow);
        const denyValid = value.deny === undefined || isStringArray(value.deny);
        const askValid = value.ask === undefined || isStringArray(value.ask);
        if (allowValid && denyValid && askValid) {
          const allowCount = Array.isArray(value.allow) ? value.allow.length : 0;
          const denyCount = Array.isArray(value.deny) ? value.deny.length : 0;
          const askCount = Array.isArray(value.ask) ? value.ask.length : 0;
          result.permissions = {
            denyCount,
            askCount,
            allowCount,
            totalCount: denyCount + askCount + allowCount,
          };
          const extraPermEntries = Object.entries(value).filter(
            ([subKey]) => subKey !== 'allow' && subKey !== 'deny' && subKey !== 'ask'
          );
          if (extraPermEntries.length > 0) {
            result.extra.permissions = Object.fromEntries(extraPermEntries);
          }
          continue;
        }
      }
      result.extra[key] = value;
      continue;
    }

    if (key === 'statusLine' || key === 'title') {
      if (isPlainRecord(value)) {
        const subKeys = Object.keys(value);
        const keysValid = subKeys.length > 0 && subKeys.every((k) => CONFIG_COMMAND_HOOK_KEYS.has(k));
        const typeValid = value.type === undefined || typeof value.type === 'string';
        const commandValid = value.command === undefined || typeof value.command === 'string';
        const enabledValid = value.enabled === undefined || typeof value.enabled === 'boolean';
        if (keysValid && typeValid && commandValid && enabledValid) {
          result.commandHooks.push({
            key,
            label: CONFIG_COMMAND_HOOK_LABELS[key],
            type: typeof value.type === 'string' ? value.type.trim() : '',
            command: typeof value.command === 'string' ? value.command : '',
            enabled: typeof value.enabled === 'boolean' ? value.enabled : null,
          });
          continue;
        }
      }
      result.extra[key] = value;
      continue;
    }

    if (key === 'trustedWorkspaces') {
      if (isStringArray(value)) {
        result.trustedWorkspaces = value.map((item) => item.trim()).filter(Boolean);
      } else {
        result.extra[key] = value;
      }
      continue;
    }

    result.extra[key] = value;
  }

  result.extraKeyCount = Object.keys(result.extra).length;
  return result;
}
