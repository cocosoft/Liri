/**
 * Issue #1381：ImageGenerationRouter 成功分支必须累加 totalCostUsd，
 * 且 estimateCost 异常不得把已成功生成误判为 Provider 失败或触发重复生成。
 */
import { describe, it, expect } from 'bun:test';
import { ImageGenerationRouter } from '../../../packages/tool-media/src/tool-media/ImageGenerateTool/ImageGenerationRouter';
import type {
  ImageGenerationProvider,
  CostEstimate,
} from '../../../packages/tool-media/src/tool-media/ImageGenerateTool/types';
import type { ImageGenerationResult } from '@openliri/infra/utils/aiContract';

const OK_RESULT: ImageGenerationResult = {
  success: true,
  data: [{ url: 'https://example.com/a.png' }],
  model: 'm',
  durationMs: 1,
};

const FAIL_RESULT: ImageGenerationResult = {
  success: false,
  data: [],
  error: 'provider failed',
  durationMs: 1,
};

function makeRouter(
  providers: ImageGenerationProvider[]
): ImageGenerationRouter {
  const router = new ImageGenerationRouter({
    cache: { enabled: false, ttlSeconds: 3600, semanticMatch: false },
  });
  router.setProviders(providers);
  return router;
}

function makeProvider(
  name: string,
  type: ImageGenerationProvider['type'],
  opts: {
    generate: () => Promise<ImageGenerationResult>;
    estimateCost?: () => CostEstimate | Promise<CostEstimate>;
  }
): ImageGenerationProvider {
  return {
    name,
    type,
    generate: opts.generate,
    estimateCost:
      opts.estimateCost ??
      (() => ({ estimatedUsd: 0, currency: 'USD', confidence: 'exact' })),
  };
}

describe('ImageGenerationRouter 成本统计（Issue #1381）', () => {
  it('生成成功时累加 totalCostUsd 并写入 costBreakdown', async () => {
    const provider = makeProvider('ok', 'fal', {
      generate: async () => OK_RESULT,
      estimateCost: () => ({
        estimatedUsd: 0.12,
        currency: 'USD',
        confidence: 'exact',
      }),
    });
    const router = makeRouter([provider]);

    const res = await router.generate({ prompt: 'a cat', model: 'm' });

    expect(res.result.success).toBe(true);
    expect(res.totalCostUsd).toBe(0.12);
    expect(res.costBreakdown).toHaveLength(1);
    expect(res.costBreakdown[0]?.estimatedCostUsd).toBe(0.12);
  });

  it('estimateCost 抛错不使已成功生成失败，也不触发下一个 Provider', async () => {
    let p1GenerateCalls = 0;
    let p2GenerateCalls = 0;
    const p1 = makeProvider('p1', 'fal', {
      generate: async () => {
        p1GenerateCalls++;
        return OK_RESULT;
      },
      estimateCost: () => {
        throw new Error('pricing unavailable');
      },
    });
    const p2 = makeProvider('p2', 'openai', {
      generate: async () => {
        p2GenerateCalls++;
        return OK_RESULT;
      },
    });
    const router = makeRouter([p1, p2]);

    const res = await router.generate({ prompt: 'a cat', model: 'm' });

    expect(p1GenerateCalls).toBe(1);
    expect(p2GenerateCalls).toBe(0);
    expect(res.result.success).toBe(true);
    expect(res.usedProvider).toBe('p1');
    expect(res.totalCostUsd).toBe(0);
    expect(res.costBreakdown).toHaveLength(1);
    expect(res.costBreakdown[0]?.status).toBe('success');
  });

  it('首个 Provider 失败后第二个成功，成本只计成功 Provider', async () => {
    let calls = 0;
    const pFail = makeProvider('fail', 'fal', {
      generate: async () => {
        calls++;
        return FAIL_RESULT;
      },
    });
    const pOk = makeProvider('ok', 'openai', {
      generate: async () => {
        calls++;
        return OK_RESULT;
      },
      estimateCost: () => ({
        estimatedUsd: 0.25,
        currency: 'USD',
        confidence: 'exact',
      }),
    });
    const router = makeRouter([pFail, pOk]);

    const res = await router.generate({ prompt: 'a cat', model: 'm' });

    expect(calls).toBe(2);
    expect(res.result.success).toBe(true);
    expect(res.usedProvider).toBe('ok');
    expect(res.totalCostUsd).toBe(0.25);
  });
});
