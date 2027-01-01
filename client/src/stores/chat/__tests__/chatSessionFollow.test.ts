import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { LiriEvent } from '@/types';
import type {
  SessionFollowHandlers,
  SessionFollowHandle,
} from '@/services/sessionFollowService';
import { startChatSessionFollow } from '../chat-session-follow';

type Subscribe = (
  sessionId: string,
  handlers: SessionFollowHandlers,
  initialCursorSeq?: number,
) => SessionFollowHandle;

function makeSubscribe() {
  let cursorSeq = 0;
  let handlers: SessionFollowHandlers | null = null;
  const unsubscribe = vi.fn();
  const subscribe = vi.fn<Subscribe>((sessionId, h, initial) => {
    void sessionId;
    handlers = h;
    cursorSeq = initial ?? 0;
    return {
      unsubscribe,
      getCursorSeq: () => cursorSeq,
    };
  });
  const emit = (seq: number): void => {
    const event = { seq, type: 'assistant/text', data: {} } as LiriEvent;
    cursorSeq = Math.max(cursorSeq, seq);
    handlers?.onEvent(event);
  };
  const resync = (): void => handlers?.onResync?.(0);
  const snapshot = (observation: {
    generation?: number;
    lastSeq: number;
  }): void => {
    handlers?.onSnapshot?.({ observation } as never);
  };
  return { subscribe, emit, resync, snapshot, unsubscribe };
}

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

