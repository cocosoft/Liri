// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * Issue #776：已禁用模型不得被切换为当前模型或设为默认模型。
 */
import { describe, expect, it } from 'bun:test';
import { readFileSync } from 'node:fs';

const src = [
  readFileSync(
    new URL('../../src/ai/api/ModelRuntimeAPI.ts', import.meta.url),
    'utf8'
  ),
  readFileSync(
    new URL('../../src/ai/api/modelRuntimeTaskHandlers.ts', import.meta.url),
    'utf8'
  ),
].join('\n');

function sliceBetween(startMarker: string, endMarker?: string): string {
  const start = src.indexOf(startMarker);
  expect(start).toBeGreaterThan(-1);
  const end = endMarker
    ? src.indexOf(endMarker, start + startMarker.length)
    : src.length;
  expect(end).toBeGreaterThan(start);
  return src.slice(start, end);
}

describe('已禁用模型切换/默认模型守卫（Issue #776）', () => {
  it('handleSwitchModel 在设置 Provider/当前模型前拒绝 disabled 模型', () => {
    const block = sliceBetween(
      'export async function handleSwitchModel',
      'export async function handleGetTaskDefinitions'
    );
    const guardAt = block.indexOf('record.enabled === false');
    expect(guardAt).toBeGreaterThan(-1);
    expect(block).toContain('已禁用');
    expect(block).toContain('400');
    expect(guardAt).toBeLessThan(block.indexOf('setDefaultProvider('));
    expect(guardAt).toBeLessThan(block.indexOf('setModelName('));
    expect(guardAt).toBeLessThan(block.indexOf('setCurrentModel('));
  });

  it('handleSetDefaultModel 在写入当前模型前拒绝 disabled 模型', () => {
    const block = sliceBetween('export async function handleSetDefaultModel');
    const guardAt = block.indexOf('record.enabled === false');
    expect(guardAt).toBeGreaterThan(-1);
    expect(block).toContain('已禁用');
    expect(block).toContain('400');
    expect(guardAt).toBeLessThan(block.indexOf('setModelName('));
    expect(guardAt).toBeLessThan(block.indexOf('setCurrentModel('));
  });
});
