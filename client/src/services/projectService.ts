/**
 * 项目列表前端服务（`GET /v1/projects`）
 *
 * **事实源**：后端 `<data>/projects`（本机实测 20 条）。
 *
 * 为什么不复用 `workspaceService.listWorkspaces()`：`GET /v1/workspaces` 是旧链路，
 * 扫描的是 `<data>/workspaces` —— 该目录在当前数据布局下**不存在**，实测恒返回 `[]`。
 * 项目页若只依赖它 + localStorage 的 `worktrees`，就会出现两套事实：
 * 列表里是陈旧/重复项（3 个同名 default、1 个路径名），而后端真实项目（含 5 条带历史
 * 消息的项目会话所绑定的 `proj_*`）在 UI 里不可见（台账 F-17）。
 */

import { ENDPOINTS } from "./endpoints";

/** `GET /v1/projects` 的列表项（字段与后端 project-routes 的响应一致） */
export interface ProjectListItem {
  id: string;
  name: string;
  description?: string;
  /** 归属工作空间（旧链路概念，可能是 `default`） */
  workspaceId?: string;
  status?: string;
  phase?: string;
  /** 项目沙箱目录（工具默认 cwd 依赖它） */
  sandboxPath?: string;
  /** 是否置顶（Phase 0.C：服务端持久化） */
  pinned?: boolean;
  /** 手动排序权重（越小越靠前） */
  sortOrder?: number;
  /** 有序会话账本（Phase 0.D，服务端持久化） */
  sessionIds?: string[];
  /**
   * 该项目的「自主执行」开关（2026-11-03）：缺省 `true`；
   * `false` ⇒ 项目已暂停自主执行（右键菜单显示「恢复」）。
   */
  autonomyEnabled?: boolean;
  createdAt?: string;
  updatedAt?: string;
}

export interface ProjectHealthReport {
  total: number;
  duplicateGroups: Array<{
    sandboxPath: string;
    keeperId: string;
    duplicateIds: string[];
  }>;
  missing: Array<{
    id: string;
    name: string;
    sandboxPath: string;
    sessionCount: number;
  }>;
}

export async function fetchProjectHealth(): Promise<ProjectHealthReport> {
  const res = await fetch(`${ENDPOINTS.project.base}/health`);
  if (!res.ok) throw new Error(`项目健康诊断失败（HTTP ${res.status}）`);
  return (await res.json()) as ProjectHealthReport;
}

export async function cleanupProjectHealth(): Promise<{
  success: boolean;
  deletedIds: string[];
}> {
  const res = await fetch(`${ENDPOINTS.project.base}/health/cleanup`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ removeMissing: true }),
  });
  if (!res.ok) throw new Error(`清理项目目录失败（HTTP ${res.status}）`);
  return (await res.json()) as { success: boolean; deletedIds: string[] };
}

export async function listProjects(): Promise<ProjectListItem[]> {
  const res = await fetch(ENDPOINTS.project.base);
  if (!res.ok) {
    throw new Error(`获取项目列表失败（HTTP ${res.status}）`);
  }
  return (await res.json()) as ProjectListItem[];
}

export interface ProjectWorkItemRecord {
  id: string;
  title: string;
  description?: string;
  status: "pending" | "running" | "paused" | "review" | "done" | "failed";
  workspaceId?: string;
  createdAt: string;
  updatedAt?: string;
}

/** Phase 0.6：项目级工作项（替代旧 /v1/workspaces/:id/items） */
export async function listProjectWorkItems(
  projectId: string,
): Promise<ProjectWorkItemRecord[]> {
  const res = await fetch(ENDPOINTS.project.items(projectId));
  if (!res.ok) throw new Error(`获取工作项失败（HTTP ${res.status}）`);
  return (await res.json()) as ProjectWorkItemRecord[];
}

export async function createProjectWorkItem(
  projectId: string,
  data: { title: string; description?: string; sessionId?: string },
): Promise<ProjectWorkItemRecord> {
  const res = await fetch(ENDPOINTS.project.items(projectId), {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(data),
  });
  const payload = (await res.json().catch(() => null)) as
    | (ProjectWorkItemRecord & { error?: unknown })
    | null;
  if (!res.ok || !payload) {
    throw new Error(
      typeof payload?.error === "string"
        ? payload.error
        : `创建工作项失败（HTTP ${res.status}）`,
    );
  }
  return payload;
}

