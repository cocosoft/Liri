/**
 * GitHub #256：recalculateAll 同档分数变化也必须回写 score。
 */
import { describe, expect, it } from 'bun:test';
import {
  MemoryPriorityManager,
  PriorityTier,
} from '@openliri/infra/memory/priority/MemoryPriorityManager';

describe('MemoryPriorityManager 同档回写（#256）', () => {
  it('同档分数变化返回 0 但 score 更新；跨档仍返回 1', () => {
    const manager = new MemoryPriorityManager();
    const assigned = manager.assignPriority('m', [
      { name: 'w', weight: 1, value: 0.95 },
    ]);
    expect(assigned.tier).toBe(PriorityTier.CRITICAL);

    manager.getPriority('m')!.factors[0].value = 0.92;
    const sameTierChanged = manager.recalculateAll();
    expect(sameTierChanged).toBe(0);
    const afterSameTier = manager.getPriority('m')!;
    expect(afterSameTier.tier).toBe(PriorityTier.CRITICAL);
    expect(afterSameTier.score).toBeCloseTo(0.92, 5);

    manager.getPriority('m')!.factors[0].value = 0.5;
    const tierChanged = manager.recalculateAll();
    expect(tierChanged).toBe(1);
    expect(manager.getPriority('m')!.tier).toBe(PriorityTier.MEDIUM);
    expect(manager.getPriority('m')!.score).toBeCloseTo(0.5, 5);
  });
});
