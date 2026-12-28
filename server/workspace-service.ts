import { execFile } from 'node:child_process';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import {
  classifyMediaKind,
  getWorkspaceMediaMimeByExt,
  MAX_SESSION_ADDITIONAL_DIRECTORIES,
  type FilePreviewResponse,
  type GitStatusSummary,
  type WorkspaceInfo,
  type WorkspaceMediaKind,
  type WorkspaceSearchEntry,
  type WorkspaceTreeEntry,
  type WorkspaceTreeResponse,
} from '../shared/protocol.js';
import { loadTrustedWorkspaces, normalizeWorkspacePath, toNativePath, type ServerConfig } from './config.js';

const execFileAsync = promisify(execFile);

const WORKSPACE_IMAGE_MIME_BY_EXT: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.avif': 'image/avif',
  '.ico': 'image/x-icon',
  '.svg': 'image/svg+xml',
};

export const MAX_WORKSPACE_MEDIA_BYTES = 100 * 1024 * 1024; // 100 MB streaming cap for audio/video/PDF

const IGNORED_DIRS = new Set([
  '.git',
  'node_modules',
  'dist',
  'build',
  'target',
  '.next',
  '.nuxt',
  '.venv',
  'venv',
  '__pycache__',
  '.gradle',
  '.idea',
  '.vscode',
  'coverage',
]);

const TREE_HIDDEN_DIRS = new Set([
  '.git',
  '.hg',
  '.svn',
  'node_modules',
  '.next',
  '.nuxt',
  '.venv',
  'venv',
  '__pycache__',
  '.gradle',
  '.idea',
  '.vscode',
]);

const TREE_DIMMED_DIRS = new Set(['dist', 'build', 'target', 'coverage', 'out', '.cache', '.turbo']);

const DEFAULT_TREE_LIMIT = 300;
const MAX_TREE_LIMIT = 500;
const MAX_TREE_SCAN_ENTRIES = 4000;

function isInternalTransientDirName(nameLower: string): boolean {
  return nameLower.startsWith('.agy-update-') || nameLower.startsWith('.agy-build-');
}

function hasBlockedTreeSegment(relPosix: string): boolean {
  if (!relPosix) return false;
  const parts = relPosix.split('/').filter(Boolean);
  for (const part of parts) {
    const lower = part.toLowerCase();
    if (lower === '.' || lower === '..') return true;
    if (SENSITIVE_PATH_SEGMENTS.has(lower) || isInternalTransientDirName(lower)) {
      return true;
    }
  }
  return false;
}

function hasHiddenTreeDirSegment(relPosix: string): boolean {
  if (!relPosix) return false;
  const parts = relPosix.split('/').filter(Boolean);
  for (const part of parts) {
    const lower = part.toLowerCase();
    if (TREE_HIDDEN_DIRS.has(lower) || SENSITIVE_PATH_SEGMENTS.has(lower) || isInternalTransientDirName(lower)) {
      return true;
    }
  }
  return false;
}

function isSameOrAncestorPath(candidateAncestor: string, targetPath: string): boolean {
  const rel = path.relative(candidateAncestor, targetPath);
  return !rel || !isRelativePathOutsideRoot(rel);
}

function isRelativePathOutsideRoot(rel: string): boolean {
  if (!rel) return false;
  const norm = rel.replace(/\\/g, '/');
  return norm === '..' || norm.startsWith('../') || path.isAbsolute(rel);
}

export class WorkspaceError extends Error {
  readonly statusCode: number;
  constructor(message: string, statusCode = 403) {
    super(message);
    this.statusCode = statusCode;
  }
}

export class WorkspaceService {
  private readonly config: ServerConfig;

  constructor(config: ServerConfig) {
    this.config = config;
  }

  listTrusted(): WorkspaceInfo[] {
    return loadTrustedWorkspaces(this.config);
  }

  assertTrusted(rawPath: string): WorkspaceInfo {
    if (!rawPath || typeof rawPath !== 'string') {
      throw new WorkspaceError('Workspace path is required', 400);
    }
    const targetNorm = normalizeWorkspacePath(rawPath);
    const trusted = this.listTrusted();
    const match = trusted.find((w) => w.normalizedPath === targetNorm);
    if (!match) {
      throw new WorkspaceError(
        `Workspace is not in trustedWorkspaces allowlist: ${toNativePath(rawPath)}`,
        403
      );
    }
    if (!match.exists) {
      throw new WorkspaceError(`Workspace directory does not exist on disk: ${match.path}`, 404);
    }
    return match;
  }

  isTrusted(rawPath: string): boolean {
    if (!rawPath) return false;
    const targetNorm = normalizeWorkspacePath(rawPath);
    return this.listTrusted().some((w) => w.normalizedPath === targetNorm);
  }

  private resolveCanonicalDedupKey(ws: WorkspaceInfo): string {
    try {
      const real = fsSync.realpathSync(ws.path);
      return normalizeWorkspacePath(real) || ws.normalizedPath;
    } catch {
      return ws.normalizedPath;
    }
  }

  /**
   * Strictly validates every requested additional directory against the live `trustedWorkspaces` allowlist,
   * deduplicating entries (including symlink-equivalent paths), excluding the primary `cwd`, and enforcing the cap.
   */
  assertTrustedAdditionalDirs(primaryCwd: string, rawDirs: unknown): WorkspaceInfo[] {
    const primaryWs = this.assertTrusted(primaryCwd);
    if (rawDirs === undefined || rawDirs === null) return [];
    if (!Array.isArray(rawDirs)) {
      throw new WorkspaceError('additionalDirectories 必须是目录路径数组', 400);
    }
    const seenNorm = new Set<string>([primaryWs.normalizedPath]);
    const seenReal = new Set<string>([this.resolveCanonicalDedupKey(primaryWs)]);
    const validated: WorkspaceInfo[] = [];

    for (const item of rawDirs) {
      if (typeof item !== 'string') {
        throw new WorkspaceError('additionalDirectories 中的每一项都必须是字符串路径', 400);
      }
      const trimmed = item.trim();
      if (!trimmed || trimmed.includes('\0')) {
        throw new WorkspaceError('additionalDirectories 包含无效目录路径', 400);
      }
      const ws = this.assertTrusted(trimmed);
      const realKey = this.resolveCanonicalDedupKey(ws);
      if (seenNorm.has(ws.normalizedPath) || seenReal.has(realKey)) {
        continue;
      }
      if (validated.length >= MAX_SESSION_ADDITIONAL_DIRECTORIES) {
        throw new WorkspaceError(
          `单会话最多添加 ${MAX_SESSION_ADDITIONAL_DIRECTORIES} 个附加目录`,
          400
        );
      }
      seenNorm.add(ws.normalizedPath);
      seenReal.add(realKey);
      validated.push(ws);
    }

    return validated;
  }

