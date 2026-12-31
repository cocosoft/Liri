/**
 * #1852：项目内残留 Low 完整性标签的诊断扫描。
 *
 * 跳过依赖/构建/VCS 大目录，并限制 5000 条，避免 `diagnose integrity` 拖垮启动/终端。
 */
import {
  readFileSync,
  readdirSync,
  realpathSync,
  statSync,
} from 'node:fs';
import {
  basename,
  dirname,
  isAbsolute,
  join,
  relative,
  resolve,
  sep,
} from 'node:path';

const DESCENDANT_SCAN_SKIP = new Set([
  'node_modules',
  '.git',
  'dist',
  'target',
  '.trae',
  '.agents',
  'build',
  'coverage',
]);

function realPathOrResolved(p: string): string {
  try {
    return realpathSync(p);
  } catch {
    return resolve(p);
  }
}

function isSameOrInsidePath(root: string, target: string): boolean {
  const rel = relative(root, target);
  return (
    rel === '' ||
    (!isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${sep}`))
  );
}

function resolveCommonGitDir(gitDir: string): string | null {
  try {
    const raw = readFileSync(join(gitDir, 'commondir'), 'utf8').trim();
    if (!raw) return null;
    const common = realPathOrResolved(resolve(gitDir, raw));
    if (!statSync(common).isDirectory()) return null;
    if (basename(common) !== '.git') return null;
    return common;
  } catch {
    // @ignore-catch 缺失/不可读 commondir ⇒ 不信任该 worktree gitdir
    return null;
  }
}

/**
 * 解析 linked git worktree 的 `.git` 指针文件，返回真实 gitdir。
 *
 * 安全校验（#2785）：gitdir 必须具备标准 linked worktree 结构
 * （`<common>/.git/worktrees/<name>`，且 `commondir` 指向其真实 common 目录、含 HEAD），
 * 拒绝任意越界指针；非 worktree / 非法指针 ⇒ null（不 spawn git）。
 */
export function resolveLinkedWorktreeGitDir(cwd: string): string | null {
  try {
    const root = resolve(cwd);
    const dotGit = join(root, '.git');
    if (!statSync(dotGit).isFile()) return null;
    const pointer = readFileSync(dotGit, 'utf8');
    const match = /^gitdir:\s*(.+?)\s*$/m.exec(pointer);
    if (!match?.[1]) return null;
    const gitDir = realPathOrResolved(resolve(root, match[1]));
    if (!statSync(gitDir).isDirectory()) return null;
    if (basename(dirname(gitDir)) !== 'worktrees') return null;
    const expectedCommon = realPathOrResolved(resolve(gitDir, '..', '..'));
    if (basename(expectedCommon) !== '.git') return null;
    const common = resolveCommonGitDir(gitDir);
    if (!common) return null;
    if (
      common.replace(/[\\/]+/g, '\\').toLowerCase() !==
      expectedCommon.replace(/[\\/]+/g, '\\').toLowerCase()
    ) {
      return null;
    }
    if (!statSync(join(gitDir, 'HEAD')).isFile()) return null;
    return gitDir;
  } catch {
    // @ignore-catch 非 git 目录 / 指针不可读 ⇒ 无 worktree gitdir
    return null;
  }
}

function collectWorktreeRoots(
  cwd: string,
  projectRoot: string
): string[] {
  const gitDir = resolveLinkedWorktreeGitDir(cwd);
  if (!gitDir) return [];
  const commonGitDir = resolveCommonGitDir(gitDir);
  if (!commonGitDir) return [];
  const repoRoot = dirname(commonGitDir);
  const cwdReal = realPathOrResolved(cwd);
  const repoReal = realPathOrResolved(repoRoot);
  const gitDirReal = realPathOrResolved(gitDir);
  if (!isSameOrInsidePath(repoReal, cwdReal)) return [];
  if (!isSameOrInsidePath(repoReal, gitDirReal)) return [];
  if (!isSameOrInsidePath(repoReal, realPathOrResolved(commonGitDir))) {
    return [];
  }
  // projectRoot 可以就是 worktree 本身（包含于 repoRoot），也可以是 repoRoot
  const projectReal = realPathOrResolved(projectRoot);
  if (
    !isSameOrInsidePath(repoReal, projectReal) &&
    !isSameOrInsidePath(projectReal, repoReal)
  ) {
    return [];
  }
  return [gitDir, commonGitDir];
}

/** 完整性巡检/修复需要覆盖的根：projectRoot、会话 cwd、worktree gitdir + commonGitDir（去重保序） */
export function collectSessionIntegrityRoots(input: {
  projectRoot: string;
  sessionCwd?: string;
}): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const push = (raw: string | null | undefined): void => {
    if (!raw) return;
    const p = resolve(raw);
    const key = p.replace(/[\\/]+/g, '\\').toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    out.push(p);
  };
  push(input.projectRoot);
  if (input.sessionCwd) {
    push(input.sessionCwd);
    for (const root of collectWorktreeRoots(
      input.sessionCwd,
      input.projectRoot
    )) {
      push(root);
    }
  }
  for (const root of collectWorktreeRoots(input.projectRoot, input.projectRoot)) {
    push(root);
  }
  return out;
}

export function collectProjectDescendantPaths(projectRoot: string): string[] {
  const out: string[] = [];
  const walk = (dir: string): void => {
    if (out.length >= 5000) return;
    let entries: import('node:fs').Dirent[];
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      // @ignore-catch 目录不可读/已消失 ⇒ 跳过该项，继续诊断其余子项
      return;
    }
    for (const entry of entries) {
      if (out.length >= 5000) return;
      if (entry.isSymbolicLink()) continue;
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (DESCENDANT_SCAN_SKIP.has(entry.name)) continue;
        out.push(full);
        walk(full);
      } else if (entry.isFile()) {
        out.push(full);
      }
    }
  };
  walk(projectRoot);
  return out;
}
