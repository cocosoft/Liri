/**
 * 后台 AI 链路（cron / dream / evolution）的 Provider 解析：
 * 首选模型的 Provider 未注册（凭据缺失）时，必须按 DB default 路由回退，而不是整体降级。
 */
import { describe, expect, it } from 'bun:test';
import { resolveUsableAiTarget } from '@openliri/infra/utils/aiContract/providerFallback';

function makeDeps(models: Record<string, string>, providers: string[]) {
  return {
    router: {
      resolveAsync: async (task: string) => models[task] ?? null,
    },
    registry: {
      getByModel: (model: string) =>
        providers.includes(model) ? `provider:${model}` : undefined,
      getDefaultProvider: () => 'provider:default',
    },
  };
}

describe('resolveUsableAiTarget', () => {
  it('首选模型 Provider 可用 ⇒ 直接使用，不回退', async () => {
    const deps = makeDeps({ quick: 'qwen', default: 'deepseek' }, [
      'qwen',
      'deepseek',
    ]);
    const target = await resolveUsableAiTarget({
      ...deps,
      preferredTask: 'quick',
    });
    expect(target).toMatchObject({
      model: 'qwen',
      provider: 'provider:qwen',
      preferredModel: 'qwen',
      usedFallback: false,
    });
  });

  it('首选模型 Provider 不可用 ⇒ 回退 default 路由与对应 Provider', async () => {
    const deps = makeDeps({ quick: 'qwen', default: 'deepseek' }, ['deepseek']);
    const target = await resolveUsableAiTarget({
      ...deps,
      preferredTask: 'quick',
    });
    expect(target).toMatchObject({
      model: 'deepseek',
      provider: 'provider:deepseek',
      preferredModel: 'qwen',
      usedFallback: true,
    });
  });

  it('allowProviderWithoutModel=false 且无可用路由模型 ⇒ 不返回默认 Provider', async () => {
    const deps = makeDeps({ scheduled: 'qwen', default: 'deepseek' }, []);
    const target = await resolveUsableAiTarget({
      ...deps,
      preferredTask: 'scheduled',
      allowProviderWithoutModel: false,
    });
    expect(target.provider).toBeNull();
    expect(target.model).toBeNull();
  });

  it('默认允许以默认 Provider 兜底（model=null，由 Provider 使用自身默认模型）', async () => {
    const deps = makeDeps({ quick: 'qwen', default: 'deepseek' }, []);
    const target = await resolveUsableAiTarget({
      ...deps,
      preferredTask: 'quick',
    });
    expect(target).toMatchObject({
      model: null,
      provider: 'provider:default',
      usedFallback: true,
    });
  });
});
