import fs from 'node:fs';
import path from 'node:path';
import type { CliCommandResult, PluginInfo } from '../shared/protocol.js';

export interface CustomizationRoots {
  agyCliDir: string;
  geminiConfigDir: string;
  builtinSkillsDirs: string[];
}

export interface LocalHookAction {
  event: string;
  matcher?: string;
  type: string;
  command: string;
  timeout_seconds?: number;
}

export interface LocalHookEntry {
  name: string;
  enabled: boolean;
  source: string;
  plugin?: string;
  actions: LocalHookAction[];
}

export interface LocalAgentEntry {
  name: string;
  description: string;
  source: 'global' | 'plugin';
  plugin?: string;
  model?: string;
  tools?: string[];
  path: string;
}

export interface LocalSkillEntry {
  name: string;
  description: string;
  path: string;
  plugin?: string;
  builtin: boolean;
  model_invocable: boolean;
}

const MAX_LOCAL_CUSTOMIZATION_FILE_BYTES = 64 * 1024;
const FLAT_HOOK_EVENTS = ['SessionStart', 'PreInvocation', 'PostInvocation', 'Stop'] as const;
const GROUPED_HOOK_EVENTS = ['PreToolUse', 'PostToolUse'] as const;

export function resolveCustomizationRoots(agySettingsPath: string): CustomizationRoots {
  const resolvedSettings = path.resolve(agySettingsPath);
  const agyCliDir = path.dirname(resolvedSettings);
  const geminiRoot = path.dirname(agyCliDir);
  return {
    agyCliDir,
    geminiConfigDir: path.join(geminiRoot, 'config'),
    builtinSkillsDirs: [
      path.join(agyCliDir, 'builtin', 'skills'),
      path.join(agyCliDir, 'builtin', 'contrib', 'skills'),
    ],
  };
}

function isPathInsideRoot(rootReal: string, targetReal: string): boolean {
  const rel = path.relative(rootReal, targetReal);
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

/**
 * Safely reads a UTF-8 file strictly contained within `rootDir` (rejecting escaping symlinks,
 * directories, and oversized files). Returns `null` on any missing or unsafe file.
 */
export function readContainedCustomizationFile(
  rootDir: string,
  filePath: string,
  maxBytes = MAX_LOCAL_CUSTOMIZATION_FILE_BYTES
): string | null {
  try {
    const rootReal = fs.realpathSync(rootDir);
    const targetReal = fs.realpathSync(filePath);
    if (!isPathInsideRoot(rootReal, targetReal)) return null;
    const stat = fs.statSync(targetReal);
    if (!stat.isFile() || stat.size > maxBytes) return null;
    return fs.readFileSync(targetReal, 'utf8');
  } catch {
    return null;
  }
}

function unquoteYamlScalar(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.length >= 2) {
    if ((trimmed.startsWith('"') && trimmed.endsWith('"')) || (trimmed.startsWith("'") && trimmed.endsWith("'"))) {
      return trimmed.slice(1, -1);
    }
  }
  return trimmed;
}

/**
 * Minimal, dependency-free YAML frontmatter parser for SKILL.md / agent *.md files.
 * Supports scalar strings/booleans, folded (`>`/`>-`) and literal (`|`/`|-`) multiline strings,
 * and simple dash-prefixed string lists (`tools:`).
 */
