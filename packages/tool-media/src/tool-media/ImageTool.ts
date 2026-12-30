import { TOOL_NAME_CONSTANTS } from '@openliri/infra/constants';
/**
 * ImageTool
 * 通用图片编辑工具 — 基于 Sharp 实现
 * 支持 resize / crop / rotate / flip / watermark / adjust / convert / grayscale / info / batch
 */

import { getLogger } from '@openliri/infra/monitoring';
import { handleError } from '@openliri/infra/error/handleError';
import * as fs from 'fs';
import { resolveReadablePath, resolveSafePath } from './MediaPathGuard';
import * as path from 'path';

import { BaseTool } from '@openliri/tool-base';
import type {
  ToolResult,
  ToolUseContext,
  ToolParam,
} from '@openliri/infra/utils/toolContract';
import type { ImageEditOutput } from '@openliri/infra/utils/toolContract/ToolOutputs';

// 2026-11-21（C5 媒体实现统一）：与 `media_image_*` 共用 infra 单例（不再自建实例）
import {
  imageProcessor,
  type ImageFormat,
  type ProcessResult,
} from '@openliri/infra/media/image/ImageProcessor';
import { imageSanitizationPolicy } from '@openliri/infra/security';

const logger = getLogger('tools:imageTool');

/**
 * 图片编辑操作参数
 */
export interface ImageEditInput {
  action:
    | 'resize'
    | 'convert'
    | 'info'
    | 'grayscale'
    | 'crop'
    | 'rotate'
    | 'flip'
    | 'watermark'
    | 'adjust'
    | 'batch';
  inputPath: string;
  outputPath?: string;
  width?: number;
  height?: number;
  format?: ImageFormat;
  quality?: number;

  // crop 操作
  cropX?: number;
  cropY?: number;

  // rotate 操作
  degrees?: number;

  // flip 操作
  direction?: 'horizontal' | 'vertical' | 'both';

  // watermark 操作
  watermarkText?: string;
  watermarkPosition?:
    | 'top-left'
    | 'top-right'
    | 'bottom-left'
    | 'bottom-right'
    | 'center';
  watermarkFontSize?: number;
  watermarkColor?: string;
  /** 水印透明度 0-1（2026-11-21 C5：与 `media_image_watermark` 对齐） */
  watermarkOpacity?: number;

  // adjust 操作
  brightness?: number;
  contrast?: number;
  saturation?: number;
  gamma?: number;

  // batch 操作
  operations?: ImageEditInput[];
  concurrency?: number;
  stopOnError?: 'continue' | 'abort';
}

/**
 * 图片编辑结果（类型已下沉到 `tools/types/ToolOutputs`，见该文件断环说明）
 */
export type { ImageEditOutput } from '@openliri/infra/utils/toolContract/ToolOutputs';

/**
 * U-03（2026-10-19）：`image` 的**模型可见出参结构**（JSON Schema），
 * 与 `ImageEditOutput` 逐字段对齐（`batch` 分支仅 action/inputPath/batchResults）。
 */
const IMAGE_EDIT_OUTPUT_JSON_SCHEMA: Record<string, unknown> = {
  type: 'object',
  properties: {
    action: { type: 'string', description: '执行的操作（batch 表示批量）' },
    inputPath: { type: 'string', description: '输入图片路径' },
    outputPath: { type: 'string', description: '输出图片路径（写文件操作）' },
    originalSize: { type: 'number', description: '原始文件大小（字节）' },
    processedSize: { type: 'number', description: '处理后文件大小（字节）' },
    width: { type: 'number', description: '输出宽度（像素）' },
    height: { type: 'number', description: '输出高度（像素）' },
    aspectRatio: { type: 'number', description: '宽高比' },
    format: { type: 'string', description: '输出格式' },
    batchResults: {
      type: 'array',
      items: {
        type: 'object',
        description: '单条编辑结果（字段同顶层，不含 batchResults）',
      },
      description: '批量操作结果（batch 分支）',
    },
  },
  required: ['action', 'inputPath'],
};

