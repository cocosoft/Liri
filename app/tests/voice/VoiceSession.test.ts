/**
 * VoiceSession 单元测试
 * 覆盖会话生命周期、状态管理、事件路由
 */

import { describe, it, expect, beforeEach } from 'bun:test';

import { VoiceSession } from '@openliri/service/voice/VoiceSession';
import type {
  VoiceConnection,
  VoiceClientEvent,
  VoiceServerEvent,
} from '@openliri/service/voice/types';

/**
 * 创建模拟 VoiceConnection
 */
function createMockConnection(id: string = 'test-conn'): VoiceConnection {
  const handlers: {
    message: ((event: VoiceClientEvent) => void)[];
    close: ((code: number, reason: string) => void)[];
    error: ((error: Error) => void)[];
  } = {
    message: [],
    close: [],
    error: [],
  };

  let closeFn: (() => void) | null = null;

  return {
    id,
    connectedAt: Date.now(),
    send: (event: VoiceServerEvent) => {},
    onMessage: (handler: (event: VoiceClientEvent) => void) => {
      handlers.message.push(handler);
    },
    onBinary: () => {},
    onClose: (handler: (code: number, reason: string) => void) => {
      handlers.close.push(handler);
    },
    onError: (handler: (error: Error) => void) => {
      handlers.error.push(handler);
    },
    close: () => {},
  };
}

describe('VoiceSession', () => {
  it('创建会话时状态为 idle', () => {
    const conn = createMockConnection('session-1');
    const session = new VoiceSession(conn as unknown as VoiceConnection);

    expect(session.id).toBe('session-1');
    expect(session.state).toBe('idle');
  });

  it('创建会话时事件总线和工具桥接可用', () => {
    const conn = createMockConnection('session-2');
    const session = new VoiceSession(conn as unknown as VoiceConnection);

    expect(session.bus).toBeDefined();
    expect(session.tools).toBeDefined();
  });

  it('创建多个会话各自独立', () => {
    const conn1 = createMockConnection('s1');
    const conn2 = createMockConnection('s2');
    const session1 = new VoiceSession(conn1 as unknown as VoiceConnection);
    const session2 = new VoiceSession(conn2 as unknown as VoiceConnection);

    expect(session1.id).toBe('s1');
    expect(session2.id).toBe('s2');
    expect(session1.state).toBe('idle');
    expect(session2.state).toBe('idle');
  });

  it('重复 close 只发送一次 session.ended', () => {
    const events: VoiceServerEvent[] = [];
    const conn = createMockConnection('session-close');
    conn.send = (event: VoiceServerEvent) => {
      events.push(event);
    };
    const session = new VoiceSession(conn as unknown as VoiceConnection);

    session.close();
    session.close();

    expect(events.filter((e) => e.type === 'session.ended')).toHaveLength(1);
    expect(session.state).toBe('disconnected');
  });

  it('tool.call 事件驱动工具桥接执行工具', async () => {
    const conn = createMockConnection('session-tool');
    const session = new VoiceSession(conn as unknown as VoiceConnection);
    let executeCalls = 0;
    session.tools.setDelegate({
      executeTool: async () => {
        executeCalls++;
        return JSON.stringify({ ok: true });
      },
      getToolDeclarations: () => [],
    });

    (
      session as unknown as {
        handleProviderEvent(event: VoiceServerEvent): void;
      }
    ).handleProviderEvent({
      type: 'tool.call',
      id: 'call-1',
      name: 'test_tool',
      arguments: '{}',
    });
    await new Promise((resolve) => setTimeout(resolve, 10));

    expect(executeCalls).toBe(1);
  });
});
