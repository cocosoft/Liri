// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * 视觉共享入口 `analyzeImageBuffer` 回归（2026-12-25）：
 * - 按 providerType 解析 provider 专属 API 模型名（与 ImageAnalysisTool 同口径）；
 * - 空白描述必须判失败（与 B2 口径统一）；
 * - 传入规范化后的图片缓冲（小图 pass-through）。
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';

import { analyzeImageBuffer } from '../../../packages/tool-runtime/src/tool-runtime/visionAnalyze';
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

const PROVIDER_UUID = 'provider-uuid-analyze';
const REGISTRY_ID = `db:${PROVIDER_UUID}`;
const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64'
);

let originalRuntime: AiRuntimePort;
let originalCatalog: AiModelCatalogPort;

interface AnalyzeImageCall {
  imageBuffer: Buffer;
  mimeType: string;
  prompt: string;
  model: string;
  maxTokens?: number;
}

function installFakeVision(
  description: string,
  calls: AnalyzeImageCall[]
): void {
  const fakeProvider = {
    id: REGISTRY_ID,
    displayName: 'DeepSeek',
    analyzeImage: async (params: AnalyzeImageCall) => {
      calls.push(params);
      return { success: true, description, durationMs: 1 };
    },
  } as unknown as AIProvider;

  registerAiRuntimePort({
    ...originalRuntime,
    resolveModelRoute: async () => 'deepseek-v4-flash',
    providerRegistry: {
      get: () => fakeProvider,
      getByModel: () => fakeProvider,
      getDefaultProvider: () => fakeProvider,
      getProviderTypeById: (id: string) =>
        id === REGISTRY_ID ? 'deepseek' : undefined,
    },
  });
  registerAiModelCatalogPort({
    ...originalCatalog,
    resolveMappedModel: (task: string, providerType: string) =>
      task === 'vision' && providerType === 'deepseek'
        ? 'deepseek-vision-api'
        : undefined,
  });
}

beforeEach(() => {
  originalRuntime = getAiRuntimePort();
  originalCatalog = getAiModelCatalogPort();
});

afterEach(() => {
  registerAiRuntimePort(originalRuntime);
  registerAiModelCatalogPort(originalCatalog);
});

describe('analyzeImageBuffer', () => {
  it('映射 provider 专属模型名并透传提示词/图片', async () => {
    const calls: AnalyzeImageCall[] = [];
    installFakeVision('页面标题为示例', calls);

    const result = await analyzeImageBuffer({
      imageBuffer: TINY_PNG,
      mimeType: 'image/png',
      prompt: '描述这个页面',
      maxTokens: 512,
    });

    expect(result).toEqual({ ok: true, text: '页面标题为示例' });
    expect(calls).toHaveLength(1);
    expect(calls[0].model).toBe('deepseek-vision-api');
    expect(calls[0].prompt).toBe('描述这个页面');
    expect(calls[0].maxTokens).toBe(512);
    expect(calls[0].imageBuffer.equals(TINY_PNG)).toBe(true);
    expect(calls[0].mimeType).toBe('image/png');
  });

  it('空白描述 ⇒ ok=false 且给出可诊断原因（不得伪装成功）', async () => {
    const calls: AnalyzeImageCall[] = [];
    installFakeVision(' \n\t ', calls);

    const result = await analyzeImageBuffer({
      imageBuffer: TINY_PNG,
      mimeType: 'image/png',
      prompt: '描述这个页面',
    });

    expect(result.ok).toBe(false);
    expect(result.text).toContain('空结果');
  });
});