/** batch 并发上限（Issue #1359） */
export const IMAGE_BATCH_MAX_CONCURRENCY = 16;

/**
 * 归一化 batch 并发数：非 number / 非有限值回退 4，有限值 floor 后夹到 [1,16]。
 * 避免 0/负数/字符串导致 `i += concurrency` 无限循环，以及 NaN 静默跳过所有操作。
 */
export function normalizeBatchConcurrency(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return 4;
  return Math.max(1, Math.min(IMAGE_BATCH_MAX_CONCURRENCY, Math.floor(value)));
}

export class ImageTool extends BaseTool {
  name = TOOL_NAME_CONSTANTS.image;

  description =
    'Edit images with operations: resize, crop, rotate, flip, add watermark, ' +
    'adjust brightness/contrast/saturation, convert format, or grayscale. ' +
    'Use when the user asks to modify or transform an existing image.';

  /** U-03（2026-10-19）：模型可见出参结构（编辑结果元数据 + batch 分支） */
  override outputJsonSchema = IMAGE_EDIT_OUTPUT_JSON_SCHEMA;

  params: ToolParam[] = [
    {
      name: 'action',
      type: 'string',
      enum: [
        'resize',
        'crop',
        'rotate',
        'flip',
        'watermark',
        'adjust',
        'convert',
        'grayscale',
        'info',
        'batch',
      ],
      description: 'Image editing action to perform',
      required: true,
    },
    {
      name: 'inputPath',
      type: 'string',
      description: 'Path to the input image file',
      required: true,
    },
    {
      name: 'outputPath',
      type: 'string',
      description: 'Path for the output image file',
      required: false,
    },
    {
      name: 'width',
      type: 'number',
      description: 'Target width for resize/crop action',
      required: false,
    },
    {
      name: 'height',
      type: 'number',
      description: 'Target height for resize/crop action',
      required: false,
    },
    {
      name: 'format',
      type: 'string',
      enum: ['png', 'jpeg', 'webp', 'gif'],
      description: 'Target image format for convert action',
      required: false,
    },
    {
      name: 'quality',
      type: 'number',
      description: 'Output quality (1-100) for JPEG/WebP formats',
      required: false,
    },
    {
      name: 'cropX',
      type: 'number',
      description: 'Crop start X coordinate',
      required: false,
    },
    {
      name: 'cropY',
      type: 'number',
      description: 'Crop start Y coordinate',
      required: false,
    },
    {
      name: 'degrees',
      type: 'number',
      description: 'Rotation degrees (positive = clockwise)',
      required: false,
    },
    {
      name: 'direction',
      type: 'string',
      enum: ['horizontal', 'vertical', 'both'],
      description: 'Flip direction',
      required: false,
    },
    {
      name: 'watermarkText',
      type: 'string',
      description: 'Watermark text',
      required: false,
    },
    {
      name: 'watermarkPosition',
      type: 'string',
      enum: ['top-left', 'top-right', 'bottom-left', 'bottom-right', 'center'],
      description: 'Watermark position',
      required: false,
    },
    {
      name: 'watermarkFontSize',
      type: 'number',
      description: 'Watermark font size in pixels',
      required: false,
    },
    {
      name: 'watermarkColor',
      type: 'string',
      description: 'Watermark font color (e.g. rgba(255,255,255,0.5))',
      required: false,
    },
    {
      name: 'watermarkOpacity',
      type: 'number',
      description: 'Watermark text opacity 0-1',
      required: false,
    },
    {
      name: 'brightness',
      type: 'number',
      description: 'Brightness multiplier (1.0 = unchanged)',
      required: false,
    },
    {
      name: 'contrast',
      type: 'number',
      description: 'Contrast multiplier (1.0 = unchanged)',
      required: false,
    },
    {
      name: 'saturation',
      type: 'number',
      description: 'Saturation multiplier (1.0 = unchanged)',
      required: false,
    },
    {
      name: 'operations',
      type: 'array',
      description: 'Array of operations for batch processing',
      required: false,
    },
    {
      name: 'concurrency',
      type: 'number',
      description: 'Max concurrent operations for batch (default 4)',
      required: false,
    },
  ];

