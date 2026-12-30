/**
 * Issue #1422：VideoTool trim/compress/convert 默认输出路径必须基于 path.parse，
 * 无扩展名输入不得因 replace('', ...) 把后缀插到路径开头。
 */
import { describe, it, expect } from 'bun:test';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { VideoTool } from '../../../packages/tool-media/src/tool-media/VideoTool';
import * as videoToolModule from '../../../packages/tool-media/src/tool-media/VideoTool';
import { videoProcessor } from '@openliri/infra/media/video/VideoProcessor';
import { ffmpegWrapper } from '@openliri/infra/media/ffmpeg/FFmpegWrapper';
import { createManagedMediaTempDir } from '../helpers/managedMediaTempDir';

const buildVideoOutputPath = (
  videoToolModule as unknown as {
    buildVideoOutputPath?: (
      inputPath: string,
      suffix: string,
      extOverride?: string
    ) => string;
  }
).buildVideoOutputPath;

type TrimFn = typeof videoProcessor.trim;
type CompressFn = typeof videoProcessor.compress;
type ConvertFn = typeof videoProcessor.convert;
type ProbeFn = typeof ffmpegWrapper.probe;

async function withStubbedVideoOps(
  run: (captured: string[]) => Promise<void>
): Promise<void> {
  const originalTrim = videoProcessor.trim;
  const originalCompress = videoProcessor.compress;
  const originalConvert = videoProcessor.convert;
  const originalProbe = ffmpegWrapper.probe;
  const captured: string[] = [];
  const writeStub = (output: string) => {
    captured.push(output);
    writeFileSync(output, 'out');
  };
  (
    videoProcessor as unknown as {
      trim: TrimFn;
      compress: CompressFn;
      convert: ConvertFn;
    }
  ).trim = async (_input, output) => {
    writeStub(output);
    return { success: true, stderr: '' };
  };
  (videoProcessor as unknown as { compress: CompressFn }).compress = async (
    _input,
    output
  ) => {
    writeStub(output);
    return true;
  };
  (videoProcessor as unknown as { convert: ConvertFn }).convert = async (
    _input,
    output
  ) => {
    writeStub(output);
    return { success: true, stderr: '' };
  };
  (ffmpegWrapper as unknown as { probe: ProbeFn }).probe = async () =>
    ({}) as never;
  try {
    await run(captured);
  } finally {
    (
      videoProcessor as unknown as {
        trim: TrimFn;
        compress: CompressFn;
        convert: ConvertFn;
      }
    ).trim = originalTrim;
    (videoProcessor as unknown as { compress: CompressFn }).compress =
      originalCompress;
    (videoProcessor as unknown as { convert: ConvertFn }).convert =
      originalConvert;
    (ffmpegWrapper as unknown as { probe: ProbeFn }).probe = originalProbe;
  }
}

async function withTempClip(
  run: (dir: string) => Promise<void>
): Promise<void> {
  // #2410：输出走受管目录白名单 ⇒ 临时 cwd 落在受管 media 根下
  const managed = createManagedMediaTempDir();
  const dir = managed.mediaRoot;
  const originalCwd = process.cwd();
  process.chdir(dir);
  writeFileSync('clip', 'video-placeholder');
  try {
    await run(dir);
  } finally {
    process.chdir(originalCwd);
    managed.dispose();
  }
}

describe('VideoTool 默认输出路径（Issue #1422）', () => {
  it('buildVideoOutputPath 对无/有扩展名均正确拼接', () => {
    expect(typeof buildVideoOutputPath).toBe('function');
    expect(buildVideoOutputPath!('clip', '_trimmed')).toBe('clip_trimmed');
    expect(buildVideoOutputPath!('clip', '_compressed')).toBe(
      'clip_compressed'
    );
    expect(buildVideoOutputPath!('clip', '', '.mp4')).toBe('clip.mp4');
    expect(buildVideoOutputPath!('dir/clip.mp4', '_trimmed')).toBe(
      join('dir', 'clip_trimmed.mp4')
    );
  });

  it('无扩展名输入 trim/compress/convert 默认输出在同目录且不被前置后缀', async () => {
    if (typeof buildVideoOutputPath !== 'function') {
      expect(typeof buildVideoOutputPath).toBe('function');
      return;
    }
    await withStubbedVideoOps(async (captured) => {
      await withTempClip(async () => {
        const tool = new VideoTool();

        const trim = await tool.execute(
          { action: 'trim', inputPath: 'clip', duration: 1 },
          {} as never
        );
        expect(trim.success).toBe(true);
        expect(captured.at(-1)).toBe('clip_trimmed');

        const compress = await tool.execute(
          { action: 'compress', inputPath: 'clip' },
          {} as never
        );
        expect(compress.success).toBe(true);
        expect(captured.at(-1)).toBe('clip_compressed');

        const convert = await tool.execute(
          { action: 'convert', inputPath: 'clip', format: 'mp4' },
          {} as never
        );
        expect(convert.success).toBe(true);
        expect(captured.at(-1)).toBe('clip.mp4');
      });
    });
  });

  it('显式 outputPath 原样传递', async () => {
    if (typeof buildVideoOutputPath !== 'function') {
      expect(typeof buildVideoOutputPath).toBe('function');
      return;
    }
    await withStubbedVideoOps(async (captured) => {
      await withTempClip(async () => {
        const tool = new VideoTool();
        const custom = 'custom-output.mp4';

        const trim = await tool.execute(
          {
            action: 'trim',
            inputPath: 'clip',
            duration: 1,
            outputPath: custom,
          },
          {} as never
        );
        expect(trim.success).toBe(true);
        expect(captured.at(-1)).toBe(custom);

        const compress = await tool.execute(
          { action: 'compress', inputPath: 'clip', outputPath: custom },
          {} as never
        );
        expect(compress.success).toBe(true);
        expect(captured.at(-1)).toBe(custom);

        const convert = await tool.execute(
          {
            action: 'convert',
            inputPath: 'clip',
            format: 'mp4',
            outputPath: custom,
          },
          {} as never
        );
        expect(convert.success).toBe(true);
        expect(captured.at(-1)).toBe(custom);
      });
    });
  });
});