export async function updateProjectWorkItem(
  projectId: string,
  itemId: string,
  updates: Partial<Pick<ProjectWorkItemRecord, "status" | "title">> & {
    tags?: string[];
  },
): Promise<ProjectWorkItemRecord> {
  const res = await fetch(ENDPOINTS.project.itemById(projectId, itemId), {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(updates),
  });
  const payload = (await res.json().catch(() => null)) as
    | (ProjectWorkItemRecord & { error?: unknown })
    | null;
  if (!res.ok || !payload) {
    throw new Error(
      typeof payload?.error === "string"
        ? payload.error
        : `更新工作项失败（HTTP ${res.status}）`,
    );
  }
  return payload;
}

export async function deleteProjectWorkItem(
  projectId: string,
  itemId: string,
): Promise<boolean> {
  const res = await fetch(ENDPOINTS.project.itemById(projectId, itemId), {
    method: "DELETE",
  });
  if (!res.ok) {
    throw new Error(`删除工作项失败（HTTP ${res.status}）`);
  }
  const payload = (await res.json().catch(() => null)) as {
    deleted?: boolean;
  } | null;
  return payload?.deleted === true;
}

export interface ProjectWorktreeActionResult {
  ok: boolean;
  ran: boolean;
  reason?: string;
  message: string;
  exitCode?: number | null;
  timedOut?: boolean;
}

/** Issue #217：执行工作树环境配置中的命名 action */
export async function runProjectWorktreeAction(
  projectId: string,
  worktreePath: string,
  action: string,
): Promise<ProjectWorktreeActionResult> {
  const res = await fetch(
    ENDPOINTS.project.worktrees(projectId) + "/actions",
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ path: worktreePath, action }),
    },
  );
  const data = (await res.json().catch(() => null)) as {
    ok?: boolean;
    ran?: boolean;
    reason?: unknown;
    message?: string;
    error?: unknown;
    exitCode?: unknown;
    timedOut?: unknown;
  } | null;
  if (!data) {
    throw new Error(`执行动作失败（HTTP ${res.status}）`);
  }
  const errorMessage =
    typeof data.error === "string" ? data.error : undefined;
  return {
    ok: data.ok === true,
    ran: data.ran === true,
    ...(typeof data.reason === "string"
      ? { reason: data.reason }
      : errorMessage
        ? { reason: errorMessage }
        : {}),
    message:
      data.message ??
      errorMessage ??
      `执行动作失败（HTTP ${res.status}）`,
    ...(typeof data.exitCode === "number" || data.exitCode === null
      ? { exitCode: data.exitCode }
      : {}),
    ...(typeof data.timedOut === "boolean"
      ? { timedOut: data.timedOut }
      : {}),
  };
}

export interface ProjectWorktreeEntry {
  path: string;
  branch: string | null;
  head: string | null;
  isMain: boolean;
  exists: boolean;
  /** true=有改动；false=干净；null=状态未知（git status 失败） */
  dirty: boolean | null;
  dirtyError?: string;
}

export interface ProjectWorktreeEnvironmentLastRun {
  worktreePath: string;
  phase: "setup" | "cleanup" | "action";
  action?: string;
  ok: boolean;
  reason?: string;
  exitCode?: number | null;
  timedOut?: boolean;
  finishedAt: number;
}

export interface ProjectWorktreeEnvironment {
  configured: boolean;
  setup: boolean;
  cleanup: boolean;
  actions: string[];
  retainWorktrees: boolean;
  lastRun?: ProjectWorktreeEnvironmentLastRun;
  lastRuns?: ProjectWorktreeEnvironmentLastRun[];
}

export interface ProjectWorktreeSnapshot {
  hash: string;
  subject: string;
  committedAt: string;
}

export interface ProjectWorktreeCleanupRecord {
  worktreePath: string;
  status: "removed" | "retained" | "failed";
  reason?: string;
  snapshot?: string;
  recordedAt: number;
}

export interface ProjectWorktreesResult {
  projectId: string;
  repoPath: string;
  isGitRepo: boolean;
  worktrees: ProjectWorktreeEntry[];
  environment?: ProjectWorktreeEnvironment;
  snapshots?: ProjectWorktreeSnapshot[];
  cleanupHistory?: ProjectWorktreeCleanupRecord[];
}