  /**
   * Live-trust filter for previously persisted `additionalDirectories` (drops revoked, missing,
   * duplicate, or primary-matching entries fail-closed without throwing).
   */
  filterTrustedAdditionalDirs(primaryCwd: string, rawDirs: readonly string[] | undefined): string[] {
    if (!primaryCwd || !Array.isArray(rawDirs) || rawDirs.length === 0) return [];
    const trusted = this.listTrusted().filter((w) => w.exists);
    const byNorm = new Map(trusted.map((w) => [w.normalizedPath, w]));
    const primaryNorm = normalizeWorkspacePath(primaryCwd);
    const primaryWs = byNorm.get(primaryNorm);
    const seenNorm = new Set<string>([primaryNorm]);
    const seenReal = new Set<string>(primaryWs ? [this.resolveCanonicalDedupKey(primaryWs)] : []);
    const out: string[] = [];

    for (const raw of rawDirs) {
      if (typeof raw !== 'string') continue;
      const trimmed = raw.trim();
      if (!trimmed || trimmed.includes('\0')) continue;
      const ws = byNorm.get(normalizeWorkspacePath(trimmed));
      if (!ws) continue;
      const realKey = this.resolveCanonicalDedupKey(ws);
      if (seenNorm.has(ws.normalizedPath) || seenReal.has(realKey)) continue;
      seenNorm.add(ws.normalizedPath);
      seenReal.add(realKey);
      out.push(ws.path);
      if (out.length >= MAX_SESSION_ADDITIONAL_DIRECTORIES) break;
    }

    return out;
  }

  private async getGitRepoPrefix(wsPath: string): Promise<string> {
    try {
      const { stdout } = await execFileAsync(
        'git',
        ['-c', 'core.quotepath=false', '-C', wsPath, 'rev-parse', '--show-prefix'],
        { timeout: 5_000, maxBuffer: 256 * 1024, windowsHide: true, encoding: 'utf8' }
      );
      return stdout.trim().replace(/\\/g, '/');
    } catch {
      return '';
    }
  }

  private async isSafeWorkspaceGitPath(
    wsPath: string,
    realWsPath: string,
    relPath: string
  ): Promise<boolean> {
    const cleaned = relPath.trim();
    if (!cleaned || isRelativePathOutsideRoot(cleaned)) return false;
    const absTarget = path.resolve(wsPath, cleaned);
    const relFromWs = path.relative(wsPath, absTarget);
    if (!relFromWs || isRelativePathOutsideRoot(relFromWs)) return false;
    if (isSensitiveFilePath(absTarget)) return false;
    try {
      const realTarget = await fs.realpath(absTarget);
      if (isSensitiveFilePath(realTarget)) return false;
      const relReal = path.relative(realWsPath, realTarget);
      if (!relReal || isRelativePathOutsideRoot(relReal)) return false;
    } catch {
      // File may be deleted in working tree (valid for git status/diff); lexical check already passed
    }
    return true;
  }

  async getGitStatus(rawWorkspacePath: string): Promise<GitStatusSummary> {
    const ws = this.assertTrusted(rawWorkspacePath);
    try {
      const [prefix, statusRes, realWsPath] = await Promise.all([
        this.getGitRepoPrefix(ws.path),
        execFileAsync(
          'git',
          [
            '-c',
            'core.quotepath=false',
            '-c',
            'status.relativePaths=false',
            '-c',
            'diff.renames=copies',
            '-C',
            ws.path,
            'status',
            '--porcelain=v1',
            '-z',
            '-b',
            '--',
            '.',
          ],
          { timeout: 8_000, maxBuffer: 2 * 1024 * 1024, windowsHide: true, encoding: 'utf8' }
        ),
        fs.realpath(ws.path).catch(() => ws.path),
      ]);
      const parsed = parseGitStatusPorcelainZ(statusRes.stdout, prefix);
      const safeFiles: Array<{ status: string; path: string }> = [];
      for (const entry of parsed.entries) {
        if (entry.paths.length === 0) continue;
        let allSafe = true;
        for (const p of entry.paths) {
          if (!(await this.isSafeWorkspaceGitPath(ws.path, realWsPath, p))) {
            allSafe = false;
            break;
          }
        }
        if (allSafe) {
          safeFiles.push({ status: entry.status, path: entry.displayPath });
        }
      }
      return {
        isRepo: true,
        branch: parsed.branch,
        dirty: safeFiles.length > 0,
        ahead: parsed.ahead,
        behind: parsed.behind,
        changedCount: safeFiles.length,
        files: safeFiles.slice(0, 200),
      };
    } catch {
      return {
        isRepo: false,
        branch: '',
        dirty: false,
        ahead: 0,
        behind: 0,
        changedCount: 0,
        files: [],
      };
    }
  }

