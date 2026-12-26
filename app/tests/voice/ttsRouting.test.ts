/**
 * TTS Provider 路由/缓存键回归（P1-06）
 */
import { describe, it, expect, afterEach } from 'bun:test';
import { VoiceService } from '@openliri/service/services/voice/services/voiceService';
import { TTSRegistry } from '@openliri/service/services/voice/services/ttsProvider';
import type {
  TTSProvider,
  TTSSpeakResult,
} from '@openliri/service/services/voice/services/ttsTypes';

const names: string[] = [];
let calls: string[] = [];

function registerProvider(name: string, setDefault = false): void {
  const provider: TTSProvider = {
    name,
    supportedFormats: ['wav'],
    getVoices: () => [],
    speak: async (): Promise<TTSSpeakResult> => {
      calls.push(name);
      return {
        success: true,
        audioData: Buffer.alloc(3200),
        audioFormat: 'wav',
      };
    },
  };
  TTSRegistry.register(provider, setDefault);
  names.push(name);
}

afterEach(() => {
  for (const name of names.splice(0)) {
    TTSRegistry.unregister(name);
  }
  calls = [];
});

describe('TTS routing', () => {
  it('无健康记录的 Provider 也可被 selectProviderWithFallback 选中', () => {
    registerProvider('fallback-p1', true);
    registerProvider('fallback-p2');
    const service = new VoiceService();

    expect(service.selectProviderWithFallback('fallback-p1')).toBe(
      'fallback-p1'
    );
    service.destroy();
  });

  it('默认 Provider 切换后缓存按解析后的 Provider 隔离', async () => {
    registerProvider('cache-provider-p1', true);
    registerProvider('cache-provider-p2');

    const firstResult = await TTSRegistry.speakInternal(
      { text: '默认 provider 缓存键' },
      undefined,
      false
    );
    expect(firstResult.success).toBe(true);
    TTSRegistry.register(
      {
        name: 'cache-provider-p2',
        supportedFormats: ['wav'],
        getVoices: () => [],
        speak: async (): Promise<TTSSpeakResult> => {
          calls.push('cache-provider-p2');
          return {
            success: true,
            audioData: Buffer.alloc(3200),
            audioFormat: 'wav',
          };
        },
      },
      true
    );
    const secondResult = await TTSRegistry.speakInternal(
      { text: '默认 provider 缓存键' },
      undefined,
      false
    );
    expect(secondResult.success).toBe(true);

    expect(calls).toEqual(['cache-provider-p1', 'cache-provider-p2']);
  });
});
