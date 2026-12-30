/**
 * Issue #1484：MusicTool convert/trim/volume 默认输出路径必须基于 path.parse，
 * 无扩展名不前置错位、同格式不覆盖输入、相对输出路径可正常创建目录。
 */
import { describe, it, expect } from 'bun:test';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { MusicTool } from '../../../packages/tool-media/src/tool-media/MusicTool';
import * as musicToolModule from '../../../packages/tool-media/src/tool-media/MusicTool';
import { ffmpegWrapper } from '@openliri/infra/media/ffmpeg/FFmpegWrapper';
import { createManagedMediaTempDir } from '../helpers/managedMediaTempDir';

const buildMusicOutputPath = (
  musicToolModule as unknown as {
    buildMusicOutputPath?: (
      inputPath: string,
      suffix: string,
      extOverride?: string
    ) => string;
  }
).buildMusicOutputPath;

type RunFn = typeof ffmpegWrapper.run;

async function withStubbedRun(
  run: (captured: string[]) => Promise<void>
): Promise<void> {
  const original = ffmpegWrapper.run;
  const captured: string[] = [];
  const stub: RunFn = async (call) => {
    captured.push(call.output);
    writeFileSync(call.output, 'out');
    return { success: true, stdout: '', stderr: '' } as never;
  };
  (ffmpegWrapper as unknown as { run: RunFn }).run = stub;
  try {
    await run(captured);
  } finally {
    (ffmpegWrapper as unknown as { run: RunFn }).run = original;
  }
}

async function withTempCwd(run: () => Promise<void>): Promise<void> {
  // #2410：输出走受管目录白名单 ⇒ 临时 cwd 落在受管 media 根下
  const managed = createManagedMediaTempDir();
  const dir = managed.mediaRoot;
  const originalCwd = process.cwd();
  process.chdir(dir);
  writeFileSync('clip', 'audio-placeholder');
  writeFileSync('in.mp3', 'mp3-placeholder');
  writeFileSync('in.wav', 'wav-placeholder');
  try {
    await run();
  } finally {
    process.chdir(originalCwd);
    managed.dispose();
  }
}

describe('MusicTool 默认输出路径（Issue #1484）', () => {
  it('buildMusicOutputPath 对无/有扩展名均正确拼接', () => {
    expect(typeof buildMusicOutputPath).toBe('function');
    expect(buildMusicOutputPath!('clip', '_trimmed')).toBe('clip_trimmed');
    expect(buildMusicOutputPath!('clip', '_volume')).toBe('clip_volume');
    expect(buildMusicOutputPath!('clip', '', '.mp3')).toBe('clip.mp3');
    expect(buildMusicOutputPath!('in.wav', '', '.mp3')).toBe('in.mp3');
  });

  it('相对输出路径与同格式转换行为正确', async () => {
    if (typeof buildMusicOutputPath !== 'function') {
      expect(typeof buildMusicOutputPath).toBe('function');
      return;
    }
    await withStubbedRun(async (captured) => {
      await withTempCwd(async () => {
        const tool = new MusicTool();

        const convertNoExt = await tool.execute(
          { action: 'convert', inputPath: 'clip', format: 'mp3' },
          {} as never
        );
        expect(convertNoExt.success).toBe(true);
        expect(captured.at(-1)).toBe('clip.mp3');
        expect(existsSync('clip.mp3')).toBe(true);

        const sameFormat = await tool.execute(
          { action: 'convert', inputPath: 'in.mp3', format: 'mp3' },
          {} as never
        );
        expect(sameFormat.success).toBe(true);
        expect(captured.at(-1)).toBe('in_converted.mp3');
        expect(readFileSync('in.mp3', 'utf-8')).toBe('mp3-placeholder');
        expect(existsSync('in_converted.mp3')).toBe(true);

        const diffFormat = await tool.execute(
          { action: 'convert', inputPath: 'in.wav', format: 'mp3' },
          {} as never
        );
        expect(diffFormat.success).toBe(true);
        expect(captured.at(-1)).toBe('in.mp3');

        const trim = await tool.execute(
          { action: 'trim', inputPath: 'clip', duration: 1 },
          {} as never
        );
        expect(trim.success).toBe(true);
        expect(captured.at(-1)).toBe('clip_trimmed');

        const volume = await tool.execute(
          { action: 'volume', inputPath: 'clip', volume: 0.5 },
          {} as never
        );
        expect(volume.success).toBe(true);
        expect(captured.at(-1)).toBe('clip_volume');

        const explicit = await tool.execute(
          {
            action: 'convert',
            inputPath: 'clip',
            format: 'mp3',
            outputPath: 'custom-out.mp3',
          },
          {} as never
        );
        expect(explicit.success).toBe(true);
        expect(captured.at(-1)).toBe('custom-out.mp3');
      });
    });
  });
});
