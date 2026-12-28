// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * Issue #626：SmartRouter 部分配置更新不得丢失 tiers/fallback/retry 等运行时字段。
 */
import { describe, expect, it, spyOn } from 'bun:test';
import { SmartRouter } from '../../src/ai/router/SmartRouter.js';
import { ModelRouter } from '../../src/ai/modelRouter.js';
import { RouteKey } from '@openliri/infra/utils/aiContract/routes';
import { ProviderRegistry } from '../../src/ai/providers/ProviderRegistry.js';
import type { RouterConfig } from '../../src/ai/router/types.js';

function makeFullConfig(): RouterConfig {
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
    fallback: [{ provider: 'p-fb', model: 'm-fb' }],
    zeroUsageRetry: { enabled: true, maxAttempts: 2 },
    transientRetry: {
      enabled: true,
      maxAttempts: 2,
      baseDelayMs: 10,
      maxDelayMs: 100,
    },
    stats: { enabled: true },
  };
}

function makeFakeModelRouter(): ModelRouter {
  return {
    getPhaseMapping: () => ({}),
    resolveWithPhase: () => '',
    resolve: () => 'static-model',
  } as unknown as ModelRouter;
}

describe('SmartRouter.updateConfig 部分更新（Issue #626）', () => {
  it('仅传 enabled/defaultTier/sessionSticky 时保留 tiers/fallback/retry/stats', async () => {
    const spy = spyOn(ModelRouter, 'getInstance').mockReturnValue(
      makeFakeModelRouter()
    );
    try {
      const router = new SmartRouter({
        config: makeFullConfig(),
        providerRegistry: new ProviderRegistry(),
        classifyLocal: async () => 'simple',
      });

      router.updateConfig({
        enabled: true,
        defaultTier: 'medium',
        sessionSticky: false,
      } as unknown as RouterConfig);

      const cfg = router.getConfig();
      expect(cfg.tiers.simple?.model).toBe('m-simple');
      expect(cfg.tiers.reasoning?.model).toBe('m-reasoning');
      expect(cfg.fallback).toEqual([{ provider: 'p-fb', model: 'm-fb' }]);
      expect(cfg.zeroUsageRetry).toEqual({ enabled: true, maxAttempts: 2 });
      expect(cfg.transientRetry).toEqual({
        enabled: true,
        maxAttempts: 2,
        baseDelayMs: 10,
        maxDelayMs: 100,
      });
      expect(cfg.stats).toEqual({ enabled: true });
      expect(cfg.sessionSticky).toBe(false);

      const decision = await router.resolve(RouteKey.CHAT, {
        message: 'hello',
      });
      expect(decision.model).toBe('m-simple');
    } finally {
      spy.mockRestore();
    }
  });

  it('部分 tiers 更新只覆盖指定档位，保留其它档位', () => {
    const spy = spyOn(ModelRouter, 'getInstance').mockReturnValue(
      makeFakeModelRouter()
    );
    try {
      const router = new SmartRouter({
        config: makeFullConfig(),
        providerRegistry: new ProviderRegistry(),
      });
      router.updateConfig({
        tiers: { complex: { model: 'm-complex2' } },
      } as Partial<RouterConfig>);
      const cfg = router.getConfig();
      expect(cfg.tiers.simple?.model).toBe('m-simple');
      expect(cfg.tiers.medium?.model).toBe('m-medium');
      expect(cfg.tiers.complex?.model).toBe('m-complex2');
      expect(cfg.tiers.reasoning?.model).toBe('m-reasoning');
    } finally {
      spy.mockRestore();
    }
  });

  it('显式 fallback: [] 可清空；enabled:false 走关闭分支', async () => {
    const spy = spyOn(ModelRouter, 'getInstance').mockReturnValue(
      makeFakeModelRouter()
    );
    try {
      const router = new SmartRouter({
        config: makeFullConfig(),
        providerRegistry: new ProviderRegistry(),
        classifyLocal: async () => 'simple',
      });
      router.updateConfig({ fallback: [] });
      expect(router.getConfig().fallback).toEqual([]);
      router.updateConfig({ enabled: false });
      expect(router.getConfig().enabled).toBe(false);
      expect(router.getConfig().tiers.medium?.model).toBe('m-medium');
      const decision = await router.resolve(RouteKey.CHAT, {
        message: 'hello',
      });
      expect(decision.model).toBe('static-model');
    } finally {
      spy.mockRestore();
    }
  });
});