describe('startChatSessionFollow', () => {
  it('非流式收到事件后防抖合并为一次 refresh', async () => {
    const fake = makeSubscribe();
    const refresh = vi.fn(async () => {});
    const bridge = startChatSessionFollow({
      sessionId: 's1',
      initialCursorSeq: 0,
      isStreaming: () => false,
      refreshMessages: refresh,
      debounceMs: 100,
      subscribe: fake.subscribe,
    });
    fake.emit(1);
    fake.emit(2);
    fake.emit(3);
    expect(refresh).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(99);
    expect(refresh).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(bridge.getCursorSeq()).toBe(3);
    bridge.stop();
  });

  it('流式期间只推进游标不 refresh，流结束后下一条事件触发 refresh', async () => {
    const fake = makeSubscribe();
    let streaming = true;
    const refresh = vi.fn(async () => {});
    const bridge = startChatSessionFollow({
      sessionId: 's1',
      initialCursorSeq: 0,
      isStreaming: () => streaming,
      refreshMessages: refresh,
      debounceMs: 50,
      subscribe: fake.subscribe,
    });
    fake.emit(1);
    await vi.advanceTimersByTimeAsync(100);
    expect(refresh).not.toHaveBeenCalled();
    expect(bridge.getCursorSeq()).toBe(1);

    streaming = false;
    fake.emit(2);
    await vi.advanceTimersByTimeAsync(50);
    expect(refresh).toHaveBeenCalledTimes(1);
    bridge.stop();
  });

  it('stop 后取消定时器、解除订阅并忽略迟到回调', async () => {
    const fake = makeSubscribe();
    const refresh = vi.fn(async () => {});
    const bridge = startChatSessionFollow({
      sessionId: 's1',
      initialCursorSeq: 0,
      isStreaming: () => false,
      refreshMessages: refresh,
      debounceMs: 50,
      subscribe: fake.subscribe,
    });
    fake.emit(1);
    bridge.stop();
    bridge.stop();
    expect(fake.unsubscribe).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(100);
    expect(refresh).not.toHaveBeenCalled();

    fake.emit(2);
    fake.resync();
    await vi.advanceTimersByTimeAsync(100);
    expect(refresh).not.toHaveBeenCalled();
  });

  it('会话切换停止旧 bridge 后旧会话事件/resync 不影响新会话刷新', async () => {
    const bus = new Map<string, SessionFollowHandlers>();
    const subscribe = vi.fn<Subscribe>((sessionId, handlers, initial) => {
      bus.set(sessionId, handlers);
      let cursor = initial ?? 0;
      return {
        unsubscribe: () => bus.delete(sessionId),
        getCursorSeq: () => cursor,
      };
    });
    const refreshA = vi.fn(async () => {});
    const refreshB = vi.fn(async () => {});
    const bridgeA = startChatSessionFollow({
      sessionId: 'sA',
      initialCursorSeq: 0,
      isStreaming: () => false,
      refreshMessages: refreshA,
      debounceMs: 50,
      subscribe,
    });
    bus.get('sA')?.onEvent({ seq: 1, type: 'user/message', data: {} } as LiriEvent);
    bridgeA.stop();
    const bridgeB = startChatSessionFollow({
      sessionId: 'sB',
      initialCursorSeq: 0,
      isStreaming: () => false,
      refreshMessages: refreshB,
      debounceMs: 50,
      subscribe,
    });
    bus.get('sA')?.onResync?.(1);
    await vi.advanceTimersByTimeAsync(100);
    expect(refreshA).not.toHaveBeenCalled();
    expect(refreshB).not.toHaveBeenCalled();

    bus.get('sB')?.onEvent({ seq: 2, type: 'user/message', data: {} } as LiriEvent);
    await vi.advanceTimersByTimeAsync(50);
    expect(refreshB).toHaveBeenCalledTimes(1);
    bridgeB.stop();
  });

  it('#2838 首次 snapshot 与当前游标一致跳过重复刷新，增长/代际变化才刷新', async () => {
    const fake = makeSubscribe();
    const refresh = vi.fn(async () => {});
    const bridge = startChatSessionFollow({
      sessionId: 's1',
      initialCursorSeq: 5,
      isStreaming: () => false,
      refreshMessages: refresh,
      debounceMs: 50,
      subscribe: fake.subscribe,
    });
    fake.snapshot({ generation: 1, lastSeq: 5 });
    await vi.advanceTimersByTimeAsync(100);
    expect(refresh).not.toHaveBeenCalled();
    fake.snapshot({ generation: 1, lastSeq: 6 });
    await vi.advanceTimersByTimeAsync(50);
    expect(refresh).toHaveBeenCalledTimes(1);
    fake.snapshot({ generation: 2, lastSeq: 2 });
    await vi.advanceTimersByTimeAsync(50);
    expect(refresh).toHaveBeenCalledTimes(2);
    bridge.stop();
  });

  it('两个会话 bridge 独立订阅互不干扰', async () => {
    const bus = new Map<string, SessionFollowHandlers>();
    const subscribe = vi.fn<Subscribe>((sessionId, handlers, initial) => {
      bus.set(sessionId, handlers);
      let cursor = initial ?? 0;
      return {
        unsubscribe: () => bus.delete(sessionId),
        getCursorSeq: () => cursor,
      };
    });
    const refreshA = vi.fn(async () => {});
    const refreshB = vi.fn(async () => {});
    const bridgeA = startChatSessionFollow({
      sessionId: 'sA',
      initialCursorSeq: 0,
      isStreaming: () => false,
      refreshMessages: refreshA,
      debounceMs: 20,
      subscribe,
    });
    const bridgeB = startChatSessionFollow({
      sessionId: 'sB',
      initialCursorSeq: 0,
      isStreaming: () => false,
      refreshMessages: refreshB,
      debounceMs: 20,
      subscribe,
    });
    bus.get('sA')?.onEvent({ seq: 1, type: 'user/message', data: {} } as LiriEvent);
    await vi.advanceTimersByTimeAsync(20);
    expect(refreshA).toHaveBeenCalledTimes(1);
    expect(refreshB).not.toHaveBeenCalled();

    bridgeA.stop();
    bus.get('sB')?.onEvent({ seq: 1, type: 'user/message', data: {} } as LiriEvent);
    await vi.advanceTimersByTimeAsync(20);
    expect(refreshB).toHaveBeenCalledTimes(1);
    bridgeB.stop();
  });
});
