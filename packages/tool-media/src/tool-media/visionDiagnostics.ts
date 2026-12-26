// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * 视觉能力域统一诊断（capabilities / diagnostics，2026-12-25）。
 *
 * 汇总三层状态（全部只读探测，不发起真实推理）：
 * - 本地引擎：sharp / ffmpeg / ffprobe（infra `getLocalVisionEngines`）；
 * - 本地 L2 worker：Python 版本、可选模型安装状态、ffmpeg/ffprobe、SAM checkpoint
 *   （tool-runtime `probeVisionWorkerCapabilities`）；
 * - 云端视觉配置：任务分工是否配置了 vision/ocr 模型（infra modelCatalog 端口）。
 *
 * 用途：安装引导 / 排障 / 真机验收前置检查。视觉引擎是**可选外部依赖**，不是 Liri
 * 核心依赖；缺失时业务工具按 `env_unavailable` 如实失败，不影响启动（R49）。
 */

import { getLocalVisionEngines } from '@openliri/infra/media/vision/visionEngines';
import { getAiModelCatalogPort } from '@openliri/infra/utils/aiContract/modelCatalog';
import { probeVisionWorkerCapabilities } from '@openliri/tool-runtime/visionCapabilities';
import type { LocalVisionEngines } from '@openliri/infra/media/vision/visionEngines';
import type { VisionWorkerCapabilities } from '@openliri/tool-runtime/visionCapabilities';

export interface CloudVisionConfigStatus {
  configured: boolean;
  visionModel?: string;
  ocrModel?: string;
  error?: string;
}

export interface VisionCapabilities {
  engines: LocalVisionEngines;
  worker: VisionWorkerCapabilities;
  cloudVision: CloudVisionConfigStatus;
}

/** 云端视觉配置状态（纯读取任务分工；供工具诊断字段复用，不发起请求） */
export function getCloudVisionConfigStatus(): CloudVisionConfigStatus {
  try {
    const tasks = getAiModelCatalogPort().getTaskModelMap();
    const visionModel = tasks['vision'];
    const ocrModel = tasks['ocr'];
    if (!visionModel && !ocrModel) {
      return {
        configured: false,
        error:
          '任务分工中未配置"视觉识别"/"OCR"模型；请在「模型管理→任务分工」中指定支持图片分析的模型。',
      };
    }
    return {
      configured: Boolean(visionModel),
      ...(visionModel ? { visionModel } : {}),
      ...(ocrModel ? { ocrModel } : {}),
    };
  } catch (err) {
    return {
      configured: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

/** 汇总视觉能力探测结果（本地引擎 + Python worker + 云端模型配置）。 */
export async function getVisionCapabilities(): Promise<VisionCapabilities> {
  const [engines, worker] = await Promise.all([
    getLocalVisionEngines(),
    probeVisionWorkerCapabilities(),
  ]);
  return {
    engines,
    worker,
    cloudVision: getCloudVisionConfigStatus(),
  };
}
