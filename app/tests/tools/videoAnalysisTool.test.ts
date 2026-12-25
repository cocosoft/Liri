// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * VideoAnalysisTool 回归（2026-12-25）：
 * - 关键帧真正交给视觉分析（prompt 下发、逐帧结果入 frames）；
 * - mode=summary|auto 汇总 / frames 简要；
 * - 部分帧失败如实标注、全部失败返回 failure（不再输出"只有文件大小"的成功结果）；
 * - maxFrames 夹取 1-20；路径守卫；临时目录清理；无 ffmpeg ⇒ env_unavailable。
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import { VideoAnalysisTool } from '../../../packages/tool-media/src/tool-media/VideoAnalysisTool';
import type {
  VideoAnalysisDeps,
  FrameAnalysisResult,
} from '../../../packages/tool-media/src/tool-media/VideoAnalysisTool';
import type { FrameExtractionResult } from '@openliri/infra/media/video/VideoProcessor';
import type { ToolUseContext } from '../../src/tools/types/ToolUseContext';

const ctx = { sessionId: 'video-analysis-test' } as unknown as ToolUseContext;

let tmpDir = '';
let videoPath = '';

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'video-analysis-test-'));
  videoPath = path.join(tmpDir, 'clip.mp4');
  fs.writeFileSync(videoPath, Buffer.from('not-a-real-video'));
});

