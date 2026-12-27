// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * Issue #812：模型管理分页查询参数必须只接受正整数并稳定回退默认值。
 */
import { describe, expect, it } from 'bun:test';
import { readFileSync } from 'node:fs';
import { parsePaginationParams } from '../../src/ai/api/utils.js';

const providerSrc = readFileSync(
  new URL('../../src/ai/api/ProviderAPI.ts', import.meta.url),
  'utf8'
);
const pricingSrc = readFileSync(
  new URL('../../src/ai/api/PricingAPI.ts', import.meta.url),
  'utf8'
);

function block(src: string, startMarker: string, endMarker: string): string {
  const start = src.indexOf(startMarker);
  expect(start).toBeGreaterThan(-1);
  const endIdx = src.indexOf(endMarker, start + startMarker.length);
  const end = endIdx === -1 ? src.length : endIdx;
  expect(end).toBeGreaterThan(start);
  return src.slice(start, end);
}

describe('parsePaginationParams（Issue #812）', () => {
  it('合法正整数透传', () => {
    expect(
      parsePaginationParams(new URLSearchParams('page=3&pageSize=25'), {
        page: 1,
        pageSize: 50,
      })
    ).toEqual({ page: 3, pageSize: 25 });
  });

  it('缺失或非法值回退默认值', () => {
    const defaults = { page: 1, pageSize: 50 };
    expect(parsePaginationParams(new URLSearchParams(''), defaults)).toEqual({
      page: 1,
      pageSize: 50,
    });
    for (const raw of ['abc', '0', '-2', '1.5', '12abc']) {
      expect(
        parsePaginationParams(
          new URLSearchParams(`page=${raw}&pageSize=${raw}`),
          defaults
        )
      ).toEqual(defaults);
    }
    expect(
      parsePaginationParams(new URLSearchParams(''), {
        page: 1,
        pageSize: 20,
      })
    ).toEqual({ page: 1, pageSize: 20 });
  });

  it('ProviderAPI 与 PricingAPI 分页 handler 使用共享解析 helper', () => {
    const providerBlock = block(
      providerSrc,
      'export async function handleProviderModels',
      'export async function'
    );
    expect(providerBlock).toMatch(
      /parsePaginationParams\(\s*url\.searchParams,\s*\{\s*page:\s*1,\s*pageSize:\s*50,?\s*\}\s*\)/
    );
    expect(providerBlock).not.toContain(
      "parseInt(url.searchParams.get('page')"
    );

    const pricingBlock = block(
      pricingSrc,
      'export async function handleUsageLogs',
      'export async function handleBatchBalances'
    );
    expect(pricingBlock).toMatch(
      /parsePaginationParams\(\s*url\.searchParams,\s*\{\s*page:\s*1,\s*pageSize:\s*20,?\s*\}\s*\)/
    );
    expect(pricingBlock).not.toContain("parseInt(url.searchParams.get('page')");
  });
});
