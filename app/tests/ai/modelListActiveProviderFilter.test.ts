// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * Issue #805：GET /v1/models 不得纳入匹配到停用供应商的模型。
 */
import { describe, expect, it } from 'bun:test';
import { readFileSync } from 'node:fs';

const src = readFileSync(
  new URL('../../src/ai/api/ModelRuntimeAPI.ts', import.meta.url),
  'utf8'
);

describe('模型列表活跃供应商过滤（Issue #805）', () => {
  it('handleListModels 在 models.push 前跳过非活跃匹配供应商', () => {
    const start = src.indexOf('export async function handleListModels');
    expect(start).toBeGreaterThan(-1);
    const block = src.slice(
      start,
      src.indexOf('export async function', start + 10)
    );
    const guard = block.match(
      /if \(!matchingProvider \|\| !matchingProvider\.isActive\) continue;/
    );
    expect(guard).not.toBeNull();
    expect(guard!.index).toBeGreaterThan(-1);
    expect(guard!.index).toBeLessThan(block.indexOf('models.push('));
  });
});
