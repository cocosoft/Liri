/**
 * P2-3（批次8，2026-12-04）：子代理终止文案穷尽性回归。
 *
 * 修复前 `SubAgentLoop.finalize()` 的 switch 只覆盖 6 类原因，其余终态返回 `undefined`
 * ⇒ 父层只能看到"未完成"、拿不到归因。现由 `describeSubAgentTermination()` 统一产出，
 * 并以 `never` 在编译期防止新增枚举时漏项。
 */
import { describe, expect, test } from 'bun:test';
import { describeSubAgentTermination } from '@openliri/tool-agent/AgentTool/SubAgentEngine';
import type { TerminationReason } from '@modules/query';

/** 修复前会落到 `default: undefined` 的终态（回归重点） */
const PREVIOUSLY_UNDEFINED: TerminationReason[] = [
  'no_progress',
  'exploration_fatigue',
  'loop_detected',
  'timeout',
  'system_aborted',
  'output_budget_exhausted',
  'reasoning_error',
  'internal_error',
  'verifier_escalate',
  'diminishing_returns',
  'compaction_failed',
  'awaiting_approval',
  'no_tool_call',
  'io_loop',
  // 2026-12-11：收敛细分与 yield 让出（新增原因码）
  'read_reexplore',
  'yielded',
];

describe('P2-3 子代理终止文案穷尽', () => {
  test('completed 之外均有非空文案（不再 undefined）', () => {
    for (const reason of PREVIOUSLY_UNDEFINED) {
      const text = describeSubAgentTermination(reason, 10);
      expect(typeof text).toBe('string');
      expect((text ?? '').length).toBeGreaterThan(0);
    }
  });

  test('lastError 优先于兜底文案', () => {
    expect(describeSubAgentTermination('no_progress', 10, 'stuck')).toBe(
      'stuck'
    );
    expect(describeSubAgentTermination('circuit_breaker', 10, 'boom')).toBe(
      'boom'
    );
  });

  test('completed 无错误文案；max_turns 携带实际上限', () => {
    expect(describeSubAgentTermination('completed', 10)).toBeUndefined();
    expect(describeSubAgentTermination('max_turns', 10)).toContain('10');
  });

  test('2026-12-11：三个收敛码有专门文案，不再透出下划线原始码', () => {
    for (const reason of [
      'exploration_fatigue',
      'explore_budget_exhausted',
      'read_reexplore',
    ] as const) {
      const text = describeSubAgentTermination(reason, 10) ?? '';
      expect(text.startsWith('Converged:')).toBe(true);
      // 兜底路径是 `reason.replace(/_/g,' ')`：既不说明"收敛"，也不给中文/可读语义
      expect(text).not.toBe(reason.replace(/_/g, ' '));
      expect(text).not.toContain('_');
    }
  });
});