  async getGitDiff(rawWorkspacePath: string, filePath?: string): Promise<{ diff: string; stagedDiff: string }> {
    const ws = this.assertTrusted(rawWorkspacePath);
    const realWsPath = await fs.realpath(ws.path).catch(() => ws.path);
    const maxLen = 180_000;

    let singleTarget: { relPosix: string; targetIsDirectory: boolean } | null = null;
    if (filePath && filePath.trim()) {
      const cleaned = filePath.trim();
      const absTarget = path.resolve(ws.path, cleaned);
      const rel = path.relative(ws.path, absTarget);
      if (isRelativePathOutsideRoot(rel)) {
        throw new WorkspaceError('File path escapes workspace boundary', 403);
      }
      const relPosix = rel.replace(/\\/g, '/');

      let targetIsDirectory = relPosix === '' || relPosix === '.';
      if (!targetIsDirectory) {
        if (isSensitiveFilePath(absTarget)) {
          throw new WorkspaceError(`出于安全保护，禁止查看敏感文件差异：${path.basename(absTarget)}`, 403);
        }
        try {
          const realTarget = await fs.realpath(absTarget);
          if (isSensitiveFilePath(realTarget)) {
            throw new WorkspaceError(`出于安全保护，禁止查看敏感文件差异：${path.basename(realTarget)}`, 403);
          }
          const relReal = path.relative(realWsPath, realTarget);
          if (isRelativePathOutsideRoot(relReal)) {
            throw new WorkspaceError('File path escapes workspace boundary', 403);
          }
          const st = await fs.stat(realTarget);
          if (st.isDirectory()) {
            targetIsDirectory = true;
          }
        } catch (err) {
          if (err instanceof WorkspaceError) throw err;
          // Deleted working-tree file or deleted directory; check enumerated entries below
        }
      }
      singleTarget = { relPosix, targetIsDirectory };
    }

    // Confirm workspace is inside a Git repository before running repo-wide diff enumeration
    try {
      const { stdout } = await execFileAsync(
        'git',
        ['-C', ws.path, 'rev-parse', '--is-inside-work-tree'],
        { timeout: 5_000, maxBuffer: 64 * 1024, windowsHide: true, encoding: 'utf8' }
      );
      if (stdout.trim() !== 'true') {
        return { diff: '', stagedDiff: '' };
      }
    } catch {
      return { diff: '', stagedDiff: '' };
    }

    const repoPrefix = await this.getGitRepoPrefix(ws.path);

    const runLiteralDiffForPaths = async (staged: boolean, safeRelPaths: string[]): Promise<string> => {
      if (safeRelPaths.length === 0) return '';
      const chunks: string[] = [];
      let totalLen = 0;
      const batchSize = 150;
      for (let i = 0; i < safeRelPaths.length; i += batchSize) {
        const batch = safeRelPaths.slice(i, i + batchSize);
        const args = [
          '-c',
          'core.quotepath=false',
          '-c',
          'diff.relative=false',
          '-c',
          'diff.renames=copies',
          '-C',
          ws.path,
          'diff',
          '--no-ext-diff',
          '--no-textconv',
          '--no-color',
          '--relative',
        ];
        if (staged) args.push('--cached');
        args.push('--', ...batch.map((p) => `:(literal)${p.replace(/\\/g, '/')}`));
        const { stdout } = await execFileAsync('git', args, {
          timeout: 10_000,
          maxBuffer: 2 * 1024 * 1024,
          windowsHide: true,
          encoding: 'utf8',
        });
        if (!stdout) continue;
        if (totalLen + stdout.length > maxLen) {
          const remain = Math.max(0, maxLen - totalLen);
          chunks.push(`${stdout.slice(0, remain)}\n\n... [diff truncated at ${maxLen} chars]`);
          return chunks.join('');
        }
        chunks.push(stdout);
        totalLen += stdout.length;
      }
      return chunks.join('');
    };

    interface EvaluatedDiffEntry {
      safe: boolean;
      wsPaths: string[];
      unsafeReason?: 'sensitive' | 'outside';
      unsafeReasonPath?: string;
    }

    // Enumerate repo-wide changes with explicit config overrides (`diff.relative=false`,
    // `diff.renames=copies`, `--no-ext-diff`, `--no-textconv`, `-M -C`) so repo-local `.git/config`
    // cannot skew repo-root path coordinates, run textconv drivers, or disable rename/copy source
    // detection (R08-01, R11-04, R12-06). Fail closed on timeout, maxBuffer overflow, or git error.
    const enumerateWorkspaceEntries = async (staged: boolean): Promise<EvaluatedDiffEntry[]> => {
      const args = [
        '-c',
        'core.quotepath=false',
        '-c',
        'diff.relative=false',
        '-c',
        'diff.renames=copies',
        '-c',
        'diff.renameLimit=5000',
        '-C',
        ws.path,
        'diff',
        '--no-ext-diff',
        '--no-textconv',
        '-M',
        '-C',
        '--name-status',
        '-z',
      ];
      if (staged) args.push('--cached');
      let stdout: string;
      try {
        const res = await execFileAsync('git', args, {
          timeout: 8_000,
          maxBuffer: 4 * 1024 * 1024,
          windowsHide: true,
          encoding: 'utf8',
        });
        stdout = res.stdout;
      } catch (err) {
        const reason = err instanceof Error ? err.message : String(err);
        throw new WorkspaceError(`读取 Git 变更列表失败（已拒绝输出未校验差异）：${reason}`, 500);
      }

      const rawEntries = parseGitDiffNameStatusZ(stdout);
      const evaluated: EvaluatedDiffEntry[] = [];
      for (const entry of rawEntries) {
        if (entry.paths.length === 0) continue;
        const mapped = entry.paths.map((repoRel) => ({
          repoRel,
          wsRel: stripGitRepoPrefix(repoRel, repoPrefix),
        }));
        const wsPaths = mapped
          .map((m) => m.wsRel)
          .filter((p): p is string => Boolean(p));
        // Ignore changes completely outside this trusted subdirectory
        if (wsPaths.length === 0) continue;

        let safe = true;
        let unsafeReason: 'sensitive' | 'outside' | undefined;
        let unsafeReasonPath: string | undefined;
        for (const m of mapped) {
          if (!m.wsRel) {
            // One side of a rename/copy came from outside the trusted workspace subdirectory
            safe = false;
            unsafeReason = isSensitiveFilePath(m.repoRel) ? 'sensitive' : 'outside';
            unsafeReasonPath = m.repoRel;
            break;
          }
          if (!(await this.isSafeWorkspaceGitPath(ws.path, realWsPath, m.wsRel))) {
            safe = false;
            unsafeReason = 'sensitive';
            unsafeReasonPath = m.wsRel;
            break;
          }
        }
        evaluated.push({ safe, wsPaths, unsafeReason, unsafeReasonPath });
      }
      return evaluated;
    };

    const [unstagedEntries, stagedEntries] = await Promise.all([
      enumerateWorkspaceEntries(false),
      enumerateWorkspaceEntries(true),
    ]);

    if (singleTarget) {
      const { relPosix, targetIsDirectory } = singleTarget;

      const dirPrefix = targetIsDirectory && relPosix && relPosix !== '.' ? `${relPosix}/` : '';
      const hasDescendantEntries =
        !targetIsDirectory &&
        [...unstagedEntries, ...stagedEntries].some((e) =>
          e.wsPaths.some((p) => p.startsWith(`${relPosix}/`))
        );

      // Directory targets (existing or deleted) reuse the per-file safe enumeration instead of
      // passing a directory pathspec directly to `git diff` (prevents matching sensitive children).
      if (targetIsDirectory || hasDescendantEntries) {
        const prefix = dirPrefix || (relPosix && relPosix !== '.' ? `${relPosix}/` : '');
        const collectScopedSafe = (entries: EvaluatedDiffEntry[]): string[] => {
          const safeSet = new Set<string>();
          for (const entry of entries) {
            if (!entry.safe) continue;
            if (prefix && !entry.wsPaths.some((p) => p.startsWith(prefix))) continue;
            for (const p of entry.wsPaths) {
              if (!prefix || p.startsWith(prefix)) safeSet.add(p);
            }
          }
          return Array.from(safeSet);
        };
        const [diff, stagedDiff] = await Promise.all([
          runLiteralDiffForPaths(false, collectScopedSafe(unstagedEntries)),
          runLiteralDiffForPaths(true, collectScopedSafe(stagedEntries)),
        ]);
        return { diff, stagedDiff };
      }

      // Single-file target: bind strictly to exact enumerated entries on each side
      const collectExactFilePaths = (entries: EvaluatedDiffEntry[]): string[] => {
        const matched = entries.filter((e) => e.wsPaths.includes(relPosix));
        for (const entry of matched) {
          if (!entry.safe) {
            const label = entry.unsafeReasonPath ? path.basename(entry.unsafeReasonPath) : path.basename(relPosix);
            const reasonMsg =
              entry.unsafeReason === 'outside'
                ? `出于安全保护，禁止查看越界来源文件差异：${label}`
                : `出于安全保护，禁止查看敏感文件差异：${label}`;
            throw new WorkspaceError(reasonMsg, 403);
          }
        }
        return matched.length > 0 ? [relPosix] : [];
      };

      const unstagedSingle = collectExactFilePaths(unstagedEntries);
      const stagedSingle = collectExactFilePaths(stagedEntries);
      const [diff, stagedDiff] = await Promise.all([
        runLiteralDiffForPaths(false, unstagedSingle),
        runLiteralDiffForPaths(true, stagedSingle),
      ]);
      return { diff, stagedDiff };
    }

    const collectAllSafe = (entries: EvaluatedDiffEntry[]): string[] => {
      const safeSet = new Set<string>();
      for (const entry of entries) {
        if (!entry.safe) continue;
        for (const p of entry.wsPaths) safeSet.add(p);
      }
      return Array.from(safeSet);
    };

    const [diff, stagedDiff] = await Promise.all([
      runLiteralDiffForPaths(false, collectAllSafe(unstagedEntries)),
      runLiteralDiffForPaths(true, collectAllSafe(stagedEntries)),
    ]);
    return { diff, stagedDiff };
  }

