/**
 * #1836：路由分类/预设可执行基线与灰度回退验证。
 */
import { describe, expect, it } from 'bun:test';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  ROUTE_TASK_CATEGORIES,
  classifyRouteTaskCategory,
  classifyTaskCategoryFromText,
  resolveRouteTaskPreset,
  resolveRouteTaskPresetForSubagentType,
} from '../../../shared/utils/routeTaskPreset';
import { resolveRouteDecision } from '../../src/chat/manager/routing';

interface BaselineSample {
  message: string;
  taskCategory: string;
  presetId: string;
  modelTaskType: string;
  role: string;
}
interface Baseline {
  version: number;
  samples: BaselineSample[];
  rolloutDefaults: {
    codeModeEnabled: boolean;
    codeModeTrafficPercent: number;
    selfVerifyPatternDefault: boolean;
  };
}

const baseline = JSON.parse(
  readFileSync(
    resolve(
      import.meta.dir,
      '../../../.trae/architecture/route-task-baseline.json'
    ),
    'utf8'
  )
) as Baseline;

describe('#1836 路由分类/预设基线', () => {
  it('基线样例与文本分类/预设一致，且高优先级信号贯穿 RouteDecision', () => {
    expect(baseline.version).toBe(1);
    expect(baseline.samples.length).toBeGreaterThanOrEqual(7);
    for (const sample of baseline.samples) {
      expect(classifyTaskCategoryFromText(sample.message)).toBe(
        sample.taskCategory
      );
      const preset = resolveRouteTaskPreset(
        sample.taskCategory as (typeof ROUTE_TASK_CATEGORIES)[number]
      );
      expect(preset.presetId).toBe(sample.presetId);
      expect(preset.modelTaskType).toBe(sample.modelTaskType);
      expect(preset.role).toBe(sample.role);
    }
    // translation / verification 在 RouteDecision 中优先于 plan_driven/code_mode 旧信号
    const translated = resolveRouteDecision('把这个需求翻译成英文');
    expect(translated.taskCategory).toBe('translation');
    expect(translated.presetId).toBe('translation');
    const verified = resolveRouteDecision('验证这个改动并给出验收结论');
    expect(verified.taskCategory).toBe('verification');
    expect(verified.presetId).toBe('verification');
    // 路由入口与预设表使用同一份 presetId/role/toolSurface
    const general = resolveRouteDecision('你好');
    const generalPreset = resolveRouteTaskPreset(general.taskCategory);
    expect(general.presetId).toBe(general.taskCategory);
    expect(general.role).toBe(generalPreset.role);
    expect(ROUTE_TASK_CATEGORIES).toContain(general.taskCategory);
  });

  it('扩展类别预设均带提示词/角色，子代理映射不臆造未知类型', () => {
    for (const category of [
      'explore',
      'plan',
      'verification',
      'translation',
    ] as const) {
      const preset = resolveRouteTaskPreset(category);
      expect(preset.presetId).toBe(category);
      expect(preset.promptFragment.trim().length).toBeGreaterThan(0);
      expect(preset.role.trim().length).toBeGreaterThan(0);
    }
    expect(
      resolveRouteTaskPresetForSubagentType('verification')?.presetId
    ).toBe('verification');
    expect(resolveRouteTaskPresetForSubagentType('translation')?.presetId).toBe(
      'translation'
    );
    expect(
      resolveRouteTaskPresetForSubagentType('unknown-role')
    ).toBeUndefined();
  });

  it('灰度回退：未命中/关闭信号时回退到 general（不强制路由）', () => {
    expect(
      classifyRouteTaskCategory({
        mode: 'standard',
        dangerousTool: false,
        researchIntent: false,
      })
    ).toBe('general');
    const decision = resolveRouteDecision('你好');
    expect(['plan_driven', 'code_mode', 'standard']).toContain(decision.mode);
    expect(ROUTE_TASK_CATEGORIES).toContain(decision.taskCategory);
    expect(baseline.rolloutDefaults.codeModeTrafficPercent).toBe(0);
    expect(baseline.rolloutDefaults.codeModeEnabled).toBe(false);
  });
});
