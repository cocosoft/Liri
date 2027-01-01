/**
 * 后端项目 → 本地 worktrees 的合并纯函数（P2-1 / P1-1）。
 *
 * 口径：只补缺失 id，不覆盖本地已有项（分桶/置顶/布局等字段只在本地）。
 */
import type { ProjectListItem } from "@/services/projectService";
import type { Workspace } from "@/stores/root-store/types";
import { createDefaultWorkspaceLayout } from "@/stores/root-store/types";
import { resolveSessionWorkspaceId } from "@/stores/selectors";

export interface WorkspaceCreateInput {
  id: string;
  name: string;
  description?: string;
  path: string;
  /** #2830：后端项目状态（active/paused/completed/archived） */
  status?: Workspace["status"];
  workspaceSource: "user";
  workspaceType: "project";
  pinned?: boolean;
  sortOrder?: number;
  remoteUpdatedAt?: string;
}

/** #2830：后端项目状态 → 前端 Workspace 状态（未知状态不臆测） */
function mapProjectStatus(
  status: string | undefined,
): Workspace["status"] | undefined {
  return status === "active" ||
    status === "paused" ||
    status === "completed" ||
    status === "archived"
    ? status
    : undefined;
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
  const status = mapProjectStatus(project.status);
  return {
    id: project.id,
    name: project.name,
    description: project.description,
    path: project.sandboxPath ?? "",
    ...(status ? { status } : {}),
    workspaceSource: "user",
    workspaceType: "project",
    ...(typeof project.pinned === "boolean" ? { pinned: project.pinned } : {}),
    ...(typeof project.sortOrder === "number"
      ? { sortOrder: project.sortOrder }
      : {}),
    ...(project.updatedAt ? { remoteUpdatedAt: project.updatedAt } : {}),
  };
}

export interface ProjectStatusUpdate {
  id: string;
  status: NonNullable<Workspace["status"]>;
}

/**
 * 后端状态 → 本地 status 的差异（P2-5 前置 + #2830：active/paused/completed/archived 全量回写）。
 *
 * 只返回本地已存在且状态不同的项目；未知状态忽略，不臆测。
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
    const status = mapProjectStatus(project.status);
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
  const status = mapProjectStatus(project.status);
  return {
    id: project.id,
    name: project.name,
    path: project.sandboxPath ?? "",
    description: project.description,
    // #2830：透传后端 active/paused/completed/archived；未知/缺省不造状态
    ...(status ? { status } : {}),
    ...(typeof project.pinned === "boolean"
      ? { pinned: project.pinned }
      : {}),
    ...(typeof project.sortOrder === "number"
      ? { sortOrder: project.sortOrder }
      : {}),
    ...(project.updatedAt ? { remoteUpdatedAt: project.updatedAt } : {}),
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
  return backendProjects.map((project) => {
    const local = localById.get(project.id);
    if (!local) return projectToWorkspace(project);
    // Phase 0.C：置顶/排序以后端为事实源；后端未提供字段时保留本地值。
    const status = mapProjectStatus(project.status);
    return {
      ...local,
      ...(status ? { status } : {}),
      ...(typeof project.pinned === "boolean"
        ? { pinned: project.pinned }
        : {}),
      ...(typeof project.sortOrder === "number"
        ? { sortOrder: project.sortOrder }
        : {}),
      ...(project.updatedAt ? { remoteUpdatedAt: project.updatedAt } : {}),
    };
  });
}

interface SessionLike {
  projectId?: string | null;
  workspaceId?: string | null;
  updatedAt?: string;
}

export function projectSessionTs(session: { updatedAt?: string }): number {
  return session.updatedAt ? Date.parse(session.updatedAt) || 0 : 0;
}

/**
 * 项目深链 `/projects/:projectId` 的路由裁决（2026-12-16 深链缺陷回归锁）。
 *
 * 背景：全新会话（空 localStorage）直接打开深链时，旧 workspace 列表会先把
 * 与项目 id 无关的条目补进 worktrees；若此时就看 `Object.keys(worktrees).length`
 * 回退，会在后端项目目录加载完成前把用户踢回首页。
 *
 * 返回：
 * - `clear`：无路由参数 ⇒ 清空选中（项目首页）；
 * - `select`：本地已有该项目 ⇒ 选中；
 * - `wait`：后端目录仍在加载，或目录已含该项目（待 `createWorkspace` 补全）⇒ 保持等待；
 * - `fallback`：目录已就绪且本地/后端均查无此项目 ⇒ 回退首页。
 */
export type ProjectRouteDecision = "clear" | "select" | "wait" | "fallback";

export function decideProjectRoute(input: {
  routeProjectId?: string | null;
  hasLocalProject: boolean;
  catalogLoading: boolean;
  inBackendCatalog: boolean;
  hasAnyLocalProject: boolean;
}): ProjectRouteDecision {
  if (!input.routeProjectId) return "clear";
  if (input.hasLocalProject) return "select";
  if (input.catalogLoading) return "wait";
  if (input.inBackendCatalog) return "wait";
  if (input.hasAnyLocalProject) return "fallback";
  // 本地尚空且目录未命中：后端可能尚未拉完，保持等待（原行为）
  return "wait";
}

/** 按最近会话时间排序；同分用 id 兜底，保证刷新前后顺序稳定 */
export function sortProjectsByRecentSession(
  projects: readonly Workspace[],
  sessions: readonly SessionLike[],
): Workspace[] {
  // #2832：预计算 projectId -> 最近会话时间（O(S)），排序阶段 O(P log P) 不再重复扫描。
  const latestByProject = new Map<string, number>();
  for (const session of sessions) {
    const effective =
      (session.projectId ?? "").trim() ||
      resolveSessionWorkspaceId(session.workspaceId ?? undefined);
    if (!effective) continue;
    const ts = projectSessionTs(session);
    const prev = latestByProject.get(effective) ?? 0;
    if (ts > prev) latestByProject.set(effective, ts);
  }
  const latestOf = (projectId: string): number =>
    latestByProject.get(projectId) ?? 0;
  return [...projects].sort(
    (a, b) => latestOf(b.id) - latestOf(a.id) || a.id.localeCompare(b.id),
  );
}