  private classifyWorkspaceFileMeta(targetPath: string): { isImage?: boolean; mediaKind?: WorkspaceMediaKind } {
    const ext = path.extname(targetPath).toLowerCase();
    const mediaKind = classifyMediaKind(undefined, targetPath);
    return {
      ...(WORKSPACE_IMAGE_MIME_BY_EXT[ext] ? { isImage: true } : {}),
      ...(mediaKind ? { mediaKind } : {}),
    };
  }

  async searchFiles(rawWorkspacePath: string, query: string, limit = 30): Promise<string[]> {
    const entries = await this.searchFileEntries(rawWorkspacePath, query, limit);
    return entries.map((e) => e.path);
  }

  async searchMultiWorkspaceFileEntries(
    rawPrimaryCwd: string,
    rawExtraCwds: readonly string[],
    query: string,
    limit = 30
  ): Promise<WorkspaceSearchEntry[]> {
    const primaryWs = this.assertTrusted(rawPrimaryCwd);
    const extraWorkspaces = this.assertTrustedAdditionalDirs(primaryWs.path, rawExtraCwds);
    if (extraWorkspaces.length === 0) {
      const entries = await this.searchFileEntries(primaryWs.path, query, limit);
      return entries.map((e) => ({ ...e, cwd: primaryWs.path, workspaceName: primaryWs.name }));
    }

    const allWorkspaces = [primaryWs, ...extraWorkspaces];
    const perRootLimit = Math.max(8, Math.min(limit, Math.ceil((limit * 2) / allWorkspaces.length)));
    const perRootResults = await Promise.all(
      allWorkspaces.map(async (ws, rootIndex) => {
        const entries = await this.searchFileEntries(ws.path, query, perRootLimit);
        return entries.map((entry) => ({
          entry: { ...entry, cwd: ws.path, workspaceName: ws.name },
          rootIndex,
        }));
      })
    );

    const combined = perRootResults.flat();
    const q = query.trim().toLowerCase();
    combined.sort((a, b) => {
      if (q) {
        const aBase = path.basename(a.entry.path).toLowerCase();
        const bBase = path.basename(b.entry.path).toLowerCase();
        const aScore = aBase.startsWith(q) ? 0 : aBase.includes(q) ? 1 : 2;
        const bScore = bBase.startsWith(q) ? 0 : bBase.includes(q) ? 1 : 2;
        if (aScore !== bScore) return aScore - bScore;
      }
      if (a.rootIndex !== b.rootIndex) return a.rootIndex - b.rootIndex;
      return a.entry.path.length - b.entry.path.length;
    });

    return combined.slice(0, limit).map((item) => item.entry);
  }

  async searchFileEntries(rawWorkspacePath: string, query: string, limit = 30): Promise<WorkspaceSearchEntry[]> {
    const ws = this.assertTrusted(rawWorkspacePath);
    const q = query.trim().toLowerCase();
    let results: string[] = [];

    // Fast path for Git repos: respects .gitignore and avoids starving sibling subtrees
    const gitFiles = await this.listGitFiles(ws.path);
    if (gitFiles) {
      results = q ? gitFiles.filter((p) => p.toLowerCase().includes(q)) : gitFiles;
    } else {
      // Fallback: Breadth-First Search so shallow files across all sibling directories are indexed evenly
      let scanned = 0;
      const maxScan = 5000;
      const maxDepth = 7;
      const queue: Array<{ dir: string; relPrefix: string; depth: number }> = [
        { dir: ws.path, relPrefix: '', depth: 0 },
      ];

      while (queue.length > 0 && scanned < maxScan && results.length < limit * 6) {
        const current = queue.shift()!;
        if (current.depth > maxDepth) continue;
        let entries;
        try {
          entries = await fs.readdir(current.dir, { withFileTypes: true });
        } catch {
          continue;
        }
        for (const entry of entries) {
          if (scanned >= maxScan) break;
          scanned += 1;
          const name = entry.name;
          if (entry.isDirectory()) {
            if (IGNORED_DIRS.has(name)) continue;
            if (current.depth + 1 <= maxDepth) {
              const nextRel = current.relPrefix ? `${current.relPrefix}/${name}` : name;
              queue.push({ dir: path.join(current.dir, name), relPrefix: nextRel, depth: current.depth + 1 });
            }
          } else if (entry.isFile() || entry.isSymbolicLink()) {
            const relPath = current.relPrefix ? `${current.relPrefix}/${name}` : name;
            if (!q || relPath.toLowerCase().includes(q)) {
              results.push(relPath);
            }
          }
        }
      }
    }

    // Prefer basename/prefix matches over deep substring matches
    if (q) {
      results.sort((a, b) => {
        const aBase = path.basename(a).toLowerCase();
        const bBase = path.basename(b).toLowerCase();
        const aScore = aBase.startsWith(q) ? 0 : aBase.includes(q) ? 1 : 2;
        const bScore = bBase.startsWith(q) ? 0 : bBase.includes(q) ? 1 : 2;
        if (aScore !== bScore) return aScore - bScore;
        return a.length - b.length;
      });
    }

    const safeResults = results.filter((p) => !isSensitiveFilePath(p));

    // Validate top ranked candidates needed to fill `limit`, enforcing workspace symlink boundaries
    // and deriving `isImage` / `mediaKind` from the resolved file target to match `listWorkspaceTree`.
    let realWsPath: string;
    try {
      realWsPath = await fs.realpath(ws.path);
    } catch {
      return [];
    }

    const verified: WorkspaceSearchEntry[] = [];
    for (const rel of safeResults) {
      if (verified.length >= limit) break;
      const absCandidate = path.resolve(ws.path, rel);
      if (isRelativePathOutsideRoot(path.relative(ws.path, absCandidate))) continue;
      try {
        const lst = await fs.lstat(absCandidate);
        if (lst.isFile()) {
          verified.push({ path: rel, ...this.classifyWorkspaceFileMeta(absCandidate) });
          continue;
        }
        if (lst.isSymbolicLink()) {
          const realTarget = await fs.realpath(absCandidate);
          if (isRelativePathOutsideRoot(path.relative(realWsPath, realTarget))) continue;
          if (isSensitiveFilePath(realTarget)) continue;
          const st = await fs.stat(realTarget);
          if (st.isFile()) {
            verified.push({ path: rel, ...this.classifyWorkspaceFileMeta(realTarget) });
          }
        }
      } catch {
        // Ignore broken symlinks or vanishing files
      }
    }
    return verified;
  }

