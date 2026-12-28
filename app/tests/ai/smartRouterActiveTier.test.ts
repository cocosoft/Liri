// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * Issue #750：SmartRouter 所有返回决策的路径都必须更新 lastActiveTier，
 * 包括会话黏性命中、关闭回退与能力路由。
 */
import { describe, expect, it, spyOn } from 'bun:test';
import {
  SmartRouter,
  getLastActiveTier,
} from '../../src/ai/router/SmartRouter.js';
import { ModelRouter } from '../../src/ai/modelRouter.js';
import { RouteKey } from '@openliri/infra/utils/aiContract/routes';
import { ProviderRegistry } from '../../src/ai/providers/ProviderRegistry.js';
import type { SessionRouterStore } from '../../src/ai/router/SessionRouterStore.js';
import type { RouterConfig } from '../../src/ai/router/types.js';

function makeConfig(): RouterConfig {
  return {
    enabled: true,
    defaultTier: 'medium',
    sessionSticky: true,
    tiers: {
      simple: { model: 'm-simple' },
      medium: { model: 'm-medium' },
      complex: { model: 'm-complex' },
      reasoning: { model: 'm-reasoning' },
    },
  };
}

describe('SmartRouter lastActiveTier 一致性（Issue #750）', () => {
  it('黏性命中、关闭回退、能力路由均更新全局活跃层级', async () => {
    const fakeModelRouter = {
      getPhaseMapping: () => ({}),
      resolveWithPhase: () => '',
      resolve: () => 'static-model',
    } as unknown as ModelRouter;
    const spy = spyOn(ModelRouter, 'getInstance').mockReturnValue(
      fakeModelRouter
    );
    const now = Date.now();
    const stickyStore = {
      get: async () => ({
        sessionId: 'sess',
        tier: 'simple',
        provider: 'p',
        model: 'm-sticky',
        createdAt: now,
        updatedAt: now,
        hitCount: 1,
      }),
      set: async () => {},
    } as unknown as SessionRouterStore;

    try {
      const baseRouter = new SmartRouter({
        config: makeConfig(),
        providerRegistry: new ProviderRegistry(),
        classifyLocal: async () => 'reasoning',
      });
      await baseRouter.decide('分析一下');
      expect(getLastActiveTier()).toBe('reasoning');

      const stickyRouter = new SmartRouter({
        config: makeConfig(),
        providerRegistry: new ProviderRegistry(),
        sessionStore: stickyStore,
        classifyLocal: async () => 'reasoning',
      });
      const stickyDecision = await stickyRouter.decide('hello', 'sess');
      expect(stickyDecision.tier).toBe('simple');
      expect(getLastActiveTier()).toBe('simple');

      stickyRouter.updateConfig({ enabled: false });
      const disabledDecision = await stickyRouter.resolve(RouteKey.CHAT, {
        message: 'hello',
      });
      expect(disabledDecision.tier).toBe('medium');
      expect(disabledDecision.model).toBe('static-model');
      expect(getLastActiveTier()).toBe('medium');

      stickyRouter.updateConfig({ enabled: true });
      await stickyRouter.decide('hello', 'sess');
      expect(getLastActiveTier()).toBe('simple');
      const capabilityDecision = await stickyRouter.resolve(
        RouteKey.IMAGE_GENERATE,
        { message: 'hello' }
      );
      expect(capabilityDecision.tier).toBe('medium');
      expect(capabilityDecision.model).toBe('static-model');
      expect(getLastActiveTier()).toBe('medium');
    } finally {
      spy.mockRestore();
    }
  });
});
