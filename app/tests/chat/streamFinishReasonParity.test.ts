// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * 2026-12-11（真机 `session_mxiptvvjad3b3d37a3`：`turn/end{finishReason=tool_use,
 * terminationReason=exploration_fatigue}`）：
 * `turn/end.finishReason` 的**两条写入路径必须同口径**。
 *
 * - 流式：`streamFinalize.resolveStreamTurnFinishReason`
 * - 非流式：`turnRuntime.resolveTurnFinishReason`
 *
 * 同一件事（强制收敛 / 等审批 / 中止）在两处得出不同 conclusion，
 * 客户端就会同时看到「仍在用工具」和「已收敛收尾」两种互斥状态。
 */
import { describe, expect, it } from 'bun:test';
import { resolveStreamTurnFinishReason } from '../../src/chat/manager/streamFinalize';
import { resolveTurnFinishReason } from '../../src/chat/services/turnRuntime';
import { facetForTerminationReason } from '@openliri/infra/system/loopFacets';

/** 流式路径：以「最终响应仍带工具调用」为最不利输入（真机就是这样落成 tool_use 的） */
function streamOf(
  terminationReason: string | undefined,
  hasFinalToolCalls = true
) {
  return resolveStreamTurnFinishReason({
    yieldPending: false,
    terminationReason,
    hasFinalToolCalls,
  });
}

describe('finishReason 双路径同口径', () => {
  it('强制收敛（疲劳）⇒ 两条路径都是 stop，不再落 tool_use', () => {
    expect(streamOf('exploration_fatigue')).toBe('stop');
    expect(resolveTurnFinishReason(undefined, 'exploration_fatigue')).toBe(
      'stop'
    );
  });

  it('强制收敛（预算 / 重读守卫）⇒ stop', () => {
    for (const reason of ['explore_budget_exhausted', 'read_reexplore']) {
      expect(streamOf(reason)).toBe('stop');
      expect(resolveTurnFinishReason(undefined, reason)).toBe('stop');
    }
  });

  it('等审批 ⇒ tool_use（即使最终响应没有 tool_calls）', () => {
    expect(streamOf('awaiting_approval', false)).toBe('tool_use');
    expect(resolveTurnFinishReason(undefined, 'awaiting_approval')).toBe(
      'tool_use'
    );
  });

  it('中止（含系统中止）⇒ canceled', () => {
    for (const reason of ['aborted', 'system_aborted']) {
      expect(streamOf(reason)).toBe('canceled');
      expect(resolveTurnFinishReason(undefined, reason)).toBe('canceled');
    }
  });

  it('无终止原因 ⇒ 有工具调用为 tool_use、无工具调用为 stop', () => {
    expect(streamOf(undefined, true)).toBe('tool_use');
    expect(streamOf(undefined, false)).toBe('stop');
    expect(resolveTurnFinishReason(undefined, undefined)).toBe('stop');
  });

  // 2026-12-11 方案 A（用户裁定）：失败族 ⇒ error；未完成可续 ⇒ stop
  it('失败族（reasoning_error / circuit_breaker）⇒ error', () => {
    for (const reason of ['reasoning_error', 'circuit_breaker']) {
      expect(streamOf(reason)).toBe('error');
      expect(resolveTurnFinishReason(undefined, reason)).toBe('error');
    }
  });

  // C3（2026-12-11 口径统一）：`no_progress` 是"主动熔断、未完成可续"，
  // 与 `exploration_fatigue` 同族（产出点不 yield error 事件、文案给出路、会话状态 paused）。
  // 本用例钉住两个面同时不再把它当失败：facet 与 turn/end。
  it('无进展熔断（no_progress）⇒ facet incomplete / turn 结束为 stop', () => {
    for (const reason of ['no_progress']) {
      expect(streamOf(reason)).toBe('stop');
      expect(resolveTurnFinishReason(undefined, reason)).toBe('stop');
    }
    expect(facetForTerminationReason('no_progress')).toMatchObject({
      outcome: 'incomplete',
      resumable: true,
      bucket: 'loop_converged',
    });
  });

  it('未完成可续（max_turns / environment_blocked）⇒ stop', () => {
    for (const reason of ['max_turns', 'environment_blocked']) {
      expect(streamOf(reason)).toBe('stop');
      expect(resolveTurnFinishReason(undefined, reason)).toBe('stop');
    }
  });
});
