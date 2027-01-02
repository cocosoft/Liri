/**
 * #2975：子代理模型 Provider 选择守卫（直调 / SubAgentEngine 共用）。
 */
import { describe, expect, test } from 'bun:test';
import type { AIProvider } from '@openliri/infra/utils/aiContract';
import type { AiProviderRegistryLike } from '@openliri/infra/utils/aiContract/runtimePort';
import { selectAgentModelProvider } from '@openliri/tool-agent/AgentTool/agentModelSelection';

const routeProvider = {
  id: 'route-provider',
  displayName: 'Route Provider',
} as unknown as AIProvider;
const overrideProvider = {
  id: 'override-provider',
  displayName: 'Override Provider',
} as unknown as AIProvider;

function makeRegistry(options: {
  overrideAvailable?: boolean;
  overrideMapping?: { providerType: string; label?: string };
}): AiProviderRegistryLike {
  return {
    get: () => routeProvider,
    getByModel: (model: string) =>
      model === 'route-model'
        ? routeProvider
        : model === 'override-model' && options.overrideAvailable
          ? overrideProvider
          : undefined,
    getDefaultProvider: () => routeProvider,
    resolveModelToProviderId: (model: string) =>
      model === 'override-model'
        ? (options.overrideMapping?.providerType ?? 'openai')
        : undefined,
    getModelProviderLabel: (model: string) =>
      model === 'override-model' ? options.overrideMapping?.label : undefined,
  };
}

describe('#2975 selectAgentModelProvider', () => {
  test('覆盖模型命中 Provider ⇒ 使用覆盖模型与对应 Provider', () => {
    const selection = selectAgentModelProvider({
      registry: makeRegistry({ overrideAvailable: true }),
      modelOverride: 'override-model',
      routeModel: 'route-model',
    });
    expect(selection.provider).toBe(overrideProvider);
    expect(selection.model).toBe('override-model');
    expect(selection.failure).toBeUndefined();
  });

  test('覆盖模型有归属映射但供应商不可用 ⇒ 可读失败，绝不回退到路由 Provider', () => {
    const selection = selectAgentModelProvider({
      registry: makeRegistry({
        overrideMapping: { providerType: 'openai', label: 'OpenAI' },
      }),
      modelOverride: 'override-model',
      routeModel: 'route-model',
    });
    expect(selection.provider).toBeUndefined();
    expect(selection.model).toBeUndefined();
    expect(selection.failure?.code).toBe('AI_CRED_1001');
    expect(selection.failure?.message).toContain('OpenAI');
    expect(selection.failure?.message).toContain('override-model');
  });

  test('覆盖模型无归属映射 ⇒ 无法证明供应商支持，直接失败而非回退路由 Provider', () => {
    const selection = selectAgentModelProvider({
      registry: makeRegistry({}),
      modelOverride: 'native-only-model',
      routeModel: 'route-model',
    });
    expect(selection.provider).toBeUndefined();
    expect(selection.model).toBeUndefined();
    expect(selection.failure?.code).toBe('AI_CRED_1001');
    expect(selection.failure?.message).toContain('native-only-model');
    expect(selection.failure?.message).toContain('归属映射');
  });

  test('空/空白覆盖视为未指定 ⇒ 使用路由模型', () => {
    const selection = selectAgentModelProvider({
      registry: makeRegistry({}),
      modelOverride: '   ',
      routeModel: 'route-model',
    });
    expect(selection.provider).toBe(routeProvider);
    expect(selection.model).toBe('route-model');
    expect(selection.failure).toBeUndefined();
  });
});