/** Phase 4.5：项目工作树状态（Local 主工作树 + linked worktree） */
export async function listProjectWorktrees(
  projectId: string,
): Promise<ProjectWorktreesResult> {
  const res = await fetch(ENDPOINTS.project.worktrees(projectId));
  const data = (await res.json().catch(() => null)) as
    | (Partial<ProjectWorktreesResult> & { error?: unknown })
    | null;
  if (!res.ok) {
    throw new Error(
      typeof data?.error === "string"
        ? data.error
        : `获取工作树失败（HTTP ${res.status}）`,
    );
  }
  return data as ProjectWorktreesResult;
}

/** Phase 4.5：把 linked worktree 改动回灌主项目（保留工作树） */
export async function handoffProjectWorktree(
  projectId: string,
  worktreePath: string,
): Promise<{ ok: boolean; message: string; error?: string; diff?: string }> {
  const res = await fetch(ENDPOINTS.project.worktrees(projectId) + "/handoff", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ path: worktreePath }),
  });
  const data = (await res.json().catch(() => null)) as {
    ok?: boolean;
    message?: string;
    error?: unknown;
    diff?: unknown;
  } | null;
  const diff = typeof data?.diff === "string" ? data.diff : undefined;
  if (!res.ok) {
    if (!data) throw new Error(`移交失败（HTTP ${res.status}）`);
    return {
      ok: false,
      message: data.message ?? "回灌失败",
      error:
        typeof data.error === "string"
          ? data.error
          : `移交失败（HTTP ${res.status}）`,
      ...(diff ? { diff } : {}),
    };
  }
  return {
    ok: data?.ok === true,
    message: data?.message ?? "已移交主项目",
    ...(diff ? { diff } : {}),
  };
}

/** Phase 4.5：安全清理干净工作树（脏树由后端拒绝并返回 409） */
export async function removeProjectWorktree(
  projectId: string,
  worktreePath: string,
  options?: { snapshot?: boolean },
): Promise<{ ok: boolean; message: string; snapshot?: string }> {
  const res = await fetch(ENDPOINTS.project.worktrees(projectId) + "/remove", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      path: worktreePath,
      ...(options?.snapshot ? { snapshot: true } : {}),
    }),
  });
  const data = (await res.json().catch(() => null)) as {
    ok?: boolean;
    message?: string;
    error?: unknown;
    snapshot?: unknown;
  } | null;
  if (!res.ok) {
    throw new Error(
      typeof data?.error === "string"
        ? data.error
        : `清理失败（HTTP ${res.status}）`,
    );
  }
  return {
    ok: data?.ok === true,
    message: data?.message ?? "工作树已清理",
    ...(typeof data?.snapshot === "string"
      ? { snapshot: data.snapshot }
      : {}),
  };
}

/** `POST /v1/projects/:id/relocate` 响应（§九口径） */
export interface RelocateProjectResult {
  success: boolean;
  /** 目标与当前相同（幂等，未改任何东西） */
  noop: boolean;
  sandboxPath: string;
  /** 改之前的路径（界面可据此提示"从 A 换到 B"） */
  previousPath: string;
  /** 旧路径当前是否仍可用 ⇒ 界面文案区分「修复位置」/「更换位置」 */
  oldPathValid: boolean;
  sessionsUpdated: number;
  sessionsFailed: number;
  warnings: string[];
}

/**
 * `PATCH /v1/projects/:id` 共用发送体（后端字段白名单：name/description/status/tags/template）。
 * 失败抛可操作中文错误（供乐观更新回滚时记日志）。
 */
async function patchProject(
  projectId: string,
  fields: Record<string, unknown>,
  failMessage: string,
  expectedUpdatedAt?: string,
): Promise<string | undefined> {
  const res = await fetch(
    `${ENDPOINTS.project.base}/${encodeURIComponent(projectId)}`,
    {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(
        expectedUpdatedAt
          ? { ...fields, expectedUpdatedAt }
          : fields,
      ),
    },
  );
  if (!res.ok) {
    const data = (await res.json().catch(() => null)) as {
      error?: string;
    } | null;
    throw new Error(data?.error || `${failMessage}（HTTP ${res.status}）`);
  }
  const updated = (await res.json().catch(() => null)) as {
    updatedAt?: unknown;
  } | null;
  return typeof updated?.updatedAt === "string" ? updated.updatedAt : undefined;
}

/**
 * 持久化项目状态（完成 / 取消完成）。
 *
 * P2-5 前置：此前 `completeWorkspace` 只改前端 zustand，后端 ProjectStore
 * 永远不知道项目已完成。走既有 `PATCH /v1/projects/:id`（字段白名单含 status）。
 */