export function parseSimpleYamlFrontmatter(markdown: string): Record<string, string | boolean | string[]> {
  const normalized = markdown.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
  if (!normalized.startsWith('---\n')) return {};
  const endIdx = normalized.indexOf('\n---', 4);
  if (endIdx < 0) return {};

  const block = normalized.slice(4, endIdx);
  const lines = block.split('\n');
  const out: Record<string, string | boolean | string[]> = {};

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!line.trim() || line.trim().startsWith('#')) continue;
    const keyMatch = line.match(/^([A-Za-z0-9_-]+)\s*:\s*(.*)$/);
    if (!keyMatch) continue;

    const key = keyMatch[1];
    const rest = keyMatch[2].trim();

    if (rest === '>' || rest === '>-' || rest === '|' || rest === '|-') {
      const isFolded = rest.startsWith('>');
      const collected: string[] = [];
      let baseIndent: number | null = null;
      while (i + 1 < lines.length) {
        const nextLine = lines[i + 1];
        if (!nextLine.trim()) {
          collected.push('');
          i += 1;
          continue;
        }
        const indentMatch = nextLine.match(/^(\s+)/);
        if (!indentMatch) break;
        const indent = indentMatch[1].length;
        if (baseIndent === null) baseIndent = indent;
        if (indent < baseIndent) break;
        collected.push(nextLine.slice(baseIndent));
        i += 1;
      }
      const joined = isFolded
        ? collected
            .map((l) => l.trim())
            .filter((l, idx, arr) => l !== '' || (idx > 0 && arr[idx - 1] !== ''))
            .join(' ')
            .replace(/\s+/g, ' ')
            .trim()
        : collected.join('\n').trim();
      out[key] = joined;
      continue;
    }

    if (rest === '') {
      // Potential YAML list (e.g. `tools:\n  - view_file`)
      const listItems: string[] = [];
      let j = i + 1;
      while (j < lines.length) {
        const nextLine = lines[j];
        if (!nextLine.trim()) {
          j += 1;
          continue;
        }
        const itemMatch = nextLine.match(/^\s+-\s+(.+)$/);
        if (!itemMatch) break;
        listItems.push(unquoteYamlScalar(itemMatch[1]));
        j += 1;
      }
      if (listItems.length > 0) {
        out[key] = listItems;
        i = j - 1;
      }
      continue;
    }

    if (rest === 'true' || rest === 'false') {
      out[key] = rest === 'true';
    } else if (rest.startsWith('[') && rest.endsWith(']')) {
      const inner = rest.slice(1, -1).trim();
      out[key] = inner
        ? inner
            .split(',')
            .map((part) => unquoteYamlScalar(part))
            .filter(Boolean)
        : [];
    } else {
      out[key] = unquoteYamlScalar(rest);
    }
  }

  return out;
}

function readSafeSubdirs(dirPath: string): string[] {
  try {
    const entries = fs.readdirSync(dirPath, { withFileTypes: true });
    return entries.filter((e) => e.isDirectory() || e.isSymbolicLink()).map((e) => e.name);
  } catch {
    return [];
  }
}

function parseHooksJsonFile(
  rootDir: string,
  hooksJsonPath: string,
  sanitizeCommand: (raw: string) => string,
  pluginName?: string
): LocalHookEntry[] {
  const content = readContainedCustomizationFile(rootDir, hooksJsonPath);
  if (!content) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(content);
  } catch {
    return [];
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return [];

  const entries: LocalHookEntry[] = [];
  for (const [hookName, rawSpec] of Object.entries(parsed as Record<string, unknown>)) {
    if (!hookName.trim() || !rawSpec || typeof rawSpec !== 'object' || Array.isArray(rawSpec)) continue;
    const spec = rawSpec as Record<string, unknown>;
    const enabled = spec.enabled !== false;
    const actions: LocalHookAction[] = [];

    for (const eventName of FLAT_HOOK_EVENTS) {
      const handlers = spec[eventName];
      if (!Array.isArray(handlers)) continue;
      for (const h of handlers) {
        if (!h || typeof h !== 'object') continue;
        const handler = h as Record<string, unknown>;
        if (typeof handler.command !== 'string' || !handler.command.trim()) continue;
        actions.push({
          event: eventName,
          type: typeof handler.type === 'string' && handler.type.trim() ? handler.type.trim() : 'command',
          command: sanitizeCommand(handler.command.trim()),
          ...(typeof handler.timeout === 'number' && Number.isFinite(handler.timeout)
            ? { timeout_seconds: handler.timeout }
            : {}),
        });
      }
    }

    for (const eventName of GROUPED_HOOK_EVENTS) {
      const groups = spec[eventName];
      if (!Array.isArray(groups)) continue;
      for (const g of groups) {
        if (!g || typeof g !== 'object') continue;
        const group = g as Record<string, unknown>;
        const matcher = typeof group.matcher === 'string' ? group.matcher.trim() : '';
        const handlers = Array.isArray(group.hooks) ? group.hooks : [];
        for (const h of handlers) {
          if (!h || typeof h !== 'object') continue;
          const handler = h as Record<string, unknown>;
          if (typeof handler.command !== 'string' || !handler.command.trim()) continue;
          actions.push({
            event: eventName,
            ...(matcher ? { matcher } : {}),
            type: typeof handler.type === 'string' && handler.type.trim() ? handler.type.trim() : 'command',
            command: sanitizeCommand(handler.command.trim()),
            ...(typeof handler.timeout === 'number' && Number.isFinite(handler.timeout)
              ? { timeout_seconds: handler.timeout }
              : {}),
          });
        }
      }
    }

    entries.push({
      name: hookName,
      enabled,
      source: hooksJsonPath,
      ...(pluginName ? { plugin: pluginName } : {}),
      actions,
    });
  }

  return entries;
}

