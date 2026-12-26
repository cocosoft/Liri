// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * VideoProcessor 帧提取回归（2026-12-25）：
 * - ffprobe 字符串 duration 解析（修复 getInfo 时长恒 0）；
 * - showinfo 时间戳解析；
 * - scene 检测退出码 0 但 0 帧 ⇒ 回退均匀 fps 采样（不再直接失败）；
 * - scene/fallback 均失败 ⇒ 结构化错误码；缺 ffmpeg ⇒ FFMPEG_UNAVAILABLE。
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import {
  VideoProcessor,
  clampVideoFrameCount,
  parseFfmpegShowinfoTimestamps,
  parseVideoDuration,
  type VideoFfmpegPort,
} from '@openliri/infra/media/video/VideoProcessor';

interface RunCall {
  input: string;
  output: string;
  args: string[];
  timeout?: number;
}

function fakeFfmpeg(options: {
  available?: boolean;
  duration?: string;
  run: (call: RunCall) => Promise<{
    success: boolean;
    stdout: string;
    stderr: string;
  }>;
}): VideoFfmpegPort & { calls: RunCall[] } {
  const calls: RunCall[] = [];
  return {
    calls,
    isAvailable: async () => options.available !== false,
    probe: async () => ({
      streams: [
        {
          index: 0,
          codec_type: 'video',
          codec_name: 'h264',
          width: 640,
          height: 360,
          duration: options.duration ?? '8',
        },
      ],
      format: {
        duration: options.duration ?? '8',
        size: 1024,
        bit_rate: 1000,
      },
    }),
    run: async (call: RunCall) => {
      calls.push(call);
      return options.run(call);
    },
  } as unknown as VideoFfmpegPort & { calls: RunCall[] };
}

function writeFramesFromPattern(outputPattern: string, count: number): void {
  for (let i = 1; i <= count; i++) {
    const file = outputPattern.replace('%04d', String(i).padStart(4, '0'));
    fs.writeFileSync(file, Buffer.from([0xff, 0xd8, 0xff, 0xd9]));
  }
}

let tmpDir = '';

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'video-frames-test-'));
});

