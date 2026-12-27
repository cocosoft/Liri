// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * Issue #607：
 * 1. TierResolver 回退 defaultTier 时必须返回实际档位与模型；
 * 2. FallbackChain 超时必须把 AbortSignal 传给 execute 并清理定时器。
 */
import { describe, expect, it, spyOn } from 'bun:test';
import { TierResolver } from '../../src/ai/router/TierResolver.js';
import { executeFallbackChain } from '../../src/ai/router/FallbackChain.js';
import { ProviderRegistry } from '../../src/ai/providers/ProviderRegistry.js';
import type { RouterConfig } from '../../src/ai/router/types.js';

function makeConfig(
  defaultTier: RouterConfig['defaultTier'],
  tiers: RouterConfig['tiers']
): RouterConfig {
  return { enabled: true, defaultTier, tiers };
}

describe('TierResolver 回退档位（Issue #607）', () => {
  it('请求档位缺失时回退 defaultTier，并返回实际 tier/model', () => {
    const resolver = new TierResolver(
      makeConfig('medium', { medium: { model: 'm-medium' } }),
      new ProviderRegistry()
    );
    const decision = resolver.resolve('reasoning');
    expect(decision.model).toBe('m-medium');
    expect(decision.tier).toBe('medium');
    expect(decision.reason).toContain('回退');
    expect(decision.reason).toContain('medium');
  });

  it('请求档位存在但 model 为空串时同样回退 defaultTier', () => {
    const resolver = new TierResolver(
      makeConfig('medium', {
        complex: { model: '' },
        medium: { model: 'm-medium' },
      }),
      new ProviderRegistry()
    );
    const decision = resolver.resolve('complex');
    expect(decision.model).toBe('m-medium');
    expect(decision.tier).toBe('medium');
  });

  it('请求档位正常时保持原 tier/model', () => {
    const resolver = new TierResolver(
      makeConfig('medium', {
        simple: { model: 'm-simple' },
        medium: { model: 'm-medium' },
      }),
      new ProviderRegistry()
    );
    const decision = resolver.resolve('simple');
    expect(decision.model).toBe('m-simple');
    expect(decision.tier).toBe('simple');
    expect(decision.reason).toContain('simple');
  });

  it('全部档位模型为空时返回空 model 且 tier=defaultTier', () => {
    const resolver = new TierResolver(
      makeConfig('medium', {
        simple: { model: '' },
        medium: { model: '' },
      }),
      new ProviderRegistry()
    );
    const decision = resolver.resolve('simple');
    expect(decision.model).toBe('');
    expect(decision.tier).toBe('medium');
  });
});

describe('FallbackChain 超时与定时器清理（Issue #607）', () => {
  it('timeoutMs 到期时通过 AbortSignal 通知 execute 并抛 AggregateError', async () => {
    let receivedSignal: AbortSignal | undefined;
    const chain = executeFallbackChain({
      fallbacks: [{ provider: 'p1', model: 'm1' }],
      tier: 'medium',
      timeoutMs: 10,
      execute: (_ref, _tier, signal) => {
        receivedSignal = signal;
        return new Promise((_resolve, reject) => {
          signal?.addEventListener('abort', () => reject(new Error('aborted')));
          if (!signal) {
            // 旧实现不传 signal：返回永不 resolve 的 Promise 触发 race 超时
          }
        });
      },
    });
    const result = await Promise.race([
      chain.then(
        () => 'ok',
        (err: unknown) => err
      ),
      new Promise<string>((resolve) =>
        setTimeout(() => resolve('race-timeout'), 300)
      ),
    ]);
    expect(result).toBeInstanceOf(AggregateError);
    expect(receivedSignal).toBeInstanceOf(AbortSignal);
  });

  it('失败路径也清理已创建的定时器', async () => {
    const cleared: Array<unknown> = [];
    const originalClear = globalThis.clearTimeout;
    const spy = spyOn(globalThis, 'clearTimeout').mockImplementation(
      (id?: unknown) => {
        cleared.push(id);
        if (id !== undefined) {
          originalClear(id as ReturnType<typeof setTimeout>);
        }
      }
    );
    try {
      await expect(
        executeFallbackChain({
          fallbacks: [{ provider: 'p1', model: 'm1' }],
          tier: 'medium',
          timeoutMs: 500,
          execute: async () => {
            throw new Error('boom');
          },
        })
      ).rejects.toThrow(AggregateError);
      expect(cleared.some((id) => id !== undefined)).toBe(true);
    } finally {
      spy.mockRestore();
    }
  });
});