  async execute(input: any, _context: ToolUseContext): Promise<ToolResult> {
    try {
      const params = input as ImageEditInput;

      if (!params.inputPath) {
        logger.warn('ImageTool · 缺少 inputPath');
        return {
          success: false,
          failureKind: 'tool_error',
          error: 'inputPath is required',
        };
      }

      // #2410：遗留工具统一接入 MediaPathGuard 读写守卫
      // 读：只读语义（拦穿越/系统目录，不要求落在受管目录内）
      const readCheck = resolveReadablePath(params.inputPath);
      if (!readCheck.valid) {
        return this.pathBlocked(readCheck.error, params.inputPath);
      }
      // 写：显式 outputPath 必须在受管目录白名单内（readFileSync 之前判定）
      if (params.outputPath) {
        const writeBlocked = this.guardOutputPath(params.outputPath);
        if (writeBlocked) return writeBlocked;
      }
      if (!fs.existsSync(params.inputPath)) {
        logger.warn('ImageTool · 输入文件不存在', {
          inputPath: params.inputPath,
        });
        return {
          failureKind: 'not_found',
          success: false,
          error: `Input file not found: ${params.inputPath}`,
        };
      }

      // 安全检查
      const checkBuffer = fs.readFileSync(params.inputPath);
      const ext = path.extname(params.inputPath).slice(1).toLowerCase();
      const mimeMap: Record<string, string> = {
        png: 'image/png',
        jpg: 'image/jpeg',
        jpeg: 'image/jpeg',
        webp: 'image/webp',
        gif: 'image/gif',
        bmp: 'image/bmp',
      };
      const checkMime = mimeMap[ext] || `image/${ext}`;
      const sanitizeResult = imageSanitizationPolicy.sanitize(
        checkBuffer,
        checkMime
      );

      if (!sanitizeResult.sanitized) {
        logger.warn('ImageTool · 安全检查未通过', {
          inputPath: params.inputPath,
          warnings: sanitizeResult.warnings,
        });
        return {
          failureKind: 'tool_error',
          success: false,
          error: `Image failed security check: ${sanitizeResult.warnings.join(', ')}`,
        };
      }

      logger.info('ImageTool · 执行', {
        action: params.action,
        inputPath: params.inputPath,
      });

      switch (params.action) {
        case 'resize':
          return this.handleResize(params);
        case 'convert':
          return this.handleConvert(params);
        case 'info':
          return this.handleInfo(params);
        case 'grayscale':
          return this.handleGrayscale(params);
        case 'crop':
          return this.handleCrop(params);
        case 'rotate':
          return this.handleRotate(params);
        case 'flip':
          return this.handleFlip(params);
        case 'watermark':
          return this.handleWatermark(params);
        case 'adjust':
          return this.handleAdjust(params);
        case 'batch':
          return await this.handleBatch(params);
        default:
          return {
            success: false,
            failureKind: 'tool_error',
            error: `Unknown action: ${params.action}`,
          };
      }
    } catch (error) {
      await handleError(error, {
        module: 'tools:imageTool',
        action: (input as ImageEditInput)?.action ?? 'unknown',
      });
      const errorMsg = error instanceof Error ? error.message : String(error);
      return {
        success: false,
        failureKind: 'tool_error',
        error: `Image operation failed: ${errorMsg}`,
      };
    }
  }

  // ---- 各操作处理器 ----

  private async handleResize(params: ImageEditInput): Promise<ToolResult> {
    if (!params.width && !params.height) {
      return {
        failureKind: 'tool_error',
        success: false,
        error: 'At least one of width or height is required for resize action',
      };
    }
    const outputPath =
      params.outputPath ||
      this.generateOutputPath(params.inputPath, '_resized');
    const outputBlocked = this.guardOutputPath(outputPath);
    if (outputBlocked) return outputBlocked;
    const result = await imageProcessor.resize(params.inputPath, outputPath, {
      maxWidth: params.width,
      maxHeight: params.height,
      quality: params.quality,
    });
    if (!result.success)
      return {
        success: false,
        failureKind: 'tool_error',
        error: result.error || 'Resize failed',
      };
    return this.outputToResult('resize', params.inputPath, result);
  }

