/**
 * L3「尝试收口契约」测试（2026-12-12）—— `INV-EC-O6`
 *
 * 契约：**每条 `request/start` 必配一条 `request/end`，且 `outcome` 是结构化的结局归因**；
 * 禁止「两次 start 之间无任何归因」的静默重试（修复前上下文降级重试只有 logger + 前端 chunk）。
 *
 * 本文件锁定两件事：
 * 1. **归因与判据同源**：`planRetryStep` 的每个 `kind` 都自带 `outcome`（调用方不写映射表）；
 *    `stop` 必须能区分「正常结束」与「截断但重试预算耗尽」。
 * 2. **出口覆盖棘轮**：尝试循环的每个 `continue` / `break` 出口都有 `settleAttempt(`；
 *    且 `request/end` 只经 `endRequest(` 落盘（禁止各处裸写事件）。
 *
 * L3 P4（2026-12-12）补第 3 件：**中止不记成失败**（`INV-EC-O2`）—— 首块前中止的异常从
 * TTFB 等待块（chunk 泵 `try` 之外）穿透，`runStreamAttemptsTracked` 必须按 `isAbortReason`
 * 区分：中止 ⇒ 不置 `threw`（收尾补写 `aborted`），其余异常 ⇒ 置 `threw`（补写 `error`）。
 */
import { describe, expect, it } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { planRetryStep } from '../../src/chat/orchestrator/streamMessageRetryDecision.js';
import {
  createStreamOwnership,
  runStreamAttemptsTracked,
  type StreamAttemptOwnership,
} from '../../src/chat/orchestrator/streamMessageAttempts.js';
import { REQUEST_END_OUTCOMES } from '@modules/session/types/eventPayloads';

const CFG = { maxRetries: 3, maxOutputLimit: 64000 };

const baseRetryState = {
  currentMaxTokens: 4096,
  retryCount: 0,
  shouldRetry: false,
  nextMaxTokens: 4096,
};

