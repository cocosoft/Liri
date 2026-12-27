/**
 * A2b 端到端：插件 provides → 另一插件 inject；提供方注销后依赖方停用并挂起，重新提供后自动激活。
 *
 * 同时覆盖 SDK manifest `provides` 校验与 SdkPluginAdapter 声明/归属校验。
 */
import { describe, expect, it, beforeEach, afterEach } from 'bun:test';
import { PluginHost } from '@openliri/plugins/host/PluginHost';
import type { PluginHostPorts } from '@openliri/plugins/host/pluginHostPorts';
import {
  getKernelServiceRegistry,
  resetKernelServiceRegistry,
  type KernelServiceKey,
} from '@openliri/plugins/api/KernelServiceRegistry';
import { SdkPluginAdapter } from '@openliri/plugins/core/SdkPluginAdapter';
import {
  createPlugin,
  validatePluginManifest,
  type PluginManifest,
} from '@modules/plugin-sdk';

const SERVICE_KEY = 'plugin.acme.greeter' as KernelServiceKey;

const stubPorts: PluginHostPorts = {
  bundled: { scan: () => [] },
  skillsFallback: {
    createFallbackLoader: () => () => undefined,
    attachPluginRegistry: () => {},
  },
  python: {
    create: async () => {
      throw new Error('python runtime not used in this test');
    },
    resolveConfig: () => null,
  },
};