afterEach(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

function makeTool(options: {
  extraction?: FrameExtractionResult;
  analyze?: (framePath: string, prompt: string) => Promise<FrameAnalysisResult>;
  duration?: number;
  captured?: {
    extractCalls?: Array<{ outputDir: string; maxFrames?: number }>;
    analyzeCalls?: Array<{ framePath: string; prompt: string }>;
  };
}): VideoAnalysisTool {
  const deps: VideoAnalysisDeps = {
    getVideoInfo: async () => ({
      duration: options.duration ?? 8,
      width: 640,
      height: 360,
      format: 'mp4',
      codec: 'h264',
      fileSize: 17,
    }),
    extractFrames: async (_videoPath, outputDir, extractOptions) => {
      options.captured?.extractCalls?.push({
        outputDir,
        maxFrames: extractOptions.maxFrames,
      });
      fs.mkdirSync(outputDir, { recursive: true });
      fs.writeFileSync(path.join(outputDir, 'frame-0001.jpg'), 'x');
      return (
        options.extraction ?? {
          success: true,
          frames: [
            { path: path.join(outputDir, 'frame-0001.jpg'), timestamp: 1.5 },
            { path: path.join(outputDir, 'frame-0002.jpg'), timestamp: 5.25 },
          ],
        }
      );
    },
    analyzeFrame: async (framePath, prompt) => {
      options.captured?.analyzeCalls?.push({ framePath, prompt });
      if (options.analyze) return options.analyze(framePath, prompt);
      return {
        success: true,
        description: `分析结果:${path.basename(framePath)}`,
        durationMs: 1,
      };
    },
  };
  return new VideoAnalysisTool(deps);
}

describe('VideoAnalysisTool', () => {
  it('auto：逐帧视觉分析进入 frames，summary 含元信息与帧分析，临时目录清理', async () => {
    const captured: {
      extractCalls?: Array<{ outputDir: string; maxFrames?: number }>;
      analyzeCalls?: Array<{ framePath: string; prompt: string }>;
    } = { extractCalls: [], analyzeCalls: [] };
    const tool = makeTool({ captured });

    const result = await tool.execute({ videoPath }, ctx);

    expect(result.success).toBe(true);
    const data = result.data as {
      summary: string;
      frameCount: number;
      frames: Array<{ index: number; timestamp: number; analysis: string }>;
      durationMs: number;
    };
    expect(data.frameCount).toBe(2);
    expect(data.frames).toEqual([
      {
        index: 1,
        timestamp: 1.5,
        analysis: '分析结果:frame-0001.jpg',
      },
      {
        index: 2,
        timestamp: 5.25,
        analysis: '分析结果:frame-0002.jpg',
      },
    ]);
    expect(data.summary).toContain('640x360');
    expect(data.summary).toContain('0:08');
    expect(data.summary).toContain('帧分析汇总');
    expect(data.summary).toContain('分析结果:frame-0001.jpg');
    expect(data.durationMs).toBeGreaterThanOrEqual(0);

    // 视觉分析真正被逐帧调用，且默认 prompt 传入
    expect(captured.analyzeCalls).toHaveLength(2);
    expect(captured.analyzeCalls?.[0].prompt).toContain('视频帧');
    // 临时帧目录已清理
    expect(fs.existsSync(captured.extractCalls![0].outputDir)).toBe(false);
  });

  it('frames 模式：summary 只给简要说明，prompt 透传自定义值', async () => {
    const captured: {
      analyzeCalls?: Array<{ framePath: string; prompt: string }>;
    } = { analyzeCalls: [] };
    const tool = makeTool({ captured });

    const result = await tool.execute(
      { videoPath, mode: 'frames', prompt: '  找红色按钮  ' },
      ctx
    );

    expect(result.success).toBe(true);
    const data = result.data as { summary: string; frames: unknown[] };
    expect(data.frames).toHaveLength(2);
    expect(data.summary).toContain('逐帧分析结果见 frames 字段');
    expect(data.summary).not.toContain('帧分析汇总');
    expect(captured.analyzeCalls?.[0].prompt).toBe('找红色按钮');
  });

  it('maxFrames 夹取到 1-20；非法值回默认 10', async () => {
    for (const [input, expected] of [
      [999, 20],
      [3, 3],
      [0, 10],
      [Number.NaN, 10],
    ] as const) {
      const captured: {
        extractCalls: Array<{ outputDir: string; maxFrames?: number }>;
      } = { extractCalls: [] };
      const tool = makeTool({ captured });
      await tool.execute({ videoPath, maxFrames: input }, ctx);
      expect(captured.extractCalls[0].maxFrames).toBe(expected);
    }
  });

  it('部分帧失败：成功帧照常返回，summary 明确失败帧数与原因', async () => {
    const tool = makeTool({
      analyze: async (framePath) => {
        if (framePath.endsWith('frame-0001.jpg')) {
          throw new Error('首帧分析异常');
        }
        return { success: true, description: '第二帧内容' };
      },
    });

    const result = await tool.execute({ videoPath }, ctx);
    expect(result.success).toBe(true);
    const data = result.data as {
      summary: string;
      frameCount: number;
      frames: Array<{ index: number; analysis: string }>;
    };
    expect(data.frameCount).toBe(1);
    expect(data.frames[0]).toMatchObject({ index: 2, analysis: '第二帧内容' });
    expect(data.summary).toContain('失败帧数: 1');
    expect(data.summary).toContain('首帧分析异常');
  });

  it('全部帧分析失败 ⇒ 失败（tool_error）并带首个原因；临时目录仍清理', async () => {
    const captured = { extractCalls: [] as Array<{ outputDir: string }> };
    const tool = makeTool({
      captured,
      analyze: async () => ({
        success: false,
        description: '',
        error: '任务分工中未配置视觉识别模型',
      }),
    });

    const result = await tool.execute({ videoPath }, ctx);
    expect(result.success).toBe(false);
    expect(result.failureKind).toBe('tool_error');
    expect(String(result.error)).toContain('所有关键帧的视觉分析均失败');
    expect(String(result.error)).toContain('未配置视觉识别模型');
    expect(fs.existsSync(captured.extractCalls[0].outputDir)).toBe(false);
  });

  it('ffmpeg 不可用 ⇒ env_unavailable', async () => {
    const tool = makeTool({
      extraction: {
        success: false,
        frames: [],
        errorCode: 'FFMPEG_UNAVAILABLE',
        error: 'ffmpeg 不可用',
      },
    });
    const result = await tool.execute({ videoPath }, ctx);
    expect(result.success).toBe(false);
    expect(result.failureKind).toBe('env_unavailable');
    expect(String(result.error)).toContain('ffmpeg 不可用');
  });

  it('逐帧分析有界并发（≤2）且结果按帧序返回', async () => {
    let active = 0;
    let maxActive = 0;
    const delays: Record<string, number> = {
      'frame-0001.jpg': 30,
      'frame-0002.jpg': 5,
      'frame-0003.jpg': 5,
    };
    const tool = makeTool({
      extraction: {
        success: true,
        frames: [
          { path: '/tmp/frame-0001.jpg', timestamp: 1 },
          { path: '/tmp/frame-0002.jpg', timestamp: 2 },
          { path: '/tmp/frame-0003.jpg', timestamp: 3 },
        ],
      },
      analyze: async (framePath) => {
        active++;
        maxActive = Math.max(maxActive, active);
        await new Promise((resolve) =>
          setTimeout(resolve, delays[path.basename(framePath)] ?? 0)
        );
        active--;
        return {
          success: true,
          description: `desc:${path.basename(framePath)}`,
        };
      },
    });

    const result = await tool.execute({ videoPath, maxFrames: 3 }, ctx);
    expect(result.success).toBe(true);
    expect(maxActive).toBeGreaterThan(1);
    expect(maxActive).toBeLessThanOrEqual(2);
    const data = result.data as {
      frames: Array<{ index: number; analysis: string }>;
    };
    // 完成顺序（2/3 先于 1）不得打乱结果顺序
    expect(data.frames.map((f) => f.index)).toEqual([1, 2, 3]);
    expect(data.frames.map((f) => f.analysis)).toEqual([
      'desc:frame-0001.jpg',
      'desc:frame-0002.jpg',
      'desc:frame-0003.jpg',
    ]);
  });

  it('输入校验：路径穿越 / 不存在 / 不支持格式 / 缺 videoPath', async () => {
    const tool = makeTool({});
    const traversal = await tool.execute(
      { videoPath: '../../etc/passwd' },
      ctx
    );
    expect(traversal.success).toBe(false);
    expect(String(traversal.error)).toContain('禁止');

    const missing = await tool.execute(
      { videoPath: path.join(tmpDir, 'missing.mp4') },
      ctx
    );
    expect(missing.success).toBe(false);
    expect(missing.failureKind).toBe('not_found');

    const wrongExt = path.join(tmpDir, 'clip.txt');
    fs.writeFileSync(wrongExt, 'x');
    const unsupported = await tool.execute({ videoPath: wrongExt }, ctx);
    expect(unsupported.success).toBe(false);
    expect(unsupported.failureKind).toBe('tool_error');
    expect(String(unsupported.error)).toContain('不支持的视频格式');

    const noPath = await tool.execute({} as never, ctx);
    expect(noPath.success).toBe(false);
    expect(String(noPath.error)).toContain('videoPath is required');
  });
});