export async function updateProjectStatus(
  projectId: string,
  status: "active" | "completed" | "archived",
  expectedUpdatedAt?: string,
): Promise<string | undefined> {
  return patchProject(
    projectId,
    { status },
    "更新项目状态失败",
    expectedUpdatedAt,
  );
}

/**
 * 持久化项目重命名（2026-12-16 浏览器实测缺陷）：
 * 此前「重命名」只调 `updateWorkspace`（纯本地 zustand），后端 `project.name`
 * 永远不知道项目改了名 —— 与 P2-5 修复前的完成状态同型。
 * 走既有 `PATCH /v1/projects/:id`（字段白名单含 name）。
 */
export async function renameProject(
  projectId: string,
  name: string,
  expectedUpdatedAt?: string,
): Promise<string | undefined> {
  return patchProject(projectId, { name }, "重命名失败", expectedUpdatedAt);
}

/**
 * 持久化项目置顶状态（Phase 0.C）。
 * 旧实现只改本地 zustand，刷新即丢；现走后端 PATCH `pinned`。
 */
export async function updateProjectPin(
  projectId: string,
  pinned: boolean,
  expectedUpdatedAt?: string,
): Promise<string | undefined> {
  return patchProject(
    projectId,
    { pinned },
    "更新置顶状态失败",
    expectedUpdatedAt,
  );
}

/** Phase 4.1：持久化项目手动排序权重（sortOrder 越小越靠前） */
export async function updateProjectSortOrder(
  projectId: string,
  sortOrder: number,
  expectedUpdatedAt?: string,
): Promise<string | undefined> {
  return patchProject(
    projectId,
    { sortOrder },
    "更新排序失败",
    expectedUpdatedAt,
  );
}

/**
 * #2832：批量持久化项目手动排序（一次请求/一次后端广播）。
 * 返回更新后的 `{id, updatedAt}` 供乐观并发基线回写。
 */
export async function reorderProjects(
  items: Array<{
    id: string;
    sortOrder: number;
    expectedUpdatedAt?: string;
  }>,
): Promise<Array<{ id: string; updatedAt?: string }>> {
  const res = await fetch(`${ENDPOINTS.project.base}/reorder`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ items }),
  });
  const data = (await res.json().catch(() => null)) as {
    error?: string;
    projects?: Array<{ id?: unknown; updatedAt?: unknown }>;
  } | null;
  if (!res.ok) {
    throw new Error(data?.error || `批量更新排序失败（HTTP ${res.status}）`);
  }
  return (data?.projects ?? [])
    .filter(
      (p): p is { id: string; updatedAt?: string } =>
        typeof p.id === "string" && p.id.length > 0,
    )
    .map((p) => ({
      id: p.id,
      ...(typeof p.updatedAt === "string" ? { updatedAt: p.updatedAt } : {}),
    }));
}

/**
 * 项目「重新定位」：**只改指向，不复制/不移动文件**（§九）。
 *
 * 后端要求目标**已存在且是目录**；失败时 `error` 里给的是可操作中文原因。
 */
export async function relocateProject(
  projectId: string,
  sandboxPath: string,
): Promise<RelocateProjectResult> {
  const res = await fetch(
    `${ENDPOINTS.project.base}/${encodeURIComponent(projectId)}/relocate`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ sandboxPath }),
    },
  );
  const data = (await res.json().catch(() => null)) as
    (Partial<RelocateProjectResult> & { error?: string }) | null;
  if (!res.ok || !data?.success) {
    throw new Error(data?.error || `重新定位失败（HTTP ${res.status}）`);
  }
  return data as RelocateProjectResult;
}

/**
 * 按项目暂停/恢复**自主执行**（2026-11-03）。
 *
 * 后端持久化到配置 `autonomy.projects.<id>.enabled` 并即时生效（不用重启）：
 * 暂停 = 停掉该项目的 5 分钟 tick；恢复 = 重新开始（会话仍复用同一个）。
 * 缺省 = **关**（2026-11-05 起）：只有显式恢复过的项目才会自主运行。
 */
export async function setProjectAutonomy(
  projectId: string,
  enabled: boolean,
): Promise<void> {
  const res = await fetch(
    `${ENDPOINTS.project.base}/${encodeURIComponent(projectId)}/autonomy`,
    {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ enabled }),
    },
  );
  const data = (await res.json().catch(() => null)) as {
    success?: boolean;
    error?: string;
  } | null;
  if (!res.ok || !data?.success) {
    throw new Error(
      data?.error || `更新自主执行开关失败（HTTP ${res.status}）`,
    );
  }
}