function plan(
  overrides: Partial<Parameters<typeof planRetryStep>[0]> = {}
): ReturnType<typeof planRetryStep> {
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

function readSrc(rel: string): string {
  return readFileSync(join(import.meta.dir, '../..', rel), 'utf8');
}

function count(haystack: string, needle: string): number {
  return haystack.split(needle).length - 1;
}

describe('L3 · 计划的结局归因与判据同源', () => {
  it('degrade ⇒ budget_degraded_retry', () => {
    const p = plan();
    expect(p.kind).toBe('degrade');
    expect(p.outcome).toBe('budget_degraded_retry');
  });

  it('give-up ⇒ give_up', () => {
    const p = plan({ degradeRetryDone: true });
    expect(p.kind).toBe('give-up');
    expect(p.outcome).toBe('give_up');
  });

  it('grow ⇒ truncated_retry', () => {
    const p = plan({ accumulatedContent: '已有正文' });
    expect(p.kind).toBe('grow');
    expect(p.outcome).toBe('truncated_retry');
  });

  it('stop（非截断）⇒ success', () => {
    const p = plan({ stopReason: 'stop' });
    expect(p.kind).toBe('stop');
    expect(p.outcome).toBe('success');
  });

  it('stop（截断但重试预算耗尽）⇒ truncated_exhausted（不冒充 success）', () => {
    const p = plan({
      accumulatedContent: '已有正文',
      retryState: {
        currentMaxTokens: 64000,
        retryCount: 3,
        shouldRetry: false,
        nextMaxTokens: 64000,
      },
    });
    expect(p.kind).toBe('stop');
    expect(p.outcome).toBe('truncated_exhausted');
  });

  it('计划给出的 outcome 全部在 `REQUEST_END_OUTCOMES` 取值域内', () => {
    const used = [
      plan().outcome,
      plan({ degradeRetryDone: true }).outcome,
      plan({ accumulatedContent: 'x' }).outcome,
      plan({ stopReason: 'stop' }).outcome,
      plan({
        accumulatedContent: 'x',
        retryState: {
          currentMaxTokens: 64000,
          retryCount: 3,
          shouldRetry: false,
          nextMaxTokens: 64000,
        },
      }).outcome,
    ];
    for (const o of used) {
      expect(REQUEST_END_OUTCOMES as readonly string[]).toContain(o);
    }
    // 取值域本身不得有重复（枚举是单一事实源，重复会让"归因"退化成两种写法）
    expect(new Set(REQUEST_END_OUTCOMES).size).toBe(
      REQUEST_END_OUTCOMES.length
    );
  });
});

describe('L3 · start/end 同点棘轮（每个 startRequest 写入点都必须能落 end）', () => {
  it('四个真实写入点同批有 endRequest（工具轮 / TAOR / 非流式 / step 尝试原语）', () => {
    for (const rel of [
      // L3 P3（2026-12-12）：turn 边界的尝试循环下移进 step 原语 ⇒ 写入点随之移动
      'src/chat/attempt/stepAttempt.ts',
      'src/chat/streamingLlm.ts',
      'src/chat/manager/taorContext.ts',
      'src/chat/orchestrator/sendMessageFlow.ts',
    ]) {
      const src = readSrc(rel);
      expect(count(src, 'startRequest(')).toBeGreaterThan(0);
      // 新增 start 写入点却忘了配对 ⇒ 这里失败（而不是等真机看到"有 start 无 end"）
      expect({ file: rel, ends: count(src, 'endRequest(') > 0 }).toEqual({
        file: rel,
        ends: true,
      });
    }
  });
});

describe('L3 · 尝试循环出口覆盖棘轮（INV-EC-O6）', () => {
  // L3 P3（2026-12-12）：循环本体下移进 step 原语 ⇒ 棘轮跟随实现位置
  const attempts = readSrc('src/chat/attempt/stepAttempt.ts');
  const finalize = readSrc('src/chat/orchestrator/streamMessageFinalize.ts');

  it('每个出口都收口：`continue` 2 处 / `break` 3 处 / `await settleAttempt(` 6 处', () => {
    expect(count(attempts, 'continue;')).toBe(2);
    expect(count(attempts, 'break;')).toBe(3);
    // 6 = 上下文降级重试 1 + 流失败 1 + 预算降级 1 + give-up 1 + stop 1 + 续写 1
    // 新增出口 ⇒ 本断言失败 ⇒ 逼着同批补归因（而不是悄悄留下悬空尝试）
    expect(count(attempts, 'await settleAttempt(')).toBe(6);
  });

  it('降级路径必须归因（回归：修复前只有 logger + 前端 chunk）', () => {
    expect(
      count(attempts, 'settleAttempt(REQUEST_END_OUTCOME.contextDegradedRetry)')
    ).toBe(1);
  });

  it("收口幂等 + 不裸写事件：`if (attemptSettled) return;` 1 处、`type: 'request/end'` 0 处", () => {
    expect(count(attempts, 'if (attemptSettled) return;')).toBe(1);
    expect(count(attempts, "type: 'request/end'")).toBe(0);
    expect(count(finalize, "type: 'request/end'")).toBe(0);
  });

  it('中止/异常穿透由收尾补写，且归因按 threw 区分（不把中止记成失败）', () => {
    expect(count(finalize, 'endRequest(')).toBe(1);
    // 归因按 threw 区分（prettier 可能换行 ⇒ 用正则跨空白匹配，不锁死排版）
    expect(
      /attemptTrace\.threw\s*\?\s*REQUEST_END_OUTCOME\.error\s*:\s*REQUEST_END_OUTCOME\.aborted/.test(
        finalize
      )
    ).toBe(true);
    // 补写必须早于 `turn/end` 补齐的早退（否则中止时 request/end 永远不落）
    expect(
      finalize.indexOf('attemptTrace.open && !attemptTrace.settled')
    ).toBeLessThan(
      finalize.indexOf('if (!turnTrace.started || turnTrace.ended) return;')
    );
  });
});

describe('L3 P4 · 中止不记成失败（INV-EC-O2）', () => {
  /**
   * 让第一次尝试在 `host.unifiedTracker.resetStreamTokens`（尝试体第一行）就抛出，
   * 模拟「异常从 chunk 泵 `try` 之外穿透」—— 首块前客户端中止正是这条路径。
   */
  function inputThrowing(
    ownership: StreamAttemptOwnership,
    thrown: unknown
  ): Parameters<typeof runStreamAttemptsTracked>[0] {
    return {
      host: {
        unifiedTracker: {
          resetStreamTokens: () => {
            throw thrown;
          },
        },
      },
      session: { id: 's1' },
      assistantMessageId: 'm1',
      streamAbortController: new AbortController(),
      ownership,
    } as unknown as Parameters<typeof runStreamAttemptsTracked>[0];
  }

  async function drain(thrown: unknown): Promise<{
    caught: unknown;
    threw: boolean;
  }> {
    const ownership = createStreamOwnership();
    let caught: unknown;
    try {
      await runStreamAttemptsTracked(inputThrowing(ownership, thrown)).next();
    } catch (e) {
      caught = e;
    }
    return { caught, threw: ownership.attempt.threw };
  }

  it('客户端中止（AbortError）⇒ 不置 threw（收尾补写 aborted）', async () => {
    const aborted = new DOMException('stopped', 'AbortError');
    const r = await drain(aborted);
    expect(r.caught).toBe(aborted); // 异常仍原样穿透（不吞）
    expect(r.threw).toBe(false);
  });

  it('非预期异常 ⇒ 置 threw（收尾归因 error）', async () => {
    const boom = new Error('disk full');
    const r = await drain(boom);
    expect(r.caught).toBe(boom);
    expect(r.threw).toBe(true);
  });
});
