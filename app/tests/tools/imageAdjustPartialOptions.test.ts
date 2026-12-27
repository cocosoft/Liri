/**
 * Issue #1427：ImageProcessor.adjust 只传 brightness 或 saturation 时，
 * 不得向 sharp.modulate 传入 undefined 字段导致失败。
 */
import { describe, it, expect } from 'bun:test';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { imageProcessor } from '../../../packages/infra/src/media/image/ImageProcessor';
import { ImageTool } from '../../../packages/tool-media/src/tool-media/ImageTool';

const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64'
);

function withTempDir(
  run: (dir: string, input: string) => Promise<void>
): Promise<void> {
  return (async () => {
    const dir = mkdtempSync(join(tmpdir(), 'img-adjust-'));
    const input = join(dir, 'in.png');
    writeFileSync(input, TINY_PNG);
    try {
      await run(dir, input);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  })();
}

describe('ImageProcessor.adjust 部分参数（Issue #1427）', () => {
  it('仅 brightness 成功并落盘', async () => {
    await withTempDir(async (dir, input) => {
      const output = join(dir, 'brightness.png');
      const result = await imageProcessor.adjust(input, output, {
        brightness: 1.2,
      });
      expect(result.success).toBe(true);
      expect(existsSync(output)).toBe(true);
    });
  });

  it('仅 saturation 成功并落盘', async () => {
    await withTempDir(async (dir, input) => {
      const output = join(dir, 'saturation.png');
      const result = await imageProcessor.adjust(input, output, {
        saturation: 1.1,
      });
      expect(result.success).toBe(true);
      expect(existsSync(output)).toBe(true);
    });
  });

  it('负向对照：两者同时与仅 contrast/gamma 仍成功', async () => {
    await withTempDir(async (dir, input) => {
      const both = await imageProcessor.adjust(input, join(dir, 'both.png'), {
        brightness: 1.1,
        saturation: 1.1,
      });
      expect(both.success).toBe(true);

      const linear = await imageProcessor.adjust(
        input,
        join(dir, 'linear.png'),
        { contrast: 1.2, gamma: 1.1 }
      );
      expect(linear.success).toBe(true);
      expect(existsSync(join(dir, 'linear.png'))).toBe(true);
    });
  });

  it('ImageTool adjust 仅 brightness 成功返回并落盘', async () => {
    await withTempDir(async (dir, input) => {
      const output = join(dir, 'tool-brightness.png');
      const result = await new ImageTool().execute(
        {
          action: 'adjust',
          inputPath: input,
          brightness: 1.2,
          outputPath: output,
        },
        {} as never
      );
      expect(result.success).toBe(true);
      expect(existsSync(output)).toBe(true);
    });
  });
});
