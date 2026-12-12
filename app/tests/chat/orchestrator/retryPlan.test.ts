/**
 * S4 片 B —— 尝试循环「截断 / 降级 / 收口」**判据 → 计划**契约测试（2026-12-12）。
 *
 * 实现见 `src/chat/orchestrator/streamMessageRetryDecision.ts`。
 *
 * 锁定四态（stop / degrade / give-up / grow）的**状态推进 + 消息改写 + 提示载荷**；
 * 动作（`emitEvent` / `yield` / `continue` / `break`）不在本层 ⇒ 不断言控制流。
 * 同时锁定"已耗尽 ⇒ 不提示"与"纯函数不改入参"两条易回归口径。
 */
import { describe, expect, it } from 'bun:test';

import {
  planRetryStep,
  type RetryPlan,
} from '../../../src/chat/orchestrator/streamMessageRetryDecision.js';
import {
  _DEGRADE_CONVERGE_HINT,
  TRUNCATION_DEGRADE_RETRY_NOTICE,
  TRUNCATION_NO_CONTENT_FINAL_NOTICE,
} from '../../../src/chat/orchestrator/streamMessageHelpers.js';

const CFG = { maxRetries: 3, maxOutputLimit: 64000 };

const baseRetryState = {
  currentMaxTokens: 4096,
  retryCount: 0,
  shouldRetry: false,
  nextMaxTokens: 4096,
};

function plan(
  overrides: Partial<Parameters<typeof planRetryStep>[0]> = {}
): RetryPlan {
  return planRetryStep({
    stopReason: 'max_tokens',
    accumulatedContent: '',
    retryState: baseRetryState,
    degradeRetryDone: false,
    apiMessages: [{ role: 'user', content: '问题' }],
    cfg: CFG,
    sessionId: 's1',
    ...overrides,
  });
}

describe('S4 片 B · 截断/降级/收口计划', () => {
  it('非截断结束 ⇒ `stop`（不重试、不提示）', () => {
    const p = plan({ stopReason: 'stop' });
    expect(p.kind).toBe('stop');
    expect(p.retryState.shouldRetry).toBe(false);
    expect('notice' in p).toBe(false);
  });

  it('无正文且**未**降级 ⇒ `degrade`：预算减半 + 注入收敛指令 + 提示落盘/外发', () => {
    const p = plan();
    expect(p.kind).toBe('degrade');
    if (p.kind !== 'degrade') return;
    expect(p.retryState).toEqual({
      currentMaxTokens: 2048,
      nextMaxTokens: 2048,
      retryCount: 0,
      shouldRetry: true,
    });
    expect(p.degradeRetryDone).toBe(true);
    expect(p.truncatedMaxTokens).toBe(4096);
    expect(p.degradeMaxTokens).toBe(2048);
    expect(p.apiMessages).toEqual([
      { role: 'user', content: '问题' },
      { role: 'user', content: _DEGRADE_CONVERGE_HINT },
    ]);
    expect(p.notice.eventData).toEqual({
      statusType: 'retry',
      content: TRUNCATION_DEGRADE_RETRY_NOTICE,
    });
    expect(p.notice.chunk).toEqual({
      type: 'status',
      statusType: 'retry',
      content: TRUNCATION_DEGRADE_RETRY_NOTICE,
      sessionId: 's1',
    });
  });

  it('无正文且**已**降级 ⇒ `give-up`：不连环重试，终态提示**不带** `statusType`', () => {
    const p = plan({ degradeRetryDone: true });
    expect(p.kind).toBe('give-up');
    if (p.kind !== 'give-up') return;
    expect(p.retryState.shouldRetry).toBe(false);
    // 遗留口径：终态提示不是"重试类"提示 ⇒ 事件与 chunk 均不写 statusType
    expect('statusType' in p.notice.eventData).toBe(false);
    expect(p.notice.eventData).toEqual({
      content: TRUNCATION_NO_CONTENT_FINAL_NOTICE,
    });
    expect(p.notice.chunk).toEqual({
      type: 'status',
      content: TRUNCATION_NO_CONTENT_FINAL_NOTICE,
      sessionId: 's1',
    });
  });

  it('有正文 ⇒ `grow`：预算加倍 + 续写消息对 + 重试提示（不改入参数组）', () => {
    const apiMessages = [{ role: 'user', content: '问题' }];
    const p = plan({ accumulatedContent: '已生成正文', apiMessages });
    expect(p.kind).toBe('grow');
    if (p.kind !== 'grow') return;
    expect(p.retryState.retryCount).toBe(1);
    expect(p.retryState.currentMaxTokens).toBe(8192);
    expect(p.retryState.shouldRetry).toBe(true);
    expect(p.apiMessages).toHaveLength(3);
    expect(p.apiMessages[1]).toEqual({
      role: 'assistant',
      content: '已生成正文',
    });
    expect(p.notice.eventData.statusType).toBe('retry');
    expect(String(p.notice.eventData.content)).toContain('maxTokens=8192');
    // 纯函数：入参数组未被改写
    expect(apiMessages).toHaveLength(1);
  });

  it('有正文但重试已耗尽 ⇒ `stop`（不提示，状态仍如实推进）', () => {
    const p = plan({
      accumulatedContent: '已生成正文',
      retryState: { ...baseRetryState, retryCount: 3 },
    });
    expect(p.kind).toBe('stop');
    expect('notice' in p).toBe(false);
    expect(p.retryState.shouldRetry).toBe(false);
    expect(p.retryState.nextMaxTokens).toBe(4096);
  });
});
