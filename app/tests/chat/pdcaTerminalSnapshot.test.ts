// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * S3（2026-12-11，`.trae/specs/pdca-orchestration-contract-convergence.md` §S3）：
 * 终态回执携带**结构化终态**，让前端能凭已落盘证据重建"本轮已结束"。
 *
 * 现场（`session_mxhtsz9ea02caf5fca`）：消息流已有「✅ 编排完成 5/5」，浮动栏却停在
 * 「PDCA 编排进行中 · 进度 1/5」——`pdca:*` 实时事件不落盘，内存事件流一丢就无从判定终态。
 */
import { describe, expect, it } from 'bun:test';
import { buildPdcaTerminalSnapshot } from '../../src/chat/launchers/PdcaLauncher';

describe('buildPdcaTerminalSnapshot：终态口径与检查点一致', () => {
  it('等审批 ⇒ paused（不是终态，审批后续跑同一 callSeq）', () => {
    expect(
      buildPdcaTerminalSnapshot({ paused: true, stepCount: 5 }).status
    ).toBe('paused');
  });

  it('用户中止 ⇒ cancelled（压过预算/未达成）', () => {
    expect(
      buildPdcaTerminalSnapshot({
        aborted: true,
        budgetExhausted: true,
        incomplete: true,
      }).status
    ).toBe('cancelled');
  });

  it('预算耗尽或有未达成/阻断步骤 ⇒ failed（禁止无条件标 completed）', () => {
    expect(buildPdcaTerminalSnapshot({ budgetExhausted: true }).status).toBe(
      'failed'
    );
    expect(buildPdcaTerminalSnapshot({ incomplete: true }).status).toBe(
      'failed'
    );
  });

  it('其余 ⇒ completed，并原样带上计数（未提供则不写字段）', () => {
    expect(
      buildPdcaTerminalSnapshot({
        stepCount: 5,
        completedSteps: 5,
        failedSteps: 0,
      })
    ).toEqual({
      status: 'completed',
      stepCount: 5,
      completedSteps: 5,
      failedSteps: 0,
    });

    expect(buildPdcaTerminalSnapshot({})).toEqual({ status: 'completed' });
  });
});
