/**
 * VoiceServiceBridge 命令路由接线回归（commandRouter）。
 */
import { describe, it, expect, afterEach } from 'bun:test';
import {
  VoiceServiceBridge,
  resetVoiceServiceBridge,
} from '@openliri/service/voice/VoiceServiceBridge';
import { setVoiceToolManagerProvider } from '@openliri/service/voice/runtimePorts';

const originalProvider = null;

afterEach(() => {
  setVoiceToolManagerProvider(null);
  resetVoiceServiceBridge();
});

describe('VoiceServiceBridge command router wiring', () => {
  it('routeTranscript 通过唤醒词 + 规则路由系统命令', async () => {
    setVoiceToolManagerProvider(null);
    const bridge = new VoiceServiceBridge({
      wake: { triggers: ['你好'] },
    });

    const result = await bridge.routeTranscript('你好 help');
    expect(result.matched).toBe(true);
    expect(result.matchedWakeTrigger).toBe('你好');
    expect(result.output).toContain('help');
  });

  it('VoiceSession transcript.user 事件会驱动命令路由执行工具', async () => {
    const calls: Array<{ name: string; input: Record<string, unknown> }> = [];
    setVoiceToolManagerProvider(() => ({
      executeTool: async (name, input) => {
        calls.push({ name, input: input as Record<string, unknown> });
        return { ok: true };
      },
      getAllTools: () => [],
    }));
    const bridge = new VoiceServiceBridge({
      wake: { triggers: ['你好'] },
    });
    const connection = {
      id: 'bridge-session-1',
      connectedAt: Date.now(),
      send: () => {},
      onMessage: () => {},
      onBinary: () => {},
      onClose: () => {},
      onError: () => {},
      close: () => {},
    };
    const session = bridge.realtime.createSession(connection as never);
    (
      session as unknown as {
        handleProviderEvent: (event: Record<string, unknown>) => void;
      }
    ).handleProviderEvent({
      type: 'transcript.user',
      text: '你好 search dogs',
    });
    const deadline = Date.now() + 1000;
    while (calls.length === 0 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 5));
    }

    expect(calls).toEqual([{ name: 'web_search', input: { query: 'dogs' } }]);
  });

  it('启用唤醒门控时，无唤醒词的 help 不触发命令', async () => {
    setVoiceToolManagerProvider(null);
    const bridge = new VoiceServiceBridge({
      wake: { triggers: ['你好'] },
    });

    const result = await bridge.routeTranscript('help');
    expect(result.matched).toBe(false);
    expect(result.matchedRule).toBeNull();
  });

  it('wakeDetectionEnabled=false 时允许无唤醒词直接匹配命令', async () => {
    setVoiceToolManagerProvider(null);
    const bridge = new VoiceServiceBridge({
      wake: { triggers: ['你好'] },
      commandRouter: { wakeDetectionEnabled: false },
    });

    const result = await bridge.routeTranscript('help');
    expect(result.matched).toBe(true);
    expect(result.output).toContain('help');
  });

  it('注入运行期工具端口后 checkWakeWord 会执行 tool_exec 规则', async () => {
    const calls: Array<{ name: string; input: Record<string, unknown> }> = [];
    setVoiceToolManagerProvider(() => ({
      executeTool: async (name, input) => {
        calls.push({ name, input: input as Record<string, unknown> });
        return { ok: true };
      },
      getAllTools: () => [],
    }));
    const bridge = new VoiceServiceBridge({
      wake: { triggers: ['你好'] },
    });

    const wake = await bridge.checkWakeWord('你好 search cats');
    expect(wake.detected).toBe(true);
    expect(calls).toEqual([{ name: 'web_search', input: { query: 'cats' } }]);
    // 保留 originalProvider 变量占位，避免未使用告警
    expect(originalProvider).toBeNull();
  });
});