  private async handleConvert(params: ImageEditInput): Promise<ToolResult> {
    if (!params.format)
      return {
        failureKind: 'tool_error',
        success: false,
        error: 'Target format is required for convert action',
      };
    const ext = `.${params.format}`;
    let outputPath = params.outputPath;
    if (!outputPath) {
      // Issue #1454：按 path.parse 生成同目录默认路径；同格式转换加 _converted 避免覆盖原图
      const parsed = path.parse(params.inputPath);
      const normalizeExt = (value: string): string => {
        const lower = value.toLowerCase();
        return lower === '.jpg' ? '.jpeg' : lower;
      };
      const sameFormat = normalizeExt(parsed.ext) === normalizeExt(ext);
      outputPath = path.join(
        parsed.dir,
        `${parsed.name}${sameFormat ? '_converted' : ''}${ext}`
      );
    }
    const outputBlocked = this.guardOutputPath(outputPath);
    if (outputBlocked) return outputBlocked;
    const result = await imageProcessor.convert(
      params.inputPath,
      outputPath,
      params.format
    );
    if (!result.success)
      return {
        success: false,
        failureKind: 'tool_error',
        error: result.error || 'Convert failed',
      };
    return this.outputToResult('convert', params.inputPath, result, {
      format: params.format,
    });
  }

  private handleInfo(params: ImageEditInput): ToolResult {
    const stat = fs.statSync(params.inputPath);
    const dims = imageProcessor.getDimensions(params.inputPath);
    const ext = path.extname(params.inputPath).slice(1);
    const data: ImageEditOutput = {
      action: 'info',
      inputPath: params.inputPath,
      originalSize: stat.size,
      width: dims?.width,
      height: dims?.height,
      aspectRatio: dims?.aspectRatio,
      format: ext,
    };
    const info = [
      `File: ${params.inputPath}`,
      `Size: ${(stat.size / 1024).toFixed(1)} KB`,
      `Dimensions: ${dims?.width ?? '?'} x ${dims?.height ?? '?'}`,
      `Format: ${ext}`,
    ];
    return { success: true, data, output: info.join('\n') };
  }

  private async handleGrayscale(params: ImageEditInput): Promise<ToolResult> {
    const outputPath =
      params.outputPath ||
      this.generateOutputPath(params.inputPath, '_grayscale');
    const outputBlocked = this.guardOutputPath(outputPath);
    if (outputBlocked) return outputBlocked;
    const result = await imageProcessor.resize(params.inputPath, outputPath, {
      grayscale: true,
    });
    if (!result.success)
      return {
        failureKind: 'tool_error',
        success: false,
        error: result.error || 'Grayscale conversion failed',
      };
    return this.outputToResult('grayscale', params.inputPath, result);
  }

  private async handleCrop(params: ImageEditInput): Promise<ToolResult> {
    const x = params.cropX ?? 0;
    const y = params.cropY ?? 0;
    if (!params.width || !params.height) {
      return {
        failureKind: 'tool_error',
        success: false,
        error: 'width and height are required for crop action',
      };
    }
    const outputPath =
      params.outputPath ||
      this.generateOutputPath(params.inputPath, '_cropped');
    const outputBlocked = this.guardOutputPath(outputPath);
    if (outputBlocked) return outputBlocked;
    const result = await imageProcessor.crop(params.inputPath, outputPath, {
      x,
      y,
      width: params.width,
      height: params.height,
    });
    if (!result.success)
      return {
        success: false,
        failureKind: 'tool_error',
        error: result.error || 'Crop failed',
      };
    return this.outputToResult('crop', params.inputPath, result);
  }

