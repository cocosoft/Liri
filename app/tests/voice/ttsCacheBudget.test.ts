/**
 * TTS 缓存字节预算与 configureCache 回归（P1-06/P2-06）
 */
import { describe, it, expect, afterEach } from 'bun:test';
import { TTSRegistry } from '@openliri/service/services/voice/services/ttsProvider';
import type { TTSProvider } from '@openliri/service/services/voice/services/ttsTypes';

const providerName = `budget-provider-${Date.now()}`;
let calls: string[] = [];
let registered = false;

function registerProvider(): void {
  const provider: TTSProvider = {
    name: providerName,
    supportedFormats: ['wav'],
    getVoices: () => [],
    speak: async (options) => {
      calls.push(options.text);
      return {
        success: true,
        audioData: Buffer.alloc(1000),
        audioFormat: 'wav',
      };
    },
  };
  TTSRegistry.register(provider, true);
  registered = true;
}

afterEach(() => {
  if (registered) {
    TTSRegistry.unregister(providerName);
    registered = false;
  }
  TTSRegistry.configureCache({
    maxEntries: 100,
    ttlMs: 10 * 60 * 1000,
    maxBytes: 32 * 1024 * 1024,
  });
  calls = [];
});

describe('TTSCache byte budget', () => {
  it('按总音频字节预算驱逐最旧条目，configureCache 生效', async () => {
    registerProvider();
    TTSRegistry.configureCache({
      maxEntries: 100,
      ttlMs: 60_000,
      maxBytes: 1500,
    });

    await TTSRegistry.speakInternal({ text: 'budget-a' }, providerName, false);
    await TTSRegistry.speakInternal({ text: 'budget-b' }, providerName, false);
    // 两条 1000B 超过 1500B 预算：budget-a 应已被驱逐
    await TTSRegistry.speakInternal({ text: 'budget-a' }, providerName, false);

    expect(calls).toEqual(['budget-a', 'budget-b', 'budget-a']);
  });

  it('clearCache 清空缓存，下一次请求重新合成', async () => {
    registerProvider();
    TTSRegistry.clearCache();

    await TTSRegistry.speakInternal({ text: 'clear-a' }, providerName, false);
    await TTSRegistry.speakInternal({ text: 'clear-a' }, providerName, false);
    expect(calls).toEqual(['clear-a']);

    TTSRegistry.clearCache();
    await TTSRegistry.speakInternal({ text: 'clear-a' }, providerName, false);
    expect(calls).toEqual(['clear-a', 'clear-a']);
  });
});
