// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * Issue #1030：app-config API 写入必须标记 source=user，getAllConfigs 必须返回 source。
 */
import { describe, expect, it } from 'bun:test';
import { readFileSync } from 'node:fs';

const read = (rel: string) =>
  readFileSync(new URL(`../../${rel}`, import.meta.url), 'utf8');

function block(src: string, startMarker: string, endMarker: string): string {
  const start = src.indexOf(startMarker);
  const end = src.indexOf(endMarker, start + startMarker.length);
  expect(start).toBeGreaterThan(-1);
  expect(end).toBeGreaterThan(start);
  return src.slice(start, end);
}

describe('app 模型配置 source 一致性（Issue #1030）', () => {
  it('ConfigAPI.handleSetAppConfig 写入 source=user', () => {
    const src = read('src/ai/api/ConfigAPI.ts');
    const body = block(
      src,
      'export async function handleSetAppConfig',
      'export async function handleDeleteAppConfig'
    );
    expect(body).toMatch(/source:\s*'user'/);
  });

  it('AppModelConfigService 共享映射包含 source，getConfig/getAllConfigs 均复用', () => {
    const src = read('src/ai/models/AppModelConfigService.ts');
    expect(src).toContain('function rowToAppModelConfig(');
    expect(src).toMatch(
      /source:\s*\(?r\.source === 'user' \? 'user' : 'seed'\)?/
    );

    const getConfigBlock = block(
      src,
      'async getConfig(appType: string)',
      'async getModel(appType: string)'
    );
    expect(getConfigBlock).toContain('rowToAppModelConfig(');

    const getAllBlock = block(
      src,
      'async getAllConfigs()',
      'async deleteConfig(appType: string)'
    );
    expect(getAllBlock).toContain('rowToAppModelConfig(');
  });
});
