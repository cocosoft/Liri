/**
 * Issue #1384：ImageProcessor.flip 必须校验 direction，
 * 非法方向不得静默输出未翻转原图并报成功。
 */
import { describe, it, expect } from 'bun:test';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { imageProcessor } from '../../../packages/infra/src/media/image/ImageProcessor';
import { ImageTool } from '../../../packages/tool-media/src/tool-media/ImageTool';
import { createManagedMediaTempDir } from '../helpers/managedMediaTempDir';

const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64'
);

describe('ImageProcessor.flip 方向校验（Issue #1384）', () => {
  it('非法 direction 返回失败且不写盘', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'img-flip-dir-'));
    try {
      const input = join(dir, 'in.png');
      const output = join(dir, 'out.png');
      writeFileSync(input, TINY_PNG);
      const result = await imageProcessor.flip(
        input,
        output,
        'diagonal' as never
      );
      expect(result.success).toBe(false);
      expect(String(result.error)).toContain('Unsupported direction');
      expect(existsSync(output)).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('ImageTool flip 非法 direction 返回 tool_error 且不写盘', async () => {
    // #2410：ImageTool 输出走受管目录白名单 ⇒ 夹具落在受管 media 根下
    const managed = createManagedMediaTempDir();
    const dir = managed.makeDir('img-flip-tool-');
    try {
      const input = join(dir, 'in.png');
      const output = join(dir, 'out.png');
      writeFileSync(input, TINY_PNG);
      const result = await new ImageTool().execute(
        {
          action: 'flip',
          inputPath: input,
          direction: 'diagonal',
          outputPath: output,
        },
        {} as never
      );
      expect(result.success).toBe(false);
      expect(result.failureKind).toBe('tool_error');
      expect(String(result.error)).toContain('Unsupported direction');
      expect(existsSync(output)).toBe(false);
    } finally {
      managed.dispose();
    }
  });

  it('合法方向 horizontal/vertical/both 仍成功并落盘', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'img-flip-ok-'));
    try {
      const input = join(dir, 'in.png');
      writeFileSync(input, TINY_PNG);
      for (const direction of ['horizontal', 'vertical', 'both'] as const) {
        const output = join(dir, `out-${direction}.png`);
        const result = await imageProcessor.flip(input, output, direction);
        expect(result.success).toBe(true);
        expect(existsSync(output)).toBe(true);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