  async listWorkspaceTree(
    rawWorkspacePath: string,
    rawDir = '',
    limit = DEFAULT_TREE_LIMIT
  ): Promise<WorkspaceTreeResponse> {
    const ws = this.assertTrusted(rawWorkspacePath);
    if (typeof rawDir !== 'string') {
      throw new WorkspaceError('Invalid directory path', 400);
    }
    if (rawDir.includes('\0')) {
      throw new WorkspaceError('Invalid directory path', 400);
    }
    const trimmedDir = rawDir.trim();
    if (
      trimmedDir &&
      (path.isAbsolute(trimmedDir) || (process.platform === 'win32' && /^[A-Za-z]:/.test(trimmedDir)))
    ) {
      throw new WorkspaceError('Directory path must be relative to workspace root', 400);
    }

    const cleanedDir = trimmedDir
      .replace(/\\/g, '/')
      .replace(/^\.\/+/, '')
      .replace(/\/+$/, '');
    const relInput = cleanedDir === '.' ? '' : cleanedDir;

    if (relInput && hasBlockedTreeSegment(relInput)) {
      throw new WorkspaceError('出于安全保护，禁止浏览敏感或内部目录', 403);
    }

    const absDir = relInput ? path.resolve(ws.path, relInput) : ws.path;
    const relFromWs = path.relative(ws.path, absDir);
    if (isRelativePathOutsideRoot(relFromWs)) {
      throw new WorkspaceError('Directory path escapes workspace boundary', 403);
    }

    const realWsPath = await fs.realpath(ws.path);
    let realDir: string;
    try {
      realDir = await fs.realpath(absDir);
    } catch {
      throw new WorkspaceError(`目录不存在或无法访问：${relInput || ws.name}`, 404);
    }

    const relReal = path.relative(realWsPath, realDir);
    if (isRelativePathOutsideRoot(relReal)) {
      throw new WorkspaceError('Directory path escapes workspace boundary', 403);
    }
    const relRealPosix = relReal ? relReal.replace(/\\/g, '/') : '';
    if (relRealPosix && hasBlockedTreeSegment(relRealPosix)) {
      throw new WorkspaceError('出于安全保护，禁止浏览敏感或内部目录', 403);
    }
    // Keep the validated logical workspace-relative path for response `dir` and child `entry.path`
    // so symlinked directories stay scoped under their logical node instead of colliding with targets.
    const logicalDirPosix = relInput;

    // Collect realpaths of all ancestor directories along the requested logical path
    // to reject both single-hop self/ancestor symlinks and multi-hop mutual directory cycles.
    const ancestorRealPaths = new Set<string>([realWsPath, realDir]);
    if (logicalDirPosix) {
      const segments = logicalDirPosix.split('/').filter(Boolean);
      let curAbs = ws.path;
      for (const seg of segments) {
        curAbs = path.join(curAbs, seg);
        try {
          ancestorRealPaths.add(await fs.realpath(curAbs));
        } catch {
          // ignore transient prefix resolution error; realDir is already verified
        }
      }
    }

    let dirStat;
    try {
      dirStat = await fs.stat(realDir);
    } catch {
      throw new WorkspaceError(`目录不存在或无法访问：${relInput || ws.name}`, 404);
    }
    if (!dirStat.isDirectory()) {
      throw new WorkspaceError('目标路径不是目录', 400);
    }

    const clampedLimit = Number.isFinite(limit)
      ? Math.max(1, Math.min(MAX_TREE_LIMIT, Math.floor(limit)))
      : DEFAULT_TREE_LIMIT;

    let dirents;
    try {
      dirents = await fs.readdir(realDir, { withFileTypes: true });
    } catch {
      throw new WorkspaceError(`无法读取目录内容：${logicalDirPosix || ws.name}`, 403);
    }

    let scanTruncated = false;
    const candidates: Array<{
      entry: WorkspaceTreeEntry;
      fullPath: string;
      needsStat: boolean;
    }> = [];

    let scanned = 0;
    for (const dirent of dirents) {
      if (scanned >= MAX_TREE_SCAN_ENTRIES) {
        scanTruncated = true;
        break;
      }
      scanned += 1;

      const name = dirent.name;
      if (!name || name === '.' || name === '..') continue;
      const lower = name.toLowerCase();
      if (SENSITIVE_PATH_SEGMENTS.has(lower) || lower === '.git' || isInternalTransientDirName(lower)) {
        continue;
      }

      const relPath = logicalDirPosix ? `${logicalDirPosix}/${name}` : name;
      const fullPath = path.join(realDir, name);

      if (dirent.isSymbolicLink()) {
        // Resolve symlink fail-closed: skip dangling, escaping, cyclic, sensitive, or hidden targets
        try {
          const resolved = await fs.realpath(fullPath);
          const relTarget = path.relative(realWsPath, resolved);
          if (!relTarget || isRelativePathOutsideRoot(relTarget)) continue;
          const relTargetPosix = relTarget.replace(/\\/g, '/');
          if (hasBlockedTreeSegment(relTargetPosix)) continue;
          const st = await fs.stat(resolved);
          if (st.isDirectory()) {
            if (TREE_HIDDEN_DIRS.has(lower) || hasHiddenTreeDirSegment(relTargetPosix)) continue;
            // Reject directory symlinks/junctions pointing to the current directory or any ancestor (prevents single- & multi-hop cycles)
            let formsCycle = false;
            for (const ancestorReal of ancestorRealPaths) {
              if (isSameOrAncestorPath(resolved, ancestorReal)) {
                formsCycle = true;
                break;
              }
            }
            if (formsCycle) continue;
            const targetBaseLower = path.basename(resolved).toLowerCase();
            candidates.push({
              entry: {
                name,
                path: relPath,
                kind: 'dir',
                ...(TREE_DIMMED_DIRS.has(lower) || TREE_DIMMED_DIRS.has(targetBaseLower) ? { ignored: true } : {}),
              },
              fullPath: resolved,
              needsStat: false,
            });
          } else if (st.isFile()) {
            if (isSensitiveFileName(lower) || isSensitiveFilePath(fullPath) || isSensitiveFilePath(resolved)) {
              continue;
            }
            // Match readWorkspaceImage()/resolveWorkspaceMedia(), which determine support from the resolved target extension
            const targetExt = path.extname(resolved).toLowerCase();
            const targetMediaKind = classifyMediaKind(undefined, resolved);
            candidates.push({
              entry: {
                name,
                path: relPath,
                kind: 'file',
                size: st.size,
                ...(WORKSPACE_IMAGE_MIME_BY_EXT[targetExt] ? { isImage: true } : {}),
                ...(targetMediaKind ? { mediaKind: targetMediaKind } : {}),
              },
              fullPath: resolved,
              needsStat: false,
            });
          }
        } catch {
          // Dangling or inaccessible symlink: skip silently
        }
        continue;
      }

      if (dirent.isDirectory()) {
        if (TREE_HIDDEN_DIRS.has(lower)) continue;
        candidates.push({
          entry: {
            name,
            path: relPath,
            kind: 'dir',
            ...(TREE_DIMMED_DIRS.has(lower) ? { ignored: true } : {}),
          },
          fullPath,
          needsStat: false,
        });
      } else if (dirent.isFile()) {
        if (isSensitiveFileName(lower) || isSensitiveFilePath(fullPath)) continue;
        const ext = path.extname(name).toLowerCase();
        candidates.push({
          entry: {
            name,
            path: relPath,
            kind: 'file',
            ...(WORKSPACE_IMAGE_MIME_BY_EXT[ext] ? { isImage: true } : {}),
            ...(classifyMediaKind(undefined, name) ? { mediaKind: classifyMediaKind(undefined, name)! } : {}),
          },
          fullPath,
          needsStat: true,
        });
      }
    }

    candidates.sort((a, b) => {
      if (a.entry.kind !== b.entry.kind) return a.entry.kind === 'dir' ? -1 : 1;
      return a.entry.name.localeCompare(b.entry.name, undefined, { numeric: true, sensitivity: 'base' });
    });

    const totalEntries = candidates.length;
    const truncated = scanTruncated || totalEntries > clampedLimit;
    const sliced = candidates.slice(0, clampedLimit);

    // Populate file sizes only for retained entries with bounded concurrency so large dirs do not saturate libuv threads
    const statTargets = sliced.filter((item) => item.needsStat);
    const STAT_CONCURRENCY = 16;
    let statCursor = 0;
    const workers = Array.from({ length: Math.min(STAT_CONCURRENCY, statTargets.length) }, async () => {
      while (statCursor < statTargets.length) {
        const item = statTargets[statCursor++];
        try {
          const st = await fs.lstat(item.fullPath);
          if (st.isFile()) {
            item.entry.size = st.size;
          }
        } catch {
          // ignore transient stat failures
        }
      }
    });
    await Promise.all(workers);

    return {
      cwd: ws.path,
      workspaceName: ws.name,
      dir: logicalDirPosix,
      entries: sliced.map((item) => item.entry),
      totalEntries,
      truncated,
    };
  }

