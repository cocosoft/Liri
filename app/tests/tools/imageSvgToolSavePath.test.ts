/**
 * Issue #1321：ImageSvgTool.savePath 白名单必须使用大小写不敏感且带边界的路径判断，
 * Windows 上同路径大小写变化不得被误判为越界。
 */
import { describe, it, expect } from 'bun:test';
import { existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ImageSvgTool } from '@openliri/tool-media';
import { resolveOutputDir } from '@openliri/infra/environment';
import {
  getAiRuntimePort,
  registerAiRuntimePort,
  type AiRuntimePort,
} from '@openliri/infra/utils/aiContract/runtimePort';
import {
  getAiModelCatalogPort,
  registerAiModelCatalogPort,
  type AiModelCatalogPort,
} from '@openliri/infra/utils/aiContract/modelCatalog';

const VALID_SVG =
  '<svg viewBox="0 0 24 24" xmlns="http://www.w3.org/2000/svg"><rect x="0" y="0" width="10" height="10" fill="#f00"/></svg>';

async function withFakeGenerator<T>(run: () => Promise<T>): Promise<T> {
  const originalRuntime = getAiRuntimePort();
  const originalCatalog = getAiModelCatalogPort();
  registerAiRuntimePort({
    ...originalRuntime,
    aiService: {
      generate: async () => ({ content: VALID_SVG, model: 'fake-svg-model' }),
    } as unknown as AiRuntimePort['aiService'],
  });
  registerAiModelCatalogPort({
    ...originalCatalog,
    resolveTaskModel: async () => 'fake-svg-model',
  });
  try {
    return await run();
  } finally {
    registerAiRuntimePort(originalRuntime);
    registerAiModelCatalogPort(originalCatalog);
  }
}

function uniqueName(): string {
  return `issue1321-${Date.now()}-${Math.random().toString(36).slice(2)}.svg`;
}

describe('ImageSvgTool savePath 白名单（Issue #1321）', () => {
  it('Windows 上同路径大小写变化仍视为 output 目录内', async () => {
    if (process.platform !== 'win32') return;
    const fileName = uniqueName();
    const actualPath = join(resolveOutputDir(), fileName);
    const savePath = join(resolveOutputDir().toLowerCase(), fileName);
    try {
      await withFakeGenerator(async () => {
        const result = await new ImageSvgTool().execute(
          { prompt: 'test icon', savePath },
          {} as never
        );
        expect(result.success).toBe(true);
        expect(existsSync(actualPath)).toBe(true);
      });
    } finally {
      rmSync(actualPath, { force: true });
    }
  });

  it('允许目录外绝对路径仍返回 safety_blocked', async () => {
    const outside = join(tmpdir(), uniqueName());
    try {
      await withFakeGenerator(async () => {
        const result = await new ImageSvgTool().execute(
          { prompt: 'test icon', savePath: outside },
          {} as never
        );
        expect(result.success).toBe(false);
        expect(result.failureKind).toBe('safety_blocked');
        expect(existsSync(outside)).toBe(false);
      });
    } finally {
      rmSync(outside, { force: true });
    }
  });

  it('savePath 大写/混合大小写 .SVG 扩展名归一化为单 .svg', async () => {
    for (const suffix of ['.SVG', '.Svg']) {
      const base = `issue1369-${Date.now()}-${Math.random().toString(36).slice(2)}`;
      const savePath = join(resolveOutputDir(), `${base}${suffix}`);
      const expectedPath = join(resolveOutputDir(), `${base}.svg`);
      let actualPath = '';
      try {
        await withFakeGenerator(async () => {
          const result = await new ImageSvgTool().execute(
            { prompt: 'test icon', savePath },
            {} as never
          );
          actualPath = String(
            (result.data as { filePath?: string } | undefined)?.filePath ?? ''
          );
          expect(result.success).toBe(true);
          expect(actualPath).toBe(expectedPath);
          expect(existsSync(expectedPath)).toBe(true);
        });
      } finally {
        for (const file of [expectedPath, savePath, actualPath]) {
          if (file) rmSync(file, { force: true });
        }
      }
    }
  });
});
