/**
 * 工作流步骤迭代记录校验投影（#1620）
 *
 * 单一解析点：持久化投影（workflowRunProjection）、事件派生消息（EventMessageDeriver）
 * 与运行历史 API（workflowRuns）共享同一形状校验，避免重载后丢失 iterations（CS01）。
 */
export type WorkflowLoopStopReasonProjection =
  | 'passed'
  | 'max_iterations'
  | 'budget_exhausted'
  | 'error'
  | 'cancelled';

const WORKFLOW_STOP_REASONS = new Set<string>([
  'passed',
  'max_iterations',
  'budget_exhausted',
  'error',
  'cancelled',
]);

export interface WorkflowStepIterationRecord {
  iteration: number;
  ok: boolean;
  attempts: number;
  durationMs: number;
  tokens?: number;
  error?: string;
  criteria?: string[];
  verdict?: string;
  decision?: 'approve' | 'reject' | 'escalate' | 'unknown';
  passed?: boolean;
  confidence?: number;
  checks?: Array<{ item: string; passed: boolean }>;
  feedback?: string;
  stopReason?: WorkflowLoopStopReasonProjection;
}

function parseChecks(
  value: unknown
): Array<{ item: string; passed: boolean }> | undefined {
  if (!Array.isArray(value)) return undefined;
  const checks: Array<{ item: string; passed: boolean }> = [];
  for (const entry of value) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
    const rec = entry as Record<string, unknown>;
    if (typeof rec.item !== 'string' || rec.item.trim() === '') continue;
    if (typeof rec.passed !== 'boolean') continue;
    checks.push({ item: rec.item, passed: rec.passed });
  }
  return checks.length > 0 ? checks : undefined;
}

export function parseWorkflowStepIterations(
  value: unknown
): WorkflowStepIterationRecord[] {
  if (!Array.isArray(value)) return [];
  return value
    .filter(
      (item): item is Record<string, unknown> =>
        !!item && typeof item === 'object' && !Array.isArray(item)
    )
    .map((item) => {
      const criteria = Array.isArray(item.criteria)
        ? item.criteria.filter(
            (c): c is string => typeof c === 'string' && c.trim().length > 0
          )
        : undefined;
      const checks = parseChecks(item.checks);
      const decision: WorkflowStepIterationRecord['decision'] =
        item.decision === 'approve' ||
        item.decision === 'reject' ||
        item.decision === 'escalate' ||
        item.decision === 'unknown'
          ? item.decision
          : undefined;
      const stopReason =
        typeof item.stopReason === 'string' &&
        WORKFLOW_STOP_REASONS.has(item.stopReason)
          ? (item.stopReason as WorkflowLoopStopReasonProjection)
          : undefined;
      return {
        iteration: typeof item.iteration === 'number' ? item.iteration : 0,
        ok: item.ok === true,
        attempts: typeof item.attempts === 'number' ? item.attempts : 1,
        durationMs: typeof item.durationMs === 'number' ? item.durationMs : 0,
        ...(typeof item.tokens === 'number' ? { tokens: item.tokens } : {}),
        ...(typeof item.error === 'string' && item.error
          ? { error: item.error }
          : {}),
        ...(criteria && criteria.length > 0 ? { criteria } : {}),
        ...(typeof item.verdict === 'string' && item.verdict
          ? { verdict: item.verdict }
          : {}),
        ...(decision ? { decision } : {}),
        ...(typeof item.passed === 'boolean' ? { passed: item.passed } : {}),
        ...(typeof item.confidence === 'number' &&
        Number.isFinite(item.confidence)
          ? { confidence: item.confidence }
          : {}),
        ...(checks ? { checks } : {}),
        ...(typeof item.feedback === 'string' && item.feedback
          ? { feedback: item.feedback }
          : {}),
        ...(stopReason ? { stopReason } : {}),
      };
    })
    .filter((item) => item.iteration >= 1);
}
