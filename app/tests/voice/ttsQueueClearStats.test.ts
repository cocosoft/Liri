/**
 * TTSPriorityQueue clear 统计回归（Issue #1752）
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

describe('TTSPriorityQueue clear 失败统计', () => {
  it('清空等待队列时把被拒绝条目计入 totalFailed', async () => {
    const name = `queue-clear-stats-${Date.now()}`;
    let releaseFirst: () => void = () => {};
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    const provider: TTSProvider = {
      name,
      supportedFormats: ['wav'],
      getVoices: () => [],
      speak: async (options) => {
        if (options.text === 'first') await firstGate;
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
    second.catch(() => {});
    await new Promise((resolve) => setTimeout(resolve, 10));

    const before = TTSRegistry.getQueueStats();
    TTSRegistry.clearQueue();
    await second.catch(() => {});
    const after = TTSRegistry.getQueueStats();

    try {
      expect(after.totalFailed - before.totalFailed).toBe(1);
    } finally {
      releaseFirst();
      await first;
    }
  });
});
