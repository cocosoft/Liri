/**
 * Issue #1454：ImageTool convert 默认输出路径必须同目录正确命名，
 * 同格式转换不得原地覆盖输入文件。
 */
import { describe, it, expect } from 'bun:test';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { ImageTool } from '../../../packages/tool-media/src/tool-media/ImageTool';
import { createManagedMediaTempDir } from '../helpers/managedMediaTempDir';

const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64'
);

function outputPathOf(result: { data?: unknown }): string | undefined {
  return (result.data as { outputPath?: string } | undefined)?.outputPath;
}

describe('ImageTool convert 默认输出路径（Issue #1454）', () => {
  it('相对路径转换输出同目录且同格式不覆盖原图', async () => {
    // #2410：输出走受管目录白名单 ⇒ 夹具（临时 cwd）落在受管 media 根下
    const managed = createManagedMediaTempDir();
    const dir = managed.mediaRoot;
    const originalCwd = process.cwd();
    process.chdir(dir);
    try {
      const tool = new ImageTool();

      // 1) 无扩展名输入
      writeFileSync('photo', TINY_PNG);
      const r1 = await tool.execute(
        { action: 'convert', inputPath: 'photo', format: 'png' },
        {} as never
      );
      expect(r1.success).toBe(true);
      expect(outputPathOf(r1)).toBe('photo.png');
      expect(existsSync('photo.png')).toBe(true);

      // 2) 同格式转换：不得覆盖输入
      writeFileSync('in.png', TINY_PNG);
      const originalBytes = readFileSync('in.png');
      const r2 = await tool.execute(
        { action: 'convert', inputPath: 'in.png', format: 'png' },
        {} as never
      );
      expect(r2.success).toBe(true);
      expect(outputPathOf(r2)).toBe('in_converted.png');
      expect(outputPathOf(r2)).not.toBe('in.png');
      expect(existsSync('in.png')).toBe(true);
      expect(readFileSync('in.png').equals(originalBytes)).toBe(true);
      expect(existsSync('in_converted.png')).toBe(true);

      // 3) 不同格式保持替换扩展名
      writeFileSync('other.png', TINY_PNG);
      const r3 = await tool.execute(
        { action: 'convert', inputPath: 'other.png', format: 'jpeg' },
        {} as never
      );
      expect(r3.success).toBe(true);
      expect(outputPathOf(r3)).toBe('other.jpeg');
      expect(existsSync('other.jpeg')).toBe(true);

      // 4) 显式 outputPath 原样保留
      const r4 = await tool.execute(
        {
          action: 'convert',
          inputPath: 'in.png',
          format: 'png',
          outputPath: 'custom-out.png',
        },
        {} as never
      );
      expect(r4.success).toBe(true);
      expect(outputPathOf(r4)).toBe('custom-out.png');
      expect(existsSync('custom-out.png')).toBe(true);
    } finally {
      process.chdir(originalCwd);
      managed.dispose();
    }
  });
});