  private async listGitFiles(wsPath: string): Promise<string[] | null> {
    try {
      const { stdout } = await execFileAsync(
        'git',
        ['-c', 'core.quotepath=false', '-C', wsPath, 'ls-files', '--cached', '--others', '--exclude-standard'],
        { timeout: 4_000, maxBuffer: 4 * 1024 * 1024, windowsHide: true, encoding: 'utf8' }
      );
      return stdout
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean);
    } catch {
      return null;
    }
  }

  private async resolveWorkspaceReadTarget(
    rawFilePath: string,
    rawCwd: string | undefined,
    opts: { missingLabel: string; sensitiveLabel: string }
  ): Promise<{ nativeTarget: string; realTarget: string }> {
    if (!rawFilePath || typeof rawFilePath !== 'string') {
      throw new WorkspaceError('File path is required', 400);
    }
    if (rawFilePath.includes('\0')) {
      throw new WorkspaceError('Invalid file path', 400);
    }

    const trimmedRaw = rawFilePath.trim();
    if (!trimmedRaw) {
      throw new WorkspaceError('Invalid file path', 400);
    }

    // Reject Windows drive-relative paths like "C:foo.txt" that would bypass workspace-root resolution
    if (process.platform === 'win32' && /^[A-Za-z]:(?![\\/])/.test(trimmedRaw)) {
      throw new WorkspaceError('Invalid drive-relative file path', 400);
    }

    // Always validate explicitly supplied cwd against trustedWorkspaces before resolving any path
    const scopedWs = rawCwd && rawCwd.trim() ? this.assertTrusted(rawCwd) : null;

    const looksAbsolute =
      path.isAbsolute(trimmedRaw) ||
      (process.platform === 'win32' && /^\/[A-Za-z]:[\\/]/.test(trimmedRaw));

    let nativeTarget: string;
    if (!looksAbsolute) {
      if (!scopedWs) {
        throw new WorkspaceError('相对文件路径必须指定受信任的工作区 cwd', 400);
      }
      nativeTarget = path.resolve(scopedWs.path, trimmedRaw);
      if (isRelativePathOutsideRoot(path.relative(scopedWs.path, nativeTarget))) {
        throw new WorkspaceError('文件路径越出当前工作区边界', 403);
      }
    } else {
      nativeTarget = toNativePath(trimmedRaw);
    }

    if (!nativeTarget) {
      throw new WorkspaceError('Invalid file path', 400);
    }

    // Check sensitive filename / path BEFORE realpath
    if (isSensitiveFilePath(nativeTarget)) {
      throw new WorkspaceError(`${opts.sensitiveLabel}：${path.basename(nativeTarget)}`, 403);
    }

    let realTarget: string;
    try {
      realTarget = await fs.realpath(nativeTarget);
    } catch {
      throw new WorkspaceError(`${opts.missingLabel}：${nativeTarget}`, 404);
    }

    // Re-check AFTER realpath so symlinks (e.g. safe.txt -> .env or .git/config) cannot bypass the block
    if (isSensitiveFilePath(realTarget)) {
      throw new WorkspaceError(`${opts.sensitiveLabel}：${path.basename(realTarget)}`, 403);
    }

    // For relative paths scoped to a workspace, also enforce realpath containment inside that workspace
    if (!looksAbsolute && scopedWs) {
      let realWs: string;
      try {
        realWs = await fs.realpath(scopedWs.path);
      } catch {
        throw new WorkspaceError(`工作区目录不存在或无法访问：${scopedWs.path}`, 404);
      }
      if (isRelativePathOutsideRoot(path.relative(realWs, realTarget))) {
        throw new WorkspaceError('文件路径越出当前工作区边界', 403);
      }
    }

    return { nativeTarget, realTarget };
  }

  async readFilePreview(rawFilePath: string, rawCwd?: string): Promise<FilePreviewResponse> {
    const { realTarget } = await this.resolveWorkspaceReadTarget(rawFilePath, rawCwd, {
      missingLabel: '文件不存在或无法访问',
      sensitiveLabel: '出于安全保护，禁止远程预览敏感文件',
    });

    const preStat = await fs.stat(realTarget);
    if (!preStat.isFile()) {
      throw new WorkspaceError('目标路径不是普通文件', 400);
    }

    const allowed = await this.resolveAllowedFileScope(realTarget);
    if (!allowed) {
      throw new WorkspaceError(
        '该文件不在 trustedWorkspaces 白名单、会话产物目录或允许的只读日志目录（仅 .log/.txt）内，已拒绝远程读取',
        403
      );
    }

    const maxBytes = 512 * 1024;
    const handle = await fs.open(realTarget, 'r');
    let buf: Buffer;
    let truncated: boolean;
    try {
      const stat = await handle.stat();
      if (!stat.isFile()) {
        throw new WorkspaceError('目标路径不是普通文件', 400);
      }
      const probeCap = Math.min(Math.max(stat.size, 0), maxBytes + 1);
      const rawBuf = Buffer.alloc(probeCap);
      let totalRead = 0;
      while (totalRead < probeCap) {
        const { bytesRead } = await handle.read(rawBuf, totalRead, probeCap - totalRead, totalRead);
        if (bytesRead <= 0) break;
        totalRead += bytesRead;
      }
      truncated = totalRead > maxBytes;
      buf = rawBuf.subarray(0, Math.min(totalRead, maxBytes));
    } finally {
      await handle.close();
    }

    // Reject binary files containing NUL bytes
    if (buf.subarray(0, Math.min(buf.length, 8192)).includes(0)) {
      throw new WorkspaceError('二进制文件暂不支持文本预览', 415);
    }

    const content = buf.toString('utf8');
    const totalLines = content.length === 0 ? 0 : content.split(/\r?\n/).length;
    const ext = path.extname(realTarget).toLowerCase();

    return {
      path: realTarget,
      displayPath: allowed.displayPath,
      workspaceName: allowed.workspaceName,
      content,
      totalLines,
      truncated,
      isMarkdown: ext === '.md' || ext === '.markdown' || ext === '.mdx',
    };
  }

  async readWorkspaceImage(
    rawFilePath: string,
    rawCwd?: string
  ): Promise<{ path: string; name: string; mimeType: string; isSvg: boolean; data: Buffer }> {
    const { realTarget } = await this.resolveWorkspaceReadTarget(rawFilePath, rawCwd, {
      missingLabel: '图片不存在或无法访问',
      sensitiveLabel: '出于安全保护，禁止远程访问敏感文件',
    });

    const ext = path.extname(realTarget).toLowerCase();
    const mimeType = WORKSPACE_IMAGE_MIME_BY_EXT[ext];
    if (!mimeType) {
      throw new WorkspaceError('仅支持预览常见图片格式（PNG/JPEG/WebP/GIF/AVIF/ICO/SVG）', 415);
    }

    const preStat = await fs.stat(realTarget);
    if (!preStat.isFile()) {
      throw new WorkspaceError('目标路径不是普通文件', 400);
    }

    const allowed = await this.resolveAllowedFileScope(realTarget, false);
    if (!allowed) {
      throw new WorkspaceError('该图片不在 trustedWorkspaces 白名单或会话产物目录内，已拒绝远程读取', 403);
    }

    const maxBytes = 10 * 1024 * 1024;
    const handle = await fs.open(realTarget, 'r');
    let data: Buffer;
    try {
      const stat = await handle.stat();
      if (!stat.isFile()) {
        throw new WorkspaceError('目标路径不是普通文件', 400);
      }
      if (stat.size > maxBytes) {
        throw new WorkspaceError('图片体积超过 10 MB 限制', 413);
      }
      const probeCap = Math.min(Math.max(stat.size, 0) + 1, maxBytes + 1);
      const rawBuf = Buffer.alloc(probeCap);
      let totalRead = 0;
      while (totalRead < probeCap) {
        const { bytesRead } = await handle.read(rawBuf, totalRead, probeCap - totalRead, totalRead);
        if (bytesRead <= 0) break;
        totalRead += bytesRead;
      }
      if (totalRead > maxBytes) {
        throw new WorkspaceError('图片体积超过 10 MB 限制', 413);
      }
      data = rawBuf.subarray(0, totalRead);
    } finally {
      await handle.close();
    }

    return {
      path: realTarget,
      name: path.basename(realTarget),
      mimeType,
      isSvg: ext === '.svg',
      data,
    };
  }

  async resolveWorkspaceMedia(
    rawFilePath: string,
    rawCwd?: string
  ): Promise<{ path: string; name: string; mimeType: string; mediaKind: WorkspaceMediaKind; size: number; mtimeMs: number }> {
    const { realTarget } = await this.resolveWorkspaceReadTarget(rawFilePath, rawCwd, {
      missingLabel: '媒体文件不存在或无法访问',
      sensitiveLabel: '出于安全保护，禁止远程访问敏感文件',
    });

    const mimeType = getWorkspaceMediaMimeByExt(realTarget);
    const mediaKind = mimeType ? classifyMediaKind(mimeType) : null;
    if (!mimeType || !mediaKind) {
      throw new WorkspaceError('仅支持预览常见音频、视频与 PDF 格式（MP3/WAV/OGG/M4A/AAC/FLAC/OPUS/MP4/WebM/MOV/PDF）', 415);
    }

    const stat = await fs.stat(realTarget);
    if (!stat.isFile()) {
      throw new WorkspaceError('目标路径不是普通文件', 400);
    }

    const allowed = await this.resolveAllowedFileScope(realTarget, false);
    if (!allowed) {
      throw new WorkspaceError('该媒体文件不在 trustedWorkspaces 白名单或会话产物目录内，已拒绝远程读取', 403);
    }

    if (stat.size > MAX_WORKSPACE_MEDIA_BYTES) {
      throw new WorkspaceError(
        `媒体文件体积超过 ${Math.round(MAX_WORKSPACE_MEDIA_BYTES / (1024 * 1024))} MB 流式预览限制`,
        413
      );
    }

    return {
      path: realTarget,
      name: path.basename(realTarget),
      mimeType,
      mediaKind,
      size: stat.size,
      mtimeMs: stat.mtimeMs,
    };
  }

  private async resolveAllowedFileScope(
    realTarget: string,
    allowLogRoots = true
  ): Promise<{ displayPath: string; workspaceName: string } | null> {
    const trusted = this.listTrusted().filter((w) => w.exists);
    for (const ws of trusted) {
      let realWs: string;
      try {
        realWs = await fs.realpath(ws.path);
      } catch {
        continue;
      }
      const rel = path.relative(realWs, realTarget);
      if (rel && !isRelativePathOutsideRoot(rel)) {
        return {
          displayPath: rel.replace(/\\/g, '/'),
          workspaceName: ws.name,
        };
      }
    }

    // Also allow read-only artifacts & scratch files under ~/.gemini/antigravity(-cli)/brain/<uuid>/
    const brainRoots = [
      path.join(os.homedir(), '.gemini', 'antigravity-cli', 'brain'),
      path.join(os.homedir(), '.gemini', 'antigravity', 'brain'),
    ];
    for (const brainRoot of brainRoots) {
      try {
        const realBrain = await fs.realpath(brainRoot);
        const rel = path.relative(realBrain, realTarget).replace(/\\/g, '/');
        if (rel && !isRelativePathOutsideRoot(rel)) {
          const parts = rel.split('/');
          const isUuidDir = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(parts[0] || '');
          const isInternal = parts.includes('.system_generated');
          if (isUuidDir && !isInternal) {
            return {
              displayPath: parts.slice(1).join('/'),
              workspaceName: 'Artifact',
            };
          }
        }
      } catch {
        // brain dir may not exist
      }
    }

    // Allow read-only diagnostic logs under ~/.gemini/antigravity-cli/log/*.log and configured EXTRA_LOG_DIRS
    // (does NOT expose these directories as workspaces, and only permits .log / .txt preview).
    const logRoots: Array<{ root: string; workspaceName: string }> = [
      {
        root: path.join(os.homedir(), '.gemini', 'antigravity-cli', 'log'),
        workspaceName: 'CLI Log',
      },
      ...(this.config.extraLogDirs ?? [])
        .map((raw) => toNativePath(raw))
        .filter(Boolean)
        .map((dir) => ({
          root: dir,
          workspaceName: `Log (${path.basename(dir) || dir})`,
        })),
    ];

    const ext = path.extname(realTarget).toLowerCase();
    if (allowLogRoots && (ext === '.log' || ext === '.txt')) {
      for (const entry of logRoots) {
        try {
          const realLogRoot = await fs.realpath(entry.root);
          const rel = path.relative(realLogRoot, realTarget).replace(/\\/g, '/');
          if (rel && !isRelativePathOutsideRoot(rel)) {
            return {
              displayPath: rel,
              workspaceName: entry.workspaceName,
            };
          }
        } catch {
          // log dir may not exist
        }
      }
    }

    return null;
  }
}

