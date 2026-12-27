// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * Issue #922：模型创建/更新 API 必须先校验字段类型/数值范围再写入 DB。
 */
import { describe, expect, it } from 'bun:test';
import { readFileSync } from 'node:fs';
import {
  validateCreateModelPayload,
  validateUpdateModelPayload,
} from '../../src/ai/api/modelMutationValidation.js';

const src = readFileSync(
  new URL('../../src/ai/api/ModelAPI.ts', import.meta.url),
  'utf8'
);

function block(startMarker: string, endMarker: string): string {
  const start = src.indexOf(startMarker);
  const end = src.indexOf(endMarker, start + startMarker.length);
  expect(start).toBeGreaterThan(-1);
  expect(end).toBeGreaterThan(start);
  return src.slice(start, end);
}

describe('validateCreateModelPayload（Issue #922）', () => {
  it('非法顶层/modelId/字段类型与数值返回 ok:false', () => {
    expect(validateCreateModelPayload(null).ok).toBe(false);
    expect(validateCreateModelPayload([]).ok).toBe(false);
    expect(validateCreateModelPayload({ modelId: '  ' }).ok).toBe(false);
    expect(validateCreateModelPayload({ modelId: 123 }).ok).toBe(false);
    expect(
      validateCreateModelPayload({ modelId: 'm', providerId: '  ' }).ok
    ).toBe(false);
    expect(
      validateCreateModelPayload({ modelId: 'm', contextWindow: 0 }).ok
    ).toBe(false);
    expect(
      validateCreateModelPayload({ modelId: 'm', maxOutputTokens: -1 }).ok
    ).toBe(false);
    expect(validateCreateModelPayload({ modelId: 'm', maxPixels: -1 }).ok).toBe(
      false
    );
    expect(
      validateCreateModelPayload({ modelId: 'm', maxPixels: 1.5 }).ok
    ).toBe(false);
    expect(
      validateCreateModelPayload({ modelId: 'm', inputCostPerMillion: -1 }).ok
    ).toBe(false);
    expect(
      validateCreateModelPayload({
        modelId: 'm',
        outputCostPerMillion: Number.NaN,
      }).ok
    ).toBe(false);
    expect(
      validateCreateModelPayload({ modelId: 'm', capabilities: 'vision' }).ok
    ).toBe(false);
    expect(
      validateCreateModelPayload({ modelId: 'm', billingMode: 'bogus' }).ok
    ).toBe(false);
    expect(
      validateCreateModelPayload({
        modelId: 'm',
        timeBasedPricing: [{ start: '00:00' }],
      }).ok
    ).toBe(false);
    expect(
      validateCreateModelPayload({ modelId: 'm', isCustom: 'yes' }).ok
    ).toBe(false);
  });

  it('合法最小与完整 payload 归一返回（保留 maxPixels 0）', () => {
    const minimal = validateCreateModelPayload({ modelId: '  m-1 ' });
    expect(minimal).toEqual({ ok: true, payload: { modelId: 'm-1' } });

    const full = {
      modelId: 'm-2',
      displayName: 'Model 2',
      providerId: 'p-1',
      capabilities: ['vision'],
      contextWindow: 128000,
      maxOutputTokens: 8192,
      maxPixels: 0,
      inputCostPerMillion: 0.5,
      outputCostPerMillion: 1,
      cacheReadCostPerMillion: 0.1,
      cacheWriteCostPerMillion: 0.2,
      billingMode: 'token',
      pricePerRequest: 0,
      timeBasedPricing: [
        { start: '00:00', end: '08:00', inputCostPerMillion: 0.1 },
      ],
      isCustom: true,
    };
    expect(validateCreateModelPayload(full)).toEqual({
      ok: true,
      payload: full,
    });
  });
});

describe('validateUpdateModelPayload（Issue #922）', () => {
  it('非法字段返回 ok:false，合法部分更新仅保留已知字段', () => {
    expect(validateUpdateModelPayload(null).ok).toBe(false);
    expect(validateUpdateModelPayload({ contextWindow: -1 }).ok).toBe(false);
    expect(validateUpdateModelPayload({ maxPixels: -1 }).ok).toBe(false);
    expect(validateUpdateModelPayload({ capabilities: 'x' }).ok).toBe(false);
    expect(validateUpdateModelPayload({ billingMode: 'bogus' }).ok).toBe(false);
    expect(validateUpdateModelPayload({ pricingSource: 123 }).ok).toBe(false);

    expect(
      validateUpdateModelPayload({
        displayName: 'x',
        capabilities: [],
        maxPixels: 0,
        inputCostPerMillion: 0,
        pricingSource: 'manual',
        unknownField: 'ignored',
      })
    ).toEqual({
      ok: true,
      payload: {
        displayName: 'x',
        capabilities: [],
        maxPixels: 0,
        inputCostPerMillion: 0,
        pricingSource: 'manual',
      },
    });
  });
});

describe('ModelAPI 接线（Issue #922）', () => {
  it('create/update handler 在 upsertPricing 前校验并返回 400', () => {
    const createBlock = block(
      'export async function handleCreateCustomModel',
      'export function buildBulkImportPricingParams'
    );
    expect(createBlock).toContain('validateCreateModelPayload(body)');
    const createFailAt = createBlock.indexOf(
      'sendError(res, validation.message, 400)'
    );
    expect(createFailAt).toBeGreaterThan(-1);
    expect(createFailAt).toBeLessThan(createBlock.indexOf('upsertPricing('));

    const updateBlock = block(
      'export async function handleUpdateModel',
      'export async function cleanupDeletedModelArtifacts'
    );
    expect(updateBlock).toContain('validateUpdateModelPayload(body)');
    const updateFailAt = updateBlock.indexOf(
      'sendError(res, validation.message, 400)'
    );
    expect(updateFailAt).toBeGreaterThan(-1);
    expect(updateFailAt).toBeLessThan(updateBlock.indexOf('upsertPricing('));
  });
});
