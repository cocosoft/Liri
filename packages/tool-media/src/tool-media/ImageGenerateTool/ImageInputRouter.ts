// MIT License
// Copyright (c) 2026 190615273@qq.com
//
// Permission is hereby granted, free of charge, to any person obtaining a copy
// of this software and associated documentation files (the "Software"), to deal
// in the Software without restriction, including without limitation the rights
// to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
// copies of the Software, and to permit persons to whom the Software is
// furnished to do so, subject to the following conditions:
//
// The above copyright notice and this permission notice shall be included in all
// copies or substantial portions of the Software.
//
// THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
// IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
// FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
// AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
// LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
// OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
// SOFTWARE.

/**
 * ImageInputRouter — 图像输入智能路由
 *
 * 根据主模型能力和图片属性，自动决定图片如何处理：
 * - native: 直传主模型（多模态注入）
 * - vision: 调用专用 Vision API 分析
 * - local: 本地分析（L1/L2）
 * - auto: 自动选择（vision 优先，失败回退 local）
 *
 * 参照：
 * - hermes hermes/agent/image_routing.py（native/text 双模式）
 * - openclaw src/media-understanding/runner.ts（vision 原生跳过优化）
 */

import { getLogger } from '@openliri/infra/monitoring';
import { handleError } from '@openliri/infra/error/handleError';
import { isMediaSidecarEnabled } from '@openliri/tool-runtime/sidecar/mediaSidecarLifecycle';
import {
  resizeViaMediaSidecar,
  type SidecarResizeFn,
} from '@openliri/tool-runtime/sidecar/SidecarMediaAnalyzer';

const logger = getLogger('tools:image-input-router');

// ============================================================
// 类型定义
// ============================================================

/** 图像输入模式 */
export type ImageInputMode = 'native' | 'vision' | 'local' | 'auto';

/** 图像来源 */
export interface ImageSource {
  /** 图片数据 */
  buffer: Buffer;
  /** MIME 类型 */
  mimeType: string;
  /** 原始来源标识（路径/URL/clipboard） */
  source?: string;
  /** 文件大小（字节） */
  fileSize?: number;
}

/** 路由上下文 */
export interface RouteContext {
  /** 主模型是否支持 vision */
  mainModelSupportsVision: boolean;
  /** 用户是否配置了专用视觉模型 */
  hasDedicatedVisionModel: boolean;
  /** 是否需要 OCR */
  needsOcr?: boolean;
  /** 是否需要目标检测 */
  needsObjectDetection?: boolean;
  /** 是否需要相似度分析 */
  needsSimilarity?: boolean;
  /** Vision API 最大图片大小限制（字节） */
  maxVisionBytes?: number;
}

/** 路由决策 */
export interface ImageInputDecision {
  mode: ImageInputMode;
  reason: string;
  /** Vision API 使用的 Provider ID */
  visionProvider?: string;
}

// ============================================================
// 路由实现
// ============================================================

import { DEFAULT_MAX_VISION_BYTES } from '@openliri/infra/constants/mediaLimits';
export { DEFAULT_MAX_VISION_BYTES };

/** 缩放后端（T5.2 收口点：本地 sharp / media 侧车共用同一逐级缩放循环） */
type ResizeBackend = (
  image: Buffer,
  maxSide: number,
  quality: number
) => Promise<Buffer>;

/** 本地 `sharp` 后端（开关关默认；与原实现**逐字等价** —— 每次调用动态 `import('sharp')`） */
const localSharpResize: ResizeBackend = async (image, maxSide, quality) => {
  const { default: sharp } = await import('sharp');
  return sharp(image)
    .resize(maxSide, maxSide, { fit: 'inside', withoutEnlargement: true })
    .jpeg({ quality })
    .toBuffer();
};

export class ImageInputRouter {
  /**
   * @param sidecarResize 媒体侧车缩放后端（`TOOL_SIDECAR_MEDIA` 开时使用；缺省
   *   {@link resizeViaMediaSidecar}）。开关关时**不被调用**（走本地 sharp）。
   */
  constructor(
    private readonly sidecarResize: SidecarResizeFn = resizeViaMediaSidecar
  ) {}

