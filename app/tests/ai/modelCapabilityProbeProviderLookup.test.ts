// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * Issue #162：能力探测必须用 providerType 经 getByType 解析 DB 同步的 `db:<uuid>` Provider，
 * 不得调用会抛异常的 get(providerType)。
 */
import { describe, expect, it } from 'bun:test';
import { ProviderRegistry } from '../../src/ai/providers/ProviderRegistry';
import type { AIProvider } from '../../src/ai/providers/AIProvider';
import {
  ModelCapabilityProbe,
  resolveProbeProvider,
} from '../../src/ai/services/ModelCapabilityProbe';

function makeProbeableProvider(id: string): AIProvider {
  return {
    id,
    displayName: 'Ollama',
    probeCapabilities: async () => ({
      tool_use: true,
      vision: false,
    }),
  } as unknown as AIProvider;
}

describe('ModelCapabilityProbe Provider 定位（Issue #162）', () => {
  it('通过 providerType 别名解析 db:uuid 注册的 Provider', () => {
    const registry = new ProviderRegistry();
    registry.register(makeProbeableProvider('db:provider-uuid'));
    registry.setProviderTypeAlias('ollama', 'db:provider-uuid');
    registry.setModelMappings(new Map([['qwen3-vl:latest', 'ollama']]));

    const resolved = resolveProbeProvider('qwen3-vl:latest', registry);
    expect(resolved.providerType).toBe('ollama');
    expect(resolved.provider?.id).toBe('db:provider-uuid');
  });

  it('probe 使用 getByType 完成静态探测（不因 get(providerType) 抛错）', async () => {
    const registry = new ProviderRegistry();
    registry.register(makeProbeableProvider('db:provider-uuid'));
    registry.setProviderTypeAlias('ollama', 'db:provider-uuid');
    registry.setModelMappings(new Map([['qwen3-vl:latest', 'ollama']]));

    const probe = new ModelCapabilityProbe({
      syncProviders: async () => 1,
      registry,
    });
    const result = await probe.probe('qwen3-vl:latest');

    expect(result.providerType).toBe('ollama');
    expect(result.method).toBe('static');
    expect(result.tool_use).toBe(true);
    expect(result.vision).toBe(false);
  });

  it('模型映射存在但 Provider 未注册：返回 failed 并保留 providerType，不抛错', async () => {
    const registry = new ProviderRegistry();
    registry.setModelMappings(new Map([['orphan-model', 'openai']]));

    const probe = new ModelCapabilityProbe({
      syncProviders: async () => 0,
      registry,
    });
    const result = await probe.probe('orphan-model');

    expect(result.providerType).toBe('openai');
    expect(result.method).toBe('failed');
    expect(result.tool_use).toBe('unknown');
    expect(result.vision).toBe('unknown');
  });
});
