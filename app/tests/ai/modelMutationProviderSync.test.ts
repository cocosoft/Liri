// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * Issue #487：模型写操作（新增/更新/批量导入/删除）后必须即时刷新
 * ProviderRegistry 的模型→Provider 映射，不能让运行时最长 5 秒陈旧。
 */
import { describe, expect, it } from 'bun:test';
import { readFileSync } from 'node:fs';

const src = readFileSync(
  new URL('../../src/ai/api/ModelAPI.ts', import.meta.url),
  'utf8'
);

function sliceBetween(
  startMarker: string,
  endMarker: string,
  from = 0
): string {
  const start = src.indexOf(startMarker, from);
  expect(start).toBeGreaterThan(-1);
  const end = src.indexOf(endMarker, start + startMarker.length);
  expect(end).toBeGreaterThan(start);
  return src.slice(start, end);
}

describe('模型写操作刷新 Provider 模型映射（Issue #487）', () => {
  it('refreshProviderModelMappings 调用 syncDBProvidersToRegistry 并容错', () => {
    const helper = sliceBetween(
      'async function refreshProviderModelMappings',
      'export async function handleCreateCustomModel'
    );
    expect(helper).toContain('../providers/ProviderSyncService.js');
    expect(helper).toContain('syncDBProvidersToRegistry()');
    expect(helper).toContain('logger.warning');
  });

  it('新增/更新/批量导入路径在 DB 写入后调用映射刷新', () => {
    const createBlock = sliceBetween(
      'export async function handleCreateCustomModel',
      'export async function handleBulkImportModels'
    );
    expect(createBlock).toContain('refreshProviderModelMappings()');
    expect(
      createBlock.indexOf('refreshProviderModelMappings()')
    ).toBeGreaterThan(createBlock.indexOf('upsertPricing('));

    const updateBlock = sliceBetween(
      'export async function handleUpdateModel',
      'export async function cleanupDeletedModelArtifacts'
    );
    expect(updateBlock).toContain('refreshProviderModelMappings()');
    expect(
      updateBlock.indexOf('refreshProviderModelMappings()')
    ).toBeGreaterThan(updateBlock.indexOf('upsertPricing('));

    const bulkBlock = sliceBetween(
      'export async function handleBulkImportModels',
      'export async function handleToggleModel'
    );
    expect(bulkBlock).toContain('refreshProviderModelMappings()');
    expect(bulkBlock.indexOf('refreshProviderModelMappings()')).toBeGreaterThan(
      bulkBlock.indexOf('upsertPricing(')
    );
  });

  it('删除模型清理 helper 也刷新映射', () => {
    const cleanup = sliceBetween(
      'export async function cleanupDeletedModelArtifacts',
      'export async function handleDeleteModel'
    );
    expect(cleanup).toContain('refreshProviderModelMappings()');
  });
});
