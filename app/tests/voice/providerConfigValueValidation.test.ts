/**
 * TTS Provider 配置值校验回归（Issue #1562）
 */
import { describe, it, expect, afterEach } from 'bun:test';
import type http from 'http';
import { TTSRegistry } from '@openliri/service/services/voice/services/ttsProvider';
import type { TTSProvider } from '@openliri/service/services/voice/services/ttsTypes';
import { handleSaveProviderConfig } from '../../src/infrastructure/http/handlers/voice-handlers';

function createJsonReq(payload: unknown): http.IncomingMessage {
  const text = JSON.stringify(payload);
  const handlers: Record<string, Array<(arg?: unknown) => void>> = {};
  return {
    method: 'POST',
    url: '/v1/tts/providers/edge/config',
    headers: { 'content-type': 'application/json' },
    on: (event: string, cb: (arg?: unknown) => void) => {
      (handlers[event] ??= []).push(cb);
      if (event === 'end') {
        queueMicrotask(() => {
          for (const handler of handlers.data ?? []) handler(Buffer.from(text));
          for (const handler of handlers.end ?? []) handler();
        });
      }
    },
  } as unknown as http.IncomingMessage;
}

function createRes(): {
  res: http.ServerResponse;
  read: () => { status: number; body: string };
} {
  const out = { status: 0, body: '' };
  const res = {
    writeHead: (code: number) => {
      out.status = code;
    },
    end: (chunk?: string) => {
      out.body = chunk ?? '';
    },
  } as unknown as http.ServerResponse;
  return { res, read: () => out };
}

let restore: (() => void) | null = null;

afterEach(() => {
  restore?.();
  restore = null;
});

describe('TTS Provider 配置值校验', () => {
  function setupFakeEdge(): Array<Record<string, unknown>> {
    const existing = TTSRegistry.getProvider('edge');
    const updateCalls: Array<Record<string, unknown>> = [];
    const provider: TTSProvider & {
      updateConfig: (config: Record<string, unknown>) => void;
    } = {
      name: 'edge',
      supportedFormats: ['mp3'],
      getVoices: () => [],
      speak: async () => ({ success: true }),
      updateConfig: (config) => updateCalls.push(config),
    };
    TTSRegistry.register(provider, true);
    restore = () => {
      if (existing) TTSRegistry.register(existing, true);
      else TTSRegistry.unregister('edge');
    };
    return updateCalls;
  }

  it('edge 非法 rate/voice 返回 400 且不调用 updateConfig', async () => {
    const updateCalls = setupFakeEdge();

    for (const body of [
      { rate: "+10%' injected='1" },
      { voice: 123 },
      { rate: { value: '+10%' } },
    ]) {
      const { res, read } = createRes();
      await handleSaveProviderConfig(createJsonReq(body), res, 'edge');
      expect(read().status).toBe(400);
    }
    expect(updateCalls).toHaveLength(0);
  });

  it('edge 合法配置仍返回 200 并调用 updateConfig', async () => {
    const updateCalls = setupFakeEdge();
    const { res, read } = createRes();
    await handleSaveProviderConfig(
      createJsonReq({
        voice: 'zh-CN-XiaoxiaoNeural',
        rate: '+10%',
        pitch: '+0Hz',
      }),
      res,
      'edge'
    );
    expect(read().status).toBe(200);
    expect(updateCalls).toEqual([
      { voice: 'zh-CN-XiaoxiaoNeural', rate: '+10%', pitch: '+0Hz' },
    ]);
  });
});
