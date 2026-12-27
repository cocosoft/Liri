/**
 * TTS 队列动态调高并发立即调度回归（Issue #1469）
 */
import { describe, it, expect, afterEach } from 'bun:test';
import { TTSRegistry } from '@openliri/service/services/voice/services/ttsProvider';
import type { TTSProvider } from '@openliri/service/services/voice/services/ttsTypes';

const registered: string[] = [];

afterEach(() => {
  for (const name of registered.splice(0)) TTSRegistry.unregister(name);
  TTSRegistry.configureQueue({ enabled: true, concurrency: 1 });
  TTSRegistry.clearCache();
});

describe('TTS 队列并发配置即时生效', () => {
  it('调高 concurrency 后立即启动已排队任务', async () => {
    const name = `queue-config-${Date.now()}`;
    const calls: string[] = [];
    let releaseFirst: () => void = () => {};
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });

    const provider: TTSProvider = {
      name,
      supportedFormats: ['wav'],
      getVoices: () => [],
      speak: async (options) => {
        calls.push(options.text);
        if (options.text === 'first') {
          await firstGate;
        }
        return {
          success: true,
          audioData: Buffer.alloc(1600),
          audioFormat: 'wav',
        };
      },
    };
    TTSRegistry.register(provider, true);
    registered.push(name);
    TTSRegistry.configureQueue({ enabled: true, concurrency: 1 });

    const first = TTSRegistry.speak({ text: 'first' }, name);
    await new Promise((resolve) => setTimeout(resolve, 20));
    const second = TTSRegistry.speak({ text: 'second' }, name);
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(calls).not.toContain('second');

    TTSRegistry.configureQueue({ enabled: true, concurrency: 2 });
    await new Promise((resolve) => setTimeout(resolve, 30));

    try {
      expect(calls).toContain('second');
    } finally {
      releaseFirst();
      await Promise.allSettled([first, second]);
    }
  });
});
