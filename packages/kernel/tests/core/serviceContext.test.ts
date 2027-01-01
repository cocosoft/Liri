import { describe, expect, it } from 'bun:test';

import {
  ServiceContext,
  defineService,
  type ServicePlugin,
} from '../../src/core/serviceContext';

describe('ServiceContext (K0)', () => {
  const tools = defineService<{ count: number }>('tools');
  const logger = defineService<{ log: string[] }>('logger');

  it('provides services, supports child inheritance, and disposes LIFO', async () => {
    const root = new ServiceContext('root');
    root.provide(tools, { count: 1 });
    const child = new ServiceContext('child', root);
    expect(child.get(tools).count).toBe(1);
    expect(child.has(tools)).toBe(true);

    const order: string[] = [];
    const d1 = root.effect(() => () => {
      order.push('first');
    }, 'first');
    const d2 = root.effect(() => () => {
      order.push('second');
    }, 'second');
    await d1();
    await d2();
    expect(order).toEqual(['first', 'second']);
    await root.dispose();
    expect(root.has(tools)).toBe(false);
  });

  it('mounts plugins with inject validation, effects and rollback', async () => {
    const root = new ServiceContext('root');
    root.provide(logger, { log: [] });
    const registered: string[] = [];
    const plugin: ServicePlugin<{ name: string }> = {
      name: 'demo',
      inject: [logger],
      apply(ctx, config) {
        ctx.provide(tools, { count: 7 });
        ctx.on('demo/event', (value) => {
          registered.push(String(value));
        });
        ctx.effect(() => () => {
          registered.push(`dispose:${config.name}`);
        }, 'cleanup');
        return () => {
          registered.push('apply-disposer');
        };
      },
    };
    const dispose = await root.mount(plugin, { name: 'a' });
    root.emit('demo/event', 'x');
    expect(registered).toEqual(['x']);
    await dispose();
    expect(registered).toEqual(['x', 'apply-disposer', 'dispose:a']);

    const missing: ServicePlugin = { name: 'missing', inject: [tools], apply() {} };
    await expect(root.mount(missing, undefined)).rejects.toThrow(/missing service/);

    const failing: ServicePlugin = {
      name: 'failing',
      inject: [logger],
      apply(ctx) {
        ctx.provide(tools, { count: 2 });
        throw new Error('boom');
      },
    };
    await expect(root.mount(failing, undefined)).rejects.toThrow('boom');
    expect(root.has(tools)).toBe(false);
  });

  it('supports emit/parallel/serial/bail/waterfall dispatch modes', async () => {
    const ctx = new ServiceContext('events');
    const seen: string[] = [];
    ctx.on('e', (v) => seen.push(`a:${String(v)}`));
    ctx.on('e', (v) => seen.push(`b:${String(v)}`), { prepend: true });
    ctx.emit('e', 1);
    expect(seen).toEqual(['b:1', 'a:1']);

    const serialResults = await ctx.serial('s', 2);
    expect(serialResults).toEqual([]);
    const off1 = ctx.on('s', (v) => `x${String(v)}`);
    const off2 = ctx.on('s', (v) => `y${String(v)}`);
    expect(await ctx.serial('s', 2)).toEqual(['x2', 'y2']);
    off1();
    off2();

    ctx.on('bail', () => undefined);
    ctx.on('bail', () => 'stopped');
    ctx.on('bail', () => 'later');
    expect(ctx.bail<string>('bail')).toBe('stopped');

    ctx.on('w', async (value, next) => {
      const continueWaterfall = next as (replacement?: string) => Promise<string>;
      return continueWaterfall(`[${String(value)}]`);
    });
    ctx.on('w', (value) => `${String(value)}!`);
    expect(await ctx.waterfall('w', 'hi')).toBe('[hi]!');
  });
});
