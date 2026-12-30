/**
 * 工作流运行历史派生（Phase 1 Task 1-4，纯函数）
 *
 * 数据源唯一：会话事件日志中的 `assistant/workflow_run_start` / `_run_end` /
 * `_step_start` / `_step_end`；缺 `run_start` 的结束事件不建摘要，缺 `step_start`
 * 的步骤结束不建步骤摘要（CS06：不编造）。
 */

import { parseWorkflowStepIterations } from '../../session/storage/workflowIterations';

export type WorkflowRunStatusSummary =
  | 'completed'
  | 'cancelled'
  | 'error'
  | 'running';

export type WorkflowRunStepOutcomeSummary =
  | 'completed'
  | 'failed'
  | 'cancelled'
  | 'skipped';

export interface WorkflowRunStepSummary {
  stepId: string;
  tool: string;
  description?: string;
  outcome: WorkflowRunStepOutcomeSummary;
  durationMs?: number;
  attempts?: number;
  synthesized?: boolean;
  error?: string;
  iterations?: import('../../session/storage/workflowIterations').WorkflowStepIterationRecord[];
}

export interface WorkflowRunRootCauseCandidate {
  nodeId: string;
  score: number;
  distance: number;
  pathEvidenceRefs: string[];
}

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
  steps: WorkflowRunStepSummary[];
  rootCauseCandidates?: WorkflowRunRootCauseCandidate[];
}

/** 事件形状（只按形状读取；不依赖具体事件类型定义） */
export interface WorkflowRunEventLike {
  type?: string;
  data?: unknown;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null
    ? (value as Record<string, unknown>)
    : undefined;
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function asStepOutcome(
  value: unknown
): WorkflowRunStepOutcomeSummary | undefined {
  return value === 'completed' ||
    value === 'failed' ||
    value === 'cancelled' ||
    value === 'skipped'
    ? value
    : undefined;
}

function parseRootCauseCandidates(
  value: unknown
): WorkflowRunRootCauseCandidate[] {
  if (!Array.isArray(value)) return [];
  const candidates: WorkflowRunRootCauseCandidate[] = [];
  for (const item of value) {
    const record = asRecord(item);
    if (!record) continue;
    const nodeId = asString(record.nodeId);
    const refs = Array.isArray(record.pathEvidenceRefs)
      ? record.pathEvidenceRefs.filter(
          (ref): ref is string => typeof ref === 'string'
        )
      : [];
    if (
      !nodeId ||
      typeof record.score !== 'number' ||
      !Number.isFinite(record.score) ||
      record.score < 0 ||
      typeof record.distance !== 'number' ||
      !Number.isFinite(record.distance) ||
      record.distance < 0 ||
      refs.length === 0
    ) {
      continue;
    }
    candidates.push({
      nodeId,
      score: record.score,
      distance: record.distance,
      pathEvidenceRefs: refs,
    });
  }
  return candidates;
}

interface PendingStep {
  tool: string;
  description?: string;
}

/** 从一组会话事件派生 run 摘要（消费 run/step 四类事件） */
export function deriveWorkflowRuns(
  sessionId: string,
  events: readonly WorkflowRunEventLike[]
): WorkflowRunSummary[] {
  const runs = new Map<string, WorkflowRunSummary>();
  const pendingSteps = new Map<string, Map<string, PendingStep>>();
  for (const event of events) {
    const data = asRecord(event.data);
    if (!data) continue;
    const runId = asString(data.runId);
    if (!runId) continue;
    if (event.type === 'assistant/workflow_run_start') {
      const workflow = asString(data.workflow);
      if (!workflow) continue;
      const startedAt =
        typeof data.startedAt === 'number' &&
        Number.isFinite(data.startedAt) &&
        data.startedAt >= 0
          ? data.startedAt
          : undefined;
      if (startedAt === undefined) continue;
      runs.set(runId, {
        runId,
        sessionId,
        workflow,
        providerId: asString(data.providerId) ?? '',
        startedAt,
        stopReason: 'running',
        completedSteps: 0,
        steps: [],
      });
      pendingSteps.set(runId, new Map());
    } else if (event.type === 'assistant/workflow_step_start') {
      const run = runs.get(runId);
      if (!run) continue;
      const stepId = asString(data.stepId);
      const tool = asString(data.tool);
      if (!stepId || !tool) continue;
      pendingSteps.get(runId)?.set(stepId, {
        tool,
        description: asString(data.description),
      });
    } else if (event.type === 'assistant/workflow_step_end') {
      const run = runs.get(runId);
      if (!run) continue;
      const stepId = asString(data.stepId);
      const outcome = asStepOutcome(data.outcome);
      if (!stepId || !outcome) continue;
      const pending = pendingSteps.get(runId)?.get(stepId);
      if (!pending) continue;
      pendingSteps.get(runId)?.delete(stepId);
      const error = asString(data.error);
      const description = asString(data.description) ?? pending.description;
      run.steps.push({
        stepId,
        tool: asString(data.tool) ?? pending.tool,
        ...(description ? { description } : {}),
        outcome,
        ...(typeof data.durationMs === 'number' &&
        Number.isFinite(data.durationMs) &&
        data.durationMs >= 0
          ? { durationMs: data.durationMs }
          : {}),
        ...(typeof data.attempts === 'number' &&
        Number.isInteger(data.attempts) &&
        data.attempts > 0
          ? { attempts: data.attempts }
          : {}),
        ...(data.synthesized === true ? { synthesized: true } : {}),
        ...(error ? { error } : {}),
        ...(parseWorkflowStepIterations(data.iterations).length > 0
          ? { iterations: parseWorkflowStepIterations(data.iterations) }
          : {}),
      });
    } else if (event.type === 'assistant/workflow_run_end') {
      const prev = runs.get(runId);
      if (!prev) continue;
      const stopReason =
        data.stopReason === 'completed' ||
        data.stopReason === 'cancelled' ||
        data.stopReason === 'error'
          ? data.stopReason
          : undefined;
      if (!stopReason) continue;
      prev.stopReason = stopReason;
      if (
        typeof data.durationMs === 'number' &&
        Number.isFinite(data.durationMs) &&
        data.durationMs >= 0
      ) {
        prev.durationMs = data.durationMs;
      }
      prev.completedSteps = Array.isArray(data.completedSteps)
        ? data.completedSteps.filter((s) => typeof s === 'string').length
        : 0;
      const failedStep = asString(data.failedStep);
      if (failedStep) prev.failedStep = failedStep;
      const err = asString(data.error);
      if (err) prev.error = err;
      const candidates = parseRootCauseCandidates(data.rootCauseCandidates);
      if (candidates.length > 0) prev.rootCauseCandidates = candidates;
      pendingSteps.delete(runId);
    }
  }
  return [...runs.values()];
}
