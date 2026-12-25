/**
 * TTS Provider 配置字段白名单回归（P1-07）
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

let restore: (() => void) | null = null;

afterEach(() => {
  restore?.();
  restore = null;
});

describe('provider config whitelist', () => {
  it('只把白名单字段传给 provider.updateConfig，过滤 baseUrl/binaryPath', async () => {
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

    let status = 0;
    let body = '';
    const res = {
      writeHead: (code: number) => {
        status = code;
      },
      end: (chunk?: string) => {
        body = chunk ?? '';
      },
    } as unknown as http.ServerResponse;

    await handleSaveProviderConfig(
      createJsonReq({
        voice: 'zh-CN-XiaoxiaoNeural',
        rate: '+10%',
      }),
      res,
      'edge'
    );
    expect(status).toBe(200);
    expect(updateCalls).toEqual([
      {
        voice: 'zh-CN-XiaoxiaoNeural',
        rate: '+10%',
      },
    ]);

    let status2 = 0;
    const res2 = {
      writeHead: (code: number) => {
        status2 = code;
      },
      end: () => {},
    } as unknown as http.ServerResponse;
    await handleSaveProviderConfig(
      createJsonReq({
        voice: 'zh-CN-XiaoxiaoNeural',
        baseUrl: 'http://evil.example',
        binaryPath: '/tmp/evil',
        proxy: 'http://evil-proxy',
      }),
      res2,
      'edge'
    );
    expect(status2).toBe(400);
    expect(updateCalls).toHaveLength(1);
  });
});