afterEach(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe('视频帧提取纯函数', () => {
  it('parseVideoDuration：字符串/数字都接，N/A/0/空/非有限 ⇒ null', () => {
    expect(parseVideoDuration('12.345000')).toBe(12.345);
    expect(parseVideoDuration(5)).toBe(5);
    expect(parseVideoDuration('N/A')).toBeNull();
    expect(parseVideoDuration('')).toBeNull();
    expect(parseVideoDuration(0)).toBeNull();
    expect(parseVideoDuration(-1)).toBeNull();
    expect(parseVideoDuration(undefined)).toBeNull();
    expect(parseVideoDuration(Number.NaN)).toBeNull();
  });

  it('parseFfmpegShowinfoTimestamps：按序解析多帧 pts_time', () => {
    const stderr = [
      '[Parsed_showinfo_1 @ 0x1] n:0 pts:100 pts_time:1.25 duration:0.1',
      'noise line',
      '[Parsed_showinfo_1 @ 0x1] n:1 pts:360 pts_time:4.5 duration:0.1',
    ].join('\n');
    expect(parseFfmpegShowinfoTimestamps(stderr)).toEqual([1.25, 4.5]);
    expect(parseFfmpegShowinfoTimestamps('no timing here')).toEqual([]);
  });

  it('clampVideoFrameCount：默认 10，夹取到 1-20，非法值回默认', () => {
    expect(clampVideoFrameCount(undefined)).toBe(10);
    expect(clampVideoFrameCount(Number.NaN)).toBe(10);
    expect(clampVideoFrameCount(0)).toBe(10);
    expect(clampVideoFrameCount(-5)).toBe(10);
    expect(clampVideoFrameCount(1)).toBe(1);
    expect(clampVideoFrameCount(3.9)).toBe(3);
    expect(clampVideoFrameCount(999)).toBe(20);
  });
});

describe('VideoProcessor.extractFrames', () => {
  it('getInfo 解析 ffprobe 字符串 duration（不再恒 0）', async () => {
    const videoPath = path.join(tmpDir, 'v.mp4');
    fs.writeFileSync(videoPath, Buffer.from('x'));
    const ffmpeg = fakeFfmpeg({
      duration: '8.5',
      run: async () => ({ success: false, stdout: '', stderr: '' }),
    });
    const processor = new VideoProcessor(ffmpeg);
    const info = await processor.getInfo(videoPath);
    expect(info).not.toBeNull();
    expect(info?.duration).toBe(8.5);
    expect(info?.width).toBe(640);
    expect(info?.height).toBe(360);
  });

  it('scene 退出码 0 但 0 帧 ⇒ 回退均匀 fps 采样并使用 showinfo 时间戳', async () => {
    const outDir = path.join(tmpDir, 'frames');
    const videoPath = path.join(tmpDir, 'v.mp4');
    fs.writeFileSync(videoPath, Buffer.from('x'));
    const ffmpeg = fakeFfmpeg({
      duration: '8',
      run: async (call) => {
        const isScene = call.args[1].startsWith('select=');
        if (isScene) {
          // 静态画面：成功退出但没有任何输出帧
          return { success: true, stdout: '', stderr: '' };
        }
        writeFramesFromPattern(call.output, 2);
        return {
          success: true,
          stdout: '',
          stderr: [
            '[Parsed_showinfo_2 @ 0x1] n:0 pts:10 pts_time:1.5',
            '[Parsed_showinfo_2 @ 0x1] n:1 pts:20 pts_time:5.25',
          ].join('\n'),
        };
      },
    });
    const processor = new VideoProcessor(ffmpeg);
    const actual = await processor.extractFrames(videoPath, outDir, {
      maxFrames: 2,
    });
    expect(actual.success).toBe(true);
    expect(actual.frames.map((f) => f.timestamp)).toEqual([1.5, 5.25]);
    expect(actual.frames.every((f) => fs.existsSync(f.path))).toBe(true);
    expect(ffmpeg.calls).toHaveLength(2);
    expect(ffmpeg.calls[0].args[1]).toContain("select='gt(scene,0.3)'");
    expect(ffmpeg.calls[1].args[1]).toBe('fps=1/4,scale=1024:-1,showinfo');
    expect(ffmpeg.calls.every((c) => c.output.endsWith('frame-%04d.jpg'))).toBe(
      true
    );
  });

  it('scene 命中时直接产出（只跑一次）并使用 showinfo 时间戳', async () => {
    const outDir = path.join(tmpDir, 'frames-scene');
    const videoPath = path.join(tmpDir, 'v.mp4');
    fs.writeFileSync(videoPath, Buffer.from('x'));
    const ffmpeg = fakeFfmpeg({
      run: async (call) => {
        writeFramesFromPattern(call.output, 2);
        return {
          success: true,
          stdout: '',
          stderr: [
            '[Parsed_showinfo_1 @ 0x1] n:0 pts:5 pts_time:0.5',
            '[Parsed_showinfo_1 @ 0x1] n:1 pts:25 pts_time:2.25',
          ].join('\n'),
        };
      },
    });
    const result = await new VideoProcessor(ffmpeg).extractFrames(
      videoPath,
      outDir,
      { maxFrames: 2 }
    );
    expect(result.success).toBe(true);
    expect(result.frames.map((f) => f.timestamp)).toEqual([0.5, 2.25]);
    expect(ffmpeg.calls).toHaveLength(1);
    expect(ffmpeg.calls[0].args[1]).toContain("select='gt(scene,0.3)'");
  });

  it('scene 失败 + fallback 失败 ⇒ EXTRACT_FAILED；fallback 0 帧 ⇒ NO_FRAMES', async () => {
    const outDir = path.join(tmpDir, 'frames-fail');
    const ffmpegFail = fakeFfmpeg({
      run: async () => ({ success: false, stdout: '', stderr: 'boom' }),
    });
    const failed = await new VideoProcessor(ffmpegFail).extractFrames(
      path.join(tmpDir, 'v.mp4'),
      outDir,
      { maxFrames: 2 }
    );
    expect(failed.success).toBe(false);
    expect(failed.errorCode).toBe('EXTRACT_FAILED');

    const ffmpegEmpty = fakeFfmpeg({
      run: async () => ({ success: true, stdout: '', stderr: '' }),
    });
    const empty = await new VideoProcessor(ffmpegEmpty).extractFrames(
      path.join(tmpDir, 'v.mp4'),
      path.join(tmpDir, 'frames-empty'),
      { maxFrames: 2 }
    );
    expect(empty.success).toBe(false);
    expect(empty.errorCode).toBe('NO_FRAMES');
  });

  it('ffmpeg 不可用 ⇒ FFMPEG_UNAVAILABLE（不 spawn）', async () => {
    const ffmpeg = fakeFfmpeg({
      available: false,
      run: async () => ({ success: true, stdout: '', stderr: '' }),
    });
    const result = await new VideoProcessor(ffmpeg).extractFrames(
      path.join(tmpDir, 'v.mp4'),
      path.join(tmpDir, 'frames'),
      { maxFrames: 2 }
    );
    expect(result.success).toBe(false);
    expect(result.errorCode).toBe('FFMPEG_UNAVAILABLE');
    expect(ffmpeg.calls).toHaveLength(0);
  });
});
