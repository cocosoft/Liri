/**
 * P0-5（2026-11-06）：任务**终态回执**文案。
 *
 * 背景：P0-4 把任务步骤消息默认从用户会话分离（`isTaskMessage`）⇒「完成/未达成/中止/等审批」
 * 也被一并隐藏，用户只看到任务悄无声息地结束。回执是**一条结论**（不带 `isTaskMessage`），
 * 保留在用户会话；本用例只锁文案与数字口径。
 */
import { describe, expect, it } from 'bun:test';

import { formatPdcaTerminalNotice } from '../../src/chat/launchers/PdcaLauncher';

describe('P0-5 任务终态回执', () => {
  it('完成 ⇒ ✅ + 进度', () => {
    const text = formatPdcaTerminalNotice({
      outcome: 'completed',
      completed: 5,
      total: 5,
    });
    expect(text).toContain('✅');
    expect(text).toContain('5/5 步完成');
    expect(text).toContain('编排面板');
  });

  it('传入完成情况 ⇒ 追加在结论之后（不再只有计数）', () => {
    const text = formatPdcaTerminalNotice({
      outcome: 'completed',
      completed: 2,
      total: 2,
      details: '完成情况：\n- ✅ 实现登录\n- ✅ 补充测试',
    });
    expect(text).toContain('2/2 步完成');
    expect(text).toContain('完成情况：');
    expect(text).toContain('✅ 实现登录');
    // 结论行仍在前，完成情况在后
    expect(text.indexOf('编排任务完成')).toBeLessThan(
      text.indexOf('完成情况：')
    );
  });

  it('未完全达成 ⇒ ⚠️ + 未达成数', () => {
    const text = formatPdcaTerminalNotice({
      outcome: 'partial',
      completed: 3,
      total: 5,
      failed: 2,
    });
    expect(text).toContain('⚠️');
    expect(text).toContain('3/5 步完成');
    expect(text).toContain('2 步未达成');
  });

  it('中止 ⇒ ⏹ + 可继续', () => {
    const text = formatPdcaTerminalNotice({
      outcome: 'aborted',
      completed: 1,
      total: 4,
    });
    expect(text).toContain('⏹');
    expect(text).toContain('1/4 步完成');
    expect(text).toContain('重新发送需求可继续');
  });

  it('预算耗尽 ⇒ ⚠️ + 预算说明', () => {
    const text = formatPdcaTerminalNotice({
      outcome: 'budget',
      completed: 2,
      total: 6,
    });
    expect(text).toContain('预算耗尽');
    expect(text).toContain('2/6 步完成');
  });

  it('失败 ⇒ ❌ + 原因（空原因也能出文案）', () => {
    const withError = formatPdcaTerminalNotice({
      outcome: 'failed',
      completed: 0,
      total: 0,
      error: 'provider timeout',
    });
    expect(withError).toContain('❌');
    expect(withError).toContain('provider timeout');
    expect(withError).toContain('重试');

    const noError = formatPdcaTerminalNotice({
      outcome: 'failed',
      completed: 0,
      total: 0,
    });
    expect(noError).toContain('❌');
    expect(noError).not.toContain('：');
  });

  it('等审批 ⇒ ⏸ + 阶段单位 + 依赖阻断补充', () => {
    const text = formatPdcaTerminalNotice({
      awaitingApproval: true,
      completed: 1,
      total: 4,
      unit: '阶段',
      blocked: 2,
    });
    expect(text).toContain('⏸');
    expect(text).toContain('1/4 阶段完成');
    expect(text).toContain('2 阶段因依赖阻断未执行');
    expect(text).toContain('编排面板确认');
    // 未传 taskId ⇒ 不凭空给出命令（不编造入口）
    expect(text).not.toContain('/goal approve stage');
  });

  it('等阶段审批 + taskId ⇒ 附带可执行的 /goal approve stage 入口', () => {
    const text = formatPdcaTerminalNotice({
      awaitingApproval: true,
      completed: 1,
      total: 3,
      unit: '阶段',
      taskId: 'pdca_demo123',
    });
    expect(text).toContain('编排面板确认');
    expect(text).toContain('/goal approve stage pdca_demo123');
  });

  it('等**工具**审批 ⇒ 指向审批卡片（不得让用户去编排面板找入口）', () => {
    const text = formatPdcaTerminalNotice({
      awaitingApproval: true,
      approvalSource: 'tool',
      completed: 1,
      total: 3,
    });
    expect(text).toContain('⏸');
    expect(text).toContain('工具审批');
    expect(text).toContain('审批卡片');
    expect(text).toContain('1/3 步完成');
    expect(text).not.toContain('编排面板确认');
  });

  /**
   * 2026-12-11：`step_unverified`（跑完但没写结论标记）必须显式标注。
   *
   * 它既不是"未达成"（明确失败），也不是"完成"（已证实）——旧回执只有这两档，
   * 于是与 PDL 汇总/进度播报（已改）自相矛盾。
   */
  it('未证实达成（unverified）⇒ 显式标注，且不冒充"未达成"', () => {
    const text = formatPdcaTerminalNotice({
      outcome: 'partial',
      completed: 2,
      total: 2,
      unverified: 2,
    });
    expect(text).toContain('⚠️');
    expect(text).toContain('2/2 步完成');
    expect(text).toContain('2 步未证实达成（未提供结论标记）');
    // 未证实 ≠ 明确失败：不得混入"未达成"计数
    expect(text).not.toContain('步未达成');
    expect(text).not.toContain('✅');
  });
});
