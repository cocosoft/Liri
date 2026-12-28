/**
 * GitHub #605：TeamMemorySyncService.uploadMemory fetch 异常也清理超时定时器。
 */
import { afterEach, describe, expect, it } from 'bun:test';
import { TeamMemorySyncService } from '@openliri/infra/memory/services/TeamMemorySyncService';

const originalFetch = globalThis.fetch;
const originalSetTimeout = globalThis.setTimeout;
const originalClearTimeout = globalThis.clearTimeout;

afterEach(() => {
  globalThis.fetch = originalFetch;
  globalThis.setTimeout = originalSetTimeout;
  globalThis.clearTimeout = originalClearTimeout;
});

describe('uploadMemory 超时定时器清理（#605）', () => {
  it('fetch reject 时 clearTimeout 仍被调用', async () => {
    const service = new TeamMemorySyncService({
      serverUrl: 'http://127.0.0.1:1',
      teamId: 'team-1',
      localDir: '/tmp/unused-team-dir',
      timeout: 60_000,
      enableSecretScan: false,
    });
    const internal = service as unknown as {
      uploadMemory(memoryId: string, content: string): Promise<void>;
    };

    const timers = new Set<ReturnType<typeof setTimeout>>();
    const cleared = new Set<ReturnType<typeof setTimeout>>();
    globalThis.setTimeout = ((
      fn: (...args: unknown[]) => void,
      ms?: number,
      ...args: unknown[]
    ) => {
      const timer = originalSetTimeout(fn, ms, ...args);
      timers.add(timer);
      return timer;
    }) as typeof setTimeout;
    globalThis.clearTimeout = ((timer?: ReturnType<typeof setTimeout>) => {
      if (timer) cleared.add(timer);
      return originalClearTimeout(timer);
    }) as typeof clearTimeout;
    globalThis.fetch = (async () => {
      throw new Error('network down');
    }) as unknown as typeof fetch;

    await expect(internal.uploadMemory('m1', 'hello')).rejects.toThrow(
      /network down/
    );
    expect(timers.size).toBeGreaterThan(0);
    expect([...timers].every((timer) => cleared.has(timer))).toBe(true);
  });
});
