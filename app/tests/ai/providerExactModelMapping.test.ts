// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * Issue #387：同类型多 Provider 时，强绑定模型的精确 Provider 映射优先于
 * providerType 别名（别名只指向最后同步的同类型实例）。
 */
import { describe, expect, it } from 'bun:test';
import { readFileSync } from 'node:fs';
import { ProviderRegistry } from '../../src/ai/providers/ProviderRegistry';
import type { AIProvider } from '../../src/ai/providers/AIProvider';
import { resolveProbeProvider } from '../../src/ai/services/ModelCapabilityProbe';

function makeProvider(id: string): AIProvider {
  return { id, displayName: `Fake-${id}` } as unknown as AIProvider;
}

describe('模型→Provider 精确映射（Issue #387）', () => {
  it('精确映射优先于 providerType 别名；未注册精确映射不回退同类型其他实例', () => {
    const registry = new ProviderRegistry();
    const p1 = makeProvider('db:p1');
    const p2 = makeProvider('db:p2');
    registry.register(p1);
    registry.register(p2);
    registry.setProviderTypeAlias('custom', 'db:p2');
    registry.setModelMappings(new Map([['shared-model', 'custom']]));

    // 旧行为：无精确映射时走别名（最后同步的同类型实例）
    expect(registry.getByModel('shared-model')).toBe(p2);

    registry.setModelRegistryMappings(new Map([['shared-model', 'db:p1']]));
    expect(registry.getByModel('shared-model')).toBe(p1);
    expect(registry.resolveModelToProviderId('shared-model')).toBe('custom');

    // 精确映射命中但 Provider 未注册 ⇒ undefined，不误回退到 p2
    registry.setModelRegistryMappings(new Map([['lost-model', 'db:gone']]));
    registry.setModelMappings(
      new Map([
        ['lost-model', 'custom'],
        ['shared-model', 'custom'],
      ])
    );
    expect(registry.getByModel('lost-model')).toBeUndefined();
  });

  it('resolveProbeProvider 优先 getByModel，缺失时回退 getByType', () => {
    const p1 = makeProvider('db:p1');
    const p2 = makeProvider('db:p2');
    const exact = resolveProbeProvider('shared-model', {
      resolveModelToProviderId: () => 'custom',
      getByType: () => p2,
      getByModel: () => p1,
    });
    expect(exact.provider).toBe(p1);
    expect(exact.providerType).toBe('custom');

    const fallback = resolveProbeProvider('shared-model', {
      resolveModelToProviderId: () => 'custom',
      getByType: () => p2,
    });
    expect(fallback.provider).toBe(p2);
  });

  it('ProviderSyncService 精确映射与 Registry 接线存在', () => {
    const syncSrc = readFileSync(
      new URL('../../src/ai/providers/ProviderSyncService.ts', import.meta.url),
      'utf8'
    );
    const start = syncSrc.indexOf('async function syncModelToProviderMappings');
    expect(start).toBeGreaterThan(-1);
    const end = syncSrc.indexOf('findMissingCredentialProvider', start);
    const block = syncSrc.slice(start, end);
    expect(block).toContain('registryIdById');
    expect(block).toContain('setModelRegistryMappings(');

    const regSrc = readFileSync(
      new URL('../../src/ai/providers/ProviderRegistry.ts', import.meta.url),
      'utf8'
    );
    expect(regSrc).toContain('modelToRegistryId');
    expect(regSrc).toContain('setModelRegistryMappings(');
  });
});