const SENSITIVE_EXACT_NAMES = new Set([
  'local.properties',
  '.agy-webui.token',
  '.agy-webui.epoch',
  '.npmrc',
  '.pypirc',
  '.netrc',
  '.git-credentials',
  '.htpasswd',
  'htpasswd',
  'id_rsa',
  'id_ed25519',
  'id_ecdsa',
  'id_dsa',
  'authorized_keys',
  'known_hosts',
  'credentials',
  'credentials.json',
]);

const SENSITIVE_PATH_SEGMENTS = new Set(['.ssh', '.aws', '.gnupg', '.kube', '.git', '.hg', '.svn']);

export function isSensitiveFileName(baseLower: string): boolean {
  if (baseLower === '.env.example' || baseLower === '.env.sample' || baseLower === '.env.template') {
    return false;
  }
  if (baseLower === '.env' || baseLower.startsWith('.env.') || baseLower.endsWith('.env')) return true;
  if (SENSITIVE_EXACT_NAMES.has(baseLower)) return true;
  if (/(^|[-_.])(credentials|secrets?)\.json$/.test(baseLower)) return true;
  if (/^service[-_]?account.*\.json$/.test(baseLower)) return true;
  return /\.(pem|key|jks|keystore|p12|pfx|ppk|kdbx)$/.test(baseLower);
}

