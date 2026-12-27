/**
 * Agent spawn 暂停开关多租户隔离（issue #615）
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { runWithPrincipal } from '@openliri/kernel/identity/requestScope.js';
import type { Principal } from '@openliri/kernel/identity/principal';
import {
  getSpawnPauseState,
  isSpawnPaused,
  resetSpawnPause,
  setSpawnPaused,
} from '@openliri/tool-agent/AgentTool/spawnPause';

const principalA: Principal = {
  tenantId: 'spawn-a',
  userId: 'alice',
  roles: ['user'],
};
const principalB: Principal = {
  tenantId: 'spawn-b',
  userId: 'bob',
  roles: ['user'],
};

const as = <T>(principal: Principal, fn: () => T): T =>
  runWithPrincipal(principal, fn);

beforeEach(() => {
  resetSpawnPause();
});

afterEach(() => {
  resetSpawnPause();
});

describe('Agent spawn 暂停开关多租户隔离（issue #615）', () => {
  test('租户 A 暂停不影响租户 B 与本地身份', () => {
    as(principalA, () => setSpawnPaused(true, 'A 刹车'));

    expect(as(principalA, () => getSpawnPauseState())).toEqual({
      paused: true,
      reason: 'A 刹车',
      changedAt: expect.any(Number),
    });
    expect(as(principalA, () => isSpawnPaused())).toBe(true);
    expect(as(principalB, () => isSpawnPaused())).toBe(false);
    expect(as(principalB, () => getSpawnPauseState())).toEqual({
      paused: false,
    });
    expect(isSpawnPaused()).toBe(false);
  });

  test('租户 B 可独立暂停/恢复且不影响租户 A', () => {
    as(principalA, () => setSpawnPaused(true, 'A 刹车'));
    as(principalB, () => setSpawnPaused(true, 'B 刹车'));
    expect(as(principalB, () => getSpawnPauseState().reason)).toBe('B 刹车');

    as(principalB, () => setSpawnPaused(false));
    expect(as(principalB, () => isSpawnPaused())).toBe(false);
    expect(as(principalA, () => isSpawnPaused())).toBe(true);
    expect(as(principalA, () => getSpawnPauseState().reason)).toBe('A 刹车');
  });
});
