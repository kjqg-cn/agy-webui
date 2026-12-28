import type {
  ChatBlock,
  ChatMessage,
  ToolCallItem,
  ToolChangedFileHint,
  ToolFileChangeKind,
} from './protocol.js';

export type TurnFileChangeKind = ToolFileChangeKind;

export interface TurnChangedFile {
  path: string;
  displayPath: string;
  inWorkspace: boolean;
  /** Owning workspace root path when inside primary `cwd` or an attached additional directory. */
  workspaceCwd?: string;
  /** Workspace-relative POSIX path within `workspaceCwd` (used for Git Diff targeting). */
  workspaceRelativePath?: string;
  changeKind: TurnFileChangeKind;
  editCount: number;
  startLine?: number;
}

const MUTATING_TOOL_KINDS = new Set(['edit', 'write', 'delete', 'move']);
const NON_MUTATING_TOOL_KINDS = new Set(['execute', 'read', 'search', 'fetch', 'think']);
const SHELL_TOOL_NAME_RE = /^(run_command|bash|sh|shell|command|terminal|exec)$/i;
const READ_ONLY_TOOL_NAME_RE =
  /^(read_file|view_file|view_file_outline|view_code_item|list_dir|find_by_name|grep_search|search_web|read_url_content|read_terminal|command_status)$/i;

const WRITE_TOOL_NAMES = new Set(['write_file', 'write_to_file', 'create_file', 'write']);
const STRICT_EDIT_TOOL_NAMES = new Set([
  'edit_file',
  'replace_file_content',
  'multi_replace_file_content',
  'replace',
]);
const EDIT_TOOL_NAMES = new Set([...STRICT_EDIT_TOOL_NAMES, 'patch_file', 'apply_patch', 'edit']);
const DELETE_TOOL_NAMES = new Set(['delete_file', 'remove_file', 'delete']);
const MOVE_TOOL_NAMES = new Set(['move_file', 'rename_file', 'move']);

const SINGLE_PATH_KEYS = [
  'Path',
  'AbsolutePath',
  'TargetFile',
  'DestinationPath',
  'SourcePath',
  'path',
  'filePath',
  'file_path',
  'target_file',
  'file',
] as const;

const SOURCE_PATH_KEYS = ['SourcePath', 'sourcePath', 'source', 'from', 'oldPath', 'old_path'] as const;
const DEST_PATH_KEYS = ['DestinationPath', 'destinationPath', 'destination', 'to', 'newPath', 'new_path'] as const;
const PATCH_TEXT_KEYS = ['patch', 'Patch', 'input', 'diff', 'content'] as const;

const TITLE_VERB_PREFIX_RE =
  /^(?:File|Edit|Write|Create|Update|Modify|Patch|Delete|Remove|Move|Rename)(?:\s+file)?(?::\s*|\s+)/i;

function normalizeToolBaseName(name: string | undefined): string {
  const raw = (name || '').trim();
  if (!raw) return '';
  const colonIdx = raw.lastIndexOf(':');
  return (colonIdx >= 0 ? raw.slice(colonIdx + 1) : raw).trim().toLowerCase();
}

export function isMutatingToolCall(tool: ToolCallItem): boolean {
  const kindLower = (tool.kind || '').trim().toLowerCase();
  const baseName = normalizeToolBaseName(tool.name);

  if (NON_MUTATING_TOOL_KINDS.has(kindLower)) return false;
  if (SHELL_TOOL_NAME_RE.test(baseName) || READ_ONLY_TOOL_NAME_RE.test(baseName)) return false;

  return (
    MUTATING_TOOL_KINDS.has(kindLower) ||
    WRITE_TOOL_NAMES.has(baseName) ||
    EDIT_TOOL_NAMES.has(baseName) ||
    DELETE_TOOL_NAMES.has(baseName) ||
    MOVE_TOOL_NAMES.has(baseName)
  );
}

export function isCompletedMutatingTool(tool: ToolCallItem): boolean {
  const statusLower = (tool.status || '').trim().toLowerCase();
  if (statusLower !== 'completed' && statusLower !== 'done') return false;
  return isMutatingToolCall(tool);
}

