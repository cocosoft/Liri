/**
 * GeminiLiveAdapter 单元测试
 * 覆盖 WebSocket 连接、消息处理、事件路由
 */

import { describe, it, expect } from 'bun:test';

import { GeminiLiveAdapter } from '@openliri/service/voice/GeminiLiveAdapter';
import type { VoiceServerEvent } from '@openliri/service/voice/types';

describe('GeminiLiveAdapter', () => {
  it('构造函数初始化配置', () => {
    const adapter = new GeminiLiveAdapter('test-key');
    expect(adapter).toBeDefined();
  });

  it('disconnect 后 onclose 不触发重连', async () => {
    const originalWs = globalThis.WebSocket;
    const events: VoiceServerEvent[] = [];
    class FakeWebSocket {
      static OPEN = 1;
      readyState = 1;
      onopen: ((ev: Event) => void) | null = null;
      onclose: ((ev: CloseEvent) => void) | null = null;
      onerror: ((ev: Event) => void) | null = null;
      onmessage: ((ev: MessageEvent) => void) | null = null;
      constructor(public url: string) {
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
      const adapter = new GeminiLiveAdapter('test-key');
      await adapter.connect({} as never, (e) => events.push(e));
      let reconnectCalls = 0;
      (
        adapter as unknown as { scheduleReconnect: () => void }
      ).scheduleReconnect = () => {
        reconnectCalls++;
      };

      adapter.disconnect();

      expect(reconnectCalls).toBe(0);
      expect(events.some((e) => e.type === 'session.ended')).toBe(true);
      expect(events.some((e) => e.type === 'error')).toBe(false);
    } finally {
      (globalThis as unknown as { WebSocket: typeof WebSocket }).WebSocket =
        originalWs;
    }
  });

  it('turn 事件：多 chunk 只发一次 turn.started，无 parts 的 turnComplete 仍发 turn.ended', () => {
    const adapter = new GeminiLiveAdapter('test-key');
    const events: VoiceServerEvent[] = [];
    (
      adapter as unknown as {
        sendToClient: (e: VoiceServerEvent) => void;
      }
    ).sendToClient = (e) => events.push(e);
    const handleServerContent = (
      adapter as unknown as {
        handleServerContent(content: Record<string, unknown>): void;
      }
    ).handleServerContent;

    handleServerContent.call(adapter, {
      modelTurn: { parts: [{ text: 'a' }] },
    });
    handleServerContent.call(adapter, {
      modelTurn: { parts: [{ text: 'b' }] },
    });
    expect(events.filter((e) => e.type === 'turn.started')).toHaveLength(1);

    handleServerContent.call(adapter, { turnComplete: true });
    expect(events.filter((e) => e.type === 'turn.ended')).toHaveLength(1);

    handleServerContent.call(adapter, {
      modelTurn: { parts: [{ text: 'next' }] },
    });
    expect(events.filter((e) => e.type === 'turn.started')).toHaveLength(2);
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
      constructor(public url: string) {
        queueMicrotask(() => this.onopen?.({} as Event));
      }
      send(): void {}
      close(): void {}
    }
    (globalThis as unknown as { WebSocket: typeof WebSocket }).WebSocket =
      FakeWebSocket as unknown as typeof WebSocket;
    try {
      const adapter = new GeminiLiveAdapter('test-key');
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

  describe('Token 统计链路（usage.metrics）', () => {
    it('顶层 usageMetadata → 发送 usage.metrics', () => {
      const adapter = new GeminiLiveAdapter('test-key');
      const events: VoiceServerEvent[] = [];
      (
        adapter as unknown as {
          sendToClient: (e: VoiceServerEvent) => void;
        }
      ).sendToClient = (e) => events.push(e);
      const handleMessage = (
        adapter as unknown as { handleMessage(e: { data: string }): void }
      ).handleMessage;

      handleMessage.call(adapter, {
        data: JSON.stringify({
          usageMetadata: {
            promptTokenCount: 25,
            responseTokenCount: 25,
            totalTokenCount: 50,
          },
        }),
      });

      const usageEvent = events.find((e) => e.type === 'usage.metrics');
      expect(usageEvent).toBeDefined();
      if (usageEvent?.type === 'usage.metrics') {
        expect(usageEvent.inputTokens).toBe(25);
        expect(usageEvent.outputTokens).toBe(25);
      }
    });
  });
});
