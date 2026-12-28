// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * Issue #320：PUT /v1/models/phase-mapping 必须与任务分工保存一致：
 * 先做扁平映射形状校验，再对本次改动的阶段键做目标模型/供应商可用性校验。
 */
import { describe, expect, it } from 'bun:test';
import { readFileSync } from 'node:fs';
import {
  validatePhaseMappingSave,
  type TaskRoutingValidationDeps,
} from '../../src/ai/api/ModelRuntimeAPI';

const records: Record<
  string,
  { displayName: string; providerId: string; enabled: boolean }
> = {
  'm-good': { displayName: 'Good', providerId: 'p1', enabled: true },
  'm-disabled': { displayName: 'Disabled', providerId: 'p1', enabled: false },
  'm-inactive': { displayName: 'Inactive', providerId: 'p2', enabled: true },
};

const deps: TaskRoutingValidationDeps = {
  getPricingById: async (id) => records[id],
  getPricing: async () => undefined,
  listProviders: async () => [
    {
      id: 'p1',
      providerType: 'openai',
      name: 'P1',
      isActive: true,
    },
    {
      id: 'p2',
      providerType: 'anthropic',
      name: 'P2',
      isActive: false,
    },
  ],
};

describe('validatePhaseMappingSave（Issue #320）', () => {
  it('非字符串值返回 shapeErrors 且不校验目标', async () => {
    const result = await validatePhaseMappingSave(
      { plan: { nested: true } },
      {},
      deps
    );
    expect(result.shapeErrors).toEqual(['plan']);
    expect(result.routingProblems).toEqual([]);
  });

  it('改动指向不存在模型 ⇒ routingProblems 非空', async () => {
    const result = await validatePhaseMappingSave(
      { plan: 'm-missing' },
      {},
      deps
    );
    expect(result.shapeErrors).toEqual([]);
    expect(result.routingProblems.join('；')).toContain('不存在');
  });

  it('改动指向禁用模型 / 未激活供应商 ⇒ routingProblems 非空', async () => {
    const disabled = await validatePhaseMappingSave(
      { do: 'm-disabled' },
      {},
      deps
    );
    expect(disabled.routingProblems.join('；')).toContain('已禁用');

    const inactive = await validatePhaseMappingSave(
      { check: 'm-inactive' },
      {},
      deps
    );
    expect(inactive.routingProblems.join('；')).toContain('未激活');
  });

  it('有效目标通过校验', async () => {
    const result = await validatePhaseMappingSave(
      { plan: 'm-good', do: 'm-good' },
      {},
      deps
    );
    expect(result.shapeErrors).toEqual([]);
    expect(result.routingProblems).toEqual([]);
  });

  it('未改动的历史坏条目不阻断本次保存', async () => {
    const result = await validatePhaseMappingSave(
      { plan: 'm-missing', do: 'm-good' },
      { plan: 'm-missing' },
      deps
    );
    expect(result.shapeErrors).toEqual([]);
    expect(result.routingProblems).toEqual([]);
  });

  it('handleSavePhaseMapping 按 形状校验 → 可用性校验 → setPhaseMapping 顺序接线', () => {
    const src = readFileSync(
      new URL('../../src/ai/api/modelRuntimeTaskHandlers.ts', import.meta.url),
      'utf8'
    );
    const start = src.indexOf('export async function handleSavePhaseMapping');
    expect(start).toBeGreaterThan(-1);
    const end = src.indexOf('export async function handleValidateTasks', start);
    expect(end).toBeGreaterThan(start);
    const block = src.slice(start, end);

    const helperAt = block.indexOf('validatePhaseMappingSave(');
    const shapeAt = block.indexOf('if (shapeErrors.length > 0)');
    const routingAt = block.indexOf('if (routingProblems.length > 0)');
    const setAt = block.indexOf('setPhaseMapping(');
    expect(helperAt).toBeGreaterThan(-1);
    expect(shapeAt).toBeGreaterThan(helperAt);
    expect(routingAt).toBeGreaterThan(shapeAt);
    expect(setAt).toBeGreaterThan(routingAt);
  });
});
