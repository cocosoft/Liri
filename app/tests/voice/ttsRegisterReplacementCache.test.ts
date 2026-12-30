/**
 * TTSRegistry.register 同名替换 Provider 清空缓存回归（issue #2530）。
 */
import { afterEach, describe, expect, it } from 'bun:test';
import { TTSRegistry } from '@openliri/service/services/voice/services/ttsProvider';
import type {
  TTSProvider,
  TTSSpeakResult,
} from '@openliri/service/services/voice/services/ttsTypes';

const NAME = 'tts-cache-replace-test';
let calls: string[] = [];

function makeProvider(label: string): TTSProvider {
  return {
    name: NAME,
    supportedFormats: ['wav'],
    getVoices: () => [],
    speak: async (): Promise<TTSSpeakResult> => {
      calls.push(label);
      return {
        success: true,
        audioData: Buffer.alloc(3200),
        audioFormat: 'wav',
      };
    },
  };
}

afterEach(() => {
  TTSRegistry.unregister(NAME);
  TTSRegistry.clearCache();
  calls = [];
});

describe('TTSRegistry.register 替换同名 Provider（issue #2530）', () => {
  it('替换后不再命中旧 Provider 的音频缓存', async () => {
    TTSRegistry.register(makeProvider('old'), true);
    const first = await TTSRegistry.speakInternal(
      { text: `cache replacement ${Date.now()}` },
      NAME,
      false
    );
    expect(first.success).toBe(true);
    expect(calls).toEqual(['old']);

    TTSRegistry.register(makeProvider('new'), true);
    const second = await TTSRegistry.speakInternal(
      { text: `cache replacement ${Date.now()}` },
      NAME,
      false
    );
    expect(second.success).toBe(true);
    expect(calls).toEqual(['old', 'new']);
  });
});
