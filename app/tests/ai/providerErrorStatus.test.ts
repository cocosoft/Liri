// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * Issue #886：Provider 写接口必须把校验错误映射为 400、stale write 为 409。
 */
import { describe, expect, it } from 'bun:test';
import { readFileSync } from 'node:fs';
import { AppError, ErrorCategory, ErrorSeverity } from '@openliri/infra/error';
import { mapProviderWriteErrorStatus } from '../../src/ai/api/ProviderAPI.js';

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

describe('Provider 写接口错误状态码（Issue #886）', () => {
  it('VALIDATION→400、PROVIDER_STALE_WRITE→409、其它→500', () => {
    expect(
      mapProviderWriteErrorStatus(
        new AppError(
          'bad key',
          ErrorCategory.VALIDATION,
          ErrorSeverity.MEDIUM,
          'INVALID_API_KEY'
        )
      )
    ).toBe(400);
    expect(
      mapProviderWriteErrorStatus(
        new AppError(
          'stale',
          ErrorCategory.EXECUTION,
          ErrorSeverity.MEDIUM,
          'PROVIDER_STALE_WRITE'
        )
      )
    ).toBe(409);
    expect(mapProviderWriteErrorStatus(new Error('boom'))).toBe(500);
    expect(mapProviderWriteErrorStatus('x')).toBe(500);
  });

  it('handleAddProvider / handleUpdateProvider 使用统一状态码映射', () => {
    const addBlock = block(
      'export async function handleAddProvider',
      'export async function handleUpdateProvider'
    );
    expect(addBlock).toContain('mapProviderWriteErrorStatus(');
    const updateBlock = block(
      'export async function handleUpdateProvider',
      'export async function handleDeleteProvider'
    );
    expect(updateBlock).toContain('mapProviderWriteErrorStatus(');
  });
});
