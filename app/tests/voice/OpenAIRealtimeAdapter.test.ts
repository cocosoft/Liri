/**
 * OpenAIRealtimeAdapter 单元测试
 * 覆盖 WebSocket 连接、消息处理、事件路由、重连逻辑
 */

import { describe, it, expect, beforeEach, afterEach } from 'bun:test';

import { OpenAIRealtimeAdapter } from '@openliri/service/voice/OpenAIRealtimeAdapter';
import type {
  VoiceSessionConfigEvent,
  VoiceServerEvent,
} from '@openliri/service/voice/types';

describe('OpenAIRealtimeAdapter', () => {
  it('构造函数初始化配置', () => {
    const adapter = new OpenAIRealtimeAdapter('test-key');
    expect(adapter).toBeDefined();
  });

  it('使用自定义 model 和 voice', () => {
    const adapter = new OpenAIRealtimeAdapter('test-key', 'gpt-4o', 'echo');
    expect(adapter).toBeDefined();
  });

  describe('Token 统计链路（usage.metrics）', () => {
    function makeAdapter(events: VoiceServerEvent[]): OpenAIRealtimeAdapter {
      const adapter = new OpenAIRealtimeAdapter('test-key');
      (
        adapter as unknown as {
          sendToClient: (e: VoiceServerEvent) => void;
        }
      ).sendToClient = (e) => events.push(e);
      return adapter;
    }

    it('response.done 携带 usage → 发送 usage.metrics', () => {
      const events: VoiceServerEvent[] = [];
      const adapter = makeAdapter(events);
      const dispatch = (
        adapter as unknown as { dispatchOpenAIEvent(raw: string): void }
      ).dispatchOpenAIEvent;

      dispatch.call(
        adapter,
        JSON.stringify({
          type: 'response.done',
          response: {
            id: 'resp_1',
            status: 'completed',
            usage: { total_tokens: 100, input_tokens: 40, output_tokens: 60 },
          },
        })
      );

      const usageEvent = events.find((e) => e.type === 'usage.metrics');
      expect(usageEvent).toBeDefined();
      if (usageEvent?.type === 'usage.metrics') {
        expect(usageEvent.inputTokens).toBe(40);
        expect(usageEvent.outputTokens).toBe(60);
      }
    });

    it('response.done 无 usage 字段 → 不发 usage.metrics', () => {
      const events: VoiceServerEvent[] = [];
      const adapter = makeAdapter(events);
      const dispatch = (
        adapter as unknown as { dispatchOpenAIEvent(raw: string): void }
      ).dispatchOpenAIEvent;

      dispatch.call(
        adapter,
        JSON.stringify({ type: 'response.done', response: { id: 'resp_1' } })
      );

      expect(events.some((e) => e.type === 'usage.metrics')).toBe(false);
    });
  });

  it('连接成功后重置 reconnect.attempt', async () => {
    const originalWs = globalThis.WebSocket;
    class FakeWebSocket {
      static OPEN = 1;
      readyState = 1;
      onopen: ((ev: Event) => void) | null = null;
      onclose: ((ev: CloseEvent) => void) | null = null;
      onerror: ((ev: Event) => void) | null = null;
      onmessage: ((ev: MessageEvent) => void) | null = null;
      constructor(
        public url: string,
        _options?: unknown
      ) {
        queueMicrotask(() => this.onopen?.({} as Event));
      }
      send(): void {}
      close(): void {}
    }
    (globalThis as unknown as { WebSocket: typeof WebSocket }).WebSocket =
      FakeWebSocket as unknown as typeof WebSocket;
    try {
      const adapter = new OpenAIRealtimeAdapter('test-key');
      (
        adapter as unknown as { reconnect: { attempt: number } }
      ).reconnect.attempt = 2;
      await (
        adapter as unknown as { createConnection(): Promise<void> }
      ).createConnection();
      expect(
        (adapter as unknown as { reconnect: { attempt: number } }).reconnect
          .attempt
      ).toBe(0);
    } finally {
      (globalThis as unknown as { WebSocket: typeof WebSocket }).WebSocket =
        originalWs;
    }
  });

  it('response.done 同时发送 usage.metrics 与 turn.ended', () => {
    const events: VoiceServerEvent[] = [];
    const adapter = new OpenAIRealtimeAdapter('test-key');
    (
      adapter as unknown as {
        sendToClient: (e: VoiceServerEvent) => void;
      }
    ).sendToClient = (e) => events.push(e);
    const dispatch = (
      adapter as unknown as { dispatchOpenAIEvent(raw: string): void }
    ).dispatchOpenAIEvent;

    dispatch.call(
      adapter,
      JSON.stringify({
        type: 'response.done',
        response: {
          id: 'resp_turn',
          usage: { input_tokens: 10, output_tokens: 5 },
        },
      })
    );

    const usageEvent = events.find((e) => e.type === 'usage.metrics');
    expect(usageEvent).toBeDefined();
    if (usageEvent?.type === 'usage.metrics') {
      expect(usageEvent.inputTokens).toBe(10);
      expect(usageEvent.outputTokens).toBe(5);
    }
    expect(events.filter((e) => e.type === 'turn.ended')).toHaveLength(1);
  });

  it('disconnect 后 onclose 不触发重连', async () => {
    const originalWs = globalThis.WebSocket;
    class FakeWebSocket {
      static OPEN = 1;
      readyState = 1;
      onopen: ((ev: Event) => void) | null = null;
      onclose: ((ev: CloseEvent) => void) | null = null;
      onerror: ((ev: Event) => void) | null = null;
      onmessage: ((ev: MessageEvent) => void) | null = null;
      constructor(
        public url: string,
        _options?: unknown
      ) {
        queueMicrotask(() => this.onopen?.({} as Event));
      }
      send(): void {}
      close(code: number, reason: string): void {
        this.onclose?.({ code, reason } as CloseEvent);
      }
    }
    (globalThis as unknown as { WebSocket: typeof WebSocket }).WebSocket =
      FakeWebSocket as unknown as typeof WebSocket;
    try {
      const adapter = new OpenAIRealtimeAdapter('test-key');
      await adapter.connect({} as never, () => {});
      let reconnectCalls = 0;
      (
        adapter as unknown as { scheduleReconnect: () => void }
      ).scheduleReconnect = () => {
        reconnectCalls++;
      };

      adapter.disconnect();

      expect(reconnectCalls).toBe(0);
    } finally {
      (globalThis as unknown as { WebSocket: typeof WebSocket }).WebSocket =
        originalWs;
    }
  });
});
