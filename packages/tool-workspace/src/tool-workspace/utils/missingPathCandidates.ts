// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * 路径不存在时按文件名做**有界**的工作区候选扫描（#2798）。
 *
 * 背景：模型把 `app/src/chat/toolTurnBudget.ts` 猜成
 * `packages/query/src/query/toolTurnBudget.ts` 时，file_read / grep 只返回
 * “不存在 + 请确认路径拼写正确”，模型只能继续盲猜目录。这里给一个轻量候选提示
 * （最多 maxMatches 个、限深度/条目/耗时，跳过依赖与构建目录），不改变失败语义。
 */
import * as fs from 'fs';
import * as path from 'path';

export interface MissingPathCandidateOptions {
  maxEntries?: number;
  maxDepth?: number;
  maxMatches?: number;
  timeBudgetMs?: number;
}

const MISSING_PATH_MAX_ENTRIES = 4000;
const MISSING_PATH_MAX_DEPTH = 12;
const MISSING_PATH_MAX_MATCHES = 5;
const MISSING_PATH_TIME_BUDGET_MS = 150;

const MISSING_PATH_SKIP_DIR_NAMES = new Set([
  'node_modules',
  '.git',
  '.hg',
  '.svn',
  'dist',
  'build',
  'out',
  'target',
  '.next',
  '.cache',
  'coverage',
]);

function hasGlobMeta(value: string): boolean {
  return /[*?[\]{}]/.test(value);
}

export function findBasenameCandidates(
  missingPath: string,
  baseDir: string | undefined,
  options: MissingPathCandidateOptions = {}
): string[] {
  const basename = path.basename(missingPath);
  if (
    !basename ||
    basename === '.' ||
    basename === '..' ||
    hasGlobMeta(basename)
  ) {
    return [];
  }
  const root = baseDir && fs.existsSync(baseDir) ? path.resolve(baseDir) : '';
  if (!root) return [];

  const maxEntries = options.maxEntries ?? MISSING_PATH_MAX_ENTRIES;
  const maxDepth = options.maxDepth ?? MISSING_PATH_MAX_DEPTH;
  const maxMatches = options.maxMatches ?? MISSING_PATH_MAX_MATCHES;
  const deadline =
    Date.now() + (options.timeBudgetMs ?? MISSING_PATH_TIME_BUDGET_MS);
  const target = basename.toLowerCase();
  const matches: string[] = [];
  const stack: Array<{ dir: string; depth: number }> = [
    { dir: root, depth: 0 },
  ];
  let visited = 0;

  while (
    stack.length > 0 &&
    matches.length < maxMatches &&
    visited < maxEntries &&
    Date.now() <= deadline
  ) {
    const current = stack.pop()!;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(current.dir, { withFileTypes: true });
    } catch {
      // @ignore-catch — 无权限/瞬时消失的目录跳过，不阻断候选扫描
      continue;
    }
    for (const entry of entries) {
      visited += 1;
      if (visited > maxEntries) break;
      if (MISSING_PATH_SKIP_DIR_NAMES.has(entry.name)) continue;
      const full = path.join(current.dir, entry.name);
      if (entry.isFile() && entry.name.toLowerCase() === target) {
        matches.push(path.relative(root, full) || full);
        if (matches.length >= maxMatches) break;
      }
      if (entry.isDirectory() && current.depth < maxDepth) {
        stack.push({ dir: full, depth: current.depth + 1 });
      }
    }
  }

  return matches.sort((a, b) => a.length - b.length || a.localeCompare(b));
}

export function formatMissingPathCandidateHint(
  missingPath: string,
  baseDir: string | undefined,
  options?: MissingPathCandidateOptions
): string | null {
  const candidates = findBasenameCandidates(missingPath, baseDir, options);
  if (candidates.length === 0) return null;
  return (
    `未找到该路径；工作区中同名文件候选：${candidates.join(' | ')}` +
    '（可直接用相对工作区路径重试）'
  );
}
