/**
 * KernelServiceRegistry A2a 硬化单测
 *
 * 覆盖：重复注册 fail-fast、unregister 后不可解析、owner 权限（非 owner 被拒 / owner 放行 /
 * 内核可注销）、allowAllPlugins 默认 false 时未授权 resolve 被拒。
 *
 * 说明：A2a 阶段插件尚无 `provides` 声明，插件服务由 SdkPluginAdapter 注册/注销的接线
 * 并入 A2b；本文件直接验证注册表契约本身。
 */
import { describe, expect, it } from 'bun:test';
import {
  KernelServiceRegistry,
  KernelServiceId,
  type KernelServiceKey,
} from '@openliri/plugins/api/KernelServiceRegistry';

function expectErrorCode(fn: () => unknown, code: string): void {
  let caught: unknown;
  try {
    fn();
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeDefined();
  expect((caught as { code?: string }).code).toBe(code);
}

describe('KernelServiceRegistry（A2a）', () => {
  it('重复注册同名 key ⇒ fail-fast，且保留首次实例', () => {
    const reg = new KernelServiceRegistry();
    const first = { id: 'first' };
    const second = { id: 'second' };
    reg.register(KernelServiceId.TOOL_API, first);

    expectErrorCode(
      () => reg.register(KernelServiceId.TOOL_API, second),
      'KERNEL_SERVICE_ALREADY_REGISTERED'
    );
    expect(reg.resolveInternal(KernelServiceId.TOOL_API)).toBe(first);
  });

  it('unregister 后 resolve 失败；可重新注册', () => {
    const reg = new KernelServiceRegistry();
    reg.register(KernelServiceId.TOOL_API, { id: 'v1' });

    reg.unregister(KernelServiceId.TOOL_API);
    expect(reg.hasService(KernelServiceId.TOOL_API)).toBe(false);
    expectErrorCode(
      () => reg.resolve(KernelServiceId.TOOL_API),
      'KERNEL_SERVICE_NOT_FOUND'
    );

    reg.register(KernelServiceId.TOOL_API, { id: 'v2' });
    expect(reg.resolve<{ id: string }>(KernelServiceId.TOOL_API).id).toBe('v2');
  });

  it('非 owner 插件调用 unregister 被拒；owner 可注销；内核可注销', () => {
    const reg = new KernelServiceRegistry();
    const pluginKey = 'plugin.plugin-a.greeter' as KernelServiceKey;
    reg.register(pluginKey, { id: 'plugin-owned' }, 'plugin-a');

    expectErrorCode(
      () => reg.unregister(pluginKey, 'plugin-b'),
      'KERNEL_SERVICE_UNREGISTER_DENIED'
    );
    expect(reg.hasService(pluginKey)).toBe(true);

    reg.unregister(pluginKey, 'plugin-a');
    expect(reg.hasService(pluginKey)).toBe(false);

    // 内核注册的服务：插件不可注销，内核可注销
    reg.register(KernelServiceId.PLUGIN_LOADER, { id: 'kernel-owned' });
    expectErrorCode(
      () => reg.unregister(KernelServiceId.PLUGIN_LOADER, 'plugin-a'),
      'KERNEL_SERVICE_UNREGISTER_DENIED'
    );
    reg.unregister(KernelServiceId.PLUGIN_LOADER);
    expect(reg.hasService(KernelServiceId.PLUGIN_LOADER)).toBe(false);
  });

  it('不存在的服务注销为幂等 no-op', () => {
    const reg = new KernelServiceRegistry();
    expect(() => reg.unregister(KernelServiceId.SESSION_MANAGER)).not.toThrow();
  });

  it('allowAllPlugins 默认 false ⇒ 未授权 resolve 被拒；授权后可解析', () => {
    const reg = new KernelServiceRegistry();
    reg.register(KernelServiceId.TOOL_API, { ok: true });

    expectErrorCode(
      () => reg.resolve(KernelServiceId.TOOL_API, 'plugin-unauthorized'),
      'KERNEL_SERVICE_ACCESS_DENIED'
    );

    reg.grantAccess('plugin-ok', [KernelServiceId.TOOL_API]);
    expect(
      reg.resolve<{ ok: boolean }>(KernelServiceId.TOOL_API, 'plugin-ok')
    ).toEqual({
      ok: true,
    });
  });

  it('clear 同时清空服务与 owner 归属', () => {
    const reg = new KernelServiceRegistry();
    const pluginKey = 'plugin.plugin-a.svc' as KernelServiceKey;
    reg.register(pluginKey, { id: 'old' }, 'plugin-a');
    reg.clear();

    reg.register(KernelServiceId.TOOL_API, { id: 'kernel' });
    expectErrorCode(
      () => reg.unregister(KernelServiceId.TOOL_API, 'plugin-a'),
      'KERNEL_SERVICE_UNREGISTER_DENIED'
    );
  });
});
