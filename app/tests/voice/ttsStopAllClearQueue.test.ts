/**
 * TTSRegistry.stopAll 清空队列回归（Issue #1489）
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

describe('TTSRegistry.stopAll 队列清理', () => {
  it('stopAll 立即清空等待队列并拒绝排队任务，不再合成', async () => {
    const name = `stop-all-${Date.now()}`;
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
    second.catch(() => {});
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(calls).toEqual(['first']);

    TTSRegistry.stopAll();
    const outcome = await Promise.race([
      second.then(
        () => ({ status: 'resolved' as const, message: '' }),
        (err: unknown) => ({
          status: 'rejected' as const,
          message: err instanceof Error ? err.message : String(err),
        })
      ),
      new Promise<{ status: 'timeout'; message: string }>((resolve) =>
        setTimeout(() => resolve({ status: 'timeout', message: '' }), 300)
      ),
    ]);

    try {
      expect(outcome.status).toBe('rejected');
      expect(outcome.message).toContain('清空');
      expect(calls).not.toContain('second');
      expect(TTSRegistry.getQueueStats().queued).toBe(0);
    } finally {
      releaseFirst();
      await Promise.allSettled([first, second]);
    }
  });
});
