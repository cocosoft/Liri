/**
 * Issue #1616：VideoTool convert 同格式转换必须默认输出 _converted 新文件，
 * 不得让默认输出路径等于输入而原地覆盖原视频。
 */
import { describe, it, expect } from 'bun:test';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { VideoTool } from '../../../packages/tool-media/src/tool-media/VideoTool';
import { videoProcessor } from '@openliri/infra/media/video/VideoProcessor';
import { ffmpegWrapper } from '@openliri/infra/media/ffmpeg/FFmpegWrapper';
import { createManagedMediaTempDir } from '../helpers/managedMediaTempDir';

type ConvertFn = typeof videoProcessor.convert;
type ProbeFn = typeof ffmpegWrapper.probe;

async function withStubbedConvert(
  run: (calls: Array<{ input: string; output: string }>) => Promise<void>
): Promise<void> {
  const originalConvert = videoProcessor.convert;
  const originalProbe = ffmpegWrapper.probe;
  const calls: Array<{ input: string; output: string }> = [];
  (videoProcessor as unknown as { convert: ConvertFn }).convert = async (
    input,
    output
  ) => {
    calls.push({ input, output });
    writeFileSync(output, 'converted');
    return { success: true, stderr: '' };
  };
  (ffmpegWrapper as unknown as { probe: ProbeFn }).probe = async () =>
    ({}) as never;
  try {
    await run(calls);
  } finally {
    (videoProcessor as unknown as { convert: ConvertFn }).convert =
      originalConvert;
    (ffmpegWrapper as unknown as { probe: ProbeFn }).probe = originalProbe;
  }
}

describe('VideoTool convert 同格式不覆盖输入（Issue #1616）', () => {
  it('in.mp4 转 mp4 默认输出 in_converted.mp4 且输入不变', async () => {
    // #2410：输出走受管目录白名单 ⇒ 夹具落在受管 media 根下
    const managed = createManagedMediaTempDir();
    const dir = managed.makeDir('video-convert-same-');
    try {
      const input = join(dir, 'in.mp4');
      writeFileSync(input, 'original');
      await withStubbedConvert(async (calls) => {
        const r = await new VideoTool().execute(
          { action: 'convert', inputPath: input, format: 'mp4' },
          {} as never
        );
        expect(r.success).toBe(true);
        expect(calls).toHaveLength(1);
        const expected = join(dir, 'in_converted.mp4');
        expect(calls[0]!.output).toBe(expected);
        expect(readFileSync(input, 'utf-8')).toBe('original');
        expect((r.data as { outputPath?: string }).outputPath).toBe(expected);
      });
    } finally {
      managed.dispose();
    }
  });

  it('in.MP4 转 mp4（大小写不同）同样加 _converted', async () => {
    const managed = createManagedMediaTempDir();
    const dir = managed.makeDir('video-convert-case-');
    try {
      const input = join(dir, 'in.MP4');
      writeFileSync(input, 'original');
      await withStubbedConvert(async (calls) => {
        const r = await new VideoTool().execute(
          { action: 'convert', inputPath: input, format: 'mp4' },
          {} as never
        );
        expect(r.success).toBe(true);
        expect(calls[0]!.output).toBe(join(dir, 'in_converted.mp4'));
        expect(readFileSync(input, 'utf-8')).toBe('original');
      });
    } finally {
      managed.dispose();
    }
  });

  it('负向对照：不同格式仍替换扩展名，显式 outputPath 原样传递', async () => {
    const managed = createManagedMediaTempDir();
    const dir = managed.makeDir('video-convert-diff-');
    try {
      const input = join(dir, 'in.mp4');
      writeFileSync(input, 'original');
      await withStubbedConvert(async (calls) => {
        const tool = new VideoTool();
        const r1 = await tool.execute(
          { action: 'convert', inputPath: input, format: 'webm' },
          {} as never
        );
        expect(r1.success).toBe(true);
        expect(calls[0]!.output).toBe(join(dir, 'in.webm'));
        expect(readFileSync(input, 'utf-8')).toBe('original');

        const custom = join(dir, 'custom-out.mp4');
        const r2 = await tool.execute(
          {
            action: 'convert',
            inputPath: input,
            format: 'mp4',
            outputPath: custom,
          },
          {} as never
        );
        expect(r2.success).toBe(true);
        expect(calls[1]!.output).toBe(custom);
      });
    } finally {
      managed.dispose();
    }
  });
});
