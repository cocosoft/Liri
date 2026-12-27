/**
 * Issue #1383：ImageGenerationRouter 缓存读写必须使用同一请求身份 params；
 * 路由把无 model 请求解析为实际 modelId 后，相同请求第二次应命中缓存。
 */
import { describe, it, expect } from 'bun:test';
import { ImageGenerationRouter } from '../../../packages/tool-media/src/tool-media/ImageGenerateTool/ImageGenerationRouter';
import type { ImageGenerationProvider } from '../../../packages/tool-media/src/tool-media/ImageGenerateTool/types';
import type { ImageGenerationResult } from '@openliri/infra/utils/aiContract';
import {
  getAiRuntimePort,
  registerAiRuntimePort,
} from '@openliri/infra/utils/aiContract/runtimePort';
import {
  getAiModelCatalogPort,
  registerAiModelCatalogPort,
} from '@openliri/infra/utils/aiContract/modelCatalog';

const OK_RESULT: ImageGenerationResult = {
  success: true,
  data: [{ url: 'https://example.com/a.png' }],
  model: 'actual-model',
  durationMs: 1,
};

async function runWithRouting<T>(
  run: (provider: ImageGenerationProvider) => Promise<T>
): Promise<T> {
  const originalRuntime = getAiRuntimePort();
  const originalCatalog = getAiModelCatalogPort();
  let generateCalls = 0;
  let seenModel = '';
  const provider: ImageGenerationProvider = {
    name: 'fake',
    type: 'fal',
    generate: async (params) => {
      generateCalls++;
      seenModel = params.model ?? '';
      return OK_RESULT;
    },
    estimateCost: () => ({
      estimatedUsd: 0,
      currency: 'USD',
      confidence: 'exact',
    }),
    // 便于测试断言调用次数
    get calls() {
      return generateCalls;
    },
  } as ImageGenerationProvider & { calls: number };
  try {
    registerAiRuntimePort({
      ...originalRuntime,
      resolveModelRoute: async () => 'uuid-route',
    });
    registerAiModelCatalogPort({
      ...originalCatalog,
      getModelRecord: async (id) =>
        id === 'uuid-route' || id === 'actual-model'
          ? {
              id: 'uuid-route',
              modelId: 'actual-model',
              providerId: 'provider-1',
              capabilities: ['image_generation'],
            }
          : null,
    });
    const result = await run(provider);
    expect(seenModel).toBe('actual-model');
    return result;
  } finally {
    registerAiRuntimePort(originalRuntime);
    registerAiModelCatalogPort(originalCatalog);
  }
}

describe('ImageGenerationRouter 缓存身份一致性（Issue #1383）', () => {
  it('路由解析实际模型后第二次相同请求命中缓存', async () => {
    let calls = 0;
    await runWithRouting(async (provider) => {
      const originalGenerate = provider.generate;
      provider.generate = async (params) => {
        calls++;
        return originalGenerate(params);
      };
      const router = new ImageGenerationRouter({
        cache: { enabled: true, ttlSeconds: 3600, semanticMatch: false },
      });
      router.setProviders([provider]);
      const params = { prompt: 'a cat', size: '1024x1024' };

      const first = await router.generate(params);
      const second = await router.generate(params);

      expect(first.result.success).toBe(true);
      expect(second.usedProvider).toBe('cache');
      expect(second.result.data[0]?.url).toBe(first.result.data[0]?.url);
      expect(calls).toBe(1);
    });
  });

  it('skipCache=true 仍会再次调用 Provider', async () => {
    let calls = 0;
    await runWithRouting(async (provider) => {
      const originalGenerate = provider.generate;
      provider.generate = async (params) => {
        calls++;
        return originalGenerate(params);
      };
      const router = new ImageGenerationRouter({
        cache: { enabled: true, ttlSeconds: 3600, semanticMatch: false },
      });
      router.setProviders([provider]);
      const params = { prompt: 'a cat', size: '1024x1024' };

      await router.generate(params);
      const second = await router.generate(params, { skipCache: true });

      expect(second.usedProvider).toBe('fake');
      expect(calls).toBe(2);
    });
  });

  it('显式指定 model 时缓存正常命中', async () => {
    let calls = 0;
    await runWithRouting(async (provider) => {
      const originalGenerate = provider.generate;
      provider.generate = async (params) => {
        calls++;
        return originalGenerate(params);
      };
      const router = new ImageGenerationRouter({
        cache: { enabled: true, ttlSeconds: 3600, semanticMatch: false },
      });
      router.setProviders([provider]);
      const params = {
        prompt: 'a cat',
        model: 'actual-model',
        size: '1024x1024',
      };

      await router.generate(params);
      const second = await router.generate(params);

      expect(second.usedProvider).toBe('cache');
      expect(calls).toBe(1);
    });
  });
});
