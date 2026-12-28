/**
 * 工作流步骤迭代记录校验投影（#1620）
 *
 * 单一解析点：持久化投影（workflowRunProjection）、事件派生消息（EventMessageDeriver）
 * 与运行历史 API（workflowRuns）共享同一形状校验，避免重载后丢失 iterations（CS01）。
 */
export interface WorkflowStepIterationRecord {
  iteration: number;
  ok: boolean;
  attempts: number;
  durationMs: number;
  tokens?: number;
  error?: string;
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
    .map((item) => ({
      iteration: typeof item.iteration === 'number' ? item.iteration : 0,
      ok: item.ok === true,
      attempts: typeof item.attempts === 'number' ? item.attempts : 1,
      durationMs: typeof item.durationMs === 'number' ? item.durationMs : 0,
      ...(typeof item.tokens === 'number' ? { tokens: item.tokens } : {}),
      ...(typeof item.error === 'string' && item.error
        ? { error: item.error }
        : {}),
    }))
    .filter((item) => item.iteration >= 1);
}
