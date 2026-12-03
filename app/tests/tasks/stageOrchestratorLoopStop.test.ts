/**
 * 阶段链循环台账映射（P1-1，2026-12-03）
 *
 * `StageOrchestrator.run()` 收尾写 `loop_runs`，相位 → 停止原因只有这一处派生。
 */
import { describe, expect, it } from 'bun:test';

import { stopReasonForStagePhase } from '@modules/tasks/StageOrchestrator';

describe('stopReasonForStagePhase', () => {
  it('completed / await approval / failed / abort 各归其因', () => {
    expect(stopReasonForStagePhase('completed')).toBe('loop_completed');
    expect(stopReasonForStagePhase('stage_awaiting_approval')).toBe(
      'loop_blocked'
    );
    expect(stopReasonForStagePhase('failed')).toBe('loop_error');
    expect(stopReasonForStagePhase('abort')).toBe('loop_aborted');
  });

  it('running 不应作为收尾相位：如实按未完成处理', () => {
    expect(stopReasonForStagePhase('running')).toBe('loop_error');
  });
});