function stripWrappingQuotes(raw: string): string {
  const s = raw.trim();
  if (s.length >= 2) {
    const first = s[0];
    const last = s[s.length - 1];
    if ((first === '"' && last === '"') || (first === "'" && last === "'") || (first === '`' && last === '`')) {
      return s.slice(1, -1).trim();
    }
  }
  return s;
}

function cleanRawPath(raw: string): string {
  let s = stripWrappingQuotes(raw);
  if (!s) return '';
  if (/^file:\/\//i.test(s)) {
    s = s.replace(/^file:\/\//i, '');
    if (s.toLowerCase().startsWith('localhost/')) {
      s = s.slice('localhost'.length);
    }
    try {
      s = decodeURIComponent(s);
    } catch {
      // Keep undecoded string if percent-encoding is invalid
    }
  }
  s = s.replace(/\\/g, '/');
  if (/^\/[A-Za-z]:\//.test(s)) {
    s = s.slice(1);
  }
  if (s.length > 1 && !/^[A-Za-z]:\/$/.test(s)) {
    s = s.replace(/\/+$/, '');
  }
  return s;
}

function isAbsoluteCleanedPath(cleaned: string): boolean {
  return /^[A-Za-z]:\//.test(cleaned) || cleaned.startsWith('/');
}

function normalizeLexicalPath(cleaned: string): string {
  const winRoot = cleaned.match(/^([A-Za-z]:\/)/);
  let rootPrefix = '';
  let rest = cleaned;
  if (winRoot) {
    rootPrefix = winRoot[1];
    rest = cleaned.slice(rootPrefix.length);
  } else if (cleaned.startsWith('/')) {
    rootPrefix = '/';
    rest = cleaned.slice(1);
  }

  const parts: string[] = [];
  for (const seg of rest.split('/')) {
    if (!seg || seg === '.') continue;
    if (seg === '..') {
      if (parts.length > 0 && parts[parts.length - 1] !== '..') {
        parts.pop();
      } else if (!rootPrefix) {
        parts.push('..');
      }
      continue;
    }
    parts.push(seg);
  }

  if (rootPrefix) {
    return `${rootPrefix}${parts.join('/')}`;
  }
  return parts.join('/');
}

interface WorkspaceRootCandidate {
  raw: string;
  norm: string;
  isWin: boolean;
  label: string;
  isPrimary: boolean;
}

function getNormalizedBasename(normPath: string): string {
  const trimmed = normPath.replace(/\/+$/, '');
  const idx = trimmed.lastIndexOf('/');
  return idx >= 0 ? trimmed.slice(idx + 1) || trimmed : trimmed;
}

function buildSortedWorkspaceRoots(
  cwd?: string,
  additionalDirectories?: readonly string[]
): { normCwd: string; isWinCwd: boolean; roots: WorkspaceRootCandidate[] } {
  const normCwd = cwd ? normalizeLexicalPath(cleanRawPath(cwd)) : '';
  const isWinCwd = /^[A-Za-z]:\//.test(normCwd);
  const roots: WorkspaceRootCandidate[] = [];
  const seen = new Set<string>();

  if (normCwd) {
    const key = isWinCwd ? normCwd.toLowerCase() : normCwd;
    seen.add(key);
    roots.push({
      raw: cwd || normCwd,
      norm: normCwd,
      isWin: isWinCwd,
      label: getNormalizedBasename(normCwd),
      isPrimary: true,
    });
  }

  for (const raw of additionalDirectories || []) {
    const norm = normalizeLexicalPath(cleanRawPath(raw));
    if (!norm) continue;
    const isWin = /^[A-Za-z]:\//.test(norm);
    const key = isWin ? norm.toLowerCase() : norm;
    if (seen.has(key)) continue;
    seen.add(key);
    roots.push({
      raw,
      norm,
      isWin,
      label: getNormalizedBasename(norm),
      isPrimary: false,
    });
  }

  // Longest full path prefix wins so nested additional repositories (e.g. D:/repo/sub inside D:/repo)
  // attribute child files to the nested repo rather than its parent workspace; primary wins exact ties.
  roots.sort((a, b) => {
    if (b.norm.length !== a.norm.length) return b.norm.length - a.norm.length;
    if (a.isPrimary !== b.isPrimary) return a.isPrimary ? -1 : 1;
    return 0;
  });

  return { normCwd, isWinCwd, roots };
}

function resolvePathEntry(
  rawPath: string,
  normCwd: string,
  isWinCwd: boolean,
  roots: readonly WorkspaceRootCandidate[] = []
): {
  path: string;
  displayPath: string;
  inWorkspace: boolean;
  workspaceCwd?: string;
  workspaceRelativePath?: string;
  dedupeKey: string;
} | null {
  const cleaned = cleanRawPath(rawPath);
  if (!cleaned || cleaned === '.' || cleaned === '..' || cleaned === '/dev/null') return null;
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(cleaned)) return null;

  let resolved: string;
  if (isAbsoluteCleanedPath(cleaned)) {
    resolved = normalizeLexicalPath(cleaned);
  } else if (normCwd) {
    const joined = normCwd.endsWith('/') ? `${normCwd}${cleaned}` : `${normCwd}/${cleaned}`;
    resolved = normalizeLexicalPath(joined);
  } else {
    resolved = normalizeLexicalPath(cleaned);
  }

  if (!resolved || resolved === '.' || resolved === '..' || resolved === '/' || /^[A-Za-z]:\/$/.test(resolved)) {
    return null;
  }

  const isWinPath = isWinCwd || /^[A-Za-z]:\//.test(resolved);
  let inWorkspace = false;
  let displayPath = resolved;
  let workspaceCwd: string | undefined;
  let workspaceRelativePath: string | undefined;

  if (roots.length > 0) {
    for (const root of roots) {
      const cmpPath = root.isWin ? resolved.toLowerCase() : resolved;
      const cmpRoot = root.isWin ? root.norm.toLowerCase() : root.norm;
      const cmpPrefix = cmpRoot.endsWith('/') ? cmpRoot : `${cmpRoot}/`;
      if (cmpPath.startsWith(cmpPrefix)) {
        const rel = resolved.slice(cmpPrefix.length);
        if (rel && rel !== '.') {
          inWorkspace = true;
          displayPath = root.isPrimary ? rel : `[${root.label}]/${rel}`;
          workspaceCwd = root.raw;
          workspaceRelativePath = rel;
          break;
        }
      }
    }
  } else if (!normCwd) {
    inWorkspace = !isAbsoluteCleanedPath(resolved) && resolved !== '..' && !resolved.startsWith('../');
    displayPath = resolved;
    if (inWorkspace) {
      workspaceRelativePath = displayPath;
    }
  }

  if (!displayPath || displayPath === '.') return null;

  const dedupeKey = isWinPath ? resolved.toLowerCase() : resolved;
  return {
    path: resolved,
    displayPath,
    inWorkspace,
    ...(workspaceCwd ? { workspaceCwd } : {}),
    ...(workspaceRelativePath ? { workspaceRelativePath } : {}),
    dedupeKey,
  };
}

