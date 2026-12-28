import { describe, expect, it } from 'bun:test';
import {
  listOrchestrationModes,
  type OrchestrationModeId,
} from '../../../shared/utils/orchestrationModeMatrix';

describe('编排模式职责收敛矩阵（#1619）', () => {
  const modes = listOrchestrationModes();

  it('模式 ID 唯一，且每条都有归属 / 触发 / 决策事件 / 收敛边界', () => {
    const ids = modes.map((mode) => mode.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const mode of modes) {
      const id: OrchestrationModeId = mode.id;
      expect(typeof id).toBe('string');
      expect(mode.owner.trim().length).toBeGreaterThan(0);
      expect(mode.trigger.trim().length).toBeGreaterThan(0);
      expect(mode.decisionEvent.trim().length).toBeGreaterThan(0);
      expect(mode.convergence.trim().length).toBeGreaterThan(0);
    }
  });

  it('覆盖统一路由模式与 pattern 路由', () => {
    const routeModes = new Set(
      modes
        .map((mode) => ('routeMode' in mode ? mode.routeMode : undefined))
        .filter((mode): mode is string => typeof mode === 'string')
    );
    for (const mode of ['plan_driven', 'code_mode', 'standard']) {
      expect(routeModes.has(mode)).toBe(true);
    }
    const patternRoutes = new Set(
      modes
        .map((mode) => mode.patternRoute)
        .filter((route): route is 'research' | 'verify' => route !== null)
    );
    expect(patternRoutes.has('research')).toBe(true);
    expect(patternRoutes.has('verify')).toBe(true);
  });

  it('返回副本：修改结果不影响登记表', () => {
    const first = listOrchestrationModes();
    (first[0] as { owner: string }).owner = '__mutated__';
    expect(listOrchestrationModes()[0].owner).not.toBe('__mutated__');
  });
});
