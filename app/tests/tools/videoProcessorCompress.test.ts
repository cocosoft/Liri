/**
 * Issue #1294：VideoProcessor.compress 必须同时支持 maxWidth/maxHeight 且保持宽高比，
 * 并经注入的 FFmpeg 端口执行便于单测。
 */
import { describe, it, expect } from 'bun:test';
import {
  VideoProcessor,
  type VideoFfmpegPort,
} from '@openliri/infra/media/video/VideoProcessor';

interface RunCall {
  input: string;
  output: string;
  args: string[];
  timeout?: number;
}

function fakeFfmpeg(result = { success: true, stdout: '', stderr: '' }): {
  port: VideoFfmpegPort;
  calls: RunCall[];
} {
  const calls: RunCall[] = [];
  const port = {
    isAvailable: async () => true,
    probe: async () => null,
    run: async (call: RunCall) => {
      calls.push(call);
      return result;
    },
  } as unknown as VideoFfmpegPort;
  return { port, calls };
}

function scaleFilterOf(call: RunCall): string | undefined {
  const idx = call.args.indexOf('-vf');
  return idx >= 0 ? call.args[idx + 1] : undefined;
}

describe('VideoProcessor.compress 缩放参数（Issue #1294）', () => {
  it('只传 maxHeight 时生成保比例缩小滤镜', async () => {
    const { port, calls } = fakeFfmpeg();
    const ok = await new VideoProcessor(port).compress('in.mp4', 'out.mp4', {
      maxHeight: 540,
    });

    expect(ok).toBe(true);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({
      input: 'in.mp4',
      output: 'out.mp4',
    });
    expect(scaleFilterOf(calls[0]!)).toBe(
      "scale='iw':'min(540,ih)':force_original_aspect_ratio=decrease"
    );
  });

  it('只传 maxWidth 时保持宽高比而非拉伸到正方形', async () => {
    const { port, calls } = fakeFfmpeg();
    const ok = await new VideoProcessor(port).compress('in.mp4', 'out.mp4', {
      maxWidth: 960,
    });

    expect(ok).toBe(true);
    expect(scaleFilterOf(calls[0]!)).toBe(
      "scale='min(960,iw)':'ih':force_original_aspect_ratio=decrease"
    );
  });

  it('同时传 maxWidth 与 maxHeight 时同时约束并保比例', async () => {
    const { port, calls } = fakeFfmpeg();
    const ok = await new VideoProcessor(port).compress('in.mp4', 'out.mp4', {
      maxWidth: 960,
      maxHeight: 540,
    });

    expect(ok).toBe(true);
    expect(scaleFilterOf(calls[0]!)).toBe(
      "scale='min(960,iw)':'min(540,ih)':force_original_aspect_ratio=decrease"
    );
  });

  it('quality/startTime/duration 仍正确映射为 -crf/-ss/-t', async () => {
    const { port, calls } = fakeFfmpeg();
    const ok = await new VideoProcessor(port).compress('in.mp4', 'out.mp4', {
      quality: 100,
      startTime: 1.5,
      duration: 3,
    });

    expect(ok).toBe(true);
    const args = calls[0]!.args;
    expect(args[args.indexOf('-crf') + 1]).toBe('0');
    expect(args[args.indexOf('-ss') + 1]).toBe('1.5');
    expect(args[args.indexOf('-t') + 1]).toBe('3');
  });

  it('注入端口失败时返回 false', async () => {
    const { port } = fakeFfmpeg({
      success: false,
      stdout: '',
      stderr: 'ffmpeg failed',
    });
    const ok = await new VideoProcessor(port).compress('in.mp4', 'out.mp4', {
      maxWidth: 320,
    });
    expect(ok).toBe(false);
  });
});
