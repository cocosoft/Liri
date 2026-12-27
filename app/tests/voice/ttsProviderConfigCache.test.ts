/**
 * 保存 TTS Provider 配置后缓存失效回归（Issue #1513）
 */
import { describe, it, expect, afterEach } from 'bun:test';
import type http from 'http';
import { TTSRegistry } from '@openliri/service/services/voice/services/ttsProvider';
import type { TTSProvider } from '@openliri/service/services/voice/services/ttsTypes';
import { handleSaveProviderConfig } from '../../src/infrastructure/http/handlers/voice-handlers';

const originalProviders: TTSProvider[] = [];
let hasBackup = false;

function backupProviders(): void {
  if (hasBackup) return;
  hasBackup = true;
  for (const name of TTSRegistry.getProviderNames()) {
    const provider = TTSRegistry.getProvider(name);
    if (provider) originalProviders.push(provider);
    TTSRegistry.unregister(name);
  }
}

function createJsonReq(raw: string): http.IncomingMessage {
  const handlers: Record<string, Array<(arg?: unknown) => void>> = {};
  return {
    method: 'POST',
    url: '/v1/tts/providers/openai/config',
    headers: { 'content-type': 'application/json' },
    on: (event: string, cb: (arg?: unknown) => void) => {
      (handlers[event] ??= []).push(cb);
      if (event === 'end') {
        queueMicrotask(() => {
          for (const h of handlers['data'] ?? []) h(Buffer.from(raw));
          for (const h of handlers['end'] ?? []) h();
        });
      }
    },
  } as unknown as http.IncomingMessage;
}

function createRes(): {
  res: http.ServerResponse;
  read: () => { status: number; body: Record<string, unknown> };
} {
  const out = { status: 0, raw: '' };
  const res = {
    writeHead: (code: number) => {
      out.status = code;
    },
    end: (chunk?: string) => {
      out.raw = chunk ?? '';
    },
  } as unknown as http.ServerResponse;
  return {
    res,
    read: () => ({
      status: out.status,
      body: out.raw ? (JSON.parse(out.raw) as Record<string, unknown>) : {},
    }),
  };
}

afterEach(() => {
  for (const name of TTSRegistry.getProviderNames()) {
    TTSRegistry.unregister(name);
  }
  for (const provider of originalProviders) {
    TTSRegistry.register(provider);
  }
  originalProviders.length = 0;
  hasBackup = false;
  TTSRegistry.configureQueue({ enabled: true, concurrency: 1 });
  TTSRegistry.clearQueue();
  TTSRegistry.clearCache();
});

describe('TTS Provider 配置保存与缓存失效', () => {
  it('保存配置后相同文本重新合成并返回新配置音频', async () => {
    backupProviders();
    let currentFormat = 'mp3';
    const provider: TTSProvider & {
      updateConfig: (config: Record<string, unknown>) => void;
    } = {
      name: 'openai',
      supportedFormats: ['mp3', 'wav'],
      getVoices: () => [],
      stop: () => {},
      updateConfig: (config) => {
        if (typeof config.format === 'string') currentFormat = config.format;
      },
      speak: async (options) => {
        const fmt = options.format || currentFormat;
        return {
          success: true,
          audioData: Buffer.from(`audio-${fmt}`),
          audioFormat: fmt,
        };
      },
    };
    TTSRegistry.register(provider, true);
    TTSRegistry.configureQueue({ enabled: false });
    TTSRegistry.clearCache();

    const first = await TTSRegistry.speak({ text: 'hello' }, 'openai');
    expect(first.audioData?.toString()).toBe('audio-mp3');

    const captured = createRes();
    await handleSaveProviderConfig(
      createJsonReq('{"format":"wav"}'),
      captured.res,
      'openai'
    );
    expect(captured.read().status).toBe(200);

    const second = await TTSRegistry.speak({ text: 'hello' }, 'openai');
    expect(second.audioData?.toString()).toBe('audio-wav');
  });
});
