// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * Issue #588：
 * 1. SmartRouter 启用状态下必须消费 phaseContext 的显式阶段映射；
 * 2. JudgeService 非 JSON 启发式不得把 complex 误判为 reasoning。
 */
import { describe, expect, it, spyOn } from 'bun:test';
import { SmartRouter } from '../../src/ai/router/SmartRouter.js';
import { JudgeService } from '../../src/ai/router/JudgeService.js';
import { RouteKey } from '@openliri/infra/utils/aiContract/routes';
import { ModelRouter } from '../../src/ai/modelRouter.js';
import { ProviderRegistry } from '../../src/ai/providers/ProviderRegistry.js';
import type { RouterConfig } from '../../src/ai/router/types.js';
import type { AIProvider } from '../../src/ai/providers/AIProvider.js';

function makeConfig(): RouterConfig {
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
  };
}

describe('SmartRouter phaseContext（Issue #588）', () => {
  it('存在显式阶段映射且置信度足够时，优先级高于 Judge 档位', async () => {
    let phaseCalls = 0;
    const mapping: Record<string, string> = { plan: 'uuid-plan' };
    const fakeModelRouter = {
      getPhaseMapping: () => mapping,
      resolveWithPhase: (_taskType: string, _phase: unknown) => {
        phaseCalls += 1;
        return 'phase-model';
      },
      resolve: () => 'static-model',
    } as unknown as ModelRouter;
    const spy = spyOn(ModelRouter, 'getInstance').mockReturnValue(
      fakeModelRouter
    );
    try {
      const router = new SmartRouter({
        config: makeConfig(),
        providerRegistry: new ProviderRegistry(),
        classifyLocal: async () => 'simple',
      });
      const decision = await router.resolve(RouteKey.CHAT, {
        message: '分析一下方案',
        phaseContext: { phase: 'plan', confidence: 0.9 },
      });
      expect(decision.model).toBe('phase-model');
      expect(phaseCalls).toBe(1);
      expect(decision.reason).toContain('阶段偏好');
    } finally {
      spy.mockRestore();
    }
  });

  it('无显式阶段映射时保持 Judge 档位路由（不调用阶段解析）', async () => {
    let phaseCalls = 0;
    const fakeModelRouter = {
      getPhaseMapping: () => ({}),
      resolveWithPhase: () => {
        phaseCalls += 1;
        return 'phase-model';
      },
      resolve: () => 'static-model',
    } as unknown as ModelRouter;
    const spy = spyOn(ModelRouter, 'getInstance').mockReturnValue(
      fakeModelRouter
    );
    try {
      const router = new SmartRouter({
        config: makeConfig(),
        providerRegistry: new ProviderRegistry(),
        classifyLocal: async () => 'simple',
      });
      const decision = await router.resolve(RouteKey.CHAT, {
        message: 'hello',
        phaseContext: { phase: 'plan', confidence: 0.9 },
      });
      expect(decision.model).toBe('m-simple');
      expect(phaseCalls).toBe(0);
    } finally {
      spy.mockRestore();
    }
  });

  it('阶段置信度低于 0.7 时不走阶段偏好（保持 Judge 档位）', async () => {
    let phaseCalls = 0;
    const fakeModelRouter = {
      getPhaseMapping: () => ({ plan: 'uuid-plan' }),
      resolveWithPhase: () => {
        phaseCalls += 1;
        return 'phase-model';
      },
      resolve: () => 'static-model',
    } as unknown as ModelRouter;
    const spy = spyOn(ModelRouter, 'getInstance').mockReturnValue(
      fakeModelRouter
    );
    try {
      const router = new SmartRouter({
        config: makeConfig(),
        providerRegistry: new ProviderRegistry(),
        classifyLocal: async () => 'simple',
      });
      const decision = await router.resolve(RouteKey.CHAT, {
        message: '随便聊聊',
        phaseContext: { phase: 'plan', confidence: 0.5 },
      });
      expect(decision.model).toBe('m-simple');
      expect(phaseCalls).toBe(0);
    } finally {
      spy.mockRestore();
    }
  });
});

describe('JudgeService 启发式兜底（Issue #588）', () => {
  async function classifyContent(content: string) {
    const provider = {
      id: 'judge-provider',
      chat: async () => ({ content, model: 'judge-model' }),
    } as unknown as AIProvider;
    const judge = new JudgeService(
      null,
      { provider: 'judge-provider', model: 'judge-model', timeoutMs: 1000 },
      provider
    );
    return judge.classify('用户消息');
  }

  it('非 JSON 响应含 complex 时判为 complex 而非 reasoning', async () => {
    const result = await classifyContent('This task is complex');
    expect(result.tier).toBe('complex');
  });

  it('reasoning 与 simple 保持各自档位', async () => {
    expect((await classifyContent('needs reasoning')).tier).toBe('reasoning');
    expect((await classifyContent('just simple')).tier).toBe('simple');
  });
});
