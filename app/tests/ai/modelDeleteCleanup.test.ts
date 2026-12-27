// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * Issue #444：删除模型（含定价面板入口）必须统一清理：
 * 图片预算 override、ModelRegistry 缓存、ModelRouter UUID 缓存与任务/当前/阶段引用。
 */
import { describe, expect, it, spyOn } from 'bun:test';
import { readFileSync } from 'node:fs';
import { getConfigManager } from '@openliri/infra/config';
import { cleanupDeletedModelArtifacts } from '../../src/ai/api/ModelAPI';
import { ModelRegistry } from '../../src/ai/models/ModelRegistry';
import { ModelRouter } from '../../src/ai/modelRouter';

describe('模型删除级联清理（Issue #444）', () => {
  it('cleanupDeletedModelArtifacts 清 override 并以 UUID 清理任务引用/缓存', async () => {
    const draft: Record<string, unknown> = {
      'models.overrides.m-1.imagePixelBudget': 100,
      'models.overrides.m-2.imagePixelBudget': 200,
    };
    let mutated: Record<string, unknown> | undefined;
    const mutateSpy = spyOn(
      getConfigManager(),
      'mutateConfigFile'
    ).mockImplementation((mutator: (d: never) => void) => {
      const copy = structuredClone(draft);
      mutator(copy as never);
      mutated = copy;
      return copy as never;
    });
    const refreshSpy = spyOn(
      ModelRegistry.getInstance(),
      'refreshDbPricing'
    ).mockResolvedValue(undefined);
    const router = ModelRouter.getInstance();
    const invalidateSpy = spyOn(
      router,
      'invalidateUuidCache'
    ).mockResolvedValue(undefined);
    const cleanupSpy = spyOn(router, 'cleanupTaskRef').mockResolvedValue([]);

    try {
      await cleanupDeletedModelArtifacts({ id: 'uuid-1', modelId: 'm-1' });
      expect(cleanupSpy).toHaveBeenCalledWith('uuid-1');
      expect(invalidateSpy).toHaveBeenCalled();
      expect(refreshSpy).toHaveBeenCalled();
      expect(mutateSpy).toHaveBeenCalled();
      expect(mutated).toBeDefined();
      expect(
        Object.prototype.hasOwnProperty.call(
          mutated,
          'models.overrides.m-1.imagePixelBudget'
        )
      ).toBe(false);
      expect(mutated?.['models.overrides.m-2.imagePixelBudget']).toBe(200);
    } finally {
      cleanupSpy.mockRestore();
      invalidateSpy.mockRestore();
      refreshSpy.mockRestore();
      mutateSpy.mockRestore();
    }
  });

  it('handleDeletePricing 先取 existing、删除后调用统一清理；handleDeleteModel 复用同一 helper', () => {
    const pricingSrc = readFileSync(
      new URL('../../src/ai/api/PricingAPI.ts', import.meta.url),
      'utf8'
    );
    const pStart = pricingSrc.indexOf(
      'export async function handleDeletePricing'
    );
    expect(pStart).toBeGreaterThan(-1);
    const pBlock = pricingSrc.slice(pStart);
    const getAt = pBlock.indexOf('getPricing(modelId)');
    const deleteAt = pBlock.indexOf('deletePricing(modelId)');
    const cleanupAt = pBlock.indexOf('cleanupDeletedModelArtifacts(existing)');
    expect(getAt).toBeGreaterThan(-1);
    expect(deleteAt).toBeGreaterThan(getAt);
    expect(cleanupAt).toBeGreaterThan(deleteAt);

    const modelSrc = readFileSync(
      new URL('../../src/ai/api/ModelAPI.ts', import.meta.url),
      'utf8'
    );
    const mStart = modelSrc.indexOf('export async function handleDeleteModel');
    const mEnd = modelSrc.indexOf(
      'export async function handleSyncOfficialPricing'
    );
    const mBlock = modelSrc.slice(mStart, mEnd);
    expect(mBlock).toContain('cleanupDeletedModelArtifacts(existing)');
  });
});
