// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * 视觉能力诊断（getVisionCapabilities）回归（2026-12-25）：
 * - 只读探测本地引擎（sharp/ffmpeg/ffprobe）、Python worker 能力、云端视觉配置；
 * - 字段形状稳定；环境未装 ffmpeg/python 时也不得抛错（如实返回缺失状态）。
 */
import { describe, expect, it } from 'bun:test';

import { getVisionCapabilities } from '../../../packages/tool-media/src/tool-media/visionDiagnostics';
import { ImageAnalysisTool } from '../../../packages/tool-media/src/tool-media/ImageAnalysisTool';
import type { ToolUseContext } from '../../src/tools/types/ToolUseContext';

describe('getVisionCapabilities', () => {
  it('汇总本地引擎 / worker / 云端配置状态且不抛错', async () => {
    const caps = await getVisionCapabilities();

    expect(typeof caps.engines.sharp).toBe('boolean');
    expect(typeof caps.engines.ffmpeg).toBe('boolean');
    expect(typeof caps.engines.ffprobe).toBe('boolean');

    expect(typeof caps.worker.reachable).toBe('boolean');
    if (caps.worker.reachable) {
      expect(caps.worker.models).toBeDefined();
      const easyocr = caps.worker.models?.easyocr;
      expect(easyocr).toBeDefined();
      expect(typeof easyocr?.installed).toBe('boolean');
      expect(typeof caps.worker.ffmpeg).toBe('boolean');
      expect(typeof caps.worker.ffprobe).toBe('boolean');
      expect(
        caps.worker.samCheckpoint === null ||
          typeof caps.worker.samCheckpoint === 'string'
      ).toBe(true);
    } else {
      expect(typeof caps.worker.error).toBe('string');
    }

    expect(typeof caps.cloudVision.configured).toBe('boolean');
  });

  it('image_analysis(action=diagnostics) 无需 inputPath，返回统一诊断', async () => {
    const tool = new ImageAnalysisTool();
    const action = tool.params.find((p) => p.name === 'action');
    expect(action?.enum).toContain('diagnostics');
    const inputPathParam = tool.params.find((p) => p.name === 'inputPath');
    expect(inputPathParam?.required).toBe(false);

    const result = await tool.execute({ action: 'diagnostics' }, {
      sessionId: 'vision-diagnostics-test',
    } as unknown as ToolUseContext);
    expect(result.success).toBe(true);
    const data = result.data as {
      diagnostics: {
        engines: { sharp: boolean; ffmpeg: boolean; ffprobe: boolean };
        worker: { reachable: boolean };
        cloudVision: { configured: boolean };
      };
    };
    expect(typeof data.diagnostics.engines.sharp).toBe('boolean');
    expect(typeof data.diagnostics.worker.reachable).toBe('boolean');
    expect(typeof data.diagnostics.cloudVision.configured).toBe('boolean');
    expect(String(result.output)).toContain('=== Vision Capabilities ===');
  });
});
