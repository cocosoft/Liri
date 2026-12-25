// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * 真机 ffmpeg 集成回归（2026-12-25）：本机存在 ffmpeg 时实际生成测试视频并验证
 * getInfo 时长/分辨率与 extractFrames 关键帧提取（含 VideoAnalysisTool 端到端帧链路）。
 * 无 ffmpeg 环境自动跳过（不阻塞只装 Bun 的环境）。
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { spawnSync } from 'node:child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import { videoProcessor } from '@openliri/infra/media/video/VideoProcessor';
import { VideoAnalysisTool } from '../../../packages/tool-media/src/tool-media/VideoAnalysisTool';
import type { ToolUseContext } from '../../src/tools/types/ToolUseContext';

function hasFfmpeg(): boolean {
  try {
    return spawnSync('ffmpeg', ['-version'], { stdio: 'ignore' }).status === 0;
  } catch {
    return false;
  }
}

const ffmpegAvailable = hasFfmpeg();
const ctx = { sessionId: 'video-ffmpeg-test' } as unknown as ToolUseContext;

let tmpDir = '';
let videoPath = '';

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'video-ffmpeg-test-'));
  videoPath = path.join(tmpDir, 'sample.mp4');
  if (!ffmpegAvailable) return;
  const generated = spawnSync(
    'ffmpeg',
    [
      '-hide_banner',
      '-loglevel',
      'error',
      '-y',
      '-f',
      'lavfi',
      '-i',
      'testsrc=duration=2:size=160x120:rate=5',
      '-pix_fmt',
      'yuv420p',
      videoPath,
    ],
    { encoding: 'utf8' }
  );
  if (generated.status !== 0) {
    throw new Error(`生成测试视频失败: ${generated.stderr}`);
  }
});

afterEach(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe('真机 ffmpeg：VideoProcessor', () => {
  it('getInfo 返回真实时长与分辨率', async () => {
    if (!ffmpegAvailable) return;
    const info = await videoProcessor.getInfo(videoPath);
    expect(info).not.toBeNull();
    expect(info?.width).toBe(160);
    expect(info?.height).toBe(120);
    expect(info?.duration).toBeGreaterThan(1.5);
    expect(info?.duration).toBeLessThan(2.5);
  });

  it('extractFrames 真实提取关键帧并带时间戳', async () => {
    if (!ffmpegAvailable) return;
    const outDir = path.join(tmpDir, 'frames');
    const result = await videoProcessor.extractFrames(videoPath, outDir, {
      maxFrames: 2,
    });
    expect(result.success).toBe(true);
    expect(result.frames.length).toBeGreaterThan(0);
    expect(result.frames.length).toBeLessThanOrEqual(2);
    for (const frame of result.frames) {
      expect(fs.existsSync(frame.path)).toBe(true);
      expect(fs.statSync(frame.path).size).toBeGreaterThan(0);
      expect(Number.isFinite(frame.timestamp)).toBe(true);
      expect(frame.timestamp).toBeGreaterThanOrEqual(0);
    }
    const timestamps = result.frames.map((f) => f.timestamp);
    expect([...timestamps].sort((a, b) => a - b)).toEqual(timestamps);
  });

  it('VideoAnalysisTool 走真实 ffmpeg 帧提取 + 注入视觉描述端到端', async () => {
    if (!ffmpegAvailable) return;
    const tool = new VideoAnalysisTool({
      analyzeFrame: async (framePath) => ({
        success: true,
        description: `描述:${path.basename(framePath)}`,
      }),
    });
    const result = await tool.execute({ videoPath, maxFrames: 2 }, ctx);
    expect(result.success).toBe(true);
    const data = result.data as {
      summary: string;
      frameCount: number;
      frames: Array<{
        index: number;
        timestamp: number;
        analysis: string;
      }>;
    };
    expect(data.frameCount).toBeGreaterThan(0);
    expect(data.frames[0].analysis).toContain('描述:frame-');
    expect(data.summary).toContain('160x120');
  });
});