  private async handleRotate(params: ImageEditInput): Promise<ToolResult> {
    const degrees = params.degrees ?? 90;
    const outputPath =
      params.outputPath ||
      this.generateOutputPath(params.inputPath, '_rotated');
    const outputBlocked = this.guardOutputPath(outputPath);
    if (outputBlocked) return outputBlocked;
    const result = await imageProcessor.rotate(
      params.inputPath,
      outputPath,
      degrees
    );
    if (!result.success)
      return {
        success: false,
        failureKind: 'tool_error',
        error: result.error || 'Rotate failed',
      };
    return this.outputToResult('rotate', params.inputPath, result);
  }

  private async handleFlip(params: ImageEditInput): Promise<ToolResult> {
    const direction = params.direction ?? 'horizontal';
    const outputPath =
      params.outputPath ||
      this.generateOutputPath(params.inputPath, `_flipped_${direction}`);
    const outputBlocked = this.guardOutputPath(outputPath);
    if (outputBlocked) return outputBlocked;
    const result = await imageProcessor.flip(
      params.inputPath,
      outputPath,
      direction
    );
    if (!result.success)
      return {
        success: false,
        failureKind: 'tool_error',
        error: result.error || 'Flip failed',
      };
    return this.outputToResult('flip', params.inputPath, result);
  }

  private async handleWatermark(params: ImageEditInput): Promise<ToolResult> {
    if (!params.watermarkText) {
      return {
        failureKind: 'tool_error',
        success: false,
        error: 'watermarkText is required for watermark action',
      };
    }
    const outputPath =
      params.outputPath ||
      this.generateOutputPath(params.inputPath, '_watermarked');
    const outputBlocked = this.guardOutputPath(outputPath);
    if (outputBlocked) return outputBlocked;
    // 2026-11-21（C5）：选项集与 `media_image_watermark` 对齐（补 `opacity`）
    const result = await imageProcessor.watermark(
      params.inputPath,
      outputPath,
      {
        text: params.watermarkText,
        position: params.watermarkPosition,
        fontSize: params.watermarkFontSize,
        color: params.watermarkColor,
        opacity: params.watermarkOpacity,
      }
    );
    if (!result.success)
      return {
        success: false,
        failureKind: 'tool_error',
        error: result.error || 'Watermark failed',
      };
    return this.outputToResult('watermark', params.inputPath, result);
  }

  private async handleAdjust(params: ImageEditInput): Promise<ToolResult> {
    if (
      params.brightness === undefined &&
      params.contrast === undefined &&
      params.saturation === undefined &&
      params.gamma === undefined
    ) {
      return {
        failureKind: 'tool_error',
        success: false,
        error:
          'At least one of brightness, contrast, saturation, or gamma is required',
      };
    }
    const outputPath =
      params.outputPath ||
      this.generateOutputPath(params.inputPath, '_adjusted');
    const outputBlocked = this.guardOutputPath(outputPath);
    if (outputBlocked) return outputBlocked;
    const result = await imageProcessor.adjust(params.inputPath, outputPath, {
      brightness: params.brightness,
      contrast: params.contrast,
      saturation: params.saturation,
      gamma: params.gamma,
    });
    if (!result.success)
      return {
        success: false,
        failureKind: 'tool_error',
        error: result.error || 'Adjust failed',
      };
    return this.outputToResult('adjust', params.inputPath, result);
  }

