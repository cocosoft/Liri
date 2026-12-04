/**
 * 后端项目 → 本地 worktrees 的合并纯函数（P2-1 / P1-1）。
 *
 * 口径：只补缺失 id，不覆盖本地已有项（分桶/置顶/布局等字段只在本地）。
 */
import type { ProjectListItem } from "@/services/projectService";
import type { Workspace } from "@/stores/root-store/types";
import { sessionBelongsToProject } from "@/stores/selectors";

export interface WorkspaceCreateInput {
  id: string;
  name: string;
  description?: string;
  path: string;
  workspaceSource: "user";
  workspaceType: "project";
}

/** 后端列表中尚未进入本地 worktrees 的项目 */
export function selectMissingProjects(
  backendProjects: readonly ProjectListItem[],
  existingIds: ReadonlySet<string>,
): ProjectListItem[] {
  return backendProjects.filter((project) => !existingIds.has(project.id));
}

/** 后端项目 → createWorkspace 入参（统一 workspaceSource/type） */
export function toWorkspaceCreateInput(
  project: ProjectListItem,
): WorkspaceCreateInput {
  return {
    id: project.id,
    name: project.name,
    description: project.description,
    path: project.sandboxPath ?? "",
    workspaceSource: "user",
    workspaceType: "project",
  };
}

interface SessionLike {
  projectId?: string | null;
  workspaceId?: string | null;
  updatedAt?: string;
}

export function projectSessionTs(session: { updatedAt?: string }): number {
  return session.updatedAt ? Date.parse(session.updatedAt) || 0 : 0;
}

/** 按最近会话时间排序；同分用 id 兜底，保证刷新前后顺序稳定 */
export function sortProjectsByRecentSession(
  projects: readonly Workspace[],
  sessions: readonly SessionLike[],
): Workspace[] {
  const latestOf = (projectId: string): number => {
    let latest = 0;
    for (const session of sessions) {
      if (!sessionBelongsToProject(session, projectId)) continue;
      latest = Math.max(latest, projectSessionTs(session));
    }
    return latest;
  };
  return [...projects].sort(
    (a, b) => latestOf(b.id) - latestOf(a.id) || a.id.localeCompare(b.id),
  );
}
