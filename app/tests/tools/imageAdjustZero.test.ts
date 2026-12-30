/**
 * ImageTool adjust 接受合法 0 参数回归（issue #2412）。
 */
import { describe, expect, it } from 'bun:test';
import { existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { ImageTool } from '../../../packages/tool-media/src/tool-media/ImageTool';

const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64'
);

describe('ImageTool adjust 0 参数（issue #2412）', () => {
  it('contrast:0 与 saturation:0 不再被误判为缺参', async () => {
    const { createManagedMediaTempDir } =
      await import('../helpers/managedMediaTempDir');
    const managed = createManagedMediaTempDir();
    const dir = managed.makeDir('img-adjust-zero-');
    try {
      const input = join(dir, 'in.png');
      writeFileSync(input, TINY_PNG);
      const tool = new ImageTool();
      for (const [key, value] of [
        ['contrast', 0],
        ['saturation', 0],
      ] as const) {
        const output = join(dir, `${key}-zero.png`);
        const result = await tool.execute(
          {
            action: 'adjust',
            inputPath: input,
            outputPath: output,
            [key]: value,
          },
          {} as never
        );
        expect(result.success).toBe(true);
        expect(existsSync(output)).toBe(true);
      }
    } finally {
      managed.dispose();
    }
  });
});
