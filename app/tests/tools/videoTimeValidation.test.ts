/**
 * Issue #1650：VideoTool trim 与 media_video_extract_thumbnail 的时间参数
 * 必须校验为有限数值（startTime/time >= 0，duration > 0），非法值不得传给处理器。
 */
import { describe, it, expect } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { resolveOutputDir } from '@openliri/infra/environment';
import { ToolExecutionStatus } from '@openliri/infra/utils/toolContract/ToolResult';
import { VideoTool } from '../../../packages/tool-media/src/tool-media/VideoTool';
import { createVideoExtractThumbnailTool } from '../../../packages/tool-media/src/tool-media/VideoExtractThumbnailTool';
import { videoProcessor } from '@openliri/infra/media/video/VideoProcessor';
import { ffmpegWrapper } from '@openliri/infra/media/ffmpeg/FFmpegWrapper';
import { createManagedMediaTempDir } from '../helpers/managedMediaTempDir';

type TrimFn = typeof videoProcessor.trim;
type ExtractThumbnailFn = typeof videoProcessor.extractThumbnail;

interface TimingCalls {
  trim: Array<{
    output: string;
    startTime?: number;
    duration?: number;
  }>;
  thumb: Array<{ output: string; time: number }>;
}

async function withStubbedTiming(
  run: (calls: TimingCalls) => Promise<void>
): Promise<void> {
  const originalTrim = videoProcessor.trim;
  const originalThumb = videoProcessor.extractThumbnail;
  const originalProbe = ffmpegWrapper.probe;
  const calls: TimingCalls = { trim: [], thumb: [] };
  (videoProcessor as unknown as { trim: TrimFn }).trim = async (
    _input,
    output,
    options
  ) => {
    calls.trim.push({
      output,
      startTime: options?.startTime,
      duration: options?.duration,
    });
    writeFileSync(output, 'trimmed');
    return { success: true, stderr: '' };
  };
  (
    videoProcessor as unknown as { extractThumbnail: ExtractThumbnailFn }
  ).extractThumbnail = async (_input, output, time) => {
    calls.thumb.push({ output, time: time ?? 1 });
    writeFileSync(output, 'thumb');
    return true;
  };
  (ffmpegWrapper as unknown as { probe: typeof originalProbe }).probe =
    async () => ({}) as never;
  try {
    await run(calls);
  } finally {
    (videoProcessor as unknown as { trim: TrimFn }).trim = originalTrim;
    (
      videoProcessor as unknown as { extractThumbnail: ExtractThumbnailFn }
    ).extractThumbnail = originalThumb;
    (ffmpegWrapper as unknown as { probe: typeof originalProbe }).probe =
      originalProbe;
  }
}

describe('视频时间参数校验（Issue #1650）', () => {
  it('trim 非法时间参数被拒绝且不调用处理器', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'video-time-trim-'));
    const input = join(dir, 'in.mp4');
    writeFileSync(input, 'video-placeholder');
    try {
      await withStubbedTiming(async (calls) => {
        const tool = new VideoTool();
        const cases: Array<{
          args: Record<string, unknown>;
          field: string;
        }> = [
          { args: { startTime: Number.NaN }, field: 'startTime' },
          { args: { startTime: -1 }, field: 'startTime' },
          { args: { duration: -1 }, field: 'duration' },
        ];
        for (const c of cases) {
          const r = await tool.execute(
            { action: 'trim', inputPath: input, ...c.args },
            {} as never
          );
          expect(r.success).toBe(false);
          expect(r.failureKind).toBe('tool_error');
          expect(String(r.error)).toContain(c.field);
        }
        expect(calls.trim).toHaveLength(0);
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('thumbnail 非法 time 被拒绝且不调用处理器', async () => {
    const inputDir = mkdtempSync(join(tmpdir(), 'video-time-thumb-in-'));
    const input = join(inputDir, 'in.mp4');
    writeFileSync(input, 'video-placeholder');
    const outputRoot = join(
      resolveOutputDir(),
      `issue1650-${Date.now()}-${Math.random().toString(36).slice(2)}`
    );
    mkdirSync(outputRoot, { recursive: true });
    try {
      await withStubbedTiming(async (calls) => {
        const tool = createVideoExtractThumbnailTool();
        for (const bad of [Number.NaN, -1]) {
          const r = await tool.execute(
            { input, output: join(outputRoot, `bad-${bad}.jpg`), time: bad },
            {} as never
          );
          expect(r.status).toBe(ToolExecutionStatus.FAILURE);
          expect(r.failureKind).toBe('tool_error');
          expect(String(r.error)).toContain('time');
        }
        expect(calls.thumb).toHaveLength(0);
      });
    } finally {
      rmSync(inputDir, { recursive: true, force: true });
      rmSync(outputRoot, { recursive: true, force: true });
    }
  });

  it('负向对照：合法 trim 与缺省/time=0 的 thumbnail 仍成功', async () => {
    // #2410：trim 的默认输出由输入同目录拼出 ⇒ 输入夹具落在受管 media 根下
    const managed = createManagedMediaTempDir();
    const inputDir = managed.makeDir('video-time-ok-in-');
    const input = join(inputDir, 'in.mp4');
    writeFileSync(input, 'video-placeholder');
    const outputRoot = join(
      managed.mediaRoot,
      `issue1650-ok-${Date.now()}-${Math.random().toString(36).slice(2)}`
    );
    mkdirSync(outputRoot, { recursive: true });
    try {
      await withStubbedTiming(async (calls) => {
        const trim = await new VideoTool().execute(
          {
            action: 'trim',
            inputPath: input,
            startTime: 0,
            duration: 1,
          },
          {} as never
        );
        expect(trim.success).toBe(true);
        expect(calls.trim[0]).toMatchObject({
          startTime: 0,
          duration: 1,
        });

        const thumb = createVideoExtractThumbnailTool();
        const r1 = await thumb.execute(
          { input, output: join(outputRoot, 'default.jpg') },
          {} as never
        );
        expect(r1.status).toBe(ToolExecutionStatus.SUCCESS);
        expect(calls.thumb[0]!.time).toBe(1);

        const r2 = await thumb.execute(
          { input, output: join(outputRoot, 'zero.jpg'), time: 0 },
          {} as never
        );
        expect(r2.status).toBe(ToolExecutionStatus.SUCCESS);
        expect(calls.thumb[1]!.time).toBe(0);
      });
    } finally {
      managed.dispose();
    }
  });
});
