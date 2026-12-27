import { describe, expect, it } from 'bun:test';

import { DependencyRegistry } from '../src/core/DependencyRegistry';

describe('DependencyRegistry withdraw 重入幂等', () => {
  it('订阅者在 withdraw 通知内再次 withdraw 不重复通知且最终移除', () => {
    const registry = new DependencyRegistry();
    registry.provide('k', 1);

    let withdrawNotifications = 0;
    let seenOnWithdraw: unknown;
    registry.subscribe('k', (change) => {
      if (change.type !== 'withdraw') return;
      withdrawNotifications++;
      seenOnWithdraw = registry.inject('k');
      if (withdrawNotifications === 1) {
        registry.withdraw('k');
      }
    });

    registry.withdraw('k');

    expect(withdrawNotifications).toBe(1);
    expect(seenOnWithdraw).toBe(1);
    expect(registry.size()).toBe(0);
    expect(registry.inject('k')).toBeUndefined();

    registry.withdraw('k');
    expect(withdrawNotifications).toBe(1);
  });
});
