/**
 * Issue #1502：VideoProcessor.extractThumbnail 必须经注入的 ffmpeg 端口执行，
 * 不得绕过端口直接私有 spawn。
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

describe('VideoProcessor.extractThumbnail 注入端口（Issue #1502）', () => {
  it('默认 time=1 经端口调用并返回 true', async () => {
    const { port, calls } = makePort();
    const vp = new VideoProcessor(port);

    expect(await vp.extractThumbnail('in.mp4', 'thumb.jpg')).toBe(true);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({
      input: 'in.mp4',
      output: 'thumb.jpg',
    });
    expect(calls[0]!.args).toEqual(['-ss', '1', '-vframes', '1']);
  });

  it('自定义 time=2.5 正确传入 -ss', async () => {
    const { port, calls } = makePort();
    const vp = new VideoProcessor(port);
    expect(await vp.extractThumbnail('in.mp4', 'thumb.jpg', 2.5)).toBe(true);
    expect(calls[0]!.args).toEqual(['-ss', '2.5', '-vframes', '1']);
  });

  it('端口失败或抛异常返回 false', async () => {
    const failing = makePort(async () => ({
      success: false,
      stdout: '',
      stderr: 'err',
    }));
    expect(
      await new VideoProcessor(failing.port).extractThumbnail(
        'in.mp4',
        'thumb.jpg'
      )
    ).toBe(false);

    const throwing = makePort(async () => {
      throw new Error('boom');
    });
    expect(
      await new VideoProcessor(throwing.port).extractThumbnail(
        'in.mp4',
        'thumb.jpg'
      )
    ).toBe(false);
  });
});
