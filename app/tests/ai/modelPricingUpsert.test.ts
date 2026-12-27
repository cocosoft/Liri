// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * model_registry upsert 契约：`isCustom` / `enabled` 必须被写入。
 *
 * 回归背景（Issue #83）：UPDATE 分支漏写 is_custom/enabled，INSERT 硬编码 enabled=1，
 * 导致 `POST /v1/models` 更新已存在种子模型时仍被视为非自定义模型。
 */
import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { ModelPricingService } from '../../src/ai/models/ModelPricingService';

const dataDir = mkdtempSync(join(tmpdir(), 'model-pricing-upsert-'));
const dbPath = join(dataDir, 'app.db');
const svc = ModelPricingService.getInstance(dbPath);

beforeAll(async () => {
  await svc.initialize();
});

afterAll(() => {
  svc.close();
  try {
    rmSync(dataDir, { recursive: true, force: true });
  } catch {
    // Windows：句柄释放滞后 ⇒ 交给系统临时目录清理
  }
});

describe('ModelPricingService.upsertPricing — isCustom / enabled', () => {
  it('INSERT 尊重 enabled=false', async () => {
    const modelId = 'upsert-test-disabled-insert';
    const record = await svc.upsertPricing({
      modelId,
      displayName: 'Disabled Insert',
      inputCostPerMillion: 1,
      outputCostPerMillion: 2,
      enabled: false,
    });

    expect(record.isCustom).toBe(false);
    expect(record.enabled).toBe(false);
  });

  it('UPDATE 写入 isCustom 与 enabled', async () => {
    const modelId = 'upsert-test-toggle-flags';
    await svc.upsertPricing({
      modelId,
      displayName: 'Flags',
      inputCostPerMillion: 1,
      outputCostPerMillion: 2,
      isCustom: false,
      enabled: true,
    });

    const updated = await svc.upsertPricing({
      modelId,
      inputCostPerMillion: 3,
      outputCostPerMillion: 4,
      isCustom: true,
      enabled: false,
    });

    expect(updated.isCustom).toBe(true);
    expect(updated.enabled).toBe(false);
  });

  it('UPDATE 未传 isCustom/enabled 时保留旧值', async () => {
    const modelId = 'upsert-test-preserve-flags';
    await svc.upsertPricing({
      modelId,
      inputCostPerMillion: 1,
      outputCostPerMillion: 2,
      isCustom: true,
      enabled: false,
    });

    const updated = await svc.upsertPricing({
      modelId,
      displayName: 'Renamed Only',
      inputCostPerMillion: 5,
      outputCostPerMillion: 6,
    });

    expect(updated.displayName).toBe('Renamed Only');
    expect(updated.isCustom).toBe(true);
    expect(updated.enabled).toBe(false);
  });

  it('历史 pricingSource=custom 读取时归一为 manual', async () => {
    const modelId = 'upsert-test-legacy-custom-source';
    await svc.upsertPricing({
      modelId,
      inputCostPerMillion: 1,
      outputCostPerMillion: 2,
      pricingSource: 'custom',
    });

    const record = await svc.getPricing(modelId);
    expect(record?.pricingSource).toBe('manual');
  });
});
