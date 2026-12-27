// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * Issue #953：FallbackChain 的 timeoutMs 是整个回退链的总预算，耗尽后不得再启动后续供应商。
 */
import { describe, expect, it } from 'bun:test';
import { executeFallbackChain } from '../../src/ai/router/FallbackChain.js';

describe('FallbackChain 总超时预算（Issue #953）', () => {
  it('总预算耗尽后不再尝试后续供应商', async () => {
    const attempted: string[] = [];
    const result = await executeFallbackChain({
      fallbacks: [
        { provider: 'p1', model: 'm1' },
        { provider: 'p2', model: 'm2' },
      ],
      tier: 'medium',
      timeoutMs: 20,
      execute: (ref, _tier, signal) => {
        attempted.push(ref.model);
        return new Promise((_resolve, reject) => {
          signal?.addEventListener('abort', () => reject(new Error('aborted')));
        });
      },
    }).then(
      () => 'ok',
      (err: unknown) => err
    );
    expect(result).toBeInstanceOf(AggregateError);
    expect(attempted).toEqual(['m1']);
  });

  it('单 fallback 仍通过 AbortSignal 中止并抛 AggregateError', async () => {
    let receivedSignal: AbortSignal | undefined;
    const result = await executeFallbackChain({
      fallbacks: [{ provider: 'p1', model: 'm1' }],
      tier: 'medium',
      timeoutMs: 10,
      execute: (_ref, _tier, signal) => {
        receivedSignal = signal;
        return new Promise((_resolve, reject) => {
          signal?.addEventListener('abort', () => reject(new Error('aborted')));
        });
      },
    }).then(
      () => 'ok',
      (err: unknown) => err
    );
    expect(result).toBeInstanceOf(AggregateError);
    expect(receivedSignal).toBeInstanceOf(AbortSignal);
  });
});