export function scanLocalHooks(
  roots: CustomizationRoots,
  enabledPlugins: PluginInfo[],
  sanitizeCommand: (raw: string) => string
): CliCommandResult {
  const hooks: LocalHookEntry[] = [];
  hooks.push(
    ...parseHooksJsonFile(roots.geminiConfigDir, path.join(roots.geminiConfigDir, 'hooks.json'), sanitizeCommand)
  );
  for (const plugin of enabledPlugins) {
    if (!plugin.enabled || !plugin.path) continue;
    hooks.push(
      ...parseHooksJsonFile(plugin.path, path.join(plugin.path, 'hooks.json'), sanitizeCommand, plugin.name)
    );
  }

  const tsvLines: string[] = [];
  for (const h of hooks) {
    const status = h.enabled ? 'enabled' : 'disabled';
    if (h.actions.length === 0) {
      tsvLines.push(`${h.name}\t${status}\t-\t-\t-\t-`);
      continue;
    }
    for (const a of h.actions) {
      tsvLines.push(`${h.name}\t${status}\t${a.event}\t${a.matcher || '-'}\t${a.type}\t${a.command}`);
    }
  }

  return {
    command: 'hooks',
    status: 'SUCCESS',
    source: 'local',
    fetchedAt: new Date().toISOString(),
    response: tsvLines.length > 0 ? tsvLines.join('\n') : '(无内容)',
    data: { hooks },
  };
}

function scanAgentsInDir(
  rootDir: string,
  agentsDir: string,
  source: 'global' | 'plugin',
  seen: Set<string>,
  out: LocalAgentEntry[],
  pluginName?: string
): void {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(agentsDir, { withFileTypes: true });
  } catch {
    return;
  }

  const candidateFiles: Array<{ fallbackName: string; filePath: string }> = [];
  for (const entry of entries) {
    if ((entry.isFile() || entry.isSymbolicLink()) && entry.name.toLowerCase().endsWith('.md')) {
      candidateFiles.push({
        fallbackName: entry.name.slice(0, -3),
        filePath: path.join(agentsDir, entry.name),
      });
    } else if (entry.isDirectory() || entry.isSymbolicLink()) {
      const nested = path.join(agentsDir, entry.name, 'agent.md');
      candidateFiles.push({ fallbackName: entry.name, filePath: nested });
    }
  }

  for (const { fallbackName, filePath } of candidateFiles) {
    const content = readContainedCustomizationFile(rootDir, filePath);
    if (!content) continue;
    const fm = parseSimpleYamlFrontmatter(content);
    const name = typeof fm.name === 'string' && fm.name.trim() ? fm.name.trim() : fallbackName;
    if (!name || seen.has(name)) continue;
    seen.add(name);
    const description = typeof fm.description === 'string' ? fm.description.trim() : '';
    const model = typeof fm.model === 'string' && fm.model.trim() ? fm.model.trim() : undefined;
    const tools = Array.isArray(fm.tools) ? fm.tools.filter(Boolean) : undefined;
    out.push({
      name,
      description,
      source,
      ...(pluginName ? { plugin: pluginName } : {}),
      ...(model ? { model } : {}),
      ...(tools && tools.length > 0 ? { tools } : {}),
      path: filePath,
    });
  }
}

