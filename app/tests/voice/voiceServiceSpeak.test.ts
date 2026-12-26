/**
 * VoiceService.speak 默认 Provider 与失败传播回归（P0-02）
 */
import { describe, it, expect, afterEach, spyOn } from 'bun:test';
import { VoiceService, TTSRegistry } from '@openliri/service/services/voice';
import { PlaybackManager } from '@openliri/service/services/voice/services/playbackManager';
import type {
  TTSProvider,
  TTSSpeakOptions,
  TTSSpeakResult,
} from '@openliri/service/services/voice/services/ttsTypes';

interface ProviderCall {
  text: string;
}

const registered: string[] = [];
const calls: ProviderCall[] = [];

function makeProvider(
  name: string,
  result: (options: TTSSpeakOptions) => TTSSpeakResult
): TTSProvider {
  return {
    name,
    supportedFormats: ['wav'],
    getVoices: () => [],
    speak: async (options: TTSSpeakOptions): Promise<TTSSpeakResult> => {
      calls.push({ text: options.text });
      return result(options);
    },
  };
}

let playSpy: ReturnType<typeof spyOn> | null = null;

afterEach(() => {
  playSpy?.mockRestore();
  playSpy = null;
  for (const name of registered.splice(0)) {
    TTSRegistry.unregister(name);
  }
  calls.length = 0;
});

describe('VoiceService.speak', () => {
  it('无 persona 时使用注册表默认 Provider 并播放', async () => {
    const name = `mock-default-${Date.now()}`;
    const provider = makeProvider(name, () => ({
      success: true,
      audioData: Buffer.alloc(3200),
      audioFormat: 'wav',
    }));
    TTSRegistry.register(provider, true);
    registered.push(name);

    playSpy = spyOn(PlaybackManager.prototype, 'play').mockImplementation(
      async () => {}
    );

    const service = new VoiceService();
    await service.speak({ text: '默认 Provider 测试' });

    expect(calls).toHaveLength(1);
    expect(calls[0]?.text).toBe('默认 Provider 测试');
    expect(playSpy).toHaveBeenCalledTimes(1);
    service.destroy();
  });

  it('Provider 合成失败时向调用方抛出错误', async () => {
    const name = `mock-fail-${Date.now()}`;
    const provider = makeProvider(name, () => ({
      success: false,
      error: 'mock 合成失败',
    }));
    TTSRegistry.register(provider, true);
    registered.push(name);

    playSpy = spyOn(PlaybackManager.prototype, 'play').mockImplementation(
      async () => {}
    );

    const service = new VoiceService();
    await expect(service.speak({ text: '失败测试' })).rejects.toThrow(
      /合成失败|mock/
    );
    expect(playSpy).not.toHaveBeenCalled();
    service.destroy();
  });
});
