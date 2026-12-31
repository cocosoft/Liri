/**
 * #1852：项目内残留 Low 完整性标签的诊断扫描。
 *
 * 跳过依赖/构建/VCS 大目录，并限制 5000 条，避免 `diagnose integrity` 拖垮启动/终端。
 */
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';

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

/**
 * 解析 linked git worktree 的 `.git` 指针文件，返回真实 gitdir。
 * 非 worktree（`.git` 是目录 / 不存在 / 指针非法）⇒ null；不 spawn git。
 */
export function resolveLinkedWorktreeGitDir(cwd: string): string | null {
  try {
    const root = resolve(cwd);
    const dotGit = join(root, '.git');
    if (!statSync(dotGit).isFile()) return null;
    const pointer = readFileSync(dotGit, 'utf8');
    const match = /^gitdir:\s*(.+?)\s*$/m.exec(pointer);
    if (!match?.[1]) return null;
    return resolve(root, match[1]);
  } catch {
    // @ignore-catch 非 git 目录 / 指针不可读 ⇒ 无 worktree gitdir
    return null;
  }
}

/** 完整性巡检/修复需要覆盖的根：projectRoot、会话 cwd、linked worktree gitdir（去重保序） */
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
    push(resolveLinkedWorktreeGitDir(input.sessionCwd));
  }
  push(resolveLinkedWorktreeGitDir(input.projectRoot));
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