async function waitFor(
  condition: () => boolean,
  timeoutMs = 2000
): Promise<void> {
  const start = Date.now();
  while (!condition()) {
    if (Date.now() - start > timeoutMs) {
      throw new Error('waitFor timeout');
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

function makeProvider(version = '1.0.0') {
  return createPlugin({
    id: 'acme',
    name: 'Acme',
    version,
    description: 'provider plugin',
    author: 'test',
    category: 'other',
    provides: [SERVICE_KEY],
    activate: (ctx) => {
      ctx.provide?.(SERVICE_KEY, {
        version,
        greet: () => `hi-${version}`,
      });
    },
  });
}

function makeConsumer(state: {
  activations: number;
  deactivations: number;
  injected?: { greet: () => string };
}) {
  return createPlugin({
    id: 'consumer',
    name: 'Consumer',
    version: '1.0.0',
    description: 'consumer plugin',
    author: 'test',
    category: 'other',
    dependencies: ['acme'],
    inject: [SERVICE_KEY],
    activate: (ctx) => {
      state.activations++;
      state.injected = ctx.services?.get<{ greet: () => string }>(SERVICE_KEY);
    },
    deactivate: () => {
      state.deactivations++;
    },
  });
}

describe('插件 provides ↔ inject（A2b）', () => {
  let host: PluginHost;

  beforeEach(() => {
    resetKernelServiceRegistry();
    host = new PluginHost({}, {}, stubPorts);
  });

  afterEach(async () => {
    await host.destroy();
    resetKernelServiceRegistry();
  });

  it('B 先注册挂起 → A 提供后注入成功 → A 注销后 B 停用挂起 → 重新提供后自动激活', async () => {
    const state: {
      activations: number;
      deactivations: number;
      injected?: { greet: () => string };
    } = { activations: 0, deactivations: 0 };

    await host.registerPluginFromSDK(makeConsumer(state));
    expect(host.getPendingSdkPlugins().map((p) => p.pluginId)).toContain(
      'consumer'
    );
    expect(state.injected).toBeUndefined();

    await host.registerPluginFromSDK(makeProvider('1.0.0'));
    await waitFor(() => state.activations === 1);
    expect(state.injected?.greet()).toBe('hi-1.0.0');
    expect(host.getPendingSdkPlugins()).toHaveLength(0);

    const registry = getKernelServiceRegistry();
    expect(registry.resolve(SERVICE_KEY, 'consumer')).toEqual(state.injected);
    expect(() => registry.resolve(SERVICE_KEY, 'intruder')).toThrow();

    // 提供方注销 ⇒ 服务不可解析；消费方被停用并进入挂起队列
    await host.unregisterPluginFromSDK('acme');
    await waitFor(
      () =>
        state.deactivations === 1 &&
        host.getPendingSdkPlugins().some((p) => p.pluginId === 'consumer')
    );
    expect(registry.hasService(SERVICE_KEY)).toBe(false);
    expect(registry.resolveInternal(SERVICE_KEY)).toBeUndefined();
    const pending = host
      .getPendingSdkPlugins()
      .find((p) => p.pluginId === 'consumer');
    expect(pending?.missing).toContain(SERVICE_KEY);

    // 重新注册提供方 ⇒ 消费方自动重激活并拿到新实例
    await host.registerPluginFromSDK(makeProvider('2.0.0'));
    await waitFor(
      () => state.activations === 2 && host.getPendingSdkPlugins().length === 0
    );
    expect(state.injected?.greet()).toBe('hi-2.0.0');
  });

  it('destroy 逆序注销已激活 SDK 插件', async () => {
    const state = { activations: 0, deactivations: 0 };
    await host.registerPluginFromSDK(makeConsumer(state));
    await host.registerPluginFromSDK(makeProvider());
    await waitFor(() => state.activations === 1);
    await host.destroy();
    expect(state.deactivations).toBeGreaterThanOrEqual(1);
  });

  it('挂起中的 SDK 插件注销后不再被自动激活', async () => {
    const state = { activations: 0, deactivations: 0 };
    await host.registerPluginFromSDK(makeConsumer(state));
    expect(
      host.getPendingSdkPlugins().some((p) => p.pluginId === 'consumer')
    ).toBe(true);
    await host.unregisterPluginFromSDK('consumer');
    expect(
      host.getPendingSdkPlugins().some((p) => p.pluginId === 'consumer')
    ).toBe(false);

    await host.registerPluginFromSDK(makeProvider());
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(state.activations).toBe(0);
  });

  it('重试激活失败保留挂起条目并返回 false', async () => {
    const failing = createPlugin({
      id: 'failing-consumer',
      name: 'Failing Consumer',
      version: '1.0.0',
      description: 'failing consumer',
      author: 'test',
      category: 'other',
      dependencies: ['acme'],
      inject: [SERVICE_KEY],
      activate: () => {
        throw new Error('activate boom');
      },
    });
    await host.registerPluginFromSDK(failing);
    await host.registerPluginFromSDK(makeProvider());
    await waitFor(
      () =>
        host
          .getPendingSdkPlugins()
          .find((p) => p.pluginId === 'failing-consumer')?.timedOut === true,
      300
    );

    expect(
      host
        .getRegistry()
        .getAllPlugins()
        .some((p) => p.id === 'failing-consumer')
    ).toBe(false);
    const retried = await host.retryPendingSdkPlugin('failing-consumer');
    expect(retried).toBe(false);
    const pending = host
      .getPendingSdkPlugins()
      .find((p) => p.pluginId === 'failing-consumer');
    expect(pending?.timedOut).toBe(true);
    expect(
      host
        .getRegistry()
        .getAllPlugins()
        .some((p) => p.id === 'failing-consumer')
    ).toBe(false);
  });

  it('部分服务注册后挂起列表仅显示仍缺失的服务', async () => {
    const secondKey = 'plugin.acme.secondary' as KernelServiceKey;
    const consumer = createPlugin({
      id: 'consumer-partial',
      name: 'Consumer Partial',
      version: '1.0.0',
      description: 'partial consumer',
      author: 'test',
      category: 'other',
      dependencies: ['acme'],
      inject: [SERVICE_KEY, secondKey],
      activate: () => {},
    });
    await host.registerPluginFromSDK(consumer);
    expect(
      host.getPendingSdkPlugins().find((p) => p.pluginId === 'consumer-partial')
        ?.missing
    ).toEqual([SERVICE_KEY, secondKey]);

    await host.registerPluginFromSDK(makeProvider());
    await waitFor(
      () =>
        host
          .getPendingSdkPlugins()
          .find((p) => p.pluginId === 'consumer-partial')?.missing.length === 1,
      300
    );
    expect(
      host.getPendingSdkPlugins().find((p) => p.pluginId === 'consumer-partial')
        ?.missing
    ).toEqual([secondKey]);
  });

  it('SdkPluginAdapter：未声明 provide 被拒；命名空间不匹配被拒；释放后注销', () => {
    const registry = getKernelServiceRegistry();
    const adapter = new SdkPluginAdapter(registry);
    const plugin = createPlugin({
      id: 'acme',
      name: 'Acme',
      version: '1.0.0',
      description: 'x',
      author: 'test',
      category: 'other',
      provides: [SERVICE_KEY, 'plugin.other.wrong'],
    });

    let undeclared: unknown;
    try {
      adapter.provideService(plugin, 'plugin.acme.other', {});
    } catch (error) {
      undeclared = error;
    }
    expect((undeclared as { code?: string }).code).toBe(
      'PLUGIN_SERVICE_NOT_DECLARED'
    );

    let wrongNamespace: unknown;
    try {
      adapter.provideService(plugin, 'plugin.other.wrong', {});
    } catch (error) {
      wrongNamespace = error;
    }
    expect((wrongNamespace as { code?: string }).code).toBe(
      'KERNEL_SERVICE_NAMESPACE_DENIED'
    );

    const instance = { greet: () => 'ok' };
    adapter.provideService(plugin, SERVICE_KEY, instance);
    expect(registry.resolveInternal(SERVICE_KEY)).toBe(instance);
    adapter.releaseProvidedServices('acme');
    expect(registry.hasService(SERVICE_KEY)).toBe(false);
  });

  it('PluginManifest 校验：provides 必须为字符串数组', () => {
    const base = {
      id: 'acme',
      name: 'Acme',
      version: '1.0.0',
      description: '',
      author: '',
      type: 'tool',
      main: 'index.js',
    };
    expect(
      validatePluginManifest({
        ...base,
        provides: ['plugin.acme.greeter'],
      } as PluginManifest).valid
    ).toBe(true);
    const invalid = validatePluginManifest({
      ...base,
      provides: 'plugin.acme.greeter',
    } as unknown as PluginManifest);
    expect(invalid.valid).toBe(false);
    expect(
      invalid.errors.some((e) => e.code === 'INVALID_PROVIDES_FIELD')
    ).toBe(true);
  });
});
