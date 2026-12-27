// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * Issue #848：POST /v1/pricing 请求体必须严格校验后再写入 model_registry。
 */
import { describe, expect, it } from 'bun:test';
import { readFileSync } from 'node:fs';
import { validatePricingUpsertPayload } from '../../src/ai/api/pricingValidation.js';

const pricingApiSrc = readFileSync(
  new URL('../../src/ai/api/PricingAPI.ts', import.meta.url),
  'utf8'
);

describe('validatePricingUpsertPayload（Issue #848）', () => {
  it('非法顶层/空 modelId/非法价格/倍率/字段类型返回 ok:false', () => {
    expect(validatePricingUpsertPayload(null).ok).toBe(false);
    expect(validatePricingUpsertPayload([]).ok).toBe(false);
    expect(validatePricingUpsertPayload('x').ok).toBe(false);
    expect(
      validatePricingUpsertPayload({
        modelId: '  ',
        inputCostPerMillion: 1,
        outputCostPerMillion: 2,
      }).ok
    ).toBe(false);
    expect(
      validatePricingUpsertPayload({
        modelId: 'm',
        inputCostPerMillion: -1,
        outputCostPerMillion: 2,
      }).ok
    ).toBe(false);
    expect(
      validatePricingUpsertPayload({
        modelId: 'm',
        inputCostPerMillion: Number.NaN,
        outputCostPerMillion: 2,
      }).ok
    ).toBe(false);
    expect(
      validatePricingUpsertPayload({
        modelId: 'm',
        inputCostPerMillion: 1,
        outputCostPerMillion: '2',
      }).ok
    ).toBe(false);
    expect(
      validatePricingUpsertPayload({
        modelId: 'm',
        inputCostPerMillion: 1,
        outputCostPerMillion: 2,
        cacheReadCostPerMillion: -1,
      }).ok
    ).toBe(false);
    expect(
      validatePricingUpsertPayload({
        modelId: 'm',
        inputCostPerMillion: 1,
        outputCostPerMillion: 2,
        cacheWriteCostPerMillion: -1,
      }).ok
    ).toBe(false);
    expect(
      validatePricingUpsertPayload({
        modelId: 'm',
        inputCostPerMillion: 1,
        outputCostPerMillion: 2,
        costMultiplier: 0,
      }).ok
    ).toBe(false);
    expect(
      validatePricingUpsertPayload({
        modelId: 'm',
        inputCostPerMillion: 1,
        outputCostPerMillion: 2,
        displayName: 123,
      }).ok
    ).toBe(false);
    expect(
      validatePricingUpsertPayload({
        modelId: 'm',
        inputCostPerMillion: 1,
        outputCostPerMillion: 2,
        pricingSource: 123,
      }).ok
    ).toBe(false);
    expect(
      validatePricingUpsertPayload({
        modelId: 'm',
        inputCostPerMillion: 1,
        outputCostPerMillion: 2,
        isCustom: 'yes',
      }).ok
    ).toBe(false);
  });

  it('合法最小与完整 payload 归一返回', () => {
    const minimal = validatePricingUpsertPayload({
      modelId: '  m-1 ',
      inputCostPerMillion: 0,
      outputCostPerMillion: 0,
    });
    expect(minimal).toEqual({
      ok: true,
      payload: {
        modelId: 'm-1',
        inputCostPerMillion: 0,
        outputCostPerMillion: 0,
      },
    });
    const full = validatePricingUpsertPayload({
      modelId: 'm-2',
      displayName: 'Model 2',
      inputCostPerMillion: 1,
      outputCostPerMillion: 2,
      cacheReadCostPerMillion: 0.1,
      cacheWriteCostPerMillion: 0.2,
      costMultiplier: 1.5,
      pricingSource: 'manual',
      isCustom: true,
    });
    expect(full.ok).toBe(true);
    if (full.ok) {
      expect(full.payload).toEqual({
        modelId: 'm-2',
        displayName: 'Model 2',
        inputCostPerMillion: 1,
        outputCostPerMillion: 2,
        cacheReadCostPerMillion: 0.1,
        cacheWriteCostPerMillion: 0.2,
        costMultiplier: 1.5,
        pricingSource: 'manual',
        isCustom: true,
      });
    }
  });

  it('PricingAPI handler 在 upsertPricing 前校验并返回 400', () => {
    const start = pricingApiSrc.indexOf(
      'export async function handleUpsertPricing'
    );
    const end = pricingApiSrc.indexOf(
      'export async function handleDeletePricing',
      start
    );
    expect(start).toBeGreaterThan(-1);
    const block = pricingApiSrc.slice(start, end);
    expect(block).toContain('validatePricingUpsertPayload(body)');
    const failAt = block.indexOf('sendError(res, validation.message, 400)');
    expect(failAt).toBeGreaterThan(-1);
    expect(failAt).toBeLessThan(block.indexOf('upsertPricing('));
  });
});
