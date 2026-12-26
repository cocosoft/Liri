/**
 * Phase 4.2：归档前活跃工作检测扩展（job / subagent / schedule）。
 *
 * 口径：
 * - AgentTask：状态 pending/running/blocked 视为活跃；按 metadata.projectId/workspaceId
 *   或顶层 projectId/workspaceId 归属项目（含子任务递归）；
 * - 定时任务：status === running 且带 projectId/workspaceId 归属项目时计入
 *   （旧任务无项目归属字段时不计入，避免阻断无关项目）。
 */
export interface ActiveProjectWorkCounts {
  agentTasks: number;
  schedules: number;
}

const ACTIVE_AGENT_STATUSES = new Set(["pending", "running", "blocked"]);

type ProjectScoped = {
  metadata?: Record<string, unknown> | null;
  projectId?: unknown;
  workspaceId?: unknown;
  subTasks?: unknown;
};

function belongsToProject(item: ProjectScoped, projectId: string): boolean {
  const direct = item.projectId ?? item.workspaceId;
  if (typeof direct === "string") return direct === projectId;
  const meta = item.metadata;
  if (!meta || typeof meta !== "object") return false;
  const metaProject = meta.projectId ?? meta.workspaceId;
  return typeof metaProject === "string" && metaProject === projectId;
}

export function countActiveProjectAgentTasks(
  projectId: string,
  tasks: unknown[],
): number {
  let count = 0;
  const visit = (items: unknown[]) => {
    for (const raw of items) {
      if (!raw || typeof raw !== "object") continue;
      const task = raw as ProjectScoped & {
        status?: unknown;
        subTasks?: unknown[];
      };
      if (typeof task.status === "string" && ACTIVE_AGENT_STATUSES.has(task.status)) {
        if (belongsToProject(task, projectId)) count++;
      }
      if (Array.isArray(task.subTasks)) visit(task.subTasks);
    }
  };
  visit(tasks);
  return count;
}

export function countActiveProjectSchedules(
  projectId: string,
  tasks: unknown[],
): number {
  let count = 0;
  for (const raw of tasks) {
    if (!raw || typeof raw !== "object") continue;
    const task = raw as ProjectScoped & { status?: unknown };
    if (task.status !== "running") continue;
    if (belongsToProject(task, projectId)) count++;
  }
  return count;
}
