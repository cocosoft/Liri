/**
 * Issue #1444：ImageProcessor 相对输出路径（dirname='.'）在 Windows Bun 下
 * 不得因无条件 mkdirSync('.') 抛 EEXIST 导致全部编辑操作失败。
 */
import { describe, it, expect } from 'bun:test';
import { existsSync, writeFileSync } from 'node:fs';
import { imageProcessor } from '../../../packages/infra/src/media/image/ImageProcessor';
import type { ProcessResult } from '../../../packages/infra/src/media/image/ImageProcessor';
import { ImageTool } from '../../../packages/tool-media/src/tool-media/ImageTool';
import { createManagedMediaTempDir } from '../helpers/managedMediaTempDir';

describe('ImageProcessor 相对输出路径（Issue #1444）', () => {
  it('7 个编辑操作与 ImageTool 对相对输出路径均成功', async () => {
    const { default: sharp } = await import('sharp');
    const png = await sharp({
      create: {
        width: 32,
        height: 32,
        channels: 3,
        background: { r: 255, g: 0, b: 0 },
      },
    })
      .png()
      .toBuffer();

    // #2410：ImageTool 输出走受管目录白名单 ⇒ 临时 cwd 落在受管 media 根下
    const managed = createManagedMediaTempDir();
    const dir = managed.mediaRoot;
    const originalCwd = process.cwd();
    process.chdir(dir);
    try {
      writeFileSync('in.png', png);

      const operations: Array<[string, () => Promise<ProcessResult>]> = [
        [
          'convert',
          () => imageProcessor.convert('in.png', 'out-convert.png', 'png'),
        ],
        [
          'resize',
          () =>
            imageProcessor.resize('in.png', 'out-resize.png', { maxWidth: 16 }),
        ],
        [
          'crop',
          () =>
            imageProcessor.crop('in.png', 'out-crop.png', {
              x: 0,
              y: 0,
              width: 16,
              height: 16,
            }),
        ],
        ['rotate', () => imageProcessor.rotate('in.png', 'out-rotate.png', 90)],
        [
          'flip',
          () => imageProcessor.flip('in.png', 'out-flip.png', 'horizontal'),
        ],
        [
          'watermark',
          () =>
            imageProcessor.watermark('in.png', 'out-watermark.png', {
              text: 'test',
            }),
        ],
        [
          'adjust',
          () =>
            imageProcessor.adjust('in.png', 'out-adjust.png', {
              brightness: 1.1,
            }),
        ],
      ];

      for (const [name, run] of operations) {
        const result = await run();
        expect(result.success).toBe(true);
        expect(existsSync(`out-${name}.png`)).toBe(true);
      }

      const toolResult = await new ImageTool().execute(
        {
          action: 'resize',
          inputPath: 'in.png',
          width: 16,
          outputPath: 'tool-out.png',
        },
        {} as never
      );
      expect(toolResult.success).toBe(true);
      expect(existsSync('tool-out.png')).toBe(true);
    } finally {
      process.chdir(originalCwd);
      managed.dispose();
    }
  });
});
