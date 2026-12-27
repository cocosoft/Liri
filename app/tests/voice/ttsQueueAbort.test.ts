/**
 * TTS 队列等待中 abort 立即取消回归（Issue #1447）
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

describe('TTS 队列 abort 取消', () => {
  it('等待队列中的任务 abort 后立即 reject 且不再合成', async () => {
    const name = `queue-abort-${Date.now()}`;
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

    const controller = new AbortController();
    const second = TTSRegistry.speak(
      { text: 'second', signal: controller.signal },
      name
    );
    second.catch(() => {});

    controller.abort();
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
      expect(outcome.message).toContain('取消');
      expect(calls).not.toContain('second');
    } finally {
      releaseFirst();
      await first;
    }
  });
});
