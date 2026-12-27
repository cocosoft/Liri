// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * Issue #643：
 * 1. SmartRouter 应从 ProviderRegistry 解析/懒解析 config.judge 对应 provider；
 * 2. JudgeService 必须把 judge.model 传入 chat 并遵守 judge.timeoutMs。
 */
import { describe, expect, it } from 'bun:test';
import { SmartRouter } from '../../src/ai/router/SmartRouter.js';
import { JudgeService } from '../../src/ai/router/JudgeService.js';
import { ProviderRegistry } from '../../src/ai/providers/ProviderRegistry.js';
import type { RouterConfig } from '../../src/ai/router/types.js';
import type {
  AIProvider,
  ChatMessage,
  ChatOptions,
} from '../../src/ai/providers/AIProvider.js';

function makeConfig(withJudge: boolean): RouterConfig {
  return {
    enabled: true,
    defaultTier: 'medium',
    sessionSticky: false,
    tiers: {
      simple: { model: 'm-simple' },
      medium: { model: 'm-medium' },
      complex: { model: 'm-complex' },
      reasoning: { model: 'm-reasoning' },
    },
    ...(withJudge
      ? {
          judge: {
            provider: 'judge-provider',
            model: 'judge-model',
            timeoutMs: 1000,
          },
        }
      : {}),
  };
}

function makeFakeJudgeProvider(
  onChat?: (options?: ChatOptions) => void
): AIProvider {
  return {
    id: 'judge-provider',
    displayName: 'Fake Judge',
    chat: async (_messages: ChatMessage[], options?: ChatOptions) => {
      onChat?.(options);
      return {
        content: '{"tier":"complex","confidence":0.9}',
        model: 'judge-model',
      };
    },
    chatStream: async function* () {
      // unused
    },
    listModels: async () => [],
    validateConfig: () => ({ valid: true, errors: [], warnings: [] }),
  } as unknown as AIProvider;
}

describe('SmartRouter Judge Provider 接线（Issue #643）', () => {
  it('从 ProviderRegistry 解析 judge provider 并完成云端分级', async () => {
    let captured: ChatOptions | undefined;
    const registry = new ProviderRegistry();
    registry.register(makeFakeJudgeProvider((options) => (captured = options)));

    const router = new SmartRouter({
      config: makeConfig(true),
      providerRegistry: registry,
    });

    const decision = await router.decide('请设计复杂架构方案');
    expect(decision.tier).toBe('complex');
    expect(decision.model).toBe('m-complex');
    expect(captured?.model).toBe('judge-model');
    expect(captured?.signal).toBeInstanceOf(AbortSignal);
  });

  it('构造时 Provider 尚未注册，decide 前懒解析仍能命中 Judge', async () => {
    const registry = new ProviderRegistry();
    const router = new SmartRouter({
      config: makeConfig(true),
      providerRegistry: registry,
    });
    registry.register(makeFakeJudgeProvider());

    const decision = await router.decide('请设计复杂架构方案');
    expect(decision.tier).toBe('complex');
    expect(decision.model).toBe('m-complex');
  });
});

describe('JudgeService model/timeout（Issue #643）', () => {
  it('timeoutMs 到期 abort 后回退 medium，不长时间挂起', async () => {
    const slowProvider = {
      id: 'slow-judge',
      displayName: 'Slow Judge',
      chat: async (_messages: ChatMessage[], options?: ChatOptions) =>
        new Promise((_resolve, reject) => {
          options?.signal?.addEventListener('abort', () =>
            reject(new Error('aborted'))
          );
        }),
      chatStream: async function* () {
        // unused
      },
      listModels: async () => [],
      validateConfig: () => ({ valid: true, errors: [], warnings: [] }),
    } as unknown as AIProvider;
    const judge = new JudgeService(
      null,
      { provider: 'slow-judge', model: 'judge-model', timeoutMs: 10 },
      slowProvider
    );
    const result = await Promise.race([
      judge.classify('复杂问题'),
      new Promise<string>((resolve) =>
        setTimeout(() => resolve('race-timeout'), 300)
      ),
    ]);
    expect(result).not.toBe('race-timeout');
    expect((result as { tier: string }).tier).toBe('medium');
  });
});
