// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * Issue #1139：POST /v1/models/switch 必须按 UUID 持久化 current/default，并校验 modelId。
 */
import { describe, expect, it } from 'bun:test';
import { readFileSync } from 'node:fs';

const src = readFileSync(
  new URL('../../src/ai/api/ModelRuntimeAPI.ts', import.meta.url),
  'utf8'
);

function block(startMarker: string, endMarker: string): string {
  const start = src.indexOf(startMarker);
  const end = src.indexOf(endMarker, start + startMarker.length);
  expect(start).toBeGreaterThan(-1);
  expect(end).toBeGreaterThan(start);
  return src.slice(start, end);
}

describe('POST /v1/models/switch UUID 持久化（Issue #1139）', () => {
  it('setCurrentModel 使用 record.id 而非原始 modelId', () => {
    const body = block(
      'export async function handleSwitchModel',
      'export async function handleGetTaskDefinitions'
    );
    expect(body).toContain('setCurrentModel(record.id, modelName)');
    expect(body).not.toContain('setCurrentModel(modelId, modelName)');
  });

  it('modelId 缺失/非法返回 400', () => {
    const body = block(
      'export async function handleSwitchModel',
      'export async function handleGetTaskDefinitions'
    );
    expect(body).toContain('modelId 不能为空');
    expect(body).toContain("sendError(res, 'modelId 不能为空', 400)");
  });
});