  /**
   * 根据主模型能力和图片属性，自动决定图片如何处理
   *
   * 决策逻辑（优先级从高到低）：
   * 1. 主模型支持 vision → 'native'（参照 openclaw 的 vision 原生跳过优化）
   * 2. 需要 OCR/检测/相似度 → 'local' 分流到 L1/L2
   * 3. 用户配置了专用视觉模型 → 'vision'
   * 4. 图片 ≤ 限制且无特殊分析需求 → 'native'
   * 5. 其他 → 'auto'（vision 优先，失败回退 native）
   */
  route(image: ImageSource, context: RouteContext): ImageInputDecision {
    const sizeMB = image.fileSize
      ? (image.fileSize / (1024 * 1024)).toFixed(1)
      : '未知';

    // 决策 1: 主模型原生支持 vision → 直传（避免冗余 API 调用）
    if (context.mainModelSupportsVision) {
      logger.info('ImageInputRouter · 主模型支持 vision，采用 native 模式', {
        source: image.source,
        mimeType: image.mimeType,
        sizeMB,
      });
      return {
        mode: 'native',
        reason: '主模型原生支持视觉，图片直接注入模型上下文',
      };
    }

    // 决策 2: 需要本地计算机视觉能力 → 分流到 L1/L2
    if (
      context.needsOcr ||
      context.needsObjectDetection ||
      context.needsSimilarity
    ) {
      const needs = [
        context.needsOcr && 'OCR',
        context.needsObjectDetection && '目标检测',
        context.needsSimilarity && '相似度分析',
      ]
        .filter(Boolean)
        .join('+');

      logger.info('ImageInputRouter · 需要本地 CV 能力，采用 local 模式', {
        source: image.source,
        needs,
      });
      return {
        mode: 'local',
        reason: `需要 ${needs} 能力，分流到本地 L1/L2 分析层`,
      };
    }

    // 决策 3: 用户配置了专用视觉模型 → vision
    if (context.hasDedicatedVisionModel) {
      logger.info('ImageInputRouter · 已配置专用视觉模型，采用 vision 模式', {
        source: image.source,
      });
      return {
        mode: 'vision',
        reason: '已配置专用视觉模型，使用 Vision API 分析',
      };
    }

    // 决策 4: 主模型不支持 vision 且无专用模型
    // → auto 模式：先尝试 vision（如有可用 Provider），失败回退 local
    const maxBytes = context.maxVisionBytes || DEFAULT_MAX_VISION_BYTES;
    const fitsLimit = !image.fileSize || image.fileSize <= maxBytes;

    if (fitsLimit) {
      logger.info('ImageInputRouter · 采用 auto 模式', {
        source: image.source,
        sizeMB,
        maxMB: (maxBytes / (1024 * 1024)).toFixed(0),
      });
      return {
        mode: 'auto',
        reason: '主模型不支持 vision，尝试 Vision API（失败回退本地分析）',
      };
    }

    // 图片过大 → 只能本地分析（L1 元数据/色彩/内容）
    logger.info('ImageInputRouter · 图片过大，采用 local 模式', {
      source: image.source,
      sizeMB,
      maxMB: (maxBytes / (1024 * 1024)).toFixed(0),
    });
    return {
      mode: 'local',
      reason: `图片大小 ${sizeMB}MB 超过 Vision API 限制 ${(maxBytes / (1024 * 1024)).toFixed(0)}MB，使用本地分析`,
    };
  }

  /**
   * 响应式图片缩放
   *
   * 当 Vision API 因图片过大拒绝时，逐级缩小后重试。
   * 参照 hermes vision_tools.py _try_shrink_image_parts_in_messages
   *
   * 缩放序列：2048 → 1600 → 1024 → 800 → 600（直到 API 接受）
   */
  async shrinkIfNeeded(
    image: Buffer,
    maxBytes: number
  ): Promise<{ buffer: Buffer; shrunk: boolean }> {
    const currentSize = image.length;

    if (currentSize <= maxBytes) {
      return { buffer: image, shrunk: false };
    }

    logger.info('ImageInputRouter · 图片需缩放', {
      currentSize: `${(currentSize / 1024).toFixed(0)}KB`,
      maxSize: `${(maxBytes / 1024).toFixed(0)}KB`,
    });

    // S5/T5.2：开关关（默认）⇒ 本地 sharp（原路径）；开 ⇒ 经受管 media 侧车（native 移出主进程）
    const resize: ResizeBackend = isMediaSidecarEnabled()
      ? (img, maxSide, quality) => this.sidecarResize(img, maxSide, quality)
      : localSharpResize;

    return this.shrinkWithResize(resize, image, currentSize, maxBytes);
  }

  /**
   * 逐级缩放（开关关/开**共用**同一循环 —— 仅"缩放后端"不同 ⇒ 结果等价）。
   * 后端 = 本地 `sharp`（开关关，逐字等价原实现）或 media 侧车（开关开）。
   */
  private async shrinkWithResize(
    resize: ResizeBackend,
    image: Buffer,
    currentSize: number,
    maxBytes: number
  ): Promise<{ buffer: Buffer; shrunk: boolean }> {
    // 逐级缩放
    const sizes = [2048, 1600, 1024, 800, 600];

    for (const maxSide of sizes) {
      try {
        const resized = await resize(image, maxSide, 85);

        const newSize = resized.length;

        logger.debug('ImageInputRouter · 缩放尝试', {
          maxSide,
          newSize: `${(newSize / 1024).toFixed(0)}KB`,
          originalSize: `${(currentSize / 1024).toFixed(0)}KB`,
        });

        if (newSize <= maxBytes) {
          logger.info('ImageInputRouter · 缩放成功', {
            maxSide,
            newSize: `${(newSize / 1024).toFixed(0)}KB`,
            reductionPct: `${((1 - newSize / currentSize) * 100).toFixed(0)}%`,
          });
          return { buffer: resized, shrunk: true };
        }
      } catch (err) {
        logger.warn('ImageInputRouter · 缩放失败，尝试更小尺寸', {
          maxSide,
          error: (err as Error).message,
        });
      }
    }

    // 极端压缩：400px + JPEG quality 60
    try {
      const extreme = await resize(image, 400, 60);

      logger.warn('ImageInputRouter · 使用极端压缩', {
        extremeSize: `${(extreme.length / 1024).toFixed(0)}KB`,
      });
      // #2391：极端压缩后仍超过目标字节数时不得声称 shrunk:true
      if (extreme.length <= maxBytes) {
        return { buffer: extreme, shrunk: true };
      }
      logger.warn('ImageInputRouter · 极端压缩后仍超过 maxBytes', {
        extremeSize: `${(extreme.length / 1024).toFixed(0)}KB`,
        maxSize: `${(maxBytes / 1024).toFixed(0)}KB`,
      });
      return { buffer: image, shrunk: false };
    } catch (err) {
      await handleError(err, {
        module: 'tools:imageInput',
        action: '极端压缩失败',
      });
      return { buffer: image, shrunk: false };
    }
  }
}
