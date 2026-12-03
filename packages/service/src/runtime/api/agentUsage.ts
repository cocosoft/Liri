/**
 * Agent 使用率聚合（纯函数，2026-12-03 Agent 治理 P3-1）
 *
 * 放在 service 层：`infrastructure/http/handlers` 可直接依赖，避免
 * `infrastructure -> app` 倒挂（module-registry/no-direct-module-import）。
 */

/** 台账条目（只读取聚合需要的字段） */
export interface AgentRunLike {
  agentType: string;
  status: string;
  startedAt?: unknown;
}

export interface AgentUsageStat {
  runs: number;
  lastStartedAt: number | null;
  lastStatus: string | null;
}

/** 按 `agentType` 聚合；`startedAt` 非数字时不参与「最近一次」比较 */
export function aggregateAgentUsage(
  runs: readonly AgentRunLike[]
): Map<string, AgentUsageStat> {
  const stats = new Map<string, AgentUsageStat>();

  for (const run of runs) {
    const current = stats.get(run.agentType) ?? {
      runs: 0,
      lastStartedAt: null,
      lastStatus: null,
    };
    current.runs += 1;

    const startedAt = typeof run.startedAt === 'number' ? run.startedAt : null;
    if (
      startedAt !== null &&
      (current.lastStartedAt === null || startedAt > current.lastStartedAt)
    ) {
      current.lastStartedAt = startedAt;
      current.lastStatus = run.status;
    }

    stats.set(run.agentType, current);
  }

  return stats;
}
