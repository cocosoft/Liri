import { describe, expect, it } from 'bun:test';
import {
  classifyRouteTaskCategory,
  resolveRouteTaskPreset,
  ROUTE_TASK_CATEGORIES,
} from '../../../shared/utils/routeTaskPreset';

describe('路由任务类别 → 专用预设映射（#1619）', () => {
  it('research 优先，其次 code_mode，再 plan_driven/危险工具，最后 general', () => {
    expect(
      classifyRouteTaskCategory({
        mode: 'code_mode',
        dangerousTool: true,
        researchIntent: true,
      })
    ).toBe('research');
    expect(
      classifyRouteTaskCategory({
        mode: 'code_mode',
        dangerousTool: false,
        researchIntent: false,
      })
    ).toBe('coding');
    expect(
      classifyRouteTaskCategory({
        mode: 'plan_driven',
        dangerousTool: false,
        researchIntent: false,
      })
    ).toBe('agent');
    expect(
      classifyRouteTaskCategory({
        mode: 'standard',
        dangerousTool: true,
        researchIntent: false,
      })
    ).toBe('agent');
    expect(
      classifyRouteTaskCategory({
        mode: 'standard',
        dangerousTool: false,
        researchIntent: false,
      })
    ).toBe('general');
  });

  it('每个类别都映射到既有 ModelRouter TaskType（无第二套路由词表）', () => {
    for (const category of ROUTE_TASK_CATEGORIES) {
      const preset = resolveRouteTaskPreset(category);
      expect(preset.presetId).toBe(category);
      expect(['chat', 'coding', 'agent']).toContain(preset.modelTaskType);
    }
    expect(resolveRouteTaskPreset('coding').modelTaskType).toBe('coding');
    expect(resolveRouteTaskPreset('research').modelTaskType).toBe('agent');
    expect(resolveRouteTaskPreset('general').modelTaskType).toBe('chat');
  });
});