export function scanLocalAgents(roots: CustomizationRoots, enabledPlugins: PluginInfo[]): CliCommandResult {
  const seen = new Set<string>();
  const agents: LocalAgentEntry[] = [];

  scanAgentsInDir(roots.geminiConfigDir, path.join(roots.geminiConfigDir, 'agents'), 'global', seen, agents);
  for (const plugin of enabledPlugins) {
    if (!plugin.enabled || !plugin.path) continue;
    scanAgentsInDir(plugin.path, path.join(plugin.path, 'agents'), 'plugin', seen, agents, plugin.name);
  }

  agents.sort((a, b) => a.name.localeCompare(b.name));
  return {
    command: 'agents',
    status: 'SUCCESS',
    source: 'local',
    fetchedAt: new Date().toISOString(),
    response: agents.length > 0 ? agents.map((a) => a.name).join('\n') : '(无内容)',
    data: { agents },
  };
}

function scanSkillsInDir(
  rootDir: string,
  skillsDir: string,
  options: { builtin: boolean; pluginName?: string },
  seen: Set<string>,
  out: LocalSkillEntry[]
): void {
  const subdirs = readSafeSubdirs(skillsDir);
  for (const subdir of subdirs) {
    const skillPath = path.join(skillsDir, subdir, 'SKILL.md');
    const content = readContainedCustomizationFile(rootDir, skillPath);
    if (!content) continue;
    const fm = parseSimpleYamlFrontmatter(content);
    if (options.builtin) {
      if (fm['disable-slash-command'] === true || fm.hidden === true || fm.internal === true) {
        continue;
      }
    }
    const baseName = typeof fm.name === 'string' && fm.name.trim() ? fm.name.trim() : subdir;
    if (!baseName) continue;
    const fullName = options.pluginName ? `${options.pluginName}:${baseName}` : baseName;
    if (seen.has(fullName)) continue;
    seen.add(fullName);

    const description = typeof fm.description === 'string' ? fm.description.trim() : '';
    const modelInvocable = fm['disable-model-invocation'] !== true;
    out.push({
      name: fullName,
      description,
      path: skillPath,
      ...(options.pluginName ? { plugin: options.pluginName } : {}),
      builtin: options.builtin,
      model_invocable: modelInvocable,
    });
  }
}

export function scanLocalSkills(roots: CustomizationRoots, enabledPlugins: PluginInfo[]): CliCommandResult {
  const seen = new Set<string>();
  const skills: LocalSkillEntry[] = [];

  // Priority: global > enabled plugins > built-in
  scanSkillsInDir(roots.geminiConfigDir, path.join(roots.geminiConfigDir, 'skills'), { builtin: false }, seen, skills);
  for (const plugin of enabledPlugins) {
    if (!plugin.enabled || !plugin.path) continue;
    scanSkillsInDir(
      plugin.path,
      path.join(plugin.path, 'skills'),
      { builtin: false, pluginName: plugin.name },
      seen,
      skills
    );
  }
  for (const builtinDir of roots.builtinSkillsDirs) {
    scanSkillsInDir(roots.agyCliDir, builtinDir, { builtin: true }, seen, skills);
  }

  skills.sort((a, b) => a.name.localeCompare(b.name));
  const tsvLines = skills.map((s) => `${s.name}\t${s.description}`);
  return {
    command: 'skills',
    status: 'SUCCESS',
    source: 'local',
    fetchedAt: new Date().toISOString(),
    response: tsvLines.length > 0 ? tsvLines.join('\n') : '(无内容)',
    data: { skills },
  };
}
