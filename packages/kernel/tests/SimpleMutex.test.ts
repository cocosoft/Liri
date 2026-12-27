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
});
