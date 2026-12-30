/**
 * MusicTool trim/volume 数值参数校验回归（issue #2296）。
 */
import { describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MusicTool } from '../../../packages/tool-media/src/tool-media/MusicTool';
import { ffmpegWrapper } from '@openliri/infra/media/ffmpeg/FFmpegWrapper';

describe('MusicTool 数值参数校验（issue #2296）', () => {
  it('非法 trim/volume 参数返回失败且不调用 ffmpeg', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'music-numeric-'));
    const input = join(dir, 'in.mp3');
    writeFileSync(input, 'audio');
    const originalRun = ffmpegWrapper.run;
    let calls = 0;
    (ffmpegWrapper as unknown as { run: typeof originalRun }).run =
      async () => {
        calls++;
        return { success: true, stdout: '', stderr: '' } as never;
      };
    const tool = new MusicTool();
    try {
      for (const params of [
        { action: 'trim', inputPath: input, startTime: Number.NaN },
        { action: 'trim', inputPath: input, startTime: -1 },
        { action: 'trim', inputPath: input, duration: Number.NaN },
        { action: 'trim', inputPath: input, duration: 0 },
        { action: 'trim', inputPath: input, startTime: Infinity },
        { action: 'volume', inputPath: input, volume: Number.NaN },
        { action: 'volume', inputPath: input, volume: -1 },
        { action: 'volume', inputPath: input, volume: Infinity },
        { action: 'volume', inputPath: input, volume: '1' as never },
      ]) {
        const res = await tool.execute(params as never, {} as never);
        expect(res.success).toBe(false);
        expect(calls).toBe(0);
      }
    } finally {
      (ffmpegWrapper as unknown as { run: typeof originalRun }).run =
        originalRun;
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
