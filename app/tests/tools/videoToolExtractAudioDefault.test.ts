/**
 * Issue #1413：VideoTool extract-audio 默认输出必须与 PCM WAV 编码一致（.wav），
 * 且无扩展名输入不得因 replace('', '.mp3') 造成路径错位。
 */
import { describe, it, expect } from 'bun:test';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { VideoTool } from '../../../packages/tool-media/src/tool-media/VideoTool';
import { videoProcessor } from '@openliri/infra/media/video/VideoProcessor';
import { createManagedMediaTempDir } from '../helpers/managedMediaTempDir';

type ExtractAudioFn = typeof videoProcessor.extractAudio;

async function withStubbedExtractAudio<T>(
  run: (captured: string[]) => Promise<T>
): Promise<T> {
  const original = videoProcessor.extractAudio;
  const captured: string[] = [];
  const stub: ExtractAudioFn = async (_input, output) => {
    captured.push(output);
    writeFileSync(output, 'wav-placeholder');
    return true;
  };
  (videoProcessor as unknown as { extractAudio: ExtractAudioFn }).extractAudio =
    stub;
  try {
    return await run(captured);
  } finally {
    (
      videoProcessor as unknown as { extractAudio: ExtractAudioFn }
    ).extractAudio = original;
  }
}

describe('VideoTool 提取音频默认扩展名（Issue #1413）', () => {
  it('输入 clip.mp4 未传 outputPath 时默认输出 clip.wav', async () => {
    // #2410：输出走受管目录白名单 ⇒ 夹具落在受管 media 根下
    const managed = createManagedMediaTempDir();
    const dir = managed.makeDir('video-audio-default-');
    try {
      const input = join(dir, 'clip.mp4');
      writeFileSync(input, 'video-placeholder');
      await withStubbedExtractAudio(async (captured) => {
        const result = await new VideoTool().execute(
          { action: 'extract-audio', inputPath: input },
          {} as never
        );
        expect(result.success).toBe(true);
        expect(captured).toEqual([join(dir, 'clip.wav')]);
      });
    } finally {
      managed.dispose();
    }
  });

  it('无扩展名输入 clip 默认输出同目录 clip.wav，不产生 .mp3 前缀', async () => {
    const managed = createManagedMediaTempDir();
    const dir = managed.makeDir('video-audio-noext-');
    const originalCwd = process.cwd();
    try {
      process.chdir(dir);
      writeFileSync('clip', 'video-placeholder');
      await withStubbedExtractAudio(async (captured) => {
        const result = await new VideoTool().execute(
          { action: 'extract-audio', inputPath: 'clip' },
          {} as never
        );
        expect(result.success).toBe(true);
        expect(captured).toEqual(['clip.wav']);
      });
    } finally {
      process.chdir(originalCwd);
      managed.dispose();
    }
  });

  it('显式 outputPath 时保持原样', async () => {
    const managed = createManagedMediaTempDir();
    const dir = managed.makeDir('video-audio-custom-');
    try {
      const input = join(dir, 'clip.mp4');
      const customOutput = join(dir, 'custom.m4a');
      writeFileSync(input, 'video-placeholder');
      await withStubbedExtractAudio(async (captured) => {
        const result = await new VideoTool().execute(
          {
            action: 'extract-audio',
            inputPath: input,
            outputPath: customOutput,
          },
          {} as never
        );
        expect(result.success).toBe(true);
        expect(captured).toEqual([customOutput]);
      });
    } finally {
      managed.dispose();
    }
  });
});
