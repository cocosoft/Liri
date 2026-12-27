// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * Issue #146：ModelRegistry 从 DB 重载时必须清理 discoveredModels 与 owner 窗口缓存，
 * 否则 discover 初始值遮蔽 DB 编辑，删除模型后运行期仍残留。
 */
import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { ModelRegistry } from '../../src/ai/models/ModelRegistry';
import {
  modelPricingService,
  resetModelPricingScopedForTest,
} from '../../src/ai/models/ModelPricingService';
import {
  clearModelWindowsForOwner,
  getModelWindow,
} from '@openliri/infra/utils/ContextWindowResolver';
import type { Principal } from '@openliri/kernel/identity/principal';
import { runWithPrincipal } from '@openliri/kernel/identity/requestScope';

const dataDir = mkdtempSync(join(tmpdir(), 'model-registry-discover-'));
const tenantId = `discover-${process.pid}-${Math.random().toString(36).slice(2, 8)}`;
const ALICE: Principal = { tenantId, userId: 'alice', roles: ['user'] };

const registry = () => ModelRegistry.getInstance();
const as = <T>(fn: () => T): T => runWithPrincipal(ALICE, fn);

beforeAll(async () => {
  process.env.LIRI_DATA_DIR = dataDir;
  resetModelPricingScopedForTest();
  ModelRegistry.resetCacheForTest();
  await as(async () => {
    await modelPricingService.initialize();
  });
});

afterAll(() => {
  as(() => clearModelWindowsForOwner(`${ALICE.tenantId}:${ALICE.userId}`));
  ModelRegistry.resetCacheForTest();
  resetModelPricingScopedForTest();
  delete process.env.LIRI_DATA_DIR;
  try {
    rmSync(dataDir, { recursive: true, force: true });
  } catch {
    // Windows：句柄释放滞后 ⇒ 交给系统临时目录清理
  }
});

describe('ModelRegistry DB 重载清理（Issue #146）', () => {
  it('discover 初始值不得遮蔽 DB 中的模型定义', async () => {
    const modelId = 'discover-stale-edit';
    await as(async () => {
      await modelPricingService.upsertPricing({
        modelId,
        contextWindow: 64000,
        maxOutputTokens: 2048,
        inputCostPerMillion: 0,
        outputCostPerMillion: 0,
      });
      registry().discoverModel(modelId, {
        contextWindow: 4096,
        maxOutputTokens: 1024,
      });
      await registry().refreshDbPricing();
    });

    expect(as(() => registry().getModel(modelId)?.contextWindow)).toBe(64000);
    expect(as(() => registry().getModel(modelId)?.maxOutputTokens)).toBe(2048);
  });

  it('删除模型后 getModel / ALL_MODEL_CONFIGS / 窗口缓存全部清除', async () => {
    const modelId = 'discover-stale-delete';
    let recordId = '';
    await as(async () => {
      await modelPricingService.upsertPricing({
        modelId,
        contextWindow: 32000,
        maxOutputTokens: 1024,
        inputCostPerMillion: 0,
        outputCostPerMillion: 0,
      });
      registry().discoverModel(modelId, {
        contextWindow: 8192,
        maxOutputTokens: 512,
      });
      await registry().refreshDbPricing();
      recordId = (await modelPricingService.getPricing(modelId))!.id;
    });

    expect(as(() => registry().getModel(modelId)?.contextWindow)).toBe(32000);
    expect(as(() => getModelWindow(modelId))).toBe(32000);

    await as(async () => {
      await modelPricingService.deleteModelById(recordId);
      await registry().refreshDbPricing();
    });

    expect(as(() => registry().getModel(modelId))).toBeUndefined();
    expect(
      as(() => registry().getAllModelsAsRecord()[modelId])
    ).toBeUndefined();
    expect(as(() => getModelWindow(modelId))).toBeUndefined();
  });

  it('DB 为空（删掉当前 owner 全部模型）时清空缓存并清掉窗口', async () => {
    const modelId = 'discover-stale-last';
    await as(async () => {
      await modelPricingService.upsertPricing({
        modelId,
        contextWindow: 16000,
        maxOutputTokens: 512,
        inputCostPerMillion: 0,
        outputCostPerMillion: 0,
      });
      registry().discoverModel(modelId, { contextWindow: 4096 });
      await registry().refreshDbPricing();

      const all = await modelPricingService.getAllPricing();
      for (const rec of all) {
        await modelPricingService.deleteModelById(rec.id);
      }
      await registry().refreshDbPricing();
    });

    expect(as(() => registry().getModel(modelId))).toBeUndefined();
    expect(as(() => registry().getAllModelsAsRecord())).toEqual({});
    expect(as(() => getModelWindow(modelId))).toBeUndefined();
  });
});
