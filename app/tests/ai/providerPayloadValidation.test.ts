// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * Issue #1202：Provider 创建/更新 API 必须校验请求字段类型与必填项。
 */
import { describe, expect, it } from 'bun:test';
import { readFileSync } from 'node:fs';
import {
  validateProviderCreatePayload,
  validateProviderUpdatePayload,
} from '../../src/ai/api/providerPayloadValidation.js';

const src = readFileSync(
  new URL('../../src/ai/api/ProviderAPI.ts', import.meta.url),
  'utf8'
);

function block(startMarker: string, endMarker: string): string {
  const start = src.indexOf(startMarker);
  const end = src.indexOf(endMarker, start + startMarker.length);
  expect(start).toBeGreaterThan(-1);
  expect(end).toBeGreaterThan(start);
  return src.slice(start, end);
}

describe('Provider 创建/更新请求校验（Issue #1202）', () => {
  it('create 非法请求返回 ok:false', () => {
    expect(validateProviderCreatePayload(null).ok).toBe(false);
    expect(validateProviderCreatePayload([]).ok).toBe(false);
    expect(validateProviderCreatePayload({ baseUrl: 'https://x' }).ok).toBe(
      false
    );
    expect(
      validateProviderCreatePayload({ name: '  ', baseUrl: 'https://x' }).ok
    ).toBe(false);
    expect(validateProviderCreatePayload({ name: 'P' }).ok).toBe(false);
    expect(validateProviderCreatePayload({ name: 'P', baseUrl: '' }).ok).toBe(
      false
    );
    expect(
      validateProviderCreatePayload({ name: 123, baseUrl: 'https://x' }).ok
    ).toBe(false);
    expect(validateProviderCreatePayload({ name: 'P', baseUrl: {} }).ok).toBe(
      false
    );
    expect(
      validateProviderCreatePayload({
        name: 'P',
        baseUrl: 'https://x',
        providerType: '',
      }).ok
    ).toBe(false);
    expect(
      validateProviderCreatePayload({
        name: 'P',
        baseUrl: 'https://x',
        isActive: 'true',
      }).ok
    ).toBe(false);
    expect(
      validateProviderCreatePayload({
        name: 'P',
        baseUrl: 'https://x',
        requiresAuth: 1,
      }).ok
    ).toBe(false);
    expect(
      validateProviderCreatePayload({
        name: 'P',
        baseUrl: 'https://x',
        sortIndex: 1.5,
      }).ok
    ).toBe(false);
    expect(
      validateProviderCreatePayload({
        name: 'P',
        baseUrl: 'https://x',
        headers: 'x',
      }).ok
    ).toBe(false);
    expect(
      validateProviderCreatePayload({
        name: 'P',
        baseUrl: 'https://x',
        headers: { Authorization: 123 },
      }).ok
    ).toBe(false);
    expect(
      validateProviderCreatePayload({
        name: 'P',
        baseUrl: 'https://x',
        apiKey: 123,
      }).ok
    ).toBe(false);
    expect(
      validateProviderCreatePayload({
        name: 'P',
        baseUrl: 'https://x',
        apiKey: null,
      }).ok
    ).toBe(false);
  });

  it('create 合法请求归一返回', () => {
    expect(
      validateProviderCreatePayload({
        name: '  My Provider ',
        baseUrl: ' https://api.example.com ',
        providerType: ' openai ',
        apiKey: 'sk-1',
        isActive: false,
        requiresAuth: false,
        sortIndex: 2,
        headers: { 'X-Test': '1' },
        unknown: 'ignored',
      })
    ).toEqual({
      ok: true,
      payload: {
        name: 'My Provider',
        baseUrl: 'https://api.example.com',
        providerType: 'openai',
        apiKey: 'sk-1',
        isActive: false,
        requiresAuth: false,
        sortIndex: 2,
        headers: { 'X-Test': '1' },
      },
    });
  });

  it('update 校验字段类型与 expectedRevision', () => {
    expect(validateProviderUpdatePayload(null).ok).toBe(false);
    expect(validateProviderUpdatePayload([1]).ok).toBe(false);
    expect(validateProviderUpdatePayload({}).ok).toBe(true);
    expect(validateProviderUpdatePayload({ apiKey: null }).ok).toBe(true);
    expect(validateProviderUpdatePayload({ apiKey: 123 }).ok).toBe(false);
    expect(validateProviderUpdatePayload({ expectedRevision: '1' }).ok).toBe(
      false
    );
    expect(validateProviderUpdatePayload({ expectedRevision: -1 }).ok).toBe(
      false
    );
    expect(validateProviderUpdatePayload({ expectedRevision: 1.5 }).ok).toBe(
      false
    );
    expect(validateProviderUpdatePayload({ name: ' ' }).ok).toBe(false);
    expect(validateProviderUpdatePayload({ baseUrl: 1 }).ok).toBe(false);
    expect(
      validateProviderUpdatePayload({
        name: ' Renamed ',
        apiKey: null,
        isActive: true,
        expectedRevision: 3,
      })
    ).toEqual({
      ok: true,
      payload: {
        name: 'Renamed',
        apiKey: null,
        isActive: true,
        expectedRevision: 3,
      },
    });
  });

  it('handler 在持久化前校验并返回 400', () => {
    const addBlock = block(
      'export async function handleAddProvider',
      'export async function handleUpdateProvider'
    );
    expect(addBlock).toContain('validateProviderCreatePayload(body)');
    const addFailAt = addBlock.indexOf(
      'sendError(res, validation.message, 400)'
    );
    expect(addFailAt).toBeGreaterThan(-1);
    expect(addFailAt).toBeLessThan(addBlock.indexOf('createProvider('));

    const updateBlock = block(
      'export async function handleUpdateProvider',
      'export async function handleDeleteProvider'
    );
    expect(updateBlock).toContain('validateProviderUpdatePayload(body)');
    const updateFailAt = updateBlock.indexOf(
      'sendError(res, validation.message, 400)'
    );
    expect(updateFailAt).toBeGreaterThan(-1);
    expect(updateFailAt).toBeLessThan(updateBlock.indexOf('updateProvider('));
  });
});
