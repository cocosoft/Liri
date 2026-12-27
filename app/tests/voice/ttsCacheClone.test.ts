/**
 * TTSCache 副本隔离回归（Issue #1533）
 */
import { describe, it, expect, afterEach } from 'bun:test';
import { TTSRegistry } from '@openliri/service/services/voice/services/ttsProvider';
import type { TTSProvider } from '@openliri/service/services/voice/services/ttsTypes';

const registered: string[] = [];

afterEach(() => {
  for (const name of registered.splice(0)) TTSRegistry.unregister(name);
  TTSRegistry.configureQueue({ enabled: true, concurrency: 1 });
  TTSRegistry.clearQueue();
  TTSRegistry.clearCache();
});

describe('TTSCache 副本隔离', () => {
  it('调用方修改结果不会污染缓存后续命中', async () => {
    const name = `tts-cache-clone-${Date.now()}`;
    let calls = 0;
    const provider: TTSProvider = {
      name,
      supportedFormats: ['wav'],
      getVoices: () => [],
      speak: async () => {
        calls++;
        return {
          success: true,
          audioData: Buffer.from([1, 2, 3]),
          audioFormat: 'wav',
        };
      },
    };
    TTSRegistry.register(provider, true);
    registered.push(name);
    TTSRegistry.configureQueue({ enabled: false });
    TTSRegistry.clearCache();

    const first = await TTSRegistry.speak({ text: 'cache clone' }, name);
    expect(calls).toBe(1);
    expect(first.success).toBe(true);
    expect(first.audioData?.[0]).toBe(1);

    first.audioData![0] = 99;
    (first as { success: boolean }).success = false;

    const second = await TTSRegistry.speak({ text: 'cache clone' }, name);
    expect(calls).toBe(1);
    expect(second.success).toBe(true);
    expect(second.audioData?.[0]).toBe(1);
  });
});