interface RawFileCandidate {
  rawPath: string;
  changeKind: TurnFileChangeKind;
  line?: number;
}

function parsePatchText(text: string): RawFileCandidate[] {
  const results: RawFileCandidate[] = [];
  const lines = text.split(/\r?\n/);

  let foundApplyPatchHeaders = false;
  let lastUpdateIdx = -1;

  for (const line of lines) {
    const addMatch = line.match(/^\*\*\*\s+Add File:\s*(.+)$/);
    if (addMatch) {
      foundApplyPatchHeaders = true;
      lastUpdateIdx = -1;
      results.push({ rawPath: addMatch[1].trim(), changeKind: 'created' });
      continue;
    }
    const updateMatch = line.match(/^\*\*\*\s+Update File:\s*(.+)$/);
    if (updateMatch) {
      foundApplyPatchHeaders = true;
      lastUpdateIdx = results.length;
      results.push({ rawPath: updateMatch[1].trim(), changeKind: 'modified' });
      continue;
    }
    const deleteMatch = line.match(/^\*\*\*\s+Delete File:\s*(.+)$/);
    if (deleteMatch) {
      foundApplyPatchHeaders = true;
      lastUpdateIdx = -1;
      results.push({ rawPath: deleteMatch[1].trim(), changeKind: 'deleted' });
      continue;
    }
    const moveMatch = line.match(/^\*\*\*\s+Move to:\s*(.+)$/);
    if (moveMatch) {
      foundApplyPatchHeaders = true;
      if (lastUpdateIdx >= 0 && results[lastUpdateIdx]) {
        results[lastUpdateIdx].changeKind = 'deleted';
      }
      lastUpdateIdx = -1;
      results.push({ rawPath: moveMatch[1].trim(), changeKind: 'modified' });
      continue;
    }
  }

  if (foundApplyPatchHeaders) return results;

  // Fallback: standard unified diff headers (`--- a/...` / `+++ b/...`)
  let prevMinusPath: string | null = null;
  for (const line of lines) {
    if (line.startsWith('--- ')) {
      const raw = line.slice(4).split('\t')[0].trim();
      prevMinusPath = raw === '/dev/null' ? '/dev/null' : raw.replace(/^a\//, '');
      continue;
    }
    if (line.startsWith('+++ ')) {
      const raw = line.slice(4).split('\t')[0].trim();
      const plusPath = raw === '/dev/null' ? '/dev/null' : raw.replace(/^b\//, '');
      if (plusPath === '/dev/null') {
        if (prevMinusPath && prevMinusPath !== '/dev/null') {
          results.push({ rawPath: prevMinusPath, changeKind: 'deleted' });
        }
      } else if (prevMinusPath === '/dev/null') {
        results.push({ rawPath: plusPath, changeKind: 'created' });
      } else {
        results.push({ rawPath: plusPath, changeKind: 'modified' });
      }
      prevMinusPath = null;
    }
  }

  return results;
}

function firstNonEmptyString(obj: Record<string, unknown>, keys: readonly string[]): string | null {
  for (const key of keys) {
    const val = obj[key];
    if (typeof val === 'string' && val.trim()) {
      return val.trim();
    }
  }
  return null;
}

function extractPathFromTitle(title: string | undefined): string | null {
  const raw = (title || '').trim();
  if (!raw || raw.includes('\n') || raw.includes('\r')) return null;

  let candidate = raw.replace(TITLE_VERB_PREFIX_RE, '').trim();
  candidate = stripWrappingQuotes(candidate);
  // Strip optional trailing `:line` or `:start-end` without damaging Windows drive `D:/...`
  candidate = candidate.replace(/:\d+(?:-\d+)?$/, '');

  if (!candidate || candidate === '.' || candidate === '..') return null;
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(candidate) && !/^file:\/\//i.test(candidate)) return null;
  if (candidate.endsWith('/') || candidate.endsWith('\\')) return null;

  const cleaned = cleanRawPath(candidate);
  if (!cleaned || cleaned === '.' || cleaned === '..') return null;

  const isAbs = isAbsoluteCleanedPath(cleaned);
  const hasSlash = cleaned.includes('/');
  const hasSpaces = /\s/.test(cleaned);

  if (hasSpaces) {
    if (!isAbs && !hasSlash) return null;
    if (/[,;?!。，？！]/.test(cleaned)) return null;
    if (!/\.[A-Za-z0-9_-]{1,12}$/.test(cleaned)) return null;
    if ((cleaned.match(/\s+/g) || []).length > 3) return null;
    return cleaned;
  }

  if (isAbs || hasSlash) {
    return cleaned;
  }

  if (/^[A-Za-z0-9._-]+\.[A-Za-z0-9_-]{1,12}$/.test(cleaned) || /^\.[A-Za-z0-9._-]+$/.test(cleaned)) {
    return cleaned;
  }
  return null;
}

function isValidChangeKind(val: unknown): val is TurnFileChangeKind {
  return val === 'created' || val === 'modified' || val === 'deleted';
}

function extractCandidatesFromTool(
  tool: ToolCallItem,
  normCwd: string,
  isWinCwd: boolean
): RawFileCandidate[] {
  const kindLower = (tool.kind || '').trim().toLowerCase();
  const baseName = normalizeToolBaseName(tool.name);
  const isDelete = kindLower === 'delete' || DELETE_TOOL_NAMES.has(baseName);
  const isWrite = WRITE_TOOL_NAMES.has(baseName);
  const isStrictEdit = STRICT_EDIT_TOOL_NAMES.has(baseName);
  const baseKind: TurnFileChangeKind = isDelete
    ? 'deleted'
    : baseName === 'create_file'
      ? 'created'
      : 'modified';

  // Index optional line numbers from locations so diff/rawInput paths still inherit startLine
  const lineByKey = new Map<string, number>();
  if (Array.isArray(tool.locations)) {
    for (const loc of tool.locations) {
      if (!loc || typeof loc.path !== 'string' || !loc.path.trim()) continue;
      if (typeof loc.line === 'number' && Number.isInteger(loc.line) && loc.line > 0) {
        const resolved = resolvePathEntry(loc.path, normCwd, isWinCwd);
        if (resolved && !lineByKey.has(resolved.dedupeKey)) {
          lineByKey.set(resolved.dedupeKey, loc.line);
        }
      }
    }
  }

  const rawInputObj =
    tool.rawInput && typeof tool.rawInput === 'object' && !Array.isArray(tool.rawInput)
      ? (tool.rawInput as Record<string, unknown>)
      : null;

  const isOverwriteOrAppend = Boolean(
    rawInputObj &&
      (rawInputObj.Overwrite === true ||
        rawInputObj.overwrite === true ||
        rawInputObj.Append === true ||
        rawInputObj.append === true)
  );

  const candidates: RawFileCandidate[] = [];

  // 0. Pre-extracted lightweight summary preserved before server snapshot stripping (R31-03)
  if (Array.isArray(tool.changedFiles) && tool.changedFiles.length > 0) {
    for (const hint of tool.changedFiles) {
      if (!hint || typeof hint.path !== 'string' || !hint.path.trim()) continue;
      const line =
        typeof hint.line === 'number' && Number.isInteger(hint.line) && hint.line > 0 ? hint.line : undefined;
      candidates.push({
        rawPath: hint.path.trim(),
        changeKind: isValidChangeKind(hint.changeKind) ? hint.changeKind : baseKind,
        ...(line !== undefined ? { line } : {}),
      });
    }
  }

  // 1. Structured diff content items (highest fidelity on live tools)
  if (candidates.length === 0 && Array.isArray(tool.content)) {
    for (const item of tool.content) {
      if (!item || item.type !== 'diff' || typeof item.path !== 'string' || !item.path.trim()) continue;
      let changeKind: TurnFileChangeKind;
      if (isDelete) {
        changeKind = 'deleted';
      } else if (!isStrictEdit && !isOverwriteOrAppend && !item.oldText && Boolean(item.newText)) {
        changeKind = 'created';
      } else {
        changeKind = 'modified';
      }
      candidates.push({ rawPath: item.path.trim(), changeKind });
    }
  }

  // 2. rawInput (patch text, move source+dest, or standard file path fields)
  if (candidates.length === 0 && tool.rawInput !== undefined) {
    if (typeof tool.rawInput === 'string') {
      candidates.push(...parsePatchText(tool.rawInput));
    } else if (rawInputObj) {
      let parsedPatch = false;
      for (const key of PATCH_TEXT_KEYS) {
        const val = rawInputObj[key];
        if (
          typeof val === 'string' &&
          (baseName === 'apply_patch' ||
            baseName === 'patch_file' ||
            val.includes('*** Update File:') ||
            val.includes('*** Add File:') ||
            val.includes('*** Delete File:') ||
            val.includes('\n+++ '))
        ) {
          const patchEntries = parsePatchText(val);
          if (patchEntries.length > 0) {
            candidates.push(...patchEntries);
            parsedPatch = true;
            break;
          }
        }
      }

      if (!parsedPatch) {
        const srcPath = firstNonEmptyString(rawInputObj, SOURCE_PATH_KEYS);
        const dstPath = firstNonEmptyString(rawInputObj, DEST_PATH_KEYS);
        if (srcPath && dstPath) {
          candidates.push({ rawPath: srcPath, changeKind: 'deleted' });
          candidates.push({ rawPath: dstPath, changeKind: 'created' });
        } else {
          const writeKind: TurnFileChangeKind = isDelete
            ? 'deleted'
            : baseName === 'create_file'
              ? 'created'
              : isWrite
                ? isOverwriteOrAppend
                  ? 'modified'
                  : 'created'
                : 'modified';
          const singlePath = firstNonEmptyString(rawInputObj, SINGLE_PATH_KEYS);
          if (singlePath) {
            candidates.push({ rawPath: singlePath, changeKind: writeKind });
          } else {
            const listField = rawInputObj.paths ?? rawInputObj.files;
            if (Array.isArray(listField)) {
              for (const item of listField) {
                if (typeof item === 'string' && item.trim()) {
                  candidates.push({ rawPath: item.trim(), changeKind: writeKind });
                }
              }
            }
          }
        }
      }
    }
  }

  // 3. Tool locations
  if (candidates.length === 0 && Array.isArray(tool.locations)) {
    for (const loc of tool.locations) {
      if (!loc || typeof loc.path !== 'string' || !loc.path.trim()) continue;
      const line = typeof loc.line === 'number' && Number.isInteger(loc.line) && loc.line > 0 ? loc.line : undefined;
      candidates.push({ rawPath: loc.path.trim(), changeKind: baseKind, line });
    }
  }

  // 4. Collapsed fallback from tool.title when all structured fields were stripped
  if (candidates.length === 0) {
    const titlePath = extractPathFromTitle(tool.title);
    if (titlePath) {
      candidates.push({ rawPath: titlePath, changeKind: baseKind });
    }
  }

  return candidates.map((c) => {
    if (c.line !== undefined) return c;
    const resolved = resolvePathEntry(c.rawPath, normCwd, isWinCwd);
    const hintedLine = resolved ? lineByKey.get(resolved.dedupeKey) : undefined;
    return hintedLine !== undefined ? { ...c, line: hintedLine } : c;
  });
}

function mergeChangeKind(prev: TurnFileChangeKind, next: TurnFileChangeKind): TurnFileChangeKind {
  if (next === 'deleted') return 'deleted';
  if (prev === 'created') return 'created';
  if (prev === 'deleted') return 'modified';
  return prev;
}

/**
 * Extracts bounded, lightweight per-tool changed file hints (paths, change kinds, optional line numbers)
 * before server-side snapshot stripping removes `rawInput` and `content`.
 */
export function extractToolChangedFileHints(
  tool: ToolCallItem,
  maxEntries = 20
): ToolChangedFileHint[] {
  if (!isMutatingToolCall(tool) || maxEntries <= 0) return [];
  const rawCandidates = extractCandidatesFromTool(tool, '', false);
  if (rawCandidates.length === 0) return [];

  const hints: ToolChangedFileHint[] = [];
  const seen = new Set<string>();
  for (const c of rawCandidates) {
    const resolved = resolvePathEntry(c.rawPath, '', false);
    if (!resolved) continue;
    if (seen.has(resolved.dedupeKey)) continue;
    seen.add(resolved.dedupeKey);
    hints.push({
      path: resolved.path,
      changeKind: c.changeKind,
      ...(c.line !== undefined ? { line: c.line } : {}),
    });
    if (hints.length >= maxEntries) break;
  }
  return hints;
}

/**
 * Extracts and aggregates all files mutated by completed file-modifying tools within a single assistant message.
 * Deduplicates across Windows/POSIX slash & case differences and tracks edit counts and net change kinds.
 */
export function extractTurnChangedFiles(
  blocks: readonly ChatBlock[],
  cwd?: string,
  additionalDirectories?: readonly string[]
): TurnChangedFile[] {
  const { normCwd, isWinCwd, roots } = buildSortedWorkspaceRoots(cwd, additionalDirectories);

  const entriesByKey = new Map<string, TurnChangedFile>();

  for (const block of blocks) {
    if (block.kind !== 'tool') continue;
    if (!isCompletedMutatingTool(block.tool)) continue;

    const rawCandidates = extractCandidatesFromTool(block.tool, normCwd, isWinCwd);
    if (rawCandidates.length === 0) continue;

    // Deduplicate within a single tool call so multi-source hints never inflate editCount
    const seenInTool = new Set<string>();
    for (const candidate of rawCandidates) {
      const resolved = resolvePathEntry(candidate.rawPath, normCwd, isWinCwd, roots);
      if (!resolved) continue;
      if (seenInTool.has(resolved.dedupeKey)) continue;
      seenInTool.add(resolved.dedupeKey);

      const existing = entriesByKey.get(resolved.dedupeKey);
      if (!existing) {
        entriesByKey.set(resolved.dedupeKey, {
          path: resolved.path,
          displayPath: resolved.displayPath,
          inWorkspace: resolved.inWorkspace,
          ...(resolved.workspaceCwd ? { workspaceCwd: resolved.workspaceCwd } : {}),
          ...(resolved.workspaceRelativePath ? { workspaceRelativePath: resolved.workspaceRelativePath } : {}),
          changeKind: candidate.changeKind,
          editCount: 1,
          ...(candidate.line !== undefined ? { startLine: candidate.line } : {}),
        });
      } else {
        existing.editCount += 1;
        existing.changeKind = mergeChangeKind(existing.changeKind, candidate.changeKind);
        if (existing.startLine === undefined && candidate.line !== undefined) {
          existing.startLine = candidate.line;
        }
      }
    }
  }

  return Array.from(entriesByKey.values());
}

export interface AssistantTurnChangeBucket {
  /** True for non-final split assistant segments in a turn; they suppress per-segment bars. */
  suppress: boolean;
  /** Earlier assistant segment blocks in the same turn (reuses original array ref for 2-segment turns). */
  priorBlocks?: readonly ChatBlock[];
}

/**
 * Groups consecutive assistant messages belonging to the same user turn (bridging inline system
 * compaction dividers) so file change summaries render once at the bottom of the turn's final
 * assistant message instead of repeating before and after mid-turn compactions.
 */
interface BlockConcatTrieNode {
  children: WeakMap<readonly ChatBlock[], BlockConcatTrieNode>;
  combined?: readonly ChatBlock[];
}

const priorBlocksConcatTrie: BlockConcatTrieNode = { children: new WeakMap() };

function stableConcatPriorBlocks(groups: readonly (readonly ChatBlock[])[]): readonly ChatBlock[] {
  if (groups.length === 0) return [];
  if (groups.length === 1) return groups[0];
  let node = priorBlocksConcatTrie;
  for (const group of groups) {
    let next = node.children.get(group);
    if (!next) {
      next = { children: new WeakMap() };
      node.children.set(group, next);
    }
    node = next;
  }
  if (!node.combined) {
    node.combined = groups.flat();
  }
  return node.combined;
}

export function resolveAssistantTurnChangeBuckets(
  messages: readonly ChatMessage[]
): Map<string, AssistantTurnChangeBucket> {
  const buckets = new Map<string, AssistantTurnChangeBucket>();
  let turnAssistants: ChatMessage[] = [];

  const flush = () => {
    if (turnAssistants.length <= 1) {
      turnAssistants = [];
      return;
    }
    for (let i = 0; i < turnAssistants.length - 1; i += 1) {
      buckets.set(turnAssistants[i].id, { suppress: true });
    }
    const finalMsg = turnAssistants[turnAssistants.length - 1];
    const priorGroups: Array<readonly ChatBlock[]> = [];
    for (let i = 0; i < turnAssistants.length - 1; i += 1) {
      priorGroups.push(turnAssistants[i].blocks);
    }
    const priorBlocks = stableConcatPriorBlocks(priorGroups);
    buckets.set(finalMsg.id, { suppress: false, priorBlocks });
    turnAssistants = [];
  };

  for (const msg of messages) {
    if (msg.role === 'user') {
      flush();
    } else if (msg.role === 'assistant') {
      turnAssistants.push(msg);
    }
  }
  flush();
  return buckets;
}

/**
 * Computes deduplicated per-turn file change summaries keyed by each turn's final assistant message ID.
 */
export function collectTurnChangedFilesByMessageId(
  messages: readonly ChatMessage[],
  cwd?: string,
  additionalDirectories?: readonly string[]
): Map<string, TurnChangedFile[]> {
  const buckets = resolveAssistantTurnChangeBuckets(messages);
  const result = new Map<string, TurnChangedFile[]>();
  for (const msg of messages) {
    if (msg.role !== 'assistant') continue;
    const bucket = buckets.get(msg.id);
    if (bucket?.suppress) continue;
    const blocks =
      bucket?.priorBlocks && bucket.priorBlocks.length > 0
        ? [...bucket.priorBlocks, ...msg.blocks]
        : msg.blocks;
    const files = extractTurnChangedFiles(blocks, cwd, additionalDirectories);
    if (files.length > 0) {
      result.set(msg.id, files);
    }
  }
  return result;
}
