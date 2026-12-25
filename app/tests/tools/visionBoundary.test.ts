// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * 视觉能力域边界（R49）静态守门。
 *
 * 约束来源：`.trae/rules/architecture-compliance.md` R49 +
 * `.trae/specs/vision-capability-boundary-20261225.md`。
 * - 视觉工具不得互相 import 工具类；
 * - 云端视觉模型调用只在 infra cloudVisionService 实现（工具/visionAnalyze 禁止直连 AI 端口）；
 * - 工具文件不得直接碰 child_process / sharp（可选引擎走 infra/tool-runtime 适配器）；
 * - 模型可见视觉工具仍由现有能力包开关门控。
 */
import { describe, expect, it } from 'bun:test';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const REPO_DIR = resolve(import.meta.dir, '../../..');
const read = (relative: string): string =>
  readFileSync(resolve(REPO_DIR, relative), 'utf8');

const VISION_TOOL_FILES = [
  'packages/tool-media/src/tool-media/ImageAnalysisTool.ts',
  'packages/tool-media/src/tool-media/VideoAnalysisTool.ts',
  'packages/tool-media/src/tool-media/PdfExtractTool.ts',
  'packages/tool-media/src/tool-media/DocInspectTool.ts',
  'packages/tool-browser/src/tool-browser/BrowserVisionTool.ts',
] as const;

function packBlock(src: string, pack: string): string {
  const start = src.indexOf(`  ${pack}: {`);
  expect(start).toBeGreaterThanOrEqual(0);
  const end = src.indexOf('\n  },', start);
  return src.slice(start, end === -1 ? undefined : end);
}

describe('视觉能力域边界（R49）', () => {
  it('视觉工具不互相 import 工具类（共享能力在 mediaL2 / cloudVisionService）', () => {
    const forbidden: Array<[string, RegExp]> = [
      [
        'packages/tool-media/src/tool-media/VideoAnalysisTool.ts',
        /from\s+['"]\.\/ImageAnalysisTool['"]/,
      ],
      [
        'packages/tool-media/src/tool-media/PdfExtractTool.ts',
        /from\s+['"]\.\/ImageAnalysisTool['"]/,
      ],
      [
        'packages/tool-media/src/tool-media/DocInspectTool.ts',
        /from\s+['"]\.\/ImageAnalysisTool['"]/,
      ],
      [
        'packages/tool-media/src/tool-media/ImageAnalysisTool.ts',
        /from\s+['"]\.\/VideoAnalysisTool['"]/,
      ],
      [
        'packages/tool-browser/src/tool-browser/BrowserVisionTool.ts',
        /from\s+['"].*ImageAnalysisTool['"]/,
      ],
    ];
    for (const [file, pattern] of forbidden) {
      expect(read(file), `${file} 不得 import 其他视觉工具类`).not.toMatch(
        pattern
      );
    }
  });

  it('云端视觉路由/映射/规范化/空结果守卫只在 infra cloudVisionService 实现', () => {
    const thinFiles = [
      ...VISION_TOOL_FILES,
      'packages/tool-runtime/src/tool-runtime/visionAnalyze.ts',
    ];
    for (const file of thinFiles) {
      const src = read(file);
      expect(src, `${file} 不得直连 AI runtimePort`).not.toMatch(
        /aiContract\/runtimePort/
      );
      expect(src, `${file} 不得直连 modelCatalog`).not.toMatch(
        /aiContract\/modelCatalog/
      );
      expect(src, `${file} 不得直接做图片规范化`).not.toMatch(
        /normalizeVisionImage/
      );
      expect(src, `${file} 不得直接调用 analyzeImage`).not.toMatch(
        /\.analyzeImage\s*\(/
      );
    }
    const service = read(
      'packages/infra/src/media/vision/cloudVisionService.ts'
    );
    expect(service).toContain(
      'export async function analyzeImageFileWithCloudVision'
    );
    expect(service).toContain(
      'export async function analyzeImageBufferWithCloudVision'
    );
  });

  it('工具文件不直接使用 child_process / sharp（可选引擎走适配器）', () => {
    for (const file of VISION_TOOL_FILES) {
      const src = read(file);
      expect(src, `${file} 不得直接 import child_process`).not.toMatch(
        /from\s+['"](?:node:)?child_process['"]/
      );
      expect(src, `${file} 不得直接 import sharp`).not.toMatch(
        /from\s+['"]sharp['"]/
      );
    }
  });

  it('视觉工具仍由现有能力包开关门控', () => {
    const src = read('app/src/tools/toolCategories.ts');
    expect(packBlock(src, 'media_image')).toContain("'image_analysis'");
    expect(packBlock(src, 'media_video')).toContain("'video_analysis'");
    expect(packBlock(src, 'desktop')).toContain("'browser_vision'");
  });

  it('诊断入口统一导出（getVisionCapabilities）', () => {
    const diagnostics = read(
      'packages/tool-media/src/tool-media/visionDiagnostics.ts'
    );
    expect(diagnostics).toContain(
      'export async function getVisionCapabilities'
    );
    const index = read('packages/tool-media/src/tool-media/index.ts');
    expect(index).toContain('getVisionCapabilities');
  });
});
