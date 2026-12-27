/**
 * Issue #1298：ImageProcessor.resize 必须拒绝未支持的输出格式而不是静默输出 PNG；
 * 工具声明不得包含 convert 实际不支持的 bmp。
 */
import { describe, it, expect } from 'bun:test';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { imageProcessor } from '@openliri/infra/media/image/ImageProcessor';
import { createImageConvertTool, ImageTool } from '@openliri/tool-media';

const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64'
);

describe('ImageProcessor.resize 格式校验（Issue #1298）', () => {
  it('gif/bmp 等未支持格式返回失败且不写盘', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'img-resize-fmt-'));
    try {
      const input = join(dir, 'in.png');
      writeFileSync(input, TINY_PNG);

      for (const fmt of ['gif', 'bmp'] as const) {
        const output = join(dir, `out.${fmt}`);
        const result = await imageProcessor.resize(input, output, {
          maxWidth: 10,
          format: fmt,
        });
        expect(result.success).toBe(false);
        expect(String(result.error)).toContain(`Unsupported format: ${fmt}`);
        expect(existsSync(output)).toBe(false);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('jpeg 等受支持格式仍成功并落盘', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'img-resize-fmt-ok-'));
    try {
      const input = join(dir, 'in.png');
      writeFileSync(input, TINY_PNG);
      const output = join(dir, 'out.jpg');
      const result = await imageProcessor.resize(input, output, {
        maxWidth: 10,
        format: 'jpeg',
      });
      expect(result.success).toBe(true);
      expect(existsSync(output)).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('工具声明不再包含不支持的 bmp', () => {
    const convertFormat = createImageConvertTool().params.find(
      (p) => p.name === 'format'
    );
    expect(String(convertFormat?.description ?? '')).not.toContain('bmp');

    const imageFormat = new ImageTool().params.find((p) => p.name === 'format');
    expect(imageFormat?.enum ?? []).toEqual(['png', 'jpeg', 'webp', 'gif']);
  });
});
