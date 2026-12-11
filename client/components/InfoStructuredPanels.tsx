import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  ArrowRight,
  Bell,
  Bot,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Code2,
  Copy,
  FileText,
  FolderOpen,
  HelpCircle,
  History,
  Loader2,
  Package,
  Power,
  RefreshCw,
  Search,
  Settings,
  Shield,
  Sparkles,
  Terminal,
  Webhook,
  X,
} from 'lucide-react';
import type { CliCommandResult } from '@shared/protocol';
import type { InfoModalTab } from '../hooks/useAgyWebUI';
import { copyText } from '../lib/clipboard';
import { useHighlightedLines } from '../lib/highlightLoader';
import {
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
  type ChangelogEntryKind,
} from '../lib/infoParsers';

export type StructuredInfoTab =
  | 'permissions'
  | 'skills'
  | 'agents'
  | 'plugin'
  | 'hooks'
  | 'changelog'
  | 'help';

interface InfoStructuredPanelProps {
  tab: StructuredInfoTab;
  result: CliCommandResult;
  refreshing?: boolean;
  onSyncFromCli?: () => void;
  onNavigateTab?: (tab: Exclude<InfoModalTab, null>) => void;
  pluginMutatingName?: string | null;
  pluginConfirmTarget?: { name: string; nextEnabled: boolean } | null;
  pluginActionMessage?: { kind: 'success' | 'error'; text: string } | null;
  onRequestPluginConfirm?: (target: { name: string; nextEnabled: boolean } | null) => void;
  onConfirmPluginToggle?: (name: string, nextEnabled: boolean) => void;
  onDismissPluginMessage?: () => void;
}

function formatShortTime(iso: string | undefined): string {
  if (!iso) return '';
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return '';
  return new Date(ts).toLocaleTimeString();
}

export const JsonCodeBlock = React.memo(function JsonCodeBlock({
  value,
  jsonText,
  className,
}: {
  value?: unknown;
  jsonText?: string;
  className?: string;
}) {
  const text = useMemo(
    () => (jsonText !== undefined ? jsonText : JSON.stringify(value, null, 2) ?? ''),
    [jsonText, value]
  );
  const highlightedLines = useHighlightedLines(text, 'json', 'fileviewer');

  return (
    <pre
      className={`agy-code-scroll overflow-auto rounded-xl border border-slate-200 bg-slate-50 p-3.5 font-mono text-xs leading-relaxed text-slate-800 dark:border-slate-800 dark:bg-slate-950 dark:text-slate-100 ${className || ''}`}
    >
      <code>
        {highlightedLines
          ? highlightedLines.map((lineTokens, lineIdx) => (
              <React.Fragment key={lineIdx}>
                {lineIdx > 0 ? '\n' : null}
                {lineTokens.map((tok, tokIdx) =>
                  tok.className ? (
                    <span key={tokIdx} className={tok.className}>
                      {tok.text}
                    </span>
                  ) : (
                    <React.Fragment key={tokIdx}>{tok.text}</React.Fragment>
                  )
                )}
              </React.Fragment>
            ))
          : text}
      </code>
    </pre>
  );
});

function RawFallbackView({ result, warning }: { result: CliCommandResult; warning?: string }) {
  return (
    <div className="space-y-2.5">
      {warning && (
        <div className="flex items-start gap-2 rounded-xl border border-amber-500/30 bg-amber-500/10 p-2.5 text-xs text-amber-700 dark:text-amber-300">
          <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
          <span>{warning}</span>
        </div>
      )}
      {result.data !== undefined && <JsonCodeBlock value={result.data} />}
      {result.response && (
        <pre className="agy-code-scroll overflow-auto rounded-xl border border-slate-200 bg-slate-50 p-3.5 font-mono text-xs whitespace-pre-wrap text-slate-800 dark:border-slate-800 dark:bg-slate-950 dark:text-slate-200">
          {result.response}
        </pre>
      )}
    </div>
  );
}

function SearchToolbar({
  query,
  onQueryChange,
  placeholder,
  countText,
  source,
  fetchedAt,
  showRaw,
  onToggleRaw,
  canSyncFromCli,
  refreshing,
  onSyncFromCli,
}: {
  query: string;
  onQueryChange: (q: string) => void;
  placeholder: string;
  countText: string;
  source?: 'local' | 'cli';
  fetchedAt?: string;
  showRaw: boolean;
  onToggleRaw: () => void;
  canSyncFromCli?: boolean;
  refreshing?: boolean;
  onSyncFromCli?: () => void;
}) {
  return (
    <div className="space-y-2">
      <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-slate-500 dark:text-slate-400">
        <div className="flex flex-wrap items-center gap-2">
          <span>{countText}</span>
          {canSyncFromCli && source && (
            <span
              className={`rounded px-1.5 py-0.5 text-[10px] font-medium ${
                source === 'local'
                  ? 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300'
                  : 'bg-sky-500/15 text-sky-700 dark:text-sky-300'
              }`}
            >
              {source === 'local' ? '本地读取' : 'CLI 同步'}
            </span>
          )}
          {fetchedAt && <span className="text-[11px] opacity-75">更新于 {formatShortTime(fetchedAt)}</span>}
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          {canSyncFromCli && onSyncFromCli && (
            <button
              type="button"
              disabled={refreshing}
              onClick={onSyncFromCli}
              className="inline-flex items-center gap-1 rounded-lg border border-slate-200 px-2 py-1 text-[11px] font-medium text-slate-600 transition hover:bg-slate-100 disabled:cursor-not-allowed disabled:opacity-45 dark:border-slate-700 dark:text-slate-300 dark:hover:bg-slate-800"
              title="调用官方 agy CLI 重新核对（较慢，约 4-7 秒）"
            >
              <RefreshCw className={`h-3 w-3 ${refreshing ? 'animate-spin' : ''}`} />
              <span>从 CLI 同步</span>
            </button>
          )}
          <button
            type="button"
            onClick={onToggleRaw}
            className="inline-flex items-center gap-1 rounded-lg border border-slate-200 px-2 py-1 text-[11px] font-medium text-slate-600 transition hover:bg-slate-100 dark:border-slate-700 dark:text-slate-300 dark:hover:bg-slate-800"
          >
            <Code2 className="h-3 w-3" />
            <span>{showRaw ? '结构化视图' : '原始文本'}</span>
          </button>
        </div>
      </div>

      {!showRaw && (
        <div className="relative">
          <Search className="pointer-events-none absolute top-1/2 left-2.5 h-3.5 w-3.5 -translate-y-1/2 text-slate-400" />
          <input
            type="text"
            value={query}
            onChange={(e) => onQueryChange(e.target.value)}
            placeholder={placeholder}
            className="w-full rounded-lg border border-slate-200 bg-white py-1.5 pr-7 pl-8 text-xs text-slate-800 placeholder:text-slate-400 focus:border-indigo-400 focus:outline-none dark:border-slate-700 dark:bg-slate-950 dark:text-slate-100 dark:placeholder:text-slate-500"
          />
          {query && (
            <button
              type="button"
              onClick={() => onQueryChange('')}
              className="absolute top-1/2 right-2 -translate-y-1/2 rounded p-0.5 text-slate-400 hover:text-slate-600 dark:hover:text-slate-200"
              aria-label="清空搜索"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          )}
        </div>
      )}
    </div>
  );
}

function EmptyCard({
  icon: Icon,
  title,
  subtitle,
}: {
  icon: React.ComponentType<{ className?: string }>;
  title: string;
  subtitle?: string;
}) {
  return (
    <div className="rounded-xl border border-dashed border-slate-300 bg-slate-50/70 px-4 py-8 text-center dark:border-slate-700 dark:bg-slate-950/40">
      <Icon className="mx-auto mb-2 h-6 w-6 text-slate-400" />
      <div className="text-sm font-medium text-slate-700 dark:text-slate-200">{title}</div>
      {subtitle && <div className="mt-1 text-xs text-slate-500 dark:text-slate-400">{subtitle}</div>}
    </div>
  );
}

