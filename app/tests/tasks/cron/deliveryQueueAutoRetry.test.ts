/**
 * DeliveryQueue startAutoRetry / processNext 无 handler 回归（issue #2274）。
 */
import { afterEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DeliveryQueue } from '@openliri/tasks/cron/DeliveryQueue';

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // 清理失败不影响断言
    }
  }
});

describe('DeliveryQueue 自动重试（issue #2274）', () => {
  it('processNext 无 handler 不处理计数；startAutoRetry 无 handler 抛错', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'delivery-auto-retry-'));
    dirs.push(dir);
    const queue = new DeliveryQueue(join(dir, 'queue.db'));
    await queue.init();
    try {
      expect(await queue.processNext()).toBe(0);
      expect(() => queue.startAutoRetry()).toThrow(/handler/i);

      let calls = 0;
      const handler = async () => {
        calls++;
        return true;
      };
      queue.startAutoRetry(handler, 1_000_000);
      try {
        await new Promise((r) => setTimeout(r, 10));
        expect(calls).toBe(0);
      } finally {
        queue.stopAutoRetry();
      }
    } finally {
      await queue.close();
    }
  });
});
