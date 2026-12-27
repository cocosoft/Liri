/**
 * Issue #1670：video_analysis 非法 mode 必须拒绝，不得静默回退 auto。
 */
import { describe, it, expect } from 'bun:test';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
  VideoAnalysisTool,
  type FrameAnalysisResult,
  type VideoAnalysisDeps,
} from '../../../packages/tool-media/src/tool-media/VideoAnalysisTool';

interface DepsCalls {
  info: number;
  extract: number;
  analyze: number;
}

function makeDeps(calls: DepsCalls): VideoAnalysisDeps {
  return {
    getVideoInfo: async () => {
      calls.info += 1;
      return {
        duration: 8,
        width: 640,
        height: 360,
        format: 'mp4',
        codec: 'h264',
        fileSize: 17,
      };
    },
    extractFrames: async (_videoPath, outputDir) => {
      calls.extract += 1;
      fs.mkdirSync(outputDir, { recursive: true });
      const framePath = path.join(outputDir, 'frame-0001.jpg');
      fs.writeFileSync(framePath, 'x');
      return {
        success: true,
        frames: [{ path: framePath, timestamp: 1 }],
      };
    },
    analyzeFrame: async (): Promise<FrameAnalysisResult> => {
      calls.analyze += 1;
      return { success: true, description: 'frame-desc', durationMs: 1 };
    },
  };
}

describe('video_analysis mode 校验（Issue #1670）', () => {
  it('非法 mode 在调用 deps 前被拒绝', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'video-mode-'));
    const videoPath = path.join(tmpDir, 'clip.mp4');
    fs.writeFileSync(videoPath, 'video-placeholder');
    try {
      for (const mode of ['bogus', 'FRAME']) {
        const calls: DepsCalls = { info: 0, extract: 0, analyze: 0 };
        const result = await new VideoAnalysisTool(makeDeps(calls)).execute(
          { videoPath, mode: mode as never },
          {} as never
        );
        expect(result.success).toBe(false);
        expect(result.failureKind).toBe('tool_error');
        expect(String(result.error)).toContain('Unsupported mode');
        expect(calls).toEqual({ info: 0, extract: 0, analyze: 0 });
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('负向对照：缺省 mode、summary、FRAMES 仍正常执行', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'video-mode-ok-'));
    const videoPath = path.join(tmpDir, 'clip.mp4');
    fs.writeFileSync(videoPath, 'video-placeholder');
    try {
      const calls: DepsCalls = { info: 0, extract: 0, analyze: 0 };
      const tool = new VideoAnalysisTool(makeDeps(calls));

      const rDefault = await tool.execute({ videoPath }, {} as never);
      expect(rDefault.success).toBe(true);

      const rSummary = await tool.execute(
        { videoPath, mode: 'summary' },
        {} as never
      );
      expect(rSummary.success).toBe(true);

      const rFrames = await tool.execute(
        { videoPath, mode: 'FRAMES' as never },
        {} as never
      );
      expect(rFrames.success).toBe(true);
      const data = rFrames.data as { summary: string };
      expect(data.summary).toContain('逐帧分析结果见 frames 字段');
      expect(calls).toEqual({ info: 3, extract: 3, analyze: 3 });
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
