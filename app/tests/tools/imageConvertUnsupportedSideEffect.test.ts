/**
 * Issue #1493：ImageProcessor.convert 对不支持的格式必须在创建输出目录前失败，
 * 不得残留空目录。
 */
import { describe, it, expect } from 'bun:test';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { imageProcessor } from '../../../packages/infra/src/media/image/ImageProcessor';

const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64'
);

describe('ImageProcessor.convert 不支持格式副作用（Issue #1493）', () => {
  it('不支持的格式失败且不创建输出目录/文件', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'img-convert-side-'));
    try {
      const input = join(dir, 'in.png');
      writeFileSync(input, TINY_PNG);
      for (const format of ['bmp', 'svg'] as const) {
        const parent = join(dir, `nested-${format}`);
        const output = join(parent, `out.${format}`);
        const result = await imageProcessor.convert(
          input,
          output,
          format as never
        );
        expect(result.success).toBe(false);
        expect(String(result.error)).toContain(`Unsupported format: ${format}`);
        expect(existsSync(parent)).toBe(false);
        expect(existsSync(output)).toBe(false);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('负向对照：合法 png 仍成功且创建目录落盘', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'img-convert-ok-'));
    try {
      const input = join(dir, 'in.png');
      const parent = join(dir, 'nested-png');
      const output = join(parent, 'out.png');
      writeFileSync(input, TINY_PNG);
      const result = await imageProcessor.convert(input, output, 'png');
      expect(result.success).toBe(true);
      expect(existsSync(output)).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
