/**
 * LifecycleTracker 角色归因（2026-12-03，Agent 治理 P2-3）
 */
import { describe, expect, it } from 'bun:test';
import { LifecycleTracker } from '../../src/tasks/LifecycleTracker';
import { TaskStatus } from '../../src/tasks/types';

describe('LifecycleTracker roleId', () => {
  it('有角色时写入 roleId，无角色时不产生该字段', () => {
    const tracker = new LifecycleTracker();
    tracker.record('started', TaskStatus.RUNNING, 'plan started', 'planner');
    tracker.record('progress', TaskStatus.RUNNING, 'no role');

    const [withRole, withoutRole] = tracker.getHistory();
    expect(withRole?.roleId).toBe('planner');
    expect(withoutRole && 'roleId' in withoutRole).toBe(false);
  });
});
