import { afterEach, describe, expect, it } from 'bun:test';

import { SimpleMutex } from '../src/core/SimpleMutex';

const originalNow = Date.now;

afterEach(() => {
  Date.now = originalNow;
});

describe('SimpleMutex 持有时间', () => {
  it('排队等待者获锁后 createdAt 重置为本次获锁时刻', async () => {
    let fakeNow = 1000;
    Date.now = () => fakeNow;

    const mutex = new SimpleMutex();
    await mutex.acquire();
    expect(mutex.isLocked()).toBe(true);
    expect(mutex.getHeldDurationMs()).toBe(0);

    fakeNow = 1100;
    const second = mutex.acquire();
    fakeNow = 1500;
    mutex.release();
    await second;

    expect(mutex.isLocked()).toBe(true);
    expect(mutex.getHeldDurationMs()).toBe(0);

    fakeNow = 1600;
    expect(mutex.getHeldDurationMs()).toBe(100);

    mutex.release();
    expect(mutex.isLocked()).toBe(false);
    expect(mutex.getHeldDurationMs()).toBe(0);
  });

  it('timeoutMs 为 Infinity/超大有限值时不因 setTimeout 溢出立即误超时', async () => {
    for (const timeout of [Infinity, Number.MAX_SAFE_INTEGER]) {
      const mutex = new SimpleMutex();
      await mutex.acquire();
      let settled = false;
      const waiter = mutex.acquire(timeout).then(
        () => {
          settled = true;
        },
        () => {
          settled = true;
        }
      );

      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(settled).toBe(false);

      mutex.release();
      await waiter;
      mutex.release();
    }
  });
});
