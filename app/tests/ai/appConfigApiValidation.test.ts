// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * Issue #1076：app-config API 必须校验字段类型，删除 default 返回 400。
 */
import { describe, expect, it } from 'bun:test';
import { readFileSync } from 'node:fs';
import { validateAppConfigPayload } from '../../src/ai/api/appConfigValidation.js';

const configApiSrc = readFileSync(
  new URL('../../src/ai/api/ConfigAPI.ts', import.meta.url),
  'utf8'
);

function block(startMarker: string, endMarker: string): string {
  const start = configApiSrc.indexOf(startMarker);
  const end = configApiSrc.indexOf(endMarker, start + startMarker.length);
  expect(start).toBeGreaterThan(-1);
  expect(end).toBeGreaterThan(start);
  return configApiSrc.slice(start, end);
}

describe('validateAppConfigPayload（Issue #1076）', () => {
  it('非法顶层与字段类型返回 ok:false', () => {
    expect(validateAppConfigPayload(null).ok).toBe(false);
    expect(validateAppConfigPayload([]).ok).toBe(false);
    expect(validateAppConfigPayload('x').ok).toBe(false);
    expect(validateAppConfigPayload({ model: 123 }).ok).toBe(false);
    expect(validateAppConfigPayload({ providerId: {} }).ok).toBe(false);
    expect(validateAppConfigPayload({ fallbackModel: null }).ok).toBe(false);
    expect(validateAppConfigPayload({ fallbackProviderId: [] }).ok).toBe(false);
  });

  it('合法 payload 仅保留已知字段并允许空串', () => {
    expect(
      validateAppConfigPayload({
        model: 'm-1',
        providerId: 'p-1',
        fallbackModel: '',
        fallbackProviderId: 'fp-1',
        unknown: 'ignored',
      })
    ).toEqual({
      ok: true,
      payload: {
        model: 'm-1',
        providerId: 'p-1',
        fallbackModel: '',
        fallbackProviderId: 'fp-1',
      },
    });
    expect(validateAppConfigPayload({})).toEqual({ ok: true, payload: {} });
  });
});

describe('ConfigAPI 接线（Issue #1076）', () => {
  it('handleSetAppConfig 在 setConfig 前校验并返回 400', () => {
    const body = block(
      'export async function handleSetAppConfig',
      'export async function handleDeleteAppConfig'
    );
    expect(body).toContain('validateAppConfigPayload(body)');
    const failAt = body.indexOf('sendError(res, validation.message, 400)');
    expect(failAt).toBeGreaterThan(-1);
    expect(failAt).toBeLessThan(body.indexOf('setConfig('));
  });

  it('handleDeleteAppConfig 对 default 直接返回 400', () => {
    const body = block(
      'export async function handleDeleteAppConfig',
      'export async function handleListPresets'
    );
    expect(body).toContain("appType === 'default'");
    const guardAt = body.indexOf("appType === 'default'");
    const failAt = body.indexOf('400', guardAt);
    expect(failAt).toBeGreaterThan(guardAt);
    expect(guardAt).toBeLessThan(body.indexOf('deleteConfig('));
  });
});
