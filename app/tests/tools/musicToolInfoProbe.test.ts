/**
 * Issue #1475：MusicTool info 必须归一化 ffprobe 返回的字符串
 * duration/size/bit_rate，不能直接对字符串调用 toFixed。
 */
import { describe, it, expect } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MusicTool } from '../../../packages/tool-media/src/tool-media/MusicTool';
import { ffmpegWrapper } from '@openliri/infra/media/ffmpeg/FFmpegWrapper';

type ProbeFn = typeof ffmpegWrapper.probe;

async function withProbeResult<T>(
  result: unknown,
  run: (tool: MusicTool, input: string) => Promise<T>
): Promise<T> {
  const original = ffmpegWrapper.probe;
  const dir = mkdtempSync(join(tmpdir(), 'music-info-probe-'));
  const input = join(dir, 'sample.mp3');
  writeFileSync(input, 'audio-placeholder');
  (ffmpegWrapper as unknown as { probe: ProbeFn }).probe = async () =>
    result as never;
  try {
    return await run(new MusicTool(), input);
  } finally {
    (ffmpegWrapper as unknown as { probe: ProbeFn }).probe = original;
    rmSync(dir, { recursive: true, force: true });
  }
}

describe('MusicTool info ffprobe 归一化（Issue #1475）', () => {
  it('字符串 duration/size/bit_rate 正常输出并转为数值', async () => {
    await withProbeResult(
      {
        streams: [{ index: 0, codec_type: 'audio', codec_name: 'mp3' }],
        format: {
          size: '1048576',
          duration: '12.345000',
          bit_rate: '128000',
        },
      },
      async (tool, input) => {
        const result = await tool.execute(
          { action: 'info', inputPath: input },
          {} as never
        );
        expect(result.success).toBe(true);
        const data = result.data as {
          duration: number;
          originalSize: number;
          bitrate?: string;
        };
        expect(data.duration).toBeCloseTo(12.345, 3);
        expect(data.originalSize).toBe(1048576);
        expect(data.bitrate).toBe('128kbps');
        expect(String(result.output)).toContain('Duration: 12.3s');
      }
    );
  });

  it('非法 duration/bit_rate 时安全降级不崩溃', async () => {
    await withProbeResult(
      {
        streams: [{ index: 0, codec_type: 'audio', codec_name: 'mp3' }],
        format: { size: '0', duration: 'N/A', bit_rate: 'N/A' },
      },
      async (tool, input) => {
        const result = await tool.execute(
          { action: 'info', inputPath: input },
          {} as never
        );
        expect(result.success).toBe(true);
        const data = result.data as {
          duration: number;
          bitrate?: string;
        };
        expect(data.duration).toBe(0);
        expect(data.bitrate).toBeUndefined();
        expect(String(result.output)).toContain('Duration: 0.0s');
      }
    );
  });

  it('probe 返回 null 时保持既有失败', async () => {
    await withProbeResult(null, async (tool, input) => {
      const result = await tool.execute(
        { action: 'info', inputPath: input },
        {} as never
      );
      expect(result.success).toBe(false);
      expect(String(result.error)).toContain('Failed to probe audio file');
    });
  });
});
