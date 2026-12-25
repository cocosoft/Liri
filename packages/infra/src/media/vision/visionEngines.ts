// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * 视觉本地引擎能力探测（sharp / ffmpeg / ffprobe）。
 *
 * 这些引擎是视觉能力的**可选外部依赖**，不是 Liri 核心依赖：缺失时视觉相关工具应
 * 如实归为 `env_unavailable` 并可通过 diagnostics 暴露安装建议，不得拖垮启动。
 */

import { loadSharp } from '../../utils/externalDeps';
import { ffmpegWrapper } from '../ffmpeg/FFmpegWrapper';

export interface LocalVisionEngines {
  /** sharp 可加载（图片解码/缩放/格式转换） */
  sharp: boolean;
  /** ffmpeg 可执行（视频帧提取/转码） */
  ffmpeg: boolean;
  /** ffprobe 可执行（视频元信息/时长） */
  ffprobe: boolean;
}

export async function getLocalVisionEngines(): Promise<LocalVisionEngines> {
  let sharp = false;
  try {
    loadSharp();
    sharp = true;
  } catch {
    // @ignore-catch — 依赖探测：缺失是预期环境事实，返回 false
    sharp = false;
  }
  const [ffmpeg, ffprobe] = await Promise.all([
    ffmpegWrapper.isAvailable(),
    ffmpegWrapper.isProbeAvailable(),
  ]);
  return { sharp, ffmpeg, ffprobe };
}
