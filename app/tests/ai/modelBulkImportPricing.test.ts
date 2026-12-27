// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * Issue #300：批量导入已有模型必须保留原 input/output 价格，不得重置为 0。
 */
import { describe, expect, it } from 'bun:test';
import { readFileSync } from 'node:fs';
import { buildBulkImportPricingParams } from '../../src/ai/api/ModelAPI';

describe('buildBulkImportPricingParams（Issue #300）', () => {
  it('已有模型导入时保留原 input/output 价格', () => {
    const params = buildBulkImportPricingParams('existing-model', 'prov-1', {
      inputCostPerMillion: 1.5,
      outputCostPerMillion: 2.5,
    });

    expect(params.modelId).toBe('existing-model');
    expect(params.providerId).toBe('prov-1');
    expect(params.inputCostPerMillion).toBe(1.5);
    expect(params.outputCostPerMillion).toBe(2.5);
  });

  it('新模型导入仍使用 0/0 价格并绑定 providerId', () => {
    const params = buildBulkImportPricingParams('new-model', 'prov-2');

    expect(params.modelId).toBe('new-model');
    expect(params.providerId).toBe('prov-2');
    expect(params.inputCostPerMillion).toBe(0);
    expect(params.outputCostPerMillion).toBe(0);
  });

  it('handleBulkImportModels 先读取 existing 再构造参数', () => {
    const src = readFileSync(
      new URL('../../src/ai/api/ModelAPI.ts', import.meta.url),
      'utf8'
    );
    const start = src.indexOf('export async function handleBulkImportModels');
    expect(start).toBeGreaterThan(-1);
    const end = src.indexOf('export async function handleToggleModel', start);
    expect(end).toBeGreaterThan(start);
    const block = src.slice(start, end);

    const existingAt = block.indexOf('getPricing(modelId)');
    const helperAt = block.indexOf(
      'buildBulkImportPricingParams(modelId, providerId, existing)'
    );
    expect(existingAt).toBeGreaterThan(-1);
    expect(helperAt).toBeGreaterThan(existingAt);
  });
});
