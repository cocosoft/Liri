// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * 视觉链路 providerType 映射回归（2026-12-19）。
 *
 * DB 同步的 provider 实例 `id` 为 `db:<uuid>`：此前 `doVisionAnalysis` 直接把它剥前缀后
 * 当 providerType 传给 `resolveMappedModel` ⇒ `ModelRegistry.getModelNameForProvider`
 * 按 API 键（如 `deepseek`）查找必落空、provider 专属模型名映射失效。
 * 本用例锁定：经 `providerRegistry.getProviderTypeById` 反查真实类型后再解析映射。
 */

import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import { ImageAnalysisTool } from '../../../packages/tool-media/src/tool-media/ImageAnalysisTool';
import type { AIProvider } from '@openliri/infra/utils/aiContract';
import {
  getAiModelCatalogPort,
  registerAiModelCatalogPort,
  type AiModelCatalogPort,
} from '@openliri/infra/utils/aiContract/modelCatalog';
import {
  getAiRuntimePort,
  registerAiRuntimePort,
  type AiRuntimePort,
} from '@openliri/infra/utils/aiContract/runtimePort';

const PROVIDER_UUID = 'provider-uuid-1';
const REGISTRY_ID = `db:${PROVIDER_UUID}`;
const MODEL_UUID = 'model-uuid-1';

// 1x1 透明 PNG（合法魔数，足够通过 imageFormatDetector）
const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64'
);

let tmpDir = '';
let pngPath = '';
let originalRuntime: AiRuntimePort;
let originalCatalog: AiModelCatalogPort;

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vision-map-'));
  pngPath = path.join(tmpDir, 'page.png');
  fs.writeFileSync(pngPath, TINY_PNG);
  originalRuntime = getAiRuntimePort();
  originalCatalog = getAiModelCatalogPort();
});

afterEach(() => {
  registerAiRuntimePort(originalRuntime);
  registerAiModelCatalogPort(originalCatalog);
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe('ImageAnalysisTool · 视觉链路 providerType 映射', () => {
  it('db:<uuid> 供应商反查为 deepseek，映射出的 API 模型名生效', async () => {
    const resolvedArgs: Array<{ task: string; providerType: string }> = [];
    let analyzedModel = '';
    let analyzedPrompt = '';

    const fakeProvider = {
      id: REGISTRY_ID,
      displayName: 'DeepSeek',
      analyzeImage: async (params: { model: string; prompt?: string }) => {
        analyzedModel = params.model;
        analyzedPrompt = params.prompt ?? '';
        return { success: true, description: '页面转写结果', durationMs: 1 };
      },
    } as unknown as AIProvider;

    registerAiRuntimePort({
      ...originalRuntime,
      providerRegistry: {
        get: (id: string) => {
          if (id !== REGISTRY_ID) throw new Error(`unexpected provider ${id}`);
          return fakeProvider;
        },
        getByModel: () => undefined,
        getDefaultProvider: () => fakeProvider,
        getProviderTypeById: (id: string) =>
          id === REGISTRY_ID ? 'deepseek' : undefined,
      },
    });
    registerAiModelCatalogPort({
      ...originalCatalog,
      getTaskModelMap: () => ({ vision: MODEL_UUID }),
      getModelRecord: async (idOrModelId: string) =>
        idOrModelId === MODEL_UUID
          ? {
              id: MODEL_UUID,
              modelId: 'deepseek-v4-flash',
              providerId: PROVIDER_UUID,
              capabilities: ['vision'],
            }
          : null,
      resolveProviderRegistryId: (providerId: string) =>
        providerId === PROVIDER_UUID ? REGISTRY_ID : undefined,
      resolveMappedModel: (task: string, providerType: string) => {
        resolvedArgs.push({ task, providerType });
        return providerType === 'deepseek' ? 'deepseek-flash' : '';
      },
    });

    const result = await new ImageAnalysisTool().analyzeWithCloudVision(
      pngPath,
      '请转写文字',
      'vision'
    );

    expect(resolvedArgs).toEqual([
      { task: 'vision', providerType: 'deepseek' },
    ]);
    expect(analyzedModel).toBe('deepseek-flash');
    expect(analyzedPrompt).toBe('请转写文字');
    expect(result.success).toBe(true);
    expect(result.description).toBe('页面转写结果');
  });
});
