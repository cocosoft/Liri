/**
 * Issue #1498：VideoProcessor.extractAudio 必须按输出扩展名选择编码参数，
 * 并经注入的 ffmpeg 端口执行（可用假端口单测）。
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

function makePort(
  runImpl?: (call: RunCall) => Promise<{
    success: boolean;
    stdout: string;
    stderr: string;
  }>
): { port: VideoFfmpegPort; calls: RunCall[] } {
  const calls: RunCall[] = [];
  const port = {
    isAvailable: async () => true,
    probe: async () => null,
    run: async (call: RunCall) => {
      calls.push(call);
      if (runImpl) return runImpl(call);
      return { success: true, stdout: '', stderr: '' };
    },
  } as unknown as VideoFfmpegPort;
  return { port, calls };
}

describe('VideoProcessor.extractAudio 编码与端口（Issue #1498）', () => {
  it('.wav / 无扩展名保持 PCM 16k mono 且走注入端口', async () => {
    const { port, calls } = makePort();
    const vp = new VideoProcessor(port);

    expect(await vp.extractAudio('in.mp4', 'out.wav')).toBe(true);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ input: 'in.mp4', output: 'out.wav' });
    expect(calls[0]!.args).toContain('-vn');
    expect(calls[0]!.args).toContain('pcm_s16le');
    expect(calls[0]!.args).toContain('-ar');
    expect(calls[0]!.args).toContain('16000');
    expect(calls[0]!.args).toContain('-ac');
    expect(calls[0]!.args).toContain('1');
    expect(calls[0]!.args).not.toContain('-i');
    expect(calls[0]!.args).not.toContain('-y');

    expect(await vp.extractAudio('in.mp4', 'out')).toBe(true);
    expect(calls[1]!.args).toContain('pcm_s16le');
  });

  it('.mp3 使用 libmp3lame 而非 pcm_s16le', async () => {
    const { port, calls } = makePort();
    const vp = new VideoProcessor(port);
    expect(await vp.extractAudio('in.mp4', 'out.mp3')).toBe(true);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.args).toContain('libmp3lame');
    expect(calls[0]!.args).not.toContain('pcm_s16le');
    expect(calls[0]!.args).toContain('-vn');
  });

  it('.m4a/.aac 使用 aac 编码', async () => {
    const { port, calls } = makePort();
    const vp = new VideoProcessor(port);
    expect(await vp.extractAudio('in.mp4', 'out.m4a')).toBe(true);
    expect(calls[0]!.args).toContain('aac');
    expect(calls[0]!.args).not.toContain('pcm_s16le');
    expect(await vp.extractAudio('in.mp4', 'out.aac')).toBe(true);
    expect(calls[1]!.args).toContain('aac');
  });

  it('其他扩展名仅 -vn，由 ffmpeg 按容器默认选择', async () => {
    const { port, calls } = makePort();
    const vp = new VideoProcessor(port);
    expect(await vp.extractAudio('in.mp4', 'out.ogg')).toBe(true);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.args).toEqual(['-vn']);
  });

  it('端口失败或抛异常返回 false', async () => {
    const failing = makePort(async () => ({
      success: false,
      stdout: '',
      stderr: 'err',
    }));
    expect(
      await new VideoProcessor(failing.port).extractAudio('in.mp4', 'out.wav')
    ).toBe(false);

    const throwing = makePort(async () => {
      throw new Error('boom');
    });
    expect(
      await new VideoProcessor(throwing.port).extractAudio('in.mp4', 'out.wav')
    ).toBe(false);
  });
});
