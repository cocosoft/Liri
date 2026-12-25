/**
 * HTTP 语音健康检查 TTS 真实探测回归（P1-09）
 */
import { describe, it, expect, afterEach } from 'bun:test';
import type http from 'http';
import { TTSRegistry } from '@openliri/service/services/voice/services/ttsProvider';
import type { TTSProvider } from '@openliri/service/services/voice/services/ttsTypes';
import { handleVoiceHealth } from '../../src/infrastructure/http/handlers/voice-handlers';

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

afterEach(() => {
  for (const name of TTSRegistry.getProviderNames()) {
    TTSRegistry.unregister(name);
  }
  for (const provider of originalProviders) {
    TTSRegistry.register(provider);
  }
  hasBackup = false;
  originalProviders.length = 0;
});

function makeProvider(
  name: string,
  available: boolean
): TTSProvider & { isAvailable: () => boolean } {
  return {
    name,
    supportedFormats: ['wav'],
    getVoices: () => [],
    speak: async () => ({ success: true }),
    isAvailable: () => available,
  };
}

async function callHealth(): Promise<{
  status: number;
  body: {
    tts?: { available?: boolean; providers?: string[] };
  };
}> {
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
  await handleVoiceHealth(
    { method: 'GET', url: '/v1/voice/health' } as http.IncomingMessage,
    res
  );
  return { status, body: JSON.parse(body) };
}

describe('voice health TTS probe', () => {
  it('注册了 Provider 但 isAvailable=false 时 tts.available=false', async () => {
    backupProviders();
    TTSRegistry.register(makeProvider('mock-unavailable', false), true);

    const result = await callHealth();

    expect(result.status).toBe(200);
    expect(result.body.tts?.available).toBe(false);
    expect(result.body.tts?.providers).toEqual(['mock-unavailable']);
  });

  it('存在可用 Provider 时 tts.available=true', async () => {
    backupProviders();
    TTSRegistry.register(makeProvider('mock-unavailable', false), true);
    TTSRegistry.register(makeProvider('mock-ok', true));

    const result = await callHealth();

    expect(result.body.tts?.available).toBe(true);
  });
});
