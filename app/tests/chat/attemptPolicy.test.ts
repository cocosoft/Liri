/**
 * 一次尝试的策略契约（L3 阶段 P1，2026-12-12）
 *
 * 来源：`dev_docs/loop/循环体系简化与对标方案-20261211.md` §9.2 / §9.3 ——
 * 「策略归属划分 ⇒ P1 策略契约」。
 *
 * 本文件钉的是**取值**（不是实现）：P1 的验收口径是"行为逐字不变"，所以把两条链改动前的
 * 实际字面量锁在这里 —— 任何人调参都会让本测试红，而不是悄悄改掉一条链的重试语义。
 *   - turn：TTFB 300s（可经 `TTFB_MAX_WAIT_MS` 覆盖）/ 允许上下文降级 / 3 次截断重试、上限 64K；
 *   - step：不竞速首块 / 不降级 / 无截断重试 / 输出上限 64K / 瞬态错误转非流式重试。
 */

import { describe, expect, it } from 'bun:test';
import {
  resolveAttemptPolicy,
  type AttemptPolicy,
} from '../../src/chat/attempt/attemptPolicy';

const turn: AttemptPolicy = resolveAttemptPolicy('turn');
const step: AttemptPolicy = resolveAttemptPolicy('step');

describe('resolveAttemptPolicy', () => {
  it('turn：300s 首块超时 / 允许降级 / 3 次截断重试 64K / 不做瞬态重试', () => {
    expect(turn).toEqual({
      firstChunkTimeoutMs: 300_000,
      allowContextDegrade: true,
      maxOutput: { maxRetries: 3, maxOutputLimit: 64_000 },
      defaultMaxTokens: 4_096,
      transientRetry: false,
    });
  });

  it('step：不竞速首块 / 不降级 / 无截断重试 / 输出上限 64K / 转非流式重试', () => {
    expect(step).toEqual({
      firstChunkTimeoutMs: 0,
      allowContextDegrade: false,
      maxOutput: { maxRetries: 0, maxOutputLimit: 64_000 },
      defaultMaxTokens: 4_096,
      transientRetry: true,
    });
  });

  it('两条链的差异只在策略参数上（同名字段口径一致）', () => {
    expect(step.maxOutput.maxOutputLimit).toBe(turn.maxOutput.maxOutputLimit);
    expect(step.defaultMaxTokens).toBe(turn.defaultMaxTokens);
  });

  it('纯查表：同一 preset 返回同一份对象（调用方只读）', () => {
    expect(resolveAttemptPolicy('turn')).toBe(turn);
    expect(resolveAttemptPolicy('step')).toBe(step);
  });
});
