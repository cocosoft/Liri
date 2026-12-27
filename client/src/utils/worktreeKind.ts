/**
 * Phase 4.5：根据项目工作树列表判断会话 cwd 属于 Local 还是 linked Worktree。
 */
export type WorkspaceWorktreeKind = "local" | "worktree";

export interface WorktreePathEntry {
  path: string;
  isMain: boolean;
}

function normalizePath(p: string): string {
  const trimmed = p.replace(/\\/g, "/").replace(/\/+$/, "");
  return /^[a-zA-Z]:/.test(trimmed) ? trimmed.toLowerCase() : trimmed;
}

export function resolveWorkspaceWorktreeKind(
  cwd: string,
  worktrees: WorktreePathEntry[],
): WorkspaceWorktreeKind | null {
  const target = normalizePath(cwd);
  for (const wt of worktrees) {
    if (normalizePath(wt.path) !== target) continue;
    return wt.isMain ? "local" : "worktree";
  }
  return null;
}