function PermissionsPanel({
  result,
  query,
  onQueryChange,
  showRaw,
  onToggleRaw,
}: {
  result: CliCommandResult;
  query: string;
  onQueryChange: (q: string) => void;
  showRaw: boolean;
  onToggleRaw: () => void;
}) {
  const parsed = useMemo(() => parsePermissionsResult(result), [result]);
  const [openGroups, setOpenGroups] = useState<Record<'deny' | 'ask' | 'allow', boolean>>({
    deny: true,
    ask: true,
    allow: true,
  });

  if (!parsed.ok) {
    return (
      <RawFallbackView
        result={result}
        warning="当前 Permissions 数据格式未能自动解析，已自动回退原始文本视图。"
      />
    );
  }

  const groups: Array<{
    key: 'deny' | 'ask' | 'allow';
    label: string;
    desc: string;
    badgeClass: string;
    borderClass: string;
    items: typeof parsed.deny;
    filtered: typeof parsed.deny;
  }> = [
    {
      key: 'deny',
      label: 'Deny（拒绝）',
      desc: '最高优先级，命中直接阻断',
      badgeClass: 'bg-rose-500/15 text-rose-700 dark:text-rose-300',
      borderClass: 'border-rose-500/25',
      items: parsed.deny,
      filtered: parsed.deny.filter((e) => matchesSearchQuery(query, [e.rule, e.scope, 'deny'])),
    },
    {
      key: 'ask',
      label: 'Ask（询问）',
      desc: '命中后弹窗请求确认',
      badgeClass: 'bg-amber-500/15 text-amber-700 dark:text-amber-300',
      borderClass: 'border-amber-500/25',
      items: parsed.ask,
      filtered: parsed.ask.filter((e) => matchesSearchQuery(query, [e.rule, e.scope, 'ask'])),
    },
    {
      key: 'allow',
      label: 'Allow（放行）',
      desc: '未命中 Deny/Ask 时自动放行',
      badgeClass: 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300',
      borderClass: 'border-emerald-500/25',
      items: parsed.allow,
      filtered: parsed.allow.filter((e) => matchesSearchQuery(query, [e.rule, e.scope, 'allow'])),
    },
  ];

  const filteredTotal = groups.reduce((acc, g) => acc + g.filtered.length, 0);
  const countText = query.trim()
    ? `命中 ${filteredTotal} / ${parsed.totalCount} 条规则`
    : `共 ${parsed.totalCount} 条规则（Deny ${parsed.deny.length} · Ask ${parsed.ask.length} · Allow ${parsed.allow.length}）`;

  return (
    <div className="space-y-3">
      <SearchToolbar
        query={query}
        onQueryChange={onQueryChange}
        placeholder="搜索权限规则（如 read_file、git、.env）..."
        countText={countText}
        source={result.source}
        fetchedAt={result.fetchedAt}
        showRaw={showRaw}
        onToggleRaw={onToggleRaw}
      />

      {showRaw ? (
        <RawFallbackView result={result} />
      ) : (
        <>
          <div className="flex flex-wrap items-center gap-2 rounded-lg border border-slate-200/80 bg-slate-50 px-3 py-2 text-[11px] text-slate-600 dark:border-slate-800 dark:bg-slate-950/60 dark:text-slate-400">
            <span className="inline-flex items-center gap-1 font-medium text-slate-700 dark:text-slate-200">
              <Shield className="h-3.5 w-3.5 text-indigo-500" />
              <span>审批模式：</span>
              <span className="rounded bg-indigo-500/15 px-1.5 py-0.5 font-mono text-indigo-700 dark:text-indigo-300">
                {parsed.approvalMode}
              </span>
            </span>
            {parsed.settingsPath && (
              <span className="min-w-0 font-mono break-all opacity-80">{parsed.settingsPath}</span>
            )}
          </div>

          {parsed.totalCount === 0 ? (
            <EmptyCard
              icon={Shield}
              title="当前未配置显式权限规则"
              subtitle="所有工具调用将遵循当前审批模式默认策略。"
            />
          ) : filteredTotal === 0 ? (
            <EmptyCard icon={Search} title="未找到匹配的权限规则" subtitle="请尝试更换关键字。" />
          ) : (
            <div className="space-y-2.5">
              {groups.map((g) => {
                if (query.trim() && g.filtered.length === 0) return null;
                const isOpen = query.trim() ? true : openGroups[g.key] && g.items.length > 0;
                return (
                  <div
                    key={g.key}
                    className={`overflow-hidden rounded-xl border bg-slate-50/70 dark:bg-slate-950/50 ${g.borderClass}`}
                  >
                    <button
                      type="button"
                      onClick={() => setOpenGroups((prev) => ({ ...prev, [g.key]: !prev[g.key] }))}
                      className="flex w-full flex-wrap items-center justify-between gap-2 px-3.5 py-2.5 text-left transition hover:bg-slate-100/70 dark:hover:bg-slate-900/70"
                    >
                      <div className="flex flex-wrap items-center gap-2">
                        {isOpen ? (
                          <ChevronDown className="h-3.5 w-3.5 text-slate-400" />
                        ) : (
                          <ChevronRight className="h-3.5 w-3.5 text-slate-400" />
                        )}
                        <span className={`rounded-full px-2 py-0.5 text-[11px] font-semibold ${g.badgeClass}`}>
                          {g.label}
                        </span>
                        <span className="text-[11px] text-slate-500 dark:text-slate-400">{g.desc}</span>
                      </div>
                      <span className="rounded bg-slate-200/80 px-1.5 py-0.5 font-mono text-[11px] font-medium text-slate-600 dark:bg-slate-800 dark:text-slate-300">
                        {query.trim() ? `${g.filtered.length} / ${g.items.length}` : g.items.length}
                      </span>
                    </button>
                    {isOpen && (
                      <div className="border-t border-slate-200/70 p-2.5 dark:border-slate-800/80">
                        {g.filtered.length === 0 ? (
                          <div className="px-2 py-1 text-xs text-slate-400">暂无规则</div>
                        ) : (
                          <ul className="space-y-1.5">
                            {g.filtered.map((entry, idx) => (
                              <li
                                key={`${g.key}-${entry.scope}-${entry.rule}-${idx}`}
                                className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-slate-200/70 bg-white px-2.5 py-1.5 dark:border-slate-800 dark:bg-slate-900/80"
                              >
                                <code className="min-w-0 flex-1 font-mono text-xs break-all text-slate-800 dark:text-slate-200">
                                  {entry.rule}
                                </code>
                                <span className="shrink-0 rounded bg-slate-100 px-1.5 py-0.5 text-[10px] text-slate-500 dark:bg-slate-800 dark:text-slate-400">
                                  {entry.scope}
                                </span>
                              </li>
                            ))}
                          </ul>
                        )}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </>
      )}
    </div>
  );
}

function SkillsPanel({
  result,
  query,
  onQueryChange,
  showRaw,
  onToggleRaw,
  refreshing,
  onSyncFromCli,
}: {
  result: CliCommandResult;
  query: string;
  onQueryChange: (q: string) => void;
  showRaw: boolean;
  onToggleRaw: () => void;
  refreshing?: boolean;
  onSyncFromCli?: () => void;
}) {
  const parsed = useMemo(() => parseSkillsResult(result), [result]);
  if (!parsed.ok) {
    return (
      <RawFallbackView
        result={result}
        warning="当前 Skills 数据格式未能自动解析，已自动回退原始文本视图。"
      />
    );
  }

  const filtered = parsed.items.filter((s) =>
    matchesSearchQuery(query, [s.name, s.description, s.sourceLabel, s.plugin, s.path])
  );
  const countText = query.trim()
    ? `命中 ${filtered.length} / ${parsed.items.length} 个 Skills`
    : `共 ${parsed.items.length} 个 Skills`;

  return (
    <div className="space-y-3">
      <SearchToolbar
        query={query}
        onQueryChange={onQueryChange}
        placeholder="搜索 Skill 名称、来源或描述..."
        countText={countText}
        source={result.source}
        fetchedAt={result.fetchedAt}
        showRaw={showRaw}
        onToggleRaw={onToggleRaw}
        canSyncFromCli
        refreshing={refreshing}
        onSyncFromCli={onSyncFromCli}
      />

      {showRaw ? (
        <RawFallbackView result={result} />
      ) : parsed.items.length === 0 ? (
        <EmptyCard icon={Sparkles} title="暂无可用 Skills" />
      ) : filtered.length === 0 ? (
        <EmptyCard icon={Search} title="未找到匹配的 Skill" subtitle="请尝试更换关键字。" />
      ) : (
        <div className="space-y-2.5">
          {filtered.map((skill) => (
            <div
              key={`${skill.name}-${skill.path || ''}`}
              className="space-y-1.5 rounded-xl border border-slate-200 bg-slate-50/80 p-3.5 dark:border-slate-800 dark:bg-slate-950/60"
            >
              <div className="flex flex-wrap items-center gap-2">
                <Sparkles className="h-3.5 w-3.5 shrink-0 text-indigo-500" />
                <span className="font-mono text-sm font-semibold break-all text-slate-900 dark:text-slate-100">
                  {skill.name}
                </span>
                <span
                  className={`rounded-full px-2 py-0.5 text-[10px] font-medium ${
                    skill.sourceKind === 'plugin'
                      ? 'bg-violet-500/15 text-violet-700 dark:text-violet-300'
                      : skill.sourceKind === 'builtin'
                        ? 'bg-slate-200/80 text-slate-600 dark:bg-slate-800 dark:text-slate-300'
                        : 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300'
                  }`}
                >
                  {skill.sourceLabel}
                </span>
                {!skill.modelInvocable && (
                  <span className="rounded-full bg-amber-500/15 px-2 py-0.5 text-[10px] font-medium text-amber-700 dark:text-amber-300">
                    仅手动调用
                  </span>
                )}
              </div>
              {skill.description && (
                <p className="text-xs leading-relaxed text-slate-600 dark:text-slate-300">{skill.description}</p>
              )}
              {skill.path && (
                <div className="font-mono text-[11px] break-all text-slate-400 dark:text-slate-500">{skill.path}</div>
              )}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

function AgentsPanel({
  result,
  query,
  onQueryChange,
  showRaw,
  onToggleRaw,
  refreshing,
  onSyncFromCli,
}: {
  result: CliCommandResult;
  query: string;
  onQueryChange: (q: string) => void;
  showRaw: boolean;
  onToggleRaw: () => void;
  refreshing?: boolean;
  onSyncFromCli?: () => void;
}) {
  const parsed = useMemo(() => parseAgentsResult(result), [result]);
  if (!parsed.ok) {
    return (
      <RawFallbackView
        result={result}
        warning="当前 Agents 数据格式未能自动解析，已自动回退原始文本视图。"
      />
    );
  }

  const filtered = parsed.items.filter((a) =>
    matchesSearchQuery(query, [a.name, a.description, a.plugin, a.model, a.tools, a.path])
  );
  const countText = query.trim()
    ? `命中 ${filtered.length} / ${parsed.items.length} 个 Agents`
    : `共 ${parsed.items.length} 个自定义 Agents`;

  return (
    <div className="space-y-3">
      <SearchToolbar
        query={query}
        onQueryChange={onQueryChange}
        placeholder="搜索 Agent 名称、描述或所属插件..."
        countText={countText}
        source={result.source}
        fetchedAt={result.fetchedAt}
        showRaw={showRaw}
        onToggleRaw={onToggleRaw}
        canSyncFromCli
        refreshing={refreshing}
        onSyncFromCli={onSyncFromCli}
      />

      {showRaw ? (
        <RawFallbackView result={result} />
      ) : parsed.items.length === 0 ? (
        <EmptyCard
          icon={Bot}
          title="当前未配置自定义 Agents"
          subtitle="可在 ~/.gemini/config/agents/ 目录添加 .md 文件，或通过插件提供。"
        />
      ) : filtered.length === 0 ? (
        <EmptyCard icon={Search} title="未找到匹配的 Agent" subtitle="请尝试更换关键字。" />
      ) : (
        <div className="space-y-2.5">
          {filtered.map((agent) => (
            <div
              key={`${agent.name}-${agent.path || ''}`}
              className="space-y-2 rounded-xl border border-slate-200 bg-slate-50/80 p-3.5 dark:border-slate-800 dark:bg-slate-950/60"
            >
              <div className="flex flex-wrap items-center gap-2">
                <Bot className="h-4 w-4 shrink-0 text-indigo-500" />
                <span className="font-mono text-sm font-semibold break-all text-slate-900 dark:text-slate-100">
                  {agent.name}
                </span>
                <span
                  className={`rounded-full px-2 py-0.5 text-[10px] font-medium ${
                    agent.source === 'plugin'
                      ? 'bg-violet-500/15 text-violet-700 dark:text-violet-300'
                      : agent.source === 'global'
                        ? 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300'
                        : 'bg-sky-500/15 text-sky-700 dark:text-sky-300'
                  }`}
                >
                  {agent.plugin ? `插件: ${agent.plugin}` : agent.source === 'global' ? '全局' : 'CLI'}
                </span>
                {agent.model && (
                  <span className="rounded bg-slate-200/80 px-1.5 py-0.5 font-mono text-[10px] text-slate-600 dark:bg-slate-800 dark:text-slate-300">
                    model: {agent.model}
                  </span>
                )}
              </div>
              {agent.description && (
                <p className="text-xs leading-relaxed text-slate-600 dark:text-slate-300">{agent.description}</p>
              )}
              {agent.tools && agent.tools.length > 0 && (
                <div className="flex flex-wrap gap-1">
                  {agent.tools.map((t) => (
                    <span
                      key={t}
                      className="rounded border border-slate-200 bg-white px-1.5 py-0.5 font-mono text-[10px] text-slate-600 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-300"
                    >
                      {t}
                    </span>
                  ))}
                </div>
              )}
              {agent.path && (
                <div className="font-mono text-[11px] break-all text-slate-400 dark:text-slate-500">{agent.path}</div>
              )}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

function HooksPanel({
  result,
  query,
  onQueryChange,
  showRaw,
  onToggleRaw,
  refreshing,
  onSyncFromCli,
}: {
  result: CliCommandResult;
  query: string;
  onQueryChange: (q: string) => void;
  showRaw: boolean;
  onToggleRaw: () => void;
  refreshing?: boolean;
  onSyncFromCli?: () => void;
}) {
  const parsed = useMemo(() => parseHooksResult(result), [result]);
  if (!parsed.ok) {
    return (
      <RawFallbackView
        result={result}
        warning="当前 Hooks 数据格式未能自动解析，已自动回退原始文本视图。"
      />
    );
  }

  const filtered = parsed.items.filter((h) =>
    matchesSearchQuery(query, [
      h.name,
      h.source,
      h.plugin,
      h.enabled ? 'enabled' : 'disabled',
      ...h.actions.flatMap((a) => [a.event, a.matcher, a.type, a.command]),
    ])
  );
  const enabledCount = parsed.items.filter((h) => h.enabled).length;
  const countText = query.trim()
    ? `命中 ${filtered.length} / ${parsed.items.length} 个 Hooks`
    : `共 ${parsed.items.length} 个 Hooks · ${enabledCount} 个已启用`;

  return (
    <div className="space-y-3">
      <SearchToolbar
        query={query}
        onQueryChange={onQueryChange}
        placeholder="搜索 Hook 名称、事件（SessionStart/PreToolUse）、匹配器或命令..."
        countText={countText}
        source={result.source}
        fetchedAt={result.fetchedAt}
        showRaw={showRaw}
        onToggleRaw={onToggleRaw}
        canSyncFromCli
        refreshing={refreshing}
        onSyncFromCli={onSyncFromCli}
      />

      {showRaw ? (
        <RawFallbackView result={result} />
      ) : parsed.items.length === 0 ? (
        <EmptyCard
          icon={Webhook}
          title="当前未配置生命周期 Hooks"
          subtitle="可在 ~/.gemini/config/hooks.json 或插件中定义生命周期钩子。"
        />
      ) : filtered.length === 0 ? (
        <EmptyCard icon={Search} title="未找到匹配的 Hook" subtitle="请尝试更换关键字。" />
      ) : (
        <div className="space-y-2.5">
          {filtered.map((hook) => (
            <div
              key={`${hook.name}-${hook.source || ''}`}
              className="space-y-2.5 rounded-xl border border-slate-200 bg-slate-50/80 p-3.5 dark:border-slate-800 dark:bg-slate-950/60"
            >
              <div className="flex flex-wrap items-center gap-2">
                <Webhook className="h-4 w-4 shrink-0 text-indigo-500" />
                <span className="font-mono text-sm font-semibold break-all text-slate-900 dark:text-slate-100">
                  {hook.name}
                </span>
                <span
                  className={`inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-medium ${
                    hook.enabled
                      ? 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300'
                      : 'bg-slate-200/80 text-slate-600 dark:bg-slate-800 dark:text-slate-400'
                  }`}
                >
                  <span
                    className={`h-1.5 w-1.5 rounded-full ${hook.enabled ? 'bg-emerald-500' : 'bg-slate-400'}`}
                  />
                  <span>{hook.enabled ? '已启用' : '已停用'}</span>
                </span>
                {hook.plugin && (
                  <span className="rounded-full bg-violet-500/15 px-2 py-0.5 text-[10px] font-medium text-violet-700 dark:text-violet-300">
                    插件: {hook.plugin}
                  </span>
                )}
              </div>

              {hook.source && (
                <div className="font-mono text-[11px] break-all text-slate-400 dark:text-slate-500">
                  {hook.source}
                </div>
              )}

              {hook.actions.length > 0 && (
                <div className="space-y-2">
                  {hook.actions.map((act, idx) => (
                    <div
                      key={`${hook.name}-${act.event}-${idx}`}
                      className="space-y-1.5 rounded-lg border border-slate-200/80 bg-white p-2.5 dark:border-slate-800 dark:bg-slate-900/90"
                    >
                      <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
                        <span className="rounded bg-indigo-500/15 px-1.5 py-0.5 font-mono font-medium text-indigo-700 dark:text-indigo-300">
                          {act.event}
                        </span>
                        {act.matcher && (
                          <span className="rounded bg-amber-500/15 px-1.5 py-0.5 font-mono text-amber-700 dark:text-amber-300">
                            matcher: {act.matcher}
                          </span>
                        )}
                        <span className="rounded bg-slate-100 px-1.5 py-0.5 font-mono text-slate-600 dark:bg-slate-800 dark:text-slate-300">
                          {act.type}
                        </span>
                        {typeof act.timeoutSeconds === 'number' && (
                          <span className="text-slate-400 dark:text-slate-500">timeout {act.timeoutSeconds}s</span>
                        )}
                      </div>
                      <div className="rounded bg-slate-100/80 px-2 py-1 font-mono text-[11px] break-all text-slate-700 dark:bg-slate-950 dark:text-slate-200">
                        {act.command}
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

function PluginsPanel({
  result,
  query,
  onQueryChange,
  showRaw,
  onToggleRaw,
  pluginMutatingName,
  pluginConfirmTarget,
  pluginActionMessage,
  onRequestPluginConfirm,
  onConfirmPluginToggle,
  onDismissPluginMessage,
}: {
  result: CliCommandResult;
  query: string;
  onQueryChange: (q: string) => void;
  showRaw: boolean;
  onToggleRaw: () => void;
  pluginMutatingName?: string | null;
  pluginConfirmTarget?: { name: string; nextEnabled: boolean } | null;
  pluginActionMessage?: { kind: 'success' | 'error'; text: string } | null;
  onRequestPluginConfirm?: (target: { name: string; nextEnabled: boolean } | null) => void;
  onConfirmPluginToggle?: (name: string, nextEnabled: boolean) => void;
  onDismissPluginMessage?: () => void;
}) {
  const parsed = useMemo(() => parsePluginsResult(result), [result]);
  if (!parsed.ok) {
    return (
      <RawFallbackView
        result={result}
        warning="当前 Plugins 数据格式未能自动解析，已自动回退原始文本视图（暂不提供启停按钮）。"
      />
    );
  }

  const filtered = parsed.items.filter((p) =>
    matchesSearchQuery(query, [
      p.name,
      p.version,
      p.source,
      p.path,
      p.enabled ? 'enabled' : 'disabled',
      p.skills,
      p.agents,
      p.hooks,
    ])
  );
  const enabledCount = parsed.items.filter((p) => p.enabled).length;
  const countText = query.trim()
    ? `命中 ${filtered.length} / ${parsed.items.length} 个插件`
    : `共 ${parsed.items.length} 个已安装插件 · ${enabledCount} 个已启用`;

  return (
    <div className="space-y-3">
      <SearchToolbar
        query={query}
        onQueryChange={onQueryChange}
        placeholder="搜索插件名称、来源或内含 Skill / Agent / Hook..."
        countText={countText}
        source={result.source}
        fetchedAt={result.fetchedAt}
        showRaw={showRaw}
        onToggleRaw={onToggleRaw}
      />

      {!showRaw && (
        <div className="rounded-lg border border-slate-200/80 bg-slate-50 px-3 py-2 text-[11px] text-slate-600 dark:border-slate-800 dark:bg-slate-950/60 dark:text-slate-400">
          启用或停用插件会同步联动其携带的 Skills / Agents / Hooks，新建会话或重连 ACP 后生效。
        </div>
      )}

      {pluginActionMessage && (
        <div
          className={`flex items-start justify-between gap-2 rounded-xl border p-2.5 text-xs ${
            pluginActionMessage.kind === 'success'
              ? 'border-emerald-500/30 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300'
              : 'border-rose-500/30 bg-rose-500/10 text-rose-600 dark:text-rose-300'
          }`}
        >
          <span className="inline-flex min-w-0 items-start gap-1.5">
            {pluginActionMessage.kind === 'success' ? (
              <CheckCircle2 className="mt-0.5 h-3.5 w-3.5 shrink-0" />
            ) : (
              <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
            )}
            <span className="break-words">{pluginActionMessage.text}</span>
          </span>
          {onDismissPluginMessage && (
            <button
              type="button"
              onClick={onDismissPluginMessage}
              className="shrink-0 rounded p-0.5 opacity-75 hover:opacity-100"
              aria-label="关闭提示"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          )}
        </div>
      )}

      {showRaw ? (
        <RawFallbackView result={result} />
      ) : parsed.items.length === 0 ? (
        <EmptyCard
          icon={Package}
          title="当前未安装插件"
          subtitle="可在终端执行 agy plugin install <target> 安装后点击右上角刷新。"
        />
      ) : filtered.length === 0 ? (
        <EmptyCard icon={Search} title="未找到匹配的插件" subtitle="请尝试更换关键字。" />
      ) : (
        <div className="space-y-2.5">
          {filtered.map((plugin) => {
            const isMutating = pluginMutatingName === plugin.name;
            const isConfirming = pluginConfirmTarget?.name === plugin.name;
            const skillList = plugin.skills || [];
            const agentList = plugin.agents || [];
            const hookList = plugin.hooks || [];

            return (
              <div
                key={plugin.name}
                className="space-y-2.5 rounded-xl border border-slate-200 bg-slate-50/80 p-3.5 dark:border-slate-800 dark:bg-slate-950/60"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex min-w-0 flex-wrap items-center gap-2">
                    <Package className="h-4 w-4 shrink-0 text-indigo-500" />
                    <span className="truncate font-mono text-sm font-semibold text-slate-900 dark:text-slate-100">
                      {plugin.name}
                    </span>
                    {plugin.version && (
                      <span className="rounded bg-slate-200/80 px-1.5 py-0.5 font-mono text-[10px] font-medium text-slate-600 dark:bg-slate-800 dark:text-slate-300">
                        v{plugin.version}
                      </span>
                    )}
                    <span
                      className={`inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-medium ${
                        plugin.enabled
                          ? 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300'
                          : 'bg-slate-200/80 text-slate-600 dark:bg-slate-800 dark:text-slate-400'
                      }`}
                    >
                      <span
                        className={`h-1.5 w-1.5 rounded-full ${plugin.enabled ? 'bg-emerald-500' : 'bg-slate-400'}`}
                      />
                      <span>{plugin.enabled ? '已启用' : '已停用'}</span>
                    </span>
                    {plugin.source && (
                      <span className="rounded bg-indigo-500/10 px-1.5 py-0.5 text-[10px] text-indigo-700 dark:text-indigo-300">
                        {plugin.source}
                      </span>
                    )}
                  </div>

                  {parsed.canToggle && onRequestPluginConfirm && onConfirmPluginToggle && (
                    <button
                      type="button"
                      disabled={Boolean(pluginMutatingName)}
                      onClick={() => {
                        onDismissPluginMessage?.();
                        onRequestPluginConfirm(
                          isConfirming ? null : { name: plugin.name, nextEnabled: !plugin.enabled }
                        );
                      }}
                      className={`inline-flex shrink-0 items-center gap-1.5 rounded-lg px-2.5 py-1 text-xs font-medium transition disabled:cursor-not-allowed disabled:opacity-45 ${
                        plugin.enabled
                          ? 'border border-slate-200 bg-white text-slate-700 hover:border-rose-300 hover:bg-rose-50 hover:text-rose-600 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200 dark:hover:border-rose-500/40 dark:hover:bg-rose-500/10 dark:hover:text-rose-300'
                          : 'bg-indigo-600 text-white hover:bg-indigo-500'
                      }`}
                    >
                      {isMutating ? (
                        <Loader2 className="h-3.5 w-3.5 animate-spin" />
                      ) : (
                        <Power className="h-3.5 w-3.5" />
                      )}
                      <span>{isMutating ? '处理中...' : plugin.enabled ? '停用' : '启用'}</span>
                    </button>
                  )}
                </div>

                {(skillList.length > 0 || agentList.length > 0 || hookList.length > 0) && (
                  <div className="flex flex-wrap gap-1.5">
                    {skillList.map((s) => (
                      <span
                        key={`s-${s}`}
                        className="rounded-md bg-indigo-500/10 px-2 py-0.5 font-mono text-[11px] text-indigo-700 dark:text-indigo-300"
                      >
                        skill: {s}
                      </span>
                    ))}
                    {agentList.map((a) => (
                      <span
                        key={`a-${a}`}
                        className="rounded-md bg-violet-500/10 px-2 py-0.5 font-mono text-[11px] text-violet-700 dark:text-violet-300"
                      >
                        agent: {a}
                      </span>
                    ))}
                    {hookList.map((h) => (
                      <span
                        key={`h-${h}`}
                        className="rounded-md bg-amber-500/10 px-2 py-0.5 font-mono text-[11px] text-amber-700 dark:text-amber-300"
                      >
                        hook: {h}
                      </span>
                    ))}
                  </div>
                )}

                {plugin.path && (
                  <div className="font-mono text-[11px] break-all text-slate-400 dark:text-slate-500">
                    {plugin.path}
                  </div>
                )}

                {isConfirming && pluginConfirmTarget && onConfirmPluginToggle && onRequestPluginConfirm && (
                  <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-amber-500/35 bg-amber-500/10 px-3 py-2 text-xs text-amber-800 dark:text-amber-200">
                    <span className="min-w-0">
                      确认{pluginConfirmTarget.nextEnabled ? '启用' : '停用'}插件{' '}
                      <span className="font-mono font-semibold">{plugin.name}</span>？
                    </span>
                    <div className="flex shrink-0 items-center gap-1.5">
                      <button
                        type="button"
                        disabled={Boolean(pluginMutatingName)}
                        onClick={() => onConfirmPluginToggle(plugin.name, pluginConfirmTarget.nextEnabled)}
                        className={`rounded-md px-2.5 py-1 text-[11px] font-medium text-white transition disabled:cursor-not-allowed disabled:opacity-45 ${
                          pluginConfirmTarget.nextEnabled
                            ? 'bg-emerald-600 hover:bg-emerald-500'
                            : 'bg-rose-600 hover:bg-rose-500'
                        }`}
                      >
                        {pluginConfirmTarget.nextEnabled ? '确认启用' : '确认停用'}
                      </button>
                      <button
                        type="button"
                        disabled={Boolean(pluginMutatingName)}
                        onClick={() => onRequestPluginConfirm(null)}
                        className="rounded-md border border-amber-500/30 bg-white/80 px-2 py-1 text-[11px] font-medium text-slate-700 hover:bg-white dark:bg-slate-900 dark:text-slate-200 dark:hover:bg-slate-800"
                      >
                        取消
                      </button>
                    </div>
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

const CHANGELOG_KIND_STYLE: Record<
  ChangelogEntryKind,
  { label: string; className: string } | null
> = {
  added: { label: '新增', className: 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300' },
  improved: { label: '优化', className: 'bg-sky-500/15 text-sky-700 dark:text-sky-300' },
  fixed: { label: '修复', className: 'bg-amber-500/15 text-amber-700 dark:text-amber-300' },
  removed: { label: '移除', className: 'bg-rose-500/15 text-rose-700 dark:text-rose-300' },
  changed: { label: '变更', className: 'bg-violet-500/15 text-violet-700 dark:text-violet-300' },
  other: null,
};

const HELP_TAB_MAP: Record<string, Exclude<InfoModalTab, null>> = {
  usage: 'usage',
  credits: 'usage',
  config: 'config',
  mcp: 'mcp',
  permissions: 'permissions',
  skills: 'skills',
  agents: 'agents',
  plugin: 'plugin',
  hooks: 'hooks',
  changelog: 'changelog',
};

function InlineCodeText({ text }: { text: string }) {
  const segments = useMemo(() => splitInlineCodeSegments(text), [text]);
  return (
    <>
      {segments.map((seg, idx) =>
        seg.code ? (
          <code
            key={idx}
            className="mx-0.5 rounded bg-slate-200/80 px-1 py-0.5 font-mono text-[11px] text-slate-800 dark:bg-slate-800 dark:text-slate-200"
          >
            {seg.text}
          </code>
        ) : (
          <React.Fragment key={idx}>{seg.text}</React.Fragment>
        )
      )}
    </>
  );
}

function ChangelogPanel({
  result,
  query,
  onQueryChange,
  showRaw,
  onToggleRaw,
}: {
  result: CliCommandResult;
  query: string;
  onQueryChange: (q: string) => void;
  showRaw: boolean;
  onToggleRaw: () => void;
}) {
  const parsed = useMemo(() => parseChangelogResult(result), [result]);
  const [expandedMap, setExpandedMap] = useState<Record<string, boolean>>({});

  if (!parsed.ok) {
    return (
      <RawFallbackView
        result={result}
        warning="当前 Changelog 格式未能自动解析，已自动回退原始文本视图。"
      />
    );
  }

  const trimmedQuery = query.trim();
  const filteredSections = parsed.sections
    .map((sec) => {
      if (!trimmedQuery) return sec;
      const versionMatched = matchesSearchQuery(trimmedQuery, [sec.version, `v${sec.version}`]);
      if (versionMatched) return sec;
      const entries = sec.entries.filter((e) =>
        matchesSearchQuery(trimmedQuery, [e.text, e.kind, CHANGELOG_KIND_STYLE[e.kind]?.label])
      );
      return { ...sec, entries };
    })
    .filter((sec) => sec.entries.length > 0);

  const filteredEntriesTotal = filteredSections.reduce((sum, s) => sum + s.entries.length, 0);
  const countText = trimmedQuery
    ? `命中 ${filteredSections.length} 个版本 · ${filteredEntriesTotal} / ${parsed.totalEntries} 条变更`
    : `共 ${parsed.sections.length} 个版本 · ${parsed.totalEntries} 条变更`;

  const isSectionOpen = (version: string, idx: number): boolean => {
    if (trimmedQuery) return true;
    if (version in expandedMap) return expandedMap[version];
    return idx === 0;
  };

  const allExpanded =
    parsed.sections.length > 0 && parsed.sections.every((s, idx) => isSectionOpen(s.version, idx));

  const toggleAll = () => {
    const nextVal = !allExpanded;
    const nextMap: Record<string, boolean> = {};
    for (const s of parsed.sections) nextMap[s.version] = nextVal;
    setExpandedMap(nextMap);
  };

  return (
    <div className="space-y-3">
      <SearchToolbar
        query={query}
        onQueryChange={onQueryChange}
        placeholder="搜索版本号或变更关键词（如 1.5.28、acp、mcp、proxy）..."
        countText={countText}
        fetchedAt={result.fetchedAt}
        showRaw={showRaw}
        onToggleRaw={onToggleRaw}
      />

      {showRaw ? (
        <RawFallbackView result={result} />
      ) : parsed.sections.length === 0 ? (
        <EmptyCard icon={History} title="暂无 CLI 更新日志" />
      ) : filteredSections.length === 0 ? (
        <EmptyCard icon={Search} title="未找到匹配的更新条目" subtitle="请尝试更换版本号或关键字。" />
      ) : (
        <div className="space-y-2.5">
          {!trimmedQuery && parsed.sections.length > 1 && (
            <div className="flex justify-end">
              <button
                type="button"
                onClick={toggleAll}
                className="text-[11px] font-medium text-indigo-600 transition hover:text-indigo-500 dark:text-indigo-400 dark:hover:text-indigo-300"
              >
                {allExpanded ? '全部收起' : '全部展开'}
              </button>
            </div>
          )}

          {filteredSections.map((sec, idx) => {
            const open = isSectionOpen(sec.version, idx);
            return (
              <div
                key={sec.version}
                className="overflow-hidden rounded-xl border border-slate-200 bg-slate-50/80 dark:border-slate-800 dark:bg-slate-950/60"
              >
                <button
                  type="button"
                  onClick={() =>
                    setExpandedMap((prev) => ({
                      ...prev,
                      [sec.version]: !open,
                    }))
                  }
                  className="flex w-full items-center justify-between gap-2 px-3.5 py-2.5 text-left transition hover:bg-slate-100/70 dark:hover:bg-slate-900/70"
                >
                  <div className="flex items-center gap-2">
                    {open ? (
                      <ChevronDown className="h-3.5 w-3.5 text-slate-400" />
                    ) : (
                      <ChevronRight className="h-3.5 w-3.5 text-slate-400" />
                    )}
                    <span className="font-mono text-sm font-semibold text-slate-900 dark:text-slate-100">
                      v{sec.version}
                    </span>
                    {idx === 0 && !trimmedQuery && (
                      <span className="rounded-full bg-indigo-500/15 px-2 py-0.5 text-[10px] font-medium text-indigo-700 dark:text-indigo-300">
                        当前最新
                      </span>
                    )}
                  </div>
                  <span className="rounded bg-slate-200/80 px-1.5 py-0.5 font-mono text-[11px] text-slate-600 dark:bg-slate-800 dark:text-slate-300">
                    {sec.entries.length} 条
                  </span>
                </button>

                {open && (
                  <ul className="space-y-2 border-t border-slate-200/70 bg-white/70 p-3 dark:border-slate-800/80 dark:bg-slate-900/40">
                    {sec.entries.map((entry, eIdx) => {
                      const badge = CHANGELOG_KIND_STYLE[entry.kind];
                      return (
                        <li
                          key={`${sec.version}-${eIdx}`}
                          className="flex items-start gap-2 text-xs leading-relaxed text-slate-700 dark:text-slate-300"
                        >
                          {badge ? (
                            <span
                              className={`mt-0.5 shrink-0 rounded px-1.5 py-0.5 text-[10px] font-semibold ${badge.className}`}
                            >
                              {badge.label}
                            </span>
                          ) : (
                            <span className="mt-1.5 h-1.5 w-1.5 shrink-0 rounded-full bg-slate-400" />
                          )}
                          <span className="min-w-0 flex-1 break-words">
                            <InlineCodeText text={entry.text} />
                          </span>
                        </li>
                      );
                    })}
                  </ul>
                )}
              </div>
            );
          })}

          {parsed.truncated && (
            <div className="text-center text-[11px] text-slate-400 dark:text-slate-500">
              已截断部分更早历史版本（CLI 完整日志超过 60,000 字符）
            </div>
          )}
        </div>
      )}
    </div>
  );
}

function HelpPanel({
  result,
  query,
  onQueryChange,
  showRaw,
  onToggleRaw,
  onNavigateTab,
}: {
  result: CliCommandResult;
  query: string;
  onQueryChange: (q: string) => void;
  showRaw: boolean;
  onToggleRaw: () => void;
  onNavigateTab?: (tab: Exclude<InfoModalTab, null>) => void;
}) {
  const parsed = useMemo(() => parseHelpResult(result), [result]);
  if (!parsed.ok) {
    return (
      <RawFallbackView
        result={result}
        warning="当前 Help 数据格式未能自动解析，已自动回退原始文本视图。"
      />
    );
  }

  const filtered = parsed.commands.filter((c) =>
    matchesSearchQuery(query, [c.name, `/${c.name}`, c.aliases, c.description])
  );
  const countText = query.trim()
    ? `命中 ${filtered.length} / ${parsed.commands.length} 条 CLI 指令`
    : `共 ${parsed.commands.length} 条 CLI 指令`;

  return (
    <div className="space-y-3">
      <SearchToolbar
        query={query}
        onQueryChange={onQueryChange}
        placeholder="搜索指令名、别名或说明（如 config、usage、hooks）..."
        countText={countText}
        fetchedAt={result.fetchedAt}
        showRaw={showRaw}
        onToggleRaw={onToggleRaw}
      />

      {showRaw ? (
        <RawFallbackView result={result} />
      ) : (
        <>
          <div className="rounded-lg border border-slate-200/80 bg-slate-50 px-3 py-2 text-[11px] text-slate-600 dark:border-slate-800 dark:bg-slate-950/60 dark:text-slate-400">
            在聊天输入框键入{' '}
            <code className="rounded bg-slate-200/80 px-1 py-0.5 font-mono text-[10px] dark:bg-slate-800">/</code>{' '}
            可随时呼出完整指令补全（含 WebUI 扩展的 <code className="font-mono">/mcp</code>、
            <code className="font-mono">/update</code>、<code className="font-mono">/resume</code>）。
          </div>

          {parsed.commands.length === 0 ? (
            <EmptyCard icon={HelpCircle} title="暂无可用 CLI 指令说明" />
          ) : filtered.length === 0 ? (
            <EmptyCard icon={Search} title="未找到匹配的指令" subtitle="请尝试更换关键字。" />
          ) : (
            <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
              {filtered.map((cmd) => {
                const targetTab = HELP_TAB_MAP[cmd.name.toLowerCase()];
                return (
                  <div
                    key={cmd.name}
                    className="flex flex-col justify-between gap-2 rounded-xl border border-slate-200 bg-slate-50/80 p-3 dark:border-slate-800 dark:bg-slate-950/60"
                  >
                    <div className="space-y-1.5">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <Terminal className="h-3.5 w-3.5 shrink-0 text-indigo-500" />
                          <code className="font-mono text-xs font-semibold text-slate-900 dark:text-slate-100">
                            /{cmd.name}
                          </code>
                          {cmd.aliases.map((alias) => (
                            <span
                              key={alias}
                              className="rounded bg-slate-200/80 px-1.5 py-0.5 font-mono text-[10px] text-slate-600 dark:bg-slate-800 dark:text-slate-300"
                            >
                              /{alias}
                            </span>
                          ))}
                        </div>
                        {targetTab && onNavigateTab && (
                          <button
                            type="button"
                            onClick={() => onNavigateTab(targetTab)}
                            className="inline-flex shrink-0 items-center gap-0.5 rounded-md border border-indigo-500/30 bg-indigo-500/10 px-1.5 py-0.5 text-[10px] font-medium text-indigo-700 transition hover:bg-indigo-500/20 dark:text-indigo-300"
                          >
                            <span>前往</span>
                            <ArrowRight className="h-2.5 w-2.5" />
                          </button>
                        )}
                      </div>
                      {cmd.description && (
                        <p className="text-xs leading-relaxed text-slate-600 dark:text-slate-300">
                          {cmd.description}
                        </p>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </>
      )}
    </div>
  );
}

export function InfoStructuredPanel({
  tab,
  result,
  refreshing,
  onSyncFromCli,
  onNavigateTab,
  pluginMutatingName,
  pluginConfirmTarget,
  pluginActionMessage,
  onRequestPluginConfirm,
  onConfirmPluginToggle,
  onDismissPluginMessage,
}: InfoStructuredPanelProps) {
  const [query, setQuery] = useState('');
  const [showRaw, setShowRaw] = useState(false);

  if (tab === 'permissions') {
    return (
      <PermissionsPanel
        result={result}
        query={query}
        onQueryChange={setQuery}
        showRaw={showRaw}
        onToggleRaw={() => setShowRaw((v) => !v)}
      />
    );
  }
  if (tab === 'skills') {
    return (
      <SkillsPanel
        result={result}
        query={query}
        onQueryChange={setQuery}
        showRaw={showRaw}
        onToggleRaw={() => setShowRaw((v) => !v)}
        refreshing={refreshing}
        onSyncFromCli={onSyncFromCli}
      />
    );
  }
  if (tab === 'agents') {
    return (
      <AgentsPanel
        result={result}
        query={query}
        onQueryChange={setQuery}
        showRaw={showRaw}
        onToggleRaw={() => setShowRaw((v) => !v)}
        refreshing={refreshing}
        onSyncFromCli={onSyncFromCli}
      />
    );
  }
  if (tab === 'hooks') {
    return (
      <HooksPanel
        result={result}
        query={query}
        onQueryChange={setQuery}
        showRaw={showRaw}
        onToggleRaw={() => setShowRaw((v) => !v)}
        refreshing={refreshing}
        onSyncFromCli={onSyncFromCli}
      />
    );
  }
  if (tab === 'changelog') {
    return (
      <ChangelogPanel
        result={result}
        query={query}
        onQueryChange={setQuery}
        showRaw={showRaw}
        onToggleRaw={() => setShowRaw((v) => !v)}
      />
    );
  }
  if (tab === 'help') {
    return (
      <HelpPanel
        result={result}
        query={query}
        onQueryChange={setQuery}
        showRaw={showRaw}
        onToggleRaw={() => setShowRaw((v) => !v)}
        onNavigateTab={onNavigateTab}
      />
    );
  }
  return (
    <PluginsPanel
      result={result}
      query={query}
      onQueryChange={setQuery}
      showRaw={showRaw}
      onToggleRaw={() => setShowRaw((v) => !v)}
      pluginMutatingName={pluginMutatingName}
      pluginConfirmTarget={pluginConfirmTarget}
      pluginActionMessage={pluginActionMessage}
      onRequestPluginConfirm={onRequestPluginConfirm}
      onConfirmPluginToggle={onConfirmPluginToggle}
      onDismissPluginMessage={onDismissPluginMessage}
    />
  );
}

function getPathBasename(rawPath: string): string {
  const trimmed = rawPath.replace(/[\\/]+$/, '');
  if (!trimmed) return rawPath;
  const parts = trimmed.split(/[\\/]/);
  return parts[parts.length - 1] || rawPath;
}

function formatApprovalModeHint(mode: string): string | null {
  const normalized = mode.trim().toLowerCase();
  if (normalized === 'auto-edit' || normalized === 'auto_edit' || normalized === 'accept-edits') {
    return '自动批准文件编辑';
  }
  if (normalized === 'default' || normalized === 'ask') {
    return '按权限规则确认';
  }
  if (normalized === 'yolo' || normalized === 'auto' || normalized === 'auto-approve') {
    return '自动放行工具调用';
  }
  if (normalized === 'plan' || normalized === 'read-only') {
    return '只读 / 计划模式';
  }
  return null;
}

export function ConfigStructuredPanel({
  settingsPath,
  settings,
  onNavigateTab,
}: {
  settingsPath: string;
  settings: Record<string, unknown>;
  onNavigateTab?: (tab: Exclude<InfoModalTab, null>) => void;
}) {
  const [showRaw, setShowRaw] = useState(false);
  const [copiedPath, setCopiedPath] = useState(false);
  const [copiedJson, setCopiedJson] = useState(false);
  const pathCopyTimerRef = useRef<number | null>(null);
  const jsonCopyTimerRef = useRef<number | null>(null);

  const formattedJson = useMemo(() => JSON.stringify(settings, null, 2) ?? '{}', [settings]);
  const parsed = useMemo(() => parseConfigSettings(settings), [settings]);
  const extraJson = useMemo(
    () => (parsed.extraKeyCount > 0 ? JSON.stringify(parsed.extra, null, 2) : ''),
    [parsed.extra, parsed.extraKeyCount]
  );
  const [extraOpen, setExtraOpen] = useState(() => extraJson.split('\n').length <= 30);

  useEffect(() => {
    return () => {
      if (pathCopyTimerRef.current !== null) window.clearTimeout(pathCopyTimerRef.current);
      if (jsonCopyTimerRef.current !== null) window.clearTimeout(jsonCopyTimerRef.current);
    };
  }, []);

  const handleCopyPath = () => {
    void copyText(settingsPath).then((ok) => {
      if (!ok) return;
      setCopiedPath(true);
      if (pathCopyTimerRef.current !== null) window.clearTimeout(pathCopyTimerRef.current);
      pathCopyTimerRef.current = window.setTimeout(() => setCopiedPath(false), 1500);
    });
  };

  const handleCopyJson = () => {
    void copyText(formattedJson).then((ok) => {
      if (!ok) return;
      setCopiedJson(true);
      if (jsonCopyTimerRef.current !== null) window.clearTimeout(jsonCopyTimerRef.current);
      jsonCopyTimerRef.current = window.setTimeout(() => setCopiedJson(false), 1500);
    });
  };

  const hasCoreSettings =
    parsed.model !== null || parsed.approvalMode !== null || parsed.notifications !== null;
  const approvalHint = parsed.approvalMode ? formatApprovalModeHint(parsed.approvalMode) : null;
  const extraKeys = useMemo(() => Object.keys(parsed.extra), [parsed.extra]);

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-slate-200/80 bg-slate-50/90 px-3 py-2 text-xs dark:border-slate-800 dark:bg-slate-950/60">
        <div className="flex min-w-0 flex-1 items-center gap-1.5 text-slate-600 dark:text-slate-300">
          <FileText className="h-3.5 w-3.5 shrink-0 text-indigo-500" />
          <span className="min-w-0 truncate font-mono text-[11px]" title={settingsPath}>
            {settingsPath}
          </span>
          <button
            type="button"
            onClick={handleCopyPath}
            className="inline-flex shrink-0 items-center gap-1 rounded px-1.5 py-0.5 text-[11px] text-slate-500 transition hover:bg-slate-200/80 hover:text-slate-800 dark:text-slate-400 dark:hover:bg-slate-800 dark:hover:text-slate-100"
            title="复制配置文件路径"
            aria-label="复制配置文件路径"
          >
            {copiedPath ? (
              <Check className="h-3 w-3 text-emerald-500" />
            ) : (
              <Copy className="h-3 w-3" />
            )}
          </button>
        </div>

        <div className="flex shrink-0 items-center gap-1.5">
          <button
            type="button"
            onClick={handleCopyJson}
            className="inline-flex items-center gap-1 rounded-lg border border-slate-200 bg-white px-2 py-1 text-[11px] font-medium text-slate-700 transition hover:bg-slate-100 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-300 dark:hover:bg-slate-800"
          >
            {copiedJson ? (
              <Check className="h-3 w-3 text-emerald-500" />
            ) : (
              <Copy className="h-3 w-3" />
            )}
            <span>{copiedJson ? '已复制' : '复制 JSON'}</span>
          </button>
          <button
            type="button"
            onClick={() => setShowRaw((v) => !v)}
            className={`inline-flex items-center gap-1 rounded-lg border px-2 py-1 text-[11px] font-medium transition ${
              showRaw
                ? 'border-indigo-500/40 bg-indigo-500/15 text-indigo-700 dark:text-indigo-300'
                : 'border-slate-200 bg-white text-slate-700 hover:bg-slate-100 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-300 dark:hover:bg-slate-800'
            }`}
          >
            <Code2 className="h-3 w-3" />
            <span>{showRaw ? '结构化' : '原始 JSON'}</span>
          </button>
        </div>
      </div>

      {showRaw ? (
        <JsonCodeBlock jsonText={formattedJson} />
      ) : parsed.isEmpty ? (
        <EmptyCard
          icon={Settings}
          title="当前配置文件为空或尚未创建"
          subtitle="配置变更后会保存在上方路径的 settings.json 中。"
        />
      ) : (
        <div className="space-y-3">
          {hasCoreSettings && (
            <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-3">
              <div className="rounded-xl border border-slate-200 bg-slate-50/80 p-3 dark:border-slate-800 dark:bg-slate-950/60">
                <div className="flex items-center gap-1.5 text-[11px] font-medium text-slate-500 dark:text-slate-400">
                  <Sparkles className="h-3.5 w-3.5 text-indigo-500" />
                  <span>默认模型</span>
                </div>
                <div className="mt-1.5 break-words text-xs font-semibold text-slate-900 dark:text-slate-100">
                  {parsed.model || (
                    <span className="font-normal text-slate-400 dark:text-slate-500">未指定</span>
                  )}
                </div>
              </div>

              <div className="rounded-xl border border-slate-200 bg-slate-50/80 p-3 dark:border-slate-800 dark:bg-slate-950/60">
                <div className="flex items-center gap-1.5 text-[11px] font-medium text-slate-500 dark:text-slate-400">
                  <Shield className="h-3.5 w-3.5 text-indigo-500" />
                  <span>审批模式</span>
                </div>
                <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
                  {parsed.approvalMode ? (
                    <>
                      <span className="rounded bg-indigo-500/15 px-1.5 py-0.5 font-mono text-xs font-medium text-indigo-700 dark:text-indigo-300">
                        {parsed.approvalMode}
                      </span>
                      {approvalHint && (
                        <span className="text-[11px] text-slate-500 dark:text-slate-400">
                          {approvalHint}
                        </span>
                      )}
                    </>
                  ) : (
                    <span className="text-xs text-slate-400 dark:text-slate-500">未指定</span>
                  )}
                </div>
              </div>

              <div className="rounded-xl border border-slate-200 bg-slate-50/80 p-3 dark:border-slate-800 dark:bg-slate-950/60">
                <div className="flex items-center gap-1.5 text-[11px] font-medium text-slate-500 dark:text-slate-400">
                  <Bell className="h-3.5 w-3.5 text-indigo-500" />
                  <span>CLI 通知</span>
                </div>
                <div className="mt-1.5">
                  {parsed.notifications === null ? (
                    <span className="text-xs text-slate-400 dark:text-slate-500">未指定</span>
                  ) : parsed.notifications.kind === 'boolean' ? (
                    <span
                      className={`inline-flex items-center gap-1.5 rounded-full px-2 py-0.5 text-[11px] font-medium ${
                        parsed.notifications.enabled
                          ? 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300'
                          : 'bg-slate-200/80 text-slate-600 dark:bg-slate-800 dark:text-slate-400'
                      }`}
                    >
                      <span
                        className={`h-1.5 w-1.5 rounded-full ${
                          parsed.notifications.enabled ? 'bg-emerald-500' : 'bg-slate-400'
                        }`}
                      />
                      {parsed.notifications.enabled ? '已开启' : '已关闭'}
                    </span>
                  ) : (
                    <span className="rounded bg-slate-200/80 px-1.5 py-0.5 font-mono text-xs text-slate-700 dark:bg-slate-800 dark:text-slate-200">
                      {parsed.notifications.value}
                    </span>
                  )}
                </div>
              </div>
            </div>
          )}

          {parsed.permissions !== null && (
            <div className="flex flex-wrap items-center justify-between gap-2.5 rounded-xl border border-slate-200 bg-slate-50/80 px-3.5 py-2.5 dark:border-slate-800 dark:bg-slate-950/60">
              <div className="flex flex-wrap items-center gap-2">
                <span className="inline-flex items-center gap-1.5 text-xs font-semibold text-slate-800 dark:text-slate-100">
                  <Shield className="h-3.5 w-3.5 text-indigo-500" />
                  <span>权限规则</span>
                </span>
                <span className="text-[11px] text-slate-500 dark:text-slate-400">
                  共 {parsed.permissions.totalCount} 条
                </span>
                <span className="rounded-full bg-rose-500/15 px-2 py-0.5 text-[11px] font-medium text-rose-700 dark:text-rose-300">
                  Deny {parsed.permissions.denyCount}
                </span>
                <span className="rounded-full bg-amber-500/15 px-2 py-0.5 text-[11px] font-medium text-amber-700 dark:text-amber-300">
                  Ask {parsed.permissions.askCount}
                </span>
                <span className="rounded-full bg-emerald-500/15 px-2 py-0.5 text-[11px] font-medium text-emerald-700 dark:text-emerald-300">
                  Allow {parsed.permissions.allowCount}
                </span>
              </div>
              {onNavigateTab && (
                <button
                  type="button"
                  onClick={() => onNavigateTab('permissions')}
                  className="inline-flex shrink-0 items-center gap-1 rounded-lg border border-indigo-500/30 bg-indigo-500/10 px-2.5 py-1 text-[11px] font-medium text-indigo-700 transition hover:bg-indigo-500/20 dark:text-indigo-300"
                >
                  <span>前往 Permissions</span>
                  <ArrowRight className="h-3 w-3" />
                </button>
              )}
            </div>
          )}

          {parsed.commandHooks.length > 0 && (
            <div className="space-y-2">
              <div className="flex items-center gap-1.5 px-0.5 text-xs font-semibold text-slate-700 dark:text-slate-200">
                <Terminal className="h-3.5 w-3.5 text-indigo-500" />
                <span>终端集成</span>
                <span className="rounded-full bg-slate-200/80 px-1.5 py-0.5 text-[10px] font-medium text-slate-600 dark:bg-slate-800 dark:text-slate-400">
                  {parsed.commandHooks.length}
                </span>
              </div>
              <div className="space-y-2">
                {parsed.commandHooks.map((hook) => (
                  <div
                    key={hook.key}
                    className="space-y-2 rounded-xl border border-slate-200 bg-slate-50/80 p-3 dark:border-slate-800 dark:bg-slate-950/60"
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="text-xs font-semibold text-slate-800 dark:text-slate-100">
                          {hook.label}
                        </span>
                        {hook.type && (
                          <span className="rounded bg-slate-200/80 px-1.5 py-0.5 font-mono text-[10px] text-slate-600 dark:bg-slate-800 dark:text-slate-300">
                            {hook.type}
                          </span>
                        )}
                      </div>
                      {hook.enabled !== null && (
                        <span
                          className={`inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-medium ${
                            hook.enabled
                              ? 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300'
                              : 'bg-slate-200/80 text-slate-600 dark:bg-slate-800 dark:text-slate-400'
                          }`}
                        >
                          <span
                            className={`h-1.5 w-1.5 rounded-full ${
                              hook.enabled ? 'bg-emerald-500' : 'bg-slate-400'
                            }`}
                          />
                          {hook.enabled ? '已启用' : '已禁用'}
                        </span>
                      )}
                    </div>
                    {hook.command && (
                      <div className="agy-code-scroll overflow-x-auto rounded-lg border border-slate-200/80 bg-white px-2.5 py-1.5 font-mono text-[11px] whitespace-nowrap text-slate-700 dark:border-slate-800 dark:bg-slate-900/90 dark:text-slate-200">
                        {hook.command}
                      </div>
                    )}
                  </div>
                ))}
              </div>
            </div>
          )}

          {parsed.trustedWorkspaces !== null && (
            <div className="space-y-2">
              <div className="flex items-center gap-1.5 px-0.5 text-xs font-semibold text-slate-700 dark:text-slate-200">
                <FolderOpen className="h-3.5 w-3.5 text-indigo-500" />
                <span>受信任工作空间</span>
                <span className="rounded-full bg-slate-200/80 px-1.5 py-0.5 text-[10px] font-medium text-slate-600 dark:bg-slate-800 dark:text-slate-400">
                  {parsed.trustedWorkspaces.length}
                </span>
              </div>
              {parsed.trustedWorkspaces.length === 0 ? (
                <div className="rounded-xl border border-dashed border-slate-300 bg-slate-50/70 px-3.5 py-3 text-xs text-slate-500 dark:border-slate-700 dark:bg-slate-950/40 dark:text-slate-400">
                  暂未配置受信任工作空间。
                </div>
              ) : (
                <div className="divide-y divide-slate-200/70 overflow-hidden rounded-xl border border-slate-200 bg-slate-50/80 dark:divide-slate-800/80 dark:border-slate-800 dark:bg-slate-950/60">
                  {parsed.trustedWorkspaces.map((wsPath, idx) => (
                    <div key={`${wsPath}-${idx}`} className="flex items-start gap-2.5 px-3 py-2">
                      <FolderOpen className="mt-0.5 h-3.5 w-3.5 shrink-0 text-slate-400 dark:text-slate-500" />
                      <div className="min-w-0 flex-1">
                        <div className="text-xs font-medium text-slate-800 dark:text-slate-100">
                          {getPathBasename(wsPath)}
                        </div>
                        <div className="mt-0.5 font-mono text-[11px] break-all text-slate-500 dark:text-slate-400">
                          {wsPath}
                        </div>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}

          {parsed.extraKeyCount > 0 && (
            <div className="overflow-hidden rounded-xl border border-slate-200 bg-slate-50/60 dark:border-slate-800 dark:bg-slate-950/50">
              <button
                type="button"
                onClick={() => setExtraOpen((v) => !v)}
                className="flex w-full items-center justify-between gap-2 px-3.5 py-2.5 text-left transition hover:bg-slate-100/80 dark:hover:bg-slate-900/60"
              >
                <div className="flex min-w-0 items-center gap-1.5">
                  {extraOpen ? (
                    <ChevronDown className="h-3.5 w-3.5 shrink-0 text-slate-400" />
                  ) : (
                    <ChevronRight className="h-3.5 w-3.5 shrink-0 text-slate-400" />
                  )}
                  <span className="shrink-0 text-xs font-semibold text-slate-700 dark:text-slate-200">
                    其他配置字段
                  </span>
                  <span className="shrink-0 rounded-full bg-slate-200/80 px-1.5 py-0.5 text-[10px] font-medium text-slate-600 dark:bg-slate-800 dark:text-slate-400">
                    {parsed.extraKeyCount} 项
                  </span>
                  {!extraOpen && (
                    <span className="truncate font-mono text-[11px] text-slate-400 dark:text-slate-500">
                      {extraKeys.join(', ')}
                    </span>
                  )}
                </div>
              </button>
              {extraOpen && (
                <div className="border-t border-slate-200/80 p-2.5 dark:border-slate-800">
                  <JsonCodeBlock jsonText={extraJson} />
                </div>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
