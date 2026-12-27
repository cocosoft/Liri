// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * Issue #209：POST /v1/models/test 的 Provider 定位必须兼容 DB UUID（db:<uuid> 注册 key）、
 * 直接 id、providerType 与仅 modelId（模型→Provider 映射）。
 */
import { describe, expect, it } from 'bun:test';
import { ProviderRegistry } from '../../src/ai/providers/ProviderRegistry';
import type { AIProvider } from '../../src/ai/providers/AIProvider';
import { resolveModelTestProvider } from '../../src/ai/api/ModelRuntimeAPI';

function makeProvider(id: string): AIProvider {
  return { id, displayName: 'Fake' } as unknown as AIProvider;
}

describe('resolveModelTestProvider（Issue #209）', () => {
  it('DB UUID ⇒ 通过 db:<uuid> 注册 key 解析', () => {
    const registry = new ProviderRegistry();
    const provider = makeProvider('db:provider-1');
    registry.register(provider);

    expect(resolveModelTestProvider('provider-1', 'm-1', registry)).toBe(
      provider
    );
  });

  it('providerType ⇒ 通过 getByType 别名解析', () => {
    const registry = new ProviderRegistry();
    const provider = makeProvider('db:provider-2');
    registry.register(provider);
    registry.setProviderTypeAlias('openai', 'db:provider-2');

    expect(resolveModelTestProvider('openai', undefined, registry)).toBe(
      provider
    );
  });

  it('仅 modelId ⇒ 通过模型→Provider 映射 getByModel 解析', () => {
    const registry = new ProviderRegistry();
    const provider = makeProvider('db:provider-3');
    registry.register(provider);
    registry.setProviderTypeAlias('openai', 'db:provider-3');
    registry.setModelMappings(new Map([['m-mapped', 'openai']]));

    expect(resolveModelTestProvider(undefined, 'm-mapped', registry)).toBe(
      provider
    );
  });

  it('直接 id 兼容（legacy）', () => {
    const registry = new ProviderRegistry();
    const provider = makeProvider('openai');
    registry.register(provider);

    expect(resolveModelTestProvider('openai', undefined, registry)).toBe(
      provider
    );
  });

  it('未知模型/Provider 返回 undefined', () => {
    const registry = new ProviderRegistry();
    expect(
      resolveModelTestProvider('missing', 'missing-model', registry)
    ).toBeUndefined();
    expect(
      resolveModelTestProvider(undefined, undefined, registry)
    ).toBeUndefined();
  });
});
