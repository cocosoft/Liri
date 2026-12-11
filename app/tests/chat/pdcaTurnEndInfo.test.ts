// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * S2（2026-12-11，`.trae/specs/pdca-orchestration-contract-convergence.md` §S2）：
 * 接管轮的 `turn/end` 收尾口径。
 *
 * 现场（`session_mxhtsz9ea02caf5fca`）：接管的用户可见输出写在注册回合 `turn/end` 之后，
 * 事件流里没有任何 `turn/start` 承接 ⇒ 前端表现为"同一提问多出一条 AI 回复"。
 */
import { describe, expect, it } from 'bun:test';
import { buildPdcaTurnEndInfo } from '../../src/chat/launchers/PdcaLauncher';
import { TURN_FINISH_REASONS } from '../../src/chat/services/turnRuntime';
import { TRANSIENT_AWAITING_APPROVAL } from '../../src/chat/services/ToolExecutionService';

describe('buildPdcaTurnEndInfo：接管轮收尾语义', () => {
  it('等审批 ⇒ tool_use + awaiting_approval（审批是调用级挂起，不是回合失败）', () => {
    expect(buildPdcaTurnEndInfo({ paused: true })).toEqual({
      finishReason: TURN_FINISH_REASONS.toolUse,
      terminationReason: TRANSIENT_AWAITING_APPROVAL,
    });
  });

  it('失败优先于暂停/中止 ⇒ error，并带错误信息', () => {
    expect(
      buildPdcaTurnEndInfo({ failed: true, paused: true, error: 'boom' })
    ).toEqual({
      finishReason: TURN_FINISH_REASONS.error,
      error: 'boom',
    });
  });

  it('用户中止 ⇒ canceled', () => {
    expect(buildPdcaTurnEndInfo({ aborted: true })).toEqual({
      finishReason: TURN_FINISH_REASONS.canceled,
    });
  });

  it('正常完成 ⇒ stop（不带 terminationReason）', () => {
    expect(buildPdcaTurnEndInfo({})).toEqual({
      finishReason: TURN_FINISH_REASONS.stop,
    });
  });

  // P1-C1（2026-12-11）：判定已交给 `decideTurnEnd`，此处锁定「布尔组合 → 收尾词」的
  // 优先级矩阵，保证这次纯重构与改动前逐组等价（失败 > 等审批 > 中止 > 正常）。
  it('布尔组合的优先级与改动前一致', () => {
    const cases: Array<{
      input: Parameters<typeof buildPdcaTurnEndInfo>[0];
      expected: string;
    }> = [
      { input: {}, expected: TURN_FINISH_REASONS.stop },
      { input: { aborted: true }, expected: TURN_FINISH_REASONS.canceled },
      { input: { paused: true }, expected: TURN_FINISH_REASONS.toolUse },
      {
        input: { paused: true, aborted: true },
        expected: TURN_FINISH_REASONS.toolUse,
      },
      { input: { failed: true }, expected: TURN_FINISH_REASONS.error },
      {
        input: { failed: true, aborted: true },
        expected: TURN_FINISH_REASONS.error,
      },
      {
        input: { failed: true, paused: true },
        expected: TURN_FINISH_REASONS.error,
      },
      {
        input: { failed: true, paused: true, aborted: true },
        expected: TURN_FINISH_REASONS.error,
      },
    ];
    for (const { input, expected } of cases) {
      expect(buildPdcaTurnEndInfo(input).finishReason).toBe(expected);
    }
  });
});