export function isSensitiveFilePath(fullPath: string): boolean {
  const normalized = fullPath.replace(/\\/g, '/');
  const parts = normalized.split('/').filter(Boolean);
  for (const part of parts) {
    const lower = part.toLowerCase();
    if (SENSITIVE_PATH_SEGMENTS.has(lower) || isInternalTransientDirName(lower)) {
      return true;
    }
  }
  const baseLower = (parts[parts.length - 1] || '').toLowerCase();
  return isSensitiveFileName(baseLower);
}

function unquoteGitPath(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
    return trimmed.slice(1, -1).replace(/\\"/g, '"').replace(/\\\\/g, '\\');
  }
  return trimmed;
}

export function parseGitStatusPorcelain(stdout: string): GitStatusSummary {
  const lines = stdout.split(/\r?\n/).filter(Boolean);
  let branch = '';
  let ahead = 0;
  let behind = 0;
  const files: Array<{ status: string; path: string }> = [];

  for (const line of lines) {
    if (line.startsWith('## ')) {
      const header = line.slice(3).trim();
      const aheadMatch = header.match(/ahead (\d+)/);
      const behindMatch = header.match(/behind (\d+)/);
      if (aheadMatch) ahead = Number(aheadMatch[1]);
      if (behindMatch) behind = Number(behindMatch[1]);
      const branchPart = header.split('...')[0].replace(/^No commits yet on /, '').trim();
      branch = branchPart.split(' ')[0] || 'HEAD';
      continue;
    }
    if (line.length >= 4) {
      const rawStatus = line.slice(0, 2);
      const status = rawStatus.trim() || '?';
      let filePath = line.slice(3).trim();
      // Handle rename/copy format: "R  old/path -> new/path"
      if ((rawStatus.includes('R') || rawStatus.includes('C')) && filePath.includes(' -> ')) {
        filePath = filePath.split(' -> ').pop() || filePath;
      }
      files.push({ status, path: unquoteGitPath(filePath) });
    }
  }

  return {
    isRepo: true,
    branch,
    dirty: files.length > 0,
    ahead,
    behind,
    changedCount: files.length,
    files: files.slice(0, 200),
  };
}

function stripGitRepoPrefix(rawPath: string, repoPrefix: string): string | null {
  const norm = rawPath.replace(/\\/g, '/');
  if (!norm) return null;
  if (!repoPrefix) return norm;
  const cleanPrefix = repoPrefix.endsWith('/') ? repoPrefix : `${repoPrefix}/`;
  if (!norm.startsWith(cleanPrefix)) return null;
  const stripped = norm.slice(cleanPrefix.length);
  return stripped || null;
}

export function parseGitStatusPorcelainZ(
  stdout: string,
  repoPrefix = ''
): {
  branch: string;
  ahead: number;
  behind: number;
  entries: Array<{ status: string; displayPath: string; paths: string[] }>;
} {
  const tokens = stdout.split('\0');
  let branch = '';
  let ahead = 0;
  let behind = 0;
  const entries: Array<{ status: string; displayPath: string; paths: string[] }> = [];

  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    if (!token) continue;
    if (token.startsWith('## ')) {
      const header = token.slice(3).trim();
      const aheadMatch = header.match(/ahead (\d+)/);
      const behindMatch = header.match(/behind (\d+)/);
      if (aheadMatch) ahead = Number(aheadMatch[1]);
      if (behindMatch) behind = Number(behindMatch[1]);
      const branchPart = header.split('...')[0].replace(/^No commits yet on /, '').trim();
      branch = branchPart.split(' ')[0] || 'HEAD';
      continue;
    }
    if (token.length < 4) continue;
    const rawStatus = token.slice(0, 2);
    const status = rawStatus.trim() || '?';
    const rawPrimary = token.slice(3);
    const isRenameOrCopy = rawStatus[0] === 'R' || rawStatus[0] === 'C' || rawStatus[1] === 'R' || rawStatus[1] === 'C';
    const rawSecondary = isRenameOrCopy && i + 1 < tokens.length ? tokens[++i] : '';

    const primaryRel = stripGitRepoPrefix(rawPrimary, repoPrefix);
    if (!primaryRel) continue;

    if (isRenameOrCopy && rawSecondary) {
      const secondaryRel = stripGitRepoPrefix(rawSecondary, repoPrefix);
      if (!secondaryRel) {
        // Rename source came from outside the trusted subdirectory; exclude to prevent cross-boundary leakage
        continue;
      }
      entries.push({ status, displayPath: primaryRel, paths: [secondaryRel, primaryRel] });
    } else {
      entries.push({ status, displayPath: primaryRel, paths: [primaryRel] });
    }
  }

  return { branch, ahead, behind, entries };
}

export function parseGitDiffNameStatusZ(stdout: string): Array<{ status: string; paths: string[] }> {
  const tokens = stdout.split('\0');
  const entries: Array<{ status: string; paths: string[] }> = [];
  for (let i = 0; i < tokens.length; ) {
    const statusToken = tokens[i++];
    if (!statusToken) continue;
    const code = statusToken[0];
    if (code === 'R' || code === 'C') {
      const oldPath = tokens[i++] || '';
      const newPath = tokens[i++] || '';
      if (oldPath || newPath) {
        entries.push({ status: statusToken, paths: [oldPath, newPath].filter(Boolean) });
      }
    } else {
      const filePath = tokens[i++] || '';
      if (filePath) {
        entries.push({ status: statusToken, paths: [filePath] });
      }
    }
  }
  return entries;
}
