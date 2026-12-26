/**
 * 工作流运行历史派生（Phase 1 Task 1-4，纯函数）
 *
 * 数据源唯一：会话事件日志中的 `assistant/workflow_run_start` / `_run_end`；
 * 缺 `run_start` 的结束事件不建摘要（CS06：不编造）。
 */

export type WorkflowRunStatusSummary =
  | "completed"
  | "cancelled"
  | "error"
  | "running";

export interface WorkflowRunSummary {
  runId: string;
  sessionId: string;
  workflow: string;
  providerId: string;
  startedAt: number;
  durationMs?: number;
  stopReason: WorkflowRunStatusSummary;
  completedSteps: number;
  failedStep?: string;
  error?: string;
}

/** 事件形状（只按形状读取；不依赖具体事件类型定义） */
export interface WorkflowRunEventLike {
  type?: string;
  data?: unknown;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null
    ? (value as Record<string, unknown>)
    : undefined;
}

function asString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

/** 从一组会话事件派生 run 摘要（仅消费 run_start / run_end） */
export function deriveWorkflowRuns(
  sessionId: string,
  events: readonly WorkflowRunEventLike[],
): WorkflowRunSummary[] {
  const runs = new Map<string, WorkflowRunSummary>();
  for (const event of events) {
    const data = asRecord(event.data);
    if (!data) continue;
    const runId = asString(data.runId);
    if (!runId) continue;
    if (event.type === "assistant/workflow_run_start") {
      const workflow = asString(data.workflow);
      if (!workflow) continue;
      const startedAt =
        typeof data.startedAt === "number" ? data.startedAt : undefined;
      if (startedAt === undefined) continue;
      runs.set(runId, {
        runId,
        sessionId,
        workflow,
        providerId: asString(data.providerId) ?? "",
        startedAt,
        stopReason: "running",
        completedSteps: 0,
      });
    } else if (event.type === "assistant/workflow_run_end") {
      const prev = runs.get(runId);
      if (!prev) continue;
      const stopReason =
        data.stopReason === "completed" ||
        data.stopReason === "cancelled" ||
        data.stopReason === "error"
          ? data.stopReason
          : undefined;
      if (!stopReason) continue;
      prev.stopReason = stopReason;
      if (typeof data.durationMs === "number") {
        prev.durationMs = data.durationMs;
      }
      prev.completedSteps = Array.isArray(data.completedSteps)
        ? data.completedSteps.filter((s) => typeof s === "string").length
        : 0;
      const failedStep = asString(data.failedStep);
      if (failedStep) prev.failedStep = failedStep;
      const err = asString(data.error);
      if (err) prev.error = err;
    }
  }
  return [...runs.values()];
}
