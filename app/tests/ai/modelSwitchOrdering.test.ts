// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * Issue #1162：模型切换/设为默认必须先持久化再更新运行态，并绑定模型自身供应商。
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

function block(startMarker: string, endMarker: string): string {
  const start = src.indexOf(startMarker);
  expect(start).toBeGreaterThan(-1);
  const endIdx = src.indexOf(endMarker, start + startMarker.length);
  const end = endIdx === -1 ? src.length : endIdx;
  expect(end).toBeGreaterThan(start);
  return src.slice(start, end);
}

describe('模型切换/设为默认持久化顺序与供应商绑定（Issue #1162）', () => {
  it('handleSwitchModel 先 setCurrentModel 再更新运行态', () => {
    const body = block(
      'export async function handleSwitchModel',
      'export async function handleGetTaskDefinitions'
    );
    const persistAt = body.indexOf('setCurrentModel(record.id, modelName)');
    const providerAt = body.indexOf('setDefaultProvider(');
    const coreAt = body.indexOf('setModelName(');
    expect(persistAt).toBeGreaterThan(-1);
    expect(providerAt).toBeGreaterThan(persistAt);
    expect(coreAt).toBeGreaterThan(persistAt);
  });

  it('handleSetDefaultModel 校验入参、先持久化并优先使用 record.providerId', () => {
    const body = block(
      'export async function handleSetDefaultModel',
      'export async function handleGetTasks'
    );
    expect(body).toContain("typeof rawModelId === 'string'");
    expect(body).toContain('modelId 不能为空');
    expect(body).toContain('record.providerId || providerId');

    const persistAt = body.indexOf(
      'setCurrentModel(record.id, record.modelId)'
    );
    const coreAt = body.indexOf('setModelName(');
    expect(persistAt).toBeGreaterThan(-1);
    expect(coreAt).toBeGreaterThan(persistAt);
  });
});
