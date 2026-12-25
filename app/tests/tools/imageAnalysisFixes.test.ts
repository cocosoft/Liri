// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * 视觉模块修复回归（2026-12-25）：
 * - action 参数枚举覆盖已实现分支（segment/depth/pdf）；
 * - `colors` 对压缩图片做真实像素解码（不再按文件字节统计 RGB）；
 * - 相似度载荷 snake_case / 缺 mode 归一化；
 * - `analyzeWithCloudVision` 拒绝空描述；
 * - comparePath 路径守卫（禁止穿越/系统目录）与存在性校验。
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import {
  ImageAnalysisTool,
  normalizeSimilarityResult,
} from '../../../packages/tool-media/src/tool-media/ImageAnalysisTool';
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
import type { ToolUseContext } from '../../src/tools/types/ToolUseContext';

const PROVIDER_UUID = 'provider-uuid-vision-fix';
const REGISTRY_ID = `db:${PROVIDER_UUID}`;
const MODEL_UUID = 'model-uuid-vision-fix';
const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64'
);

let tmpDir = '';
let originalRuntime: AiRuntimePort;
let originalCatalog: AiModelCatalogPort;

const ctx = { sessionId: 'vision-fix-session' } as unknown as ToolUseContext;

function registerCloudVision(
  description: string,
  onAnalyze?: (params: {
    imageBuffer?: Buffer;
    mimeType?: string;
  }) => void
): void {
  const fakeProvider = {
    id: REGISTRY_ID,
    displayName: 'DeepSeek',
    analyzeImage: async (params: {
      imageBuffer?: Buffer;
      mimeType?: string;
    }) => {
      onAnalyze?.(params);
      return {
        success: true,
        description,
        durationMs: 1,
      };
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
    resolveMappedModel: () => 'deepseek-vision',
  });
}

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vision-fix-'));
  originalRuntime = getAiRuntimePort();
  originalCatalog = getAiModelCatalogPort();
});

