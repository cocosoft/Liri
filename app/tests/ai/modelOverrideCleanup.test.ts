// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * Issue #361：删除模型时必须清理该模型的图片预算 override 配置，
 * 覆盖原始/URL 编码扁平键与历史嵌套形态，且不误删相似前缀模型。
 */
import { describe, expect, it, spyOn } from 'bun:test';
import { readFileSync } from 'node:fs';
import { getConfigManager } from '@openliri/infra/config';
import {
  clearModelImageOverride,
  collectModelOverrideKeys,
} from '../../src/ai/models/modelImageLimits';

describe('模型删除清理图片预算 override（Issue #361）', () => {
  it('collectModelOverrideKeys 收集 raw/encoded 精确键与前缀键，不误伤相似前缀', () => {
    const config = {
      'models.overrides.gemini-2.5-flash.imagePixelBudget': 500000,
      'models.overrides.gemini-2.5-flash.imageMaxBytes': '200000',
      'models.overrides.gemini-2.5-flash-legacy.imagePixelBudget': 999,
      'models.overrides.gemini-2.5-flashy.imageMaxBytes': 888,
      'models.overrides.qwen3-vl%3Alatest.imagePixelBudget': 400000,
      'unrelated.key': 1,
    };

    expect(collectModelOverrideKeys(config, 'gemini-2.5-flash').sort()).toEqual(
      [
        'models.overrides.gemini-2.5-flash.imageMaxBytes',
        'models.overrides.gemini-2.5-flash.imagePixelBudget',
      ]
    );
    expect(collectModelOverrideKeys(config, 'qwen3-vl:latest')).toEqual([
      'models.overrides.qwen3-vl%3Alatest.imagePixelBudget',
    ]);
    expect(collectModelOverrideKeys(null, 'x')).toEqual([]);
    expect(collectModelOverrideKeys(config, undefined)).toEqual([]);
  });

  it('clearModelImageOverride 删除扁平键与嵌套键并保留相似前缀/无关配置', () => {
    const draft: Record<string, unknown> = {
      'models.overrides.gemini-2.5-flash.imagePixelBudget': 500000,
      'models.overrides.gemini-2.5-flash.imageMaxBytes': '200000',
      'models.overrides.gemini-2.5-flash-legacy.imagePixelBudget': 999,
      'unrelated.key': 1,
      models: {
        overrides: {
          'gemini-2.5-flash': { imagePixelBudget: 300000 },
          'gemini-2.5-flash-legacy': { imagePixelBudget: 111 },
        },
      },
    };
    const spy = spyOn(
      getConfigManager(),
      'mutateConfigFile'
    ).mockImplementation((mutator: (draft: never) => void) => {
      mutator(draft as never);
      return draft as never;
    });
    try {
      const removed = clearModelImageOverride('gemini-2.5-flash');
      expect(removed).toBeGreaterThanOrEqual(3);
      expect(
        Object.prototype.hasOwnProperty.call(
          draft,
          'models.overrides.gemini-2.5-flash.imagePixelBudget'
        )
      ).toBe(false);
      expect(
        Object.prototype.hasOwnProperty.call(
          draft,
          'models.overrides.gemini-2.5-flash.imageMaxBytes'
        )
      ).toBe(false);
      expect(
        draft['models.overrides.gemini-2.5-flash-legacy.imagePixelBudget']
      ).toBe(999);
      expect(draft['unrelated.key']).toBe(1);
      const overrides = (draft.models as { overrides: Record<string, unknown> })
        .overrides;
      expect(
        Object.prototype.hasOwnProperty.call(overrides, 'gemini-2.5-flash')
      ).toBe(false);
      expect(overrides['gemini-2.5-flash-legacy']).toBeDefined();
    } finally {
      spy.mockRestore();
    }
  });

  it('handleDeleteModel 先取 existing、删除成功后调用共享清理 helper', () => {
    const src = readFileSync(
      new URL('../../src/ai/api/ModelAPI.ts', import.meta.url),
      'utf8'
    );
    const start = src.indexOf('export async function handleDeleteModel');
    expect(start).toBeGreaterThan(-1);
    const end = src.indexOf(
      'export async function handleSyncOfficialPricing',
      start
    );
    expect(end).toBeGreaterThan(start);
    const block = src.slice(start, end);

    const existingAt = block.indexOf('getPricingById(id)');
    const deleteAt = block.indexOf('deleteModelById(id)');
    const cleanupAt = block.indexOf('cleanupDeletedModelArtifacts(existing)');
    expect(existingAt).toBeGreaterThan(-1);
    expect(deleteAt).toBeGreaterThan(existingAt);
    expect(cleanupAt).toBeGreaterThan(deleteAt);

    const helperStart = src.indexOf(
      'export async function cleanupDeletedModelArtifacts'
    );
    expect(helperStart).toBeGreaterThan(-1);
    const helperEnd = src.indexOf(
      'export async function handleDeleteModel',
      helperStart
    );
    expect(helperEnd).toBeGreaterThan(helperStart);
    const helper = src.slice(helperStart, helperEnd);
    expect(helper).toContain('clearModelImageOverride(model.modelId)');
    expect(helper).toContain('logger.warning');
  });
});
