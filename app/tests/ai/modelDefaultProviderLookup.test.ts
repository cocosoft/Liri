// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * Issue #273：PUT /v1/models/default 必须把 DB Provider UUID 解析为
 * ProviderRegistry 的注册 key（db:<uuid> / 直接 id / providerType 别名）。
 */
import { describe, expect, it } from 'bun:test';
import { ProviderRegistry } from '../../src/ai/providers/ProviderRegistry';
import type { AIProvider } from '../../src/ai/providers/AIProvider';
import { resolveDefaultProviderRegistryId } from '../../src/ai/api/ModelRuntimeAPI';

function makeProvider(id: string): AIProvider {
  return { id, displayName: 'Fake' } as unknown as AIProvider;
}

describe('resolveDefaultProviderRegistryId（Issue #273）', () => {
  it('DB UUID ⇒ 通过 getRegistryId 映射到 db:<uuid>', () => {
    const registry = new ProviderRegistry();
    registry.register(makeProvider('db:provider-1'));

    expect(
      resolveDefaultProviderRegistryId(
        'provider-1',
        registry,
        () => 'db:provider-1'
      )
    ).toBe('db:provider-1');
  });

  it('DB UUID ⇒ 无映射时通过 db:<uuid> 注册 key 命中', () => {
    const registry = new ProviderRegistry();
    registry.register(makeProvider('db:provider-2'));

    expect(resolveDefaultProviderRegistryId('provider-2', registry)).toBe(
      'db:provider-2'
    );
  });

  it('直接 id 兼容', () => {
    const registry = new ProviderRegistry();
    registry.register(makeProvider('openai'));

    expect(resolveDefaultProviderRegistryId('openai', registry)).toBe('openai');
  });

  it('providerType ⇒ 通过 getByType 别名解析为注册 id', () => {
    const registry = new ProviderRegistry();
    registry.register(makeProvider('db:provider-3'));
    registry.setProviderTypeAlias('ollama', 'db:provider-3');

    expect(resolveDefaultProviderRegistryId('ollama', registry)).toBe(
      'db:provider-3'
    );
  });

  it('未知 Provider 返回 undefined', () => {
    const registry = new ProviderRegistry();
    expect(
      resolveDefaultProviderRegistryId('missing', registry)
    ).toBeUndefined();
  });
});
