// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * 视觉 worker 能力探测（2026-12-25）。
 *
 * 通过一次性 `StdioBridge` 调用 `vision_worker.py` 的 `capabilities` RPC，轻量汇报
 * Python 版本、可选模型安装状态（find_spec，不导入重量级依赖）、ffmpeg/ffprobe 与
 * SAM checkpoint 是否存在。用于视觉诊断/安装引导；不参与业务热路径。
 */

import { StdioBridge } from './python/StdioBridge';

export interface VisionWorkerModelCapability {
  installed: boolean;
  installHint?: string;
}

export interface VisionWorkerCapabilities {
  reachable: boolean;
  pythonVersion?: string;
  models?: Record<string, VisionWorkerModelCapability>;
  ffmpeg?: boolean;
  ffprobe?: boolean;
  samCheckpoint?: string | null;
  error?: string;
}

interface RawWorkerCapabilities {
  python_version?: string;
  models?: Record<
    string,
    { installed?: boolean; install_hint?: string } | undefined
  >;
  ffmpeg?: boolean;
  ffprobe?: boolean;
  sam_checkpoint?: string | null;
}

export async function probeVisionWorkerCapabilities(
  timeoutMs = 5000
): Promise<VisionWorkerCapabilities> {
  const bridge = new StdioBridge();
  try {
    await bridge.start();
    const raw = await bridge.requestResult<RawWorkerCapabilities>(
      'capabilities',
      {},
      timeoutMs
    );
    const models: Record<string, VisionWorkerModelCapability> = {};
    for (const [name, info] of Object.entries(raw.models ?? {})) {
      models[name] = {
        installed: Boolean(info?.installed),
        ...(info?.install_hint ? { installHint: info.install_hint } : {}),
      };
    }
    return {
      reachable: true,
      pythonVersion: raw.python_version,
      models,
      ffmpeg: Boolean(raw.ffmpeg),
      ffprobe: Boolean(raw.ffprobe),
      samCheckpoint: raw.sam_checkpoint ?? null,
    };
  } catch (err) {
    return {
      reachable: false,
      error: err instanceof Error ? err.message : String(err),
    };
  } finally {
    try {
      bridge.destroy();
    } catch {
      /* @ignore-catch — 销毁探测进程失败不影响探测结果 */
    }
  }
}