  /**
   * 批量处理：并发执行多个操作
   */
  private async handleBatch(params: ImageEditInput): Promise<ToolResult> {
    const operations = params.operations ?? [];
    if (operations.length === 0) {
      return {
        failureKind: 'tool_error',
        success: false,
        error: 'operations array is required for batch action',
      };
    }

    const concurrency = normalizeBatchConcurrency(params.concurrency);
    const stopOnError = params.stopOnError ?? 'continue';
    // #2430：按 operations 索引回填结果，保证 batchResults 顺序稳定
    const orderedResults: Array<ImageEditOutput | undefined> = new Array(
      operations.length
    );
    const errors: string[] = [];

    // 分批并发执行
    for (let i = 0; i < operations.length; i += concurrency) {
      const batch = operations.slice(i, i + concurrency);
      const batchPromises = batch.map(async (op, offset) => {
        const opIndex = i + offset;
        try {
          // 每个 batch 操作继承父级的 inputPath
          const fullOp = { ...op, inputPath: op.inputPath || params.inputPath };
          const result = await this.execute(fullOp, {} as ToolUseContext);
          if (result.success) {
            orderedResults[opIndex] = result.data as ImageEditOutput;
          } else {
            errors.push(`[${fullOp.action}] ${result.error}`);
          }
          return result;
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          errors.push(`[${op.action}] ${msg}`);
          return { success: false, failureKind: 'tool_error', error: msg };
        }
      });

      const batchResults = await Promise.all(batchPromises);

      if (stopOnError === 'abort' && batchResults.some((r) => !r.success)) {
        break;
      }
    }

    const results = orderedResults.filter(
      (r): r is ImageEditOutput => r !== undefined
    );
    const data: ImageEditOutput = {
      action: 'batch',
      inputPath: params.inputPath,
      batchResults: results,
    };

    const output = [
      `Batch processing completed: ${results.length}/${operations.length} succeeded`,
      errors.length > 0
        ? `Errors (${errors.length}):\n${errors.map((e) => `  ${e}`).join('\n')}`
        : '',
    ]
      .filter(Boolean)
      .join('\n');

    return {
      success: errors.length === 0 || stopOnError === 'continue',
      data,
      output,
      error:
        errors.length > 0 ? `${errors.length} operation(s) failed` : undefined,
    };
  }

  // ---- 辅助方法 ----

  /**
   * #2410：读写守卫拒绝的统一失败出口（`failureKind` 沿用 `TOOL_FAILURE_KINDS`
   * 中 PathGuard 归口 `safety_blocked`，与 `mediaApprovalPreview` 同口径）。
   */
  private pathBlocked(
    error: string | undefined,
    inputPath: string
  ): ToolResult {
    logger.warn('ImageTool · 路径被媒体路径守卫拒绝', { inputPath, error });
    return {
      success: false,
      failureKind: 'safety_blocked',
      error: error ?? `路径不在允许的目录范围内: ${inputPath}`,
    };
  }

  /**
   * 输出（写盘）守卫：显式 `outputPath` 与**默认输出**共用同一判定。
   * 默认输出由输入同目录拼出，而输入只受"只读语义"约束、可能落在受管目录之外，
   * 故必须在此对最终输出路径再判一次（并在任何 mkdir/写盘之前）。
   */
  private guardOutputPath(outputPath: string): ToolResult | null {
    const check = resolveSafePath(outputPath);
    return check.valid ? null : this.pathBlocked(check.error, outputPath);
  }

  /**
   * 生成输出文件路径
   */
  private generateOutputPath(inputPath: string, suffix: string): string {
    const dir = path.dirname(inputPath);
    const ext = path.extname(inputPath);
    const base = path.basename(inputPath, ext);
    return path.join(dir, `${base}${suffix}${ext}`);
  }

  /**
   * 将 ProcessResult 转为 ImageEditOutput
   */
  private outputToResult(
    action: string,
    inputPath: string,
    result: ProcessResult,
    extra?: Record<string, unknown>
  ): ToolResult {
    const data: ImageEditOutput = {
      action,
      inputPath,
      outputPath: result.filePath,
      originalSize: result.originalSize,
      processedSize: result.processedSize,
      width: result.dimensions?.width,
      height: result.dimensions?.height,
      aspectRatio: result.dimensions?.aspectRatio,
      ...extra,
    };

    const actionLabels: Record<string, string> = {
      resize: 'Image resized',
      convert: `Image converted to ${extra?.format ?? '?'}`,
      grayscale: 'Grayscale image created',
      crop: 'Image cropped',
      rotate: 'Image rotated',
      flip: 'Image flipped',
      watermark: 'Watermark added',
      adjust: 'Image adjusted',
    };

    return {
      success: true,
      data,
      output: `${actionLabels[action] || action}: ${result.filePath}`,
    };
  }
}

/**
 * 创建 ImageTool 实例
 */
export function createImageTool(): ImageTool {
  return new ImageTool();
}
