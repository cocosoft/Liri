/**
 * A3 — EventBus.waterfall 可改写链语义测试
 *
 * 契约见 `.trae/specs/eventbus-semantics.md` §7：
 * 顺序/改写/短路/异常 fail-closed 与 fail-open/超时/无监听器直通/禁止重入/与 publish 隔离。
 */
import { describe, it, expect } from 'bun:test';
import { EventBusImpl } from '@openliri/kernel/events/EventBus.js';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe('A3 EventBus.waterfall', () => {
  it('无监听器 ⇒ 直通返回原值（同一引用）', async () => {
    const bus = new EventBusImpl();
    const value = { a: 1 };
    await expect(bus.waterfall('none', value)).resolves.toBe(value);
  });

  it('按优先级升序执行并逐级改写（同优先级保持订阅序）', async () => {
    const bus = new EventBusImpl();
    const order: string[] = [];
    bus.onWaterfall<string>(
      'chain',
      async (value, next) => {
        order.push('b');
        return next(`${value}-b`);
      },
      { priority: 10 }
    );
    bus.onWaterfall<string>(
      'chain',
      async (value, next) => {
        order.push('a');
        return next(`${value}-a`);
      },
      { priority: -1 }
    );
    bus.onWaterfall<string>('chain', async (value, next) => {
      order.push('mid1');
      return next(`${value}-mid1`);
    });
    bus.onWaterfall<string>('chain', async (value, next) => {
      order.push('mid2');
      return next(`${value}-mid2`);
    });

    const result = await bus.waterfall('chain', 'start');
    expect(order).toEqual(['a', 'mid1', 'mid2', 'b']);
    expect(result).toBe('start-a-mid1-mid2-b');
  });

  it('不调用 next ⇒ 短路，返回值即最终值，后续不执行', async () => {
    const bus = new EventBusImpl();
    let secondRan = false;
    bus.onWaterfall<string>('short', () => 'short-circuited');
    bus.onWaterfall<string>('short', async (value, next) => {
      secondRan = true;
      return next(value);
    });

    const result = await bus.waterfall('short', 'input');
    expect(result).toBe('short-circuited');
    expect(secondRan).toBe(false);
  });

  it('failClosed=false（默认）：抛错降级为原值继续后续处理器', async () => {
    const bus = new EventBusImpl();
    bus.onWaterfall<string>('open', () => {
      throw new Error('boom');
    });
    bus.onWaterfall<string>('open', async (value, next) => {
      return next(`${value}!`);
    });

    const result = await bus.waterfall('open', 'v');
    expect(result).toBe('v!');
  });

  it('failClosed=true：抛错即整链失败，后续不执行', async () => {
    const bus = new EventBusImpl();
    let secondRan = false;
    bus.onWaterfall<string>('closed', () => {
      throw new Error('boom');
    });
    bus.onWaterfall<string>('closed', async (value, next) => {
      secondRan = true;
      return next(value);
    });

    await expect(
      bus.waterfall('closed', 'v', { failClosed: true })
    ).rejects.toThrow('boom');
    expect(secondRan).toBe(false);
  });

  it('超时：failClosed=true 拒绝；failClosed=false 降级为原值', async () => {
    const bus = new EventBusImpl();
    bus.onWaterfall<string>('slow', async (value, next) => {
      await sleep(80);
      return next(value);
    });

    await expect(
      bus.waterfall('slow', 'v', { failClosed: true, timeoutMs: 5 })
    ).rejects.toThrow(/timed out/);
    await expect(
      bus.waterfall('slow', 'v', { failClosed: false, timeoutMs: 5 })
    ).resolves.toBe('v');
  });

  it('超时（fail-open）后迟到 handler 的 next 不再执行后续处理器', async () => {
    const bus = new EventBusImpl();
    let secondRan = false;
    bus.onWaterfall<string>('slow-open-chain', async (value, next) => {
      await sleep(40);
      return next(`${value}-1`);
    });
    bus.onWaterfall<string>('slow-open-chain', async (value, next) => {
      secondRan = true;
      return next(`${value}-2`);
    });

    const result = await bus.waterfall('slow-open-chain', 'v', {
      failClosed: false,
      timeoutMs: 5,
    });
    expect(result).toBe('v');

    await sleep(60);
    expect(secondRan).toBe(false);
  });

  it('超时（fail-closed）后迟到 handler 的 next 不再执行后续处理器', async () => {
    const bus = new EventBusImpl();
    let secondRan = false;
    bus.onWaterfall<string>('slow-closed-chain', async (value, next) => {
      await sleep(40);
      return next(`${value}-1`);
    });
    bus.onWaterfall<string>('slow-closed-chain', async (value, next) => {
      secondRan = true;
      return next(`${value}-2`);
    });

    await expect(
      bus.waterfall('slow-closed-chain', 'v', {
        failClosed: true,
        timeoutMs: 5,
      })
    ).rejects.toThrow(/timed out/);

    await sleep(60);
    expect(secondRan).toBe(false);
  });

  it('timeoutMs 为 Infinity/超大有限值时不因 setTimeout 溢出立即误超时', async () => {
    const bus = new EventBusImpl();
    let completed = false;
    bus.onWaterfall<string>('long-timeout', async (value, next) => {
      await sleep(20);
      completed = true;
      return next(`${value}!`);
    });

    await expect(
      bus.waterfall('long-timeout', 'v', {
        timeoutMs: Infinity,
        failClosed: true,
      })
    ).resolves.toBe('v!');
    expect(completed).toBe(true);

    const bus2 = new EventBusImpl();
    bus2.onWaterfall<string>('huge-timeout', async (value, next) =>
      next(`${value}+`)
    );
    await expect(
      bus2.waterfall('huge-timeout', 'x', {
        timeoutMs: Number.MAX_SAFE_INTEGER,
        failClosed: true,
      })
    ).resolves.toBe('x+');
  });

  it('禁止同 event 链内重入（即便 failClosed=false 也抛错）', async () => {
    const bus = new EventBusImpl();
    bus.onWaterfall<string>('loop', async (value) => {
      return bus.waterfall('loop', value);
    });

    await expect(bus.waterfall('loop', 'v')).rejects.toThrow(/Reentrant/);
  });

  it('并发的独立 waterfall 调用（同 event）互不阻塞，均成功返回', async () => {
    const bus = new EventBusImpl();
    bus.onWaterfall<string>('concurrent', async (value, next) => {
      await sleep(20);
      return next(`${value}!`);
    });

    const [r1, r2] = await Promise.all([
      bus.waterfall('concurrent', 'a'),
      bus.waterfall('concurrent', 'b'),
    ]);

    expect(r1).toBe('a!');
    expect(r2).toBe('b!');
  });

  it('与 publish/subscribe 监听器隔离（互不调用）', async () => {
    const bus = new EventBusImpl();
    let publishListenerCalled = false;
    let waterfallHandlerCalled = false;
    bus.subscribe('mixed', () => {
      publishListenerCalled = true;
    });
    bus.onWaterfall<string>('mixed', async (value, next) => {
      waterfallHandlerCalled = true;
      return next(`${value}+`);
    });

    const result = await bus.waterfall('mixed', 'x');
    expect(result).toBe('x+');
    expect(waterfallHandlerCalled).toBe(true);
    expect(publishListenerCalled).toBe(false);

    await bus.publishAndWait('mixed', 'x');
    expect(publishListenerCalled).toBe(true);
  });

  it('取消订阅后不再参与后续 waterfall', async () => {
    const bus = new EventBusImpl();
    const sub = bus.onWaterfall<string>('e', async (value, next) =>
      next(`${value}-a`)
    );
    await expect(bus.waterfall('e', 'x')).resolves.toBe('x-a');
    sub.unsubscribe();
    await expect(bus.waterfall('e', 'x')).resolves.toBe('x');
  });
});
