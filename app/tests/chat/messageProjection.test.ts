/**
 * messageProjection —— 消息投影总线单测（S0，2026-12-11）
 *
 * 锁定总线的三条契约（写盘漏斗的行为前提）：
 *  ① 投递顺序 = 订阅登记顺序（同一事件所有订阅者按序）；
 *  ② `emit` 返回的 Promise 在订阅者写完后兑现（可 await）；
 *  ③ `flush` 是屏障：不 await `emit` 也能等到写入完成（等价于原 fire-and-forget 的收尾语义）。
 *
 * 另锁定两条失败语义（不得回归成静默）：
 *  - 订阅者抛错 ⇒ `emit` 不上抛（对话主流程不被落盘失败打断），但必须留痕；
 *  - 无订阅者 ⇒ 事件未被消费必须告警（装配漏接不得静默）。
 */

import { describe, it, expect } from 'bun:test';
import type { Message } from '@modules/session/types/message.js';
import {
  MessageProjectionBus,
  type MessageProjectionEvent,
} from '../../src/chat/manager/messageProjection';
import { addLogHandler } from '@openliri/infra/monitoring/logs/Logger';

function makeAppendEvent(id: string): MessageProjectionEvent {
  return {
    type: 'message/append',
    sessionId: 'sess-proj',
    message: { id, role: 'assistant', content: id } as unknown as Message,
  };
}

describe('MessageProjectionBus', () => {
  it('① 同一事件按订阅登记顺序依次写入', async () => {
    const bus = new MessageProjectionBus();
    const order: string[] = [];
    bus.subscribe(async () => {
      await Promise.resolve();
      order.push('first');
    });
    bus.subscribe(() => {
      order.push('second');
    });

    await bus.emit(makeAppendEvent('m-1'));

    // 订阅者 1 内含 await ⇒ 若总线并发分发，"second" 会先出现
    expect(order).toEqual(['first', 'second']);
  });

  it('② emit 的 Promise 在订阅者写完（含异步）后兑现', async () => {
    const bus = new MessageProjectionBus();
    let written = false;
    bus.subscribe(async () => {
      await new Promise((resolve) => setTimeout(resolve, 5));
      written = true;
    });

    const pending = bus.emit(makeAppendEvent('m-2'));
    expect(written).toBe(false);
    await pending;
    expect(written).toBe(true);
    expect(bus.pendingCount).toBe(0);
  });

  it('③ flush 屏障：不 await emit 也能等到写入完成', async () => {
    const bus = new MessageProjectionBus();
    const written: string[] = [];
    bus.subscribe(async (event) => {
      await new Promise((resolve) => setTimeout(resolve, 5));
      if (event.type === 'message/append') written.push(event.message.id);
    });

    void bus.emit(makeAppendEvent('m-3'));
    void bus.emit({
      type: 'message/blocks',
      sessionId: 'sess-proj',
      messageId: 'm-3',
      blocks: [{ type: 'text', content: '终态' }],
    });
    expect(bus.pendingCount).toBe(2);

    await bus.flush();

    expect(written).toEqual(['m-3']);
    expect(bus.pendingCount).toBe(0);
  });

  it('订阅者抛错 ⇒ emit 不上抛且不阻断后续订阅者（写入失败不打断对话）', async () => {
    const bus = new MessageProjectionBus();
    let secondCalls = 0;
    bus.subscribe(() => {
      throw new Error('disk full');
    });
    bus.subscribe(() => {
      secondCalls++;
    });
    // 不 reject 是**契约**：调用方按 fire-and-forget 使用，不应被迫写 try/catch
    await bus.emit(makeAppendEvent('m-4'));
    expect(secondCalls).toBe(1);
    expect(bus.pendingCount).toBe(0);
    await bus.flush();
  });

  it('无订阅者 ⇒ 告警（装配漏接不得静默丢事件）', async () => {
    const bus = new MessageProjectionBus();
    const seen: string[] = [];
    const off = addLogHandler((entry) => {
      seen.push(entry.message);
    });
    try {
      await bus.emit(makeAppendEvent('m-5'));
    } finally {
      off();
    }
    expect(seen.some((message) => message.includes('无订阅者'))).toBe(true);
  });

  it('取消订阅后不再分发（重复 flush 幂等）', async () => {
    const bus = new MessageProjectionBus();
    let calls = 0;
    const unsubscribe = bus.subscribe(() => {
      calls++;
    });
    await bus.emit(makeAppendEvent('m-6'));
    unsubscribe();
    await bus.emit(makeAppendEvent('m-7'));
    await bus.flush();

    expect(calls).toBe(1);
    expect(bus.pendingCount).toBe(0);
  });
});