afterEach(() => {
  registerAiRuntimePort(originalRuntime);
  registerAiModelCatalogPort(originalCatalog);
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe('ImageAnalysisTool · 修复项', () => {
  it('action 参数枚举包含已实现的 segment / depth / pdf 分支', () => {
    const tool = new ImageAnalysisTool();
    const action = tool.params.find((p) => p.name === 'action');
    expect(action?.enum).toEqual(
      expect.arrayContaining(['segment', 'depth', 'pdf'])
    );
  });

  it('colors 对 PNG 做真实像素解码：纯红图主色为 #FF0000', async () => {
    const { default: sharp } = await import('sharp');
    const redPng = await sharp({
      create: {
        width: 32,
        height: 32,
        channels: 3,
        background: { r: 255, g: 0, b: 0 },
      },
    })
      .png()
      .toBuffer();
    const pngPath = path.join(tmpDir, 'red.png');
    fs.writeFileSync(pngPath, redPng);

    const result = await new ImageAnalysisTool().execute(
      { action: 'colors', inputPath: pngPath },
      ctx
    );
    expect(result.success).toBe(true);
    const data = result.data as {
      colors: {
        dominantColors: Array<{
          hex: string;
          rgb: [number, number, number];
          percentage: number;
        }>;
        brightness: number;
        isWarm: boolean;
        isCool: boolean;
      };
    };
    expect(data.colors.dominantColors[0].hex).toBe('#FF0000');
    expect(data.colors.dominantColors[0].rgb).toEqual([255, 0, 0]);
    expect(data.colors.dominantColors[0].percentage).toBe(1);
    expect(data.colors.brightness).toBeCloseTo(0.33, 2);
    expect(data.colors.isWarm).toBe(true);
    expect(data.colors.isCool).toBe(false);
  });

  it('normalizeSimilarityResult：all_scores → allScores 并补 mode', () => {
    const normalized = normalizeSimilarityResult(
      {
        similarity: 0.91,
        label: 'cat',
        mode: undefined as unknown as 'image_vs_text',
        all_scores: { cat: 0.91, dog: 0.09 },
      } as never,
      { labels: ['cat', 'dog'] }
    );
    expect(normalized).toEqual({
      similarity: 0.91,
      label: 'cat',
      mode: 'image_vs_text',
      allScores: { cat: 0.91, dog: 0.09 },
    });
    expect(normalized).not.toHaveProperty('all_scores');
  });

  it('normalizeSimilarityResult：comparePath 缺 mode ⇒ image_vs_image；已有 mode 保留', () => {
    expect(
      normalizeSimilarityResult(
        { similarity: 0.8, mode: undefined as unknown as 'image_vs_text' },
        { comparePath: '/tmp/b.png' }
      )
    ).toEqual({ similarity: 0.8, mode: 'image_vs_image' });
    expect(
      normalizeSimilarityResult(
        {
          similarity: 0.7,
          mode: 'image_vs_text',
          text: 'a cat',
          allScores: { a: 0.7 },
        },
        { prompt: 'a cat' }
      )
    ).toEqual({
      similarity: 0.7,
      mode: 'image_vs_text',
      text: 'a cat',
      allScores: { a: 0.7 },
    });
  });

  it('analyzeWithCloudVision：空白描述不得当成功（含失败归因），非空正常返回', async () => {
    const pngPath = path.join(tmpDir, 'tiny.png');
    fs.writeFileSync(pngPath, TINY_PNG);

    registerCloudVision('   \n ');
    const empty = await new ImageAnalysisTool().analyzeWithCloudVision(
      pngPath,
      '请描述',
      'vision'
    );
    expect(empty.success).toBe(false);
    expect(empty.error).toContain('空结果');

    registerCloudVision('一只红色的方块');
    const ok = await new ImageAnalysisTool().analyzeWithCloudVision(
      pngPath,
      '请描述',
      'vision'
    );
    expect(ok.success).toBe(true);
    expect(ok.description).toBe('一只红色的方块');
  });

  it('comparePath 命中路径穿越 ⇒ 拒绝（tool_error），不进入读取', async () => {
    const pngPath = path.join(tmpDir, 'a.png');
    fs.writeFileSync(pngPath, TINY_PNG);

    const result = await new ImageAnalysisTool().execute(
      {
        action: 'compare',
        inputPath: pngPath,
        comparePath: '../../etc/passwd',
      },
      ctx
    );
    expect(result.success).toBe(false);
    expect(result.failureKind).toBe('tool_error');
    expect(String(result.error)).toContain('禁止');
  });

  it('comparePath 不存在 ⇒ not_found；存在则正常对比', async () => {
    const pngPath = path.join(tmpDir, 'a.png');
    const bPath = path.join(tmpDir, 'b.png');
    fs.writeFileSync(pngPath, TINY_PNG);

    const missing = await new ImageAnalysisTool().execute(
      {
        action: 'compare',
        inputPath: pngPath,
        comparePath: path.join(tmpDir, 'missing.png'),
      },
      ctx
    );
    expect(missing.success).toBe(false);
    expect(missing.failureKind).toBe('not_found');

    const { default: sharp } = await import('sharp');
    const greenPng = await sharp({
      create: {
        width: 1,
        height: 1,
        channels: 3,
        background: { r: 0, g: 255, b: 0 },
      },
    })
      .png()
      .toBuffer();
    fs.writeFileSync(bPath, greenPng);
    const ok = await new ImageAnalysisTool().execute(
      { action: 'compare', inputPath: pngPath, comparePath: bPath },
      ctx
    );
    expect(ok.success).toBe(true);
    const data = ok.data as { comparison: { sameDimensions: boolean } };
    expect(data.comparison.sameDimensions).toBe(true);
  });

  it('inputPath 命中路径穿越 ⇒ 拒绝', async () => {
    const result = await new ImageAnalysisTool().execute(
      { action: 'metadata', inputPath: '../../etc/passwd' },
      ctx
    );
    expect(result.success).toBe(false);
    expect(String(result.error)).toContain('禁止');
  });

  it('SVG 转 PNG 失败 ⇒ 如实失败，不把原始 SVG 交给云端模型', async () => {
    const svgPath = path.join(tmpDir, 'broken.svg');
    fs.writeFileSync(
      svgPath,
      '<svg xmlns="http://www.w3.org/2000/svg"><rect width="10"'
    );
    let providerCalled = false;
    registerCloudVision('不应被调用', () => {
      providerCalled = true;
    });

    const result = await new ImageAnalysisTool().execute(
      { action: 'vision', inputPath: svgPath },
      ctx
    );
    expect(result.success).toBe(false);
    expect(result.failureKind).toBe('tool_error');
    expect(String(result.error)).toContain('SVG 转 PNG 失败');
    expect(providerCalled).toBe(false);
  });

  it('metadata 以魔数识别格式：PNG 改名为 .jpg 仍报告 png / image/png', async () => {
    const disguised = path.join(tmpDir, 'disguised.jpg');
    fs.writeFileSync(disguised, TINY_PNG);

    const result = await new ImageAnalysisTool().execute(
      { action: 'metadata', inputPath: disguised },
      ctx
    );
    expect(result.success).toBe(true);
    const data = result.data as {
      metadata: { format: string; mimeType?: string };
    };
    expect(data.metadata.format).toBe('png');
    expect(data.metadata.mimeType).toBe('image/png');
  });

  it('full 带 prompt 的 SVG：转 PNG 后送云端（不发送原始 SVG），失败时输出明确标注', async () => {
    const { default: sharp } = await import('sharp');
    const svgPath = path.join(tmpDir, 'valid.svg');
    fs.writeFileSync(
      svgPath,
      '<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><rect width="10" height="10" fill="red"/></svg>'
    );
    let captured: { imageBuffer?: Buffer; mimeType?: string } = {};
    registerCloudVision('红色方块', (params) => {
      captured = params;
    });

    const result = await new ImageAnalysisTool().execute(
      { action: 'full', inputPath: svgPath, prompt: '描述这张图' },
      ctx
    );
    expect(result.success).toBe(true);
    expect(String(result.output)).toContain('--- AI Vision Analysis ---');
    expect(String(result.output)).toContain('红色方块');
    expect((result.data as { description?: string }).description).toBe(
      '红色方块'
    );
    expect(captured.mimeType).toBe('image/png');
    expect(captured.imageBuffer?.[0]).toBe(0x89);
    expect(captured.imageBuffer?.toString('utf8')).not.toContain('<svg');

    // 视觉子步骤返回空 ⇒ full 仍成功但输出必须写明失败原因
    const pngPath = path.join(tmpDir, 'tiny.png');
    fs.writeFileSync(pngPath, await sharp(TINY_PNG).png().toBuffer());
    registerCloudVision('   ');
    const failedVision = await new ImageAnalysisTool().execute(
      { action: 'full', inputPath: pngPath, prompt: '描述这张图' },
      ctx
    );
    expect(failedVision.success).toBe(true);
    expect(String(failedVision.output)).toContain(
      '--- AI Vision Analysis (failed) ---'
    );
    expect(String(failedVision.output)).toContain('空结果');
  });
});
