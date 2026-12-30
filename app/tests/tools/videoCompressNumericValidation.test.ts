/**
 * VideoProcessor.compress 数值参数校验回归（issue #2302）。
 */
import { describe, expect, it } from 'bun:test';
import {
  VideoProcessor,
  type VideoFfmpegPort,
} from '@openliri/infra/media/video/VideoProcessor';

function fakeFfmpeg() {
  const calls: Array<{ args: string[] }> = [];
  const port = {
    isAvailable: async () => true,
    probe: async () => null,
    run: async (call: { args: string[] }) => {
      calls.push(call);
      return { success: true, stdout: '', stderr: '' };
    },
  } as unknown as VideoFfmpegPort;
  return { port, calls };
}

describe('VideoProcessor.compress 数值校验（issue #2302）', () => {
  it('非法 quality/maxWidth/maxHeight 不调用 ffmpeg；合法值保留原参数', async () => {
    const badOptions = [
      { quality: Number.NaN },
      { quality: -10 },
      { quality: 150 },
      { maxWidth: -10 },
      { maxWidth: Infinity },
      { maxWidth: Number.NaN },
      { maxHeight: 0 },
      { maxHeight: 1.5 },
      { startTime: -1 },
      { duration: Number.NaN },
    ];
    for (const options of badOptions) {
      const { port, calls } = fakeFfmpeg();
      const ok = await new VideoProcessor(port).compress(
        'in.mp4',
        'out.mp4',
        options as never
      );
      expect(ok).toBe(false);
      expect(calls).toHaveLength(0);
    }

    const { port, calls } = fakeFfmpeg();
    const ok = await new VideoProcessor(port).compress('in.mp4', 'out.mp4', {
      quality: 80,
      maxWidth: 640,
      maxHeight: 360,
      startTime: 1,
      duration: 2,
    });
    expect(ok).toBe(true);
    expect(calls).toHaveLength(1);
    const argsText = calls[0]!.args.join(' ');
    expect(argsText).toContain('-crf');
    expect(argsText).toContain('640');
    expect(argsText).toContain('360');
  });
});
