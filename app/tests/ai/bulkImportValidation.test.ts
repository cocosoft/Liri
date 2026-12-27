// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * Issue #934：批量导入模型必须校验 modelIds/providerId 并去重。
 */
import { describe, expect, it } from 'bun:test';
import { readFileSync } from 'node:fs';
import { validateBulkImportModelsPayload } from '../../src/ai/api/modelMutationValidation.js';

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

describe('validateBulkImportModelsPayload（Issue #934）', () => {
  it('非法 modelIds/providerId 返回 ok:false', () => {
    expect(validateBulkImportModelsPayload(null).ok).toBe(false);
    expect(validateBulkImportModelsPayload([]).ok).toBe(false);
    expect(validateBulkImportModelsPayload({ modelIds: 'm' }).ok).toBe(false);
    expect(validateBulkImportModelsPayload({ modelIds: [] }).ok).toBe(false);
    expect(validateBulkImportModelsPayload({ modelIds: ['m', 123] }).ok).toBe(
      false
    );
    expect(validateBulkImportModelsPayload({ modelIds: [''] }).ok).toBe(false);
    expect(validateBulkImportModelsPayload({ modelIds: ['   '] }).ok).toBe(
      false
    );
    expect(
      validateBulkImportModelsPayload({ modelIds: ['m'], providerId: 123 }).ok
    ).toBe(false);
    expect(
      validateBulkImportModelsPayload({ modelIds: ['m'], providerId: '' }).ok
    ).toBe(false);
    expect(
      validateBulkImportModelsPayload({ modelIds: ['m'], providerId: '  ' }).ok
    ).toBe(false);
  });

  it('合法 payload 执行 trim + 去重（保序），providerId 可选', () => {
    expect(
      validateBulkImportModelsPayload({
        modelIds: [' m-1 ', 'm-2', 'm-1'],
        providerId: ' p-1 ',
      })
    ).toEqual({
      ok: true,
      payload: { modelIds: ['m-1', 'm-2'], providerId: 'p-1' },
    });
    expect(validateBulkImportModelsPayload({ modelIds: ['m-1'] })).toEqual({
      ok: true,
      payload: { modelIds: ['m-1'] },
    });
  });

  it('handleBulkImportModels 在查库/upsert 前校验并返回 400', () => {
    const handler = block(
      'export async function handleBulkImportModels',
      'export async function handleToggleModel'
    );
    expect(handler).toContain('validateBulkImportModelsPayload(body)');
    const failAt = handler.indexOf('sendError(res, validation.message, 400)');
    expect(failAt).toBeGreaterThan(-1);
    expect(failAt).toBeLessThan(handler.indexOf('getPricing(modelId)'));
    expect(failAt).toBeLessThan(handler.indexOf('upsertPricing('));
  });
});
