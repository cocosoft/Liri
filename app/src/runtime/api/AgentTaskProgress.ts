/**
 * Agent 任务状态 → 进度百分比（列表映射与进度接口唯一事实源，issue #2521）。
 */
import { TaskStatus } from '@openliri/kernel/taskStatus';

/** 额外 Agent 终态（非 TaskStatus 枚举成员） */
const EXTRA_TERMINAL_STATUSES = new Set(['stopped', 'timed_out']);

export function agentTaskProgressPercent(status: string): number {
  if (
    status === TaskStatus.COMPLETED ||
    status === TaskStatus.FAILED ||
    status === TaskStatus.KILLED ||
    status === TaskStatus.LOST ||
    EXTRA_TERMINAL_STATUSES.has(status)
  ) {
    return 100;
  }
  if (status === TaskStatus.RUNNING || status === TaskStatus.BLOCKED) {
    return 50;
  }
  return 0;
}
