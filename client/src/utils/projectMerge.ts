/**
 * 后端项目 → 本地 worktrees 的合并纯函数（P2-1 / P1-1）。
 *
 * 口径：只补缺失 id，不覆盖本地已有项（分桶/置顶/布局等字段只在本地）。
 */
import type { ProjectListItem } from "@/services/projectService";
import type { Workspace } from "@/stores/root-store/types";
import { createDefaultWorkspaceLayout } from "@/stores/root-store/types";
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

export interface ProjectStatusUpdate {
  id: string;
  status: "active" | "completed";
}

/**
 * 后端状态 → 本地 status 的差异（P2-5 前置：完成状态持久化后的回写）。
 *
 * 只返回本地已存在且状态不同的项目；未知状态（既非 active 也非 completed）
 * 忽略，避免把后端扩展状态误映射成前端两态。
 */
export function selectProjectStatusUpdates(
  backendProjects: readonly ProjectListItem[],
  worktrees: Readonly<
    Record<string, { status?: Workspace["status"] } | undefined>
  >,
): ProjectStatusUpdate[] {
  const updates: ProjectStatusUpdate[] = [];
  for (const project of backendProjects) {
    const local = worktrees[project.id];
    if (!local) continue;
    const status =
      project.status === "completed"
        ? "completed"
        : project.status === "active"
          ? "active"
          : undefined;
    if (!status || local.status === status) continue;
    updates.push({ id: project.id, status });
  }
  return updates;
}

/** 后端项目 → 本地 Workspace 展示快照（本地尚无该项时使用，不写入 store） */
export function projectToWorkspace(project: ProjectListItem): Workspace {
  const now = Date.now();
  const toTs = (value: string | undefined): number => {
    if (!value) return now;
    const ts = Date.parse(value);
    return Number.isFinite(ts) ? ts : now;
  };
  return {
    id: project.id,
    name: project.name,
    path: project.sandboxPath ?? "",
    description: project.description,
    // 只透传完成态；未知/缺省不造第二个状态
    ...(project.status === "completed" ? { status: "completed" as const } : {}),
    workspaceSource: "user",
    workspaceType: "project",
    modelConfig: { modelId: "", providerId: "" },
    agentId: "",
    knowledgeBaseIds: [],
    workItems: [],
    executionPhase: null,
    layout: createDefaultWorkspaceLayout(),
    createdAt: toTs(project.createdAt),
    updatedAt: toTs(project.updatedAt),
  };
}

/**
 * 项目目录（后端为事实源，本地字段覆盖）。
 *
 * 只返回后端 `/v1/projects` 真实存在的项目：
 * - 同 id 命中本地项 ⇒ 用本地项（保留重命名/置顶/布局等本地字段）；
 * - 本地缺失 ⇒ 用后端字段合成展示快照；
 * - 本地独有的 `wt-*` 等残留项 ⇒ **不进入目录**（此前首页数量大于后端项目数的根因）。
 */
export function reconcileProjectCatalog(
  backendProjects: readonly ProjectListItem[],
  localWorktrees: readonly Workspace[],
): Workspace[] {
  const localById = new Map(localWorktrees.map((w) => [w.id, w]));
  return backendProjects.map(
    (project) => localById.get(project.id) ?? projectToWorkspace(project),
  );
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
