/**
 * KernelServiceRegistry A2b 单测：开放服务键 + 归属校验 + 命名空间授权 + 注销事件
 */
import { describe, expect, it } from 'bun:test';
import {
  KernelServiceRegistry,
  KernelServiceId,
  type KernelServiceKey,
  type ServiceUnregisteredEvent,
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

describe('KernelServiceRegistry 命名空间（A2b）', () => {
  it('自定义 kernel.* 键可由内核注册/解析/注销', () => {
    const reg = new KernelServiceRegistry();
    const key = 'kernel.custom' as KernelServiceKey;
    reg.register(key, { ok: true });
    expect(reg.hasService(key)).toBe(true);
    expect(reg.resolveInternal<{ ok: boolean }>(key)).toEqual({ ok: true });
    expect(reg.getRegisteredServices()).toContain(key);
    reg.unregister(key);
    expect(reg.hasService(key)).toBe(false);
  });

  it('plugin.* 必须声明 owner 且位于自身命名空间 plugin.<owner>.<name>', () => {
    const reg = new KernelServiceRegistry();
    const key = 'plugin.acme.greeter' as KernelServiceKey;

    // 缺 owner
    expectErrorCode(
      () => reg.register(key, { greet: () => 'hi' }),
      'KERNEL_SERVICE_OWNER_REQUIRED'
    );
    // 跨插件命名空间
    expectErrorCode(
      () => reg.register(key, { greet: () => 'hi' }, 'other'),
      'KERNEL_SERVICE_NAMESPACE_DENIED'
    );
    // 插件不得注册 kernel.*
    expectErrorCode(
      () => reg.register('kernel.custom' as KernelServiceKey, {}, 'acme'),
      'KERNEL_SERVICE_KERNEL_NAMESPACE_FORBIDDEN'
    );
    // 非法前缀
    expectErrorCode(
      () => reg.register('foo.bar' as KernelServiceKey, {}, 'acme'),
      'KERNEL_SERVICE_INVALID_KEY'
    );

    reg.register(key, { greet: () => 'hi' }, 'acme');
    expect(reg.resolveInternal<{ greet: () => string }>(key)?.greet()).toBe(
      'hi'
    );

    // 同名键：另一插件不得抢注；同 owner 重复注册 fail-fast
    expectErrorCode(
      () => reg.register(key, {}, 'other'),
      'KERNEL_SERVICE_NAMESPACE_DENIED'
    );
    expectErrorCode(
      () => reg.register(key, {}, 'acme'),
      'KERNEL_SERVICE_ALREADY_REGISTERED'
    );
  });

  it('命名空间通配授权：plugin.acme.* / kernel.api.* 生效，其他命名空间仍被拒', () => {
    const reg = new KernelServiceRegistry();
    const acmeKey = 'plugin.acme.greeter' as KernelServiceKey;
    const otherKey = 'plugin.other.greeter' as KernelServiceKey;
    reg.register(acmeKey, { ok: 'acme' }, 'acme');
    reg.register(otherKey, { ok: 'other' }, 'other');
    reg.register(KernelServiceId.TOOL_API, { ok: 'tool' });

    reg.grantAccess('consumer', ['plugin.acme.*', 'kernel.api.*']);

    expect(reg.hasAccess('consumer', acmeKey)).toBe(true);
    expect(
      reg.hasAccess('consumer', 'plugin.acme.anything' as KernelServiceKey)
    ).toBe(true);
    expect(reg.hasAccess('consumer', KernelServiceId.TOOL_API)).toBe(true);
    expect(reg.hasAccess('consumer', otherKey)).toBe(false);

    expect(reg.resolve(acmeKey, 'consumer')).toEqual({ ok: 'acme' });
    expect(reg.resolve(KernelServiceId.TOOL_API, 'consumer')).toEqual({
      ok: 'tool',
    });
    expectErrorCode(
      () => reg.resolve(otherKey, 'consumer'),
      'KERNEL_SERVICE_ACCESS_DENIED'
    );

    expect(reg.getAuthorizedPlugins(acmeKey)).toContain('consumer');
    expect(reg.getAuthorizedPlugins(otherKey)).not.toContain('consumer');
  });

  it('unregister 发射 SERVICE_UNREGISTERED（携带 owner 与键）', () => {
    const reg = new KernelServiceRegistry();
    const key = 'plugin.acme.greeter' as KernelServiceKey;
    const events: ServiceUnregisteredEvent[] = [];
    reg.on(KernelServiceRegistry.SERVICE_UNREGISTERED, (e) =>
      events.push(e as ServiceUnregisteredEvent)
    );
    reg.register(key, {}, 'acme');
    reg.unregister(key, 'acme');
    expect(events).toHaveLength(1);
    expect(events[0]!.serviceId).toBe(key);
    expect(events[0]!.ownerPluginId).toBe('acme');
  });
});
