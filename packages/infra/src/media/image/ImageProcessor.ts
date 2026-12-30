/**
 * ImageProcessor 图片处理工具
 * 基于 Sharp 实现实际的图像处理操作（async）
 */

import { getLogger } from '@openliri/infra/monitoring';
import { AppError, ErrorCategory, ErrorSeverity } from '@openliri/infra/error';
import { handleError } from '@openliri/infra/error/handleError';
import fs from 'fs';
import path from 'path';
import { loadSharp } from '@openliri/infra/utils/externalDeps';
import { imageFormatDetector } from './ImageFormatDetector';

const logger = getLogger('media:image');

/** 惰性加载 sharp（编译产物中 external，不能顶层 import） */
function getSharp(): typeof import('sharp') {
  try {
    return loadSharp();
  } catch (err) {
    void handleError(err, { module: 'media:image', action: 'loadSharp' });
    throw new AppError(
      'sharp 依赖加载失败',
      ErrorCategory.OPERATION,
      ErrorSeverity.MEDIUM
    );
  }
}

/** 图片格式 */
export type ImageFormat =
  | 'png'
  | 'jpeg'
  | 'webp'
  | 'gif'
  | 'bmp'
  | 'svg'
  | 'heic'
  | 'heif';

/** 图片尺寸 */
export interface ImageDimensions {
  width: number;
  height: number;
  aspectRatio: number;
}

/** 处理选项 */
export interface ProcessOptions {
  format?: ImageFormat;
  quality?: number;
  maxWidth?: number;
  maxHeight?: number;
  grayscale?: boolean;
}

/** 裁剪选项 */
export interface CropOptions {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** 调整选项 */
export interface AdjustOptions {
  brightness?: number;
  contrast?: number;
  saturation?: number;
  gamma?: number;
}

/** 水印选项 */
export interface WatermarkOptions {
  text: string;
  position?:
    | 'top-left'
    | 'top-right'
    | 'bottom-left'
    | 'bottom-right'
    | 'center';
  fontSize?: number;
  color?: string;
  opacity?: number;
}

/** 处理结果 */
export interface ProcessResult {
  success: boolean;
  filePath: string;
  originalSize: number;
  processedSize: number;
  dimensions?: ImageDimensions;
  error?: string;
}

export class ImageProcessor {
  /**
   * 仅在输出目录不存在时创建（Issue #1444：相对输出路径 dirname='.' 时，
   * Bun/Windows 下 mkdirSync('.', {recursive:true}) 会抛 EEXIST）。
   */
  private ensureOutputDir(outputPath: string): void {
    const dir = path.dirname(outputPath);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
  }

  /** 转换图片格式 */
  async convert(
    input: string,
    output: string,
    format: ImageFormat
  ): Promise<ProcessResult> {
    const originalSize = fs.statSync(input).size;
    try {
      // Issue #1493：格式校验先于创目录/sharp 加载，失败不产生空目录副作用
      if (
        format !== 'png' &&
        format !== 'jpeg' &&
        format !== 'webp' &&
        format !== 'gif'
      ) {
        return {
          success: false,
          filePath: output,
          originalSize,
          processedSize: 0,
          error: `Unsupported format: ${format}`,
        };
      }
      this.ensureOutputDir(output);
      let pipeline = getSharp()(input);
      switch (format) {
        case 'png':
          pipeline = pipeline.png();
          break;
        case 'jpeg':
          pipeline = pipeline.jpeg({ quality: 90 });
          break;
        case 'webp':
          pipeline = pipeline.webp({ quality: 90 });
          break;
        case 'gif':
          pipeline = pipeline.gif();
          break;
        default:
          return {
            success: false,
            filePath: output,
            originalSize,
            processedSize: 0,
            error: `Unsupported format: ${format}`,
          };
      }
      const outputBuffer = await pipeline.toBuffer();
      fs.writeFileSync(output, outputBuffer);
      return {
        success: true,
        filePath: output,
        originalSize,
        processedSize: outputBuffer.length,
        dimensions: this.getDimensions(output),
      };
    } catch (err) {
      void handleError(err, { module: 'media:image', action: 'convert' });
      const msg = err instanceof Error ? err.message : String(err);
      logger.error('图片格式转换失败', { input, format, error: msg });
      return {
        success: false,
        filePath: output,
        originalSize,
        processedSize: 0,
        error: msg,
      };
    }
  }

  /** 调整图片大小 */
  async resize(
    input: string,
    output: string,
    options: ProcessOptions
  ): Promise<ProcessResult> {
    const originalSize = fs.statSync(input).size;
    // issue #2346：数值参数有限范围校验，非法值不进入 sharp
    const invalidResizeParam = (() => {
      for (const [key, value] of [
        ['maxWidth', options.maxWidth],
        ['maxHeight', options.maxHeight],
      ] as const) {
        if (
          value !== undefined &&
          (typeof value !== 'number' ||
            !Number.isFinite(value) ||
            !Number.isInteger(value) ||
            value <= 0)
        ) {
          return `${key} must be a finite positive integer`;
        }
      }
      if (
        options.quality !== undefined &&
        (typeof options.quality !== 'number' ||
          !Number.isFinite(options.quality) ||
          !Number.isInteger(options.quality) ||
          options.quality < 1 ||
          options.quality > 100)
      ) {
        return 'quality must be an integer between 1 and 100';
      }
      return null;
    })();
    if (invalidResizeParam) {
      return {
        success: false,
        filePath: output,
        originalSize,
        processedSize: 0,
        error: invalidResizeParam,
      };
    }
    try {
      // Issue #1298：resize 仅支持 png/jpeg/webp，未支持格式必须在写盘前明确失败，
      // 不能静默回退 PNG 造成扩展名与内容不一致。
      // #2411：未显式指定 format 时按输出扩展名推断，避免 .jpg/.webp 实际写 PNG 字节
      const ext = output.toLowerCase().split('.').pop() ?? '';
      const inferredFormat =
        ext === 'jpg' || ext === 'jpeg'
          ? 'jpeg'
          : ext === 'webp'
            ? 'webp'
            : 'png';
      const fmt = options.format ?? inferredFormat;
      if (fmt !== 'png' && fmt !== 'jpeg' && fmt !== 'webp') {
        return {
          success: false,
          filePath: output,
          originalSize,
          processedSize: 0,
          error: `Unsupported format: ${fmt}`,
        };
      }
      this.ensureOutputDir(output);
      let pipeline = getSharp()(input);
      const resizeOpts: import('sharp').ResizeOptions = {
        fit: 'inside' as const,
        withoutEnlargement: true,
      };
      if (options.maxWidth) resizeOpts.width = options.maxWidth;
      if (options.maxHeight) resizeOpts.height = options.maxHeight;
      pipeline = pipeline.resize(resizeOpts);
      if (options.grayscale) pipeline = pipeline.grayscale();
      if (fmt === 'jpeg')
        pipeline = pipeline.jpeg({ quality: options.quality ?? 90 });
      else if (fmt === 'webp')
        pipeline = pipeline.webp({ quality: options.quality ?? 90 });
      else pipeline = pipeline.png({ quality: options.quality ?? 90 });
      const outputBuffer = await pipeline.toBuffer();
      fs.writeFileSync(output, outputBuffer);
      return {
        success: true,
        filePath: output,
        originalSize,
        processedSize: outputBuffer.length,
        dimensions: this.getDimensions(output),
      };
    } catch (err) {
      void handleError(err, { module: 'media:image', action: 'resize' });
      const msg = err instanceof Error ? err.message : String(err);
      logger.error('图片调整大小失败', { input, output, error: msg });
      return {
        success: false,
        filePath: output,
        originalSize,
        processedSize: 0,
        error: msg,
      };
    }
  }

  /** 裁剪图片 */
  async crop(
    input: string,
    output: string,
    options: CropOptions
  ): Promise<ProcessResult> {
    const originalSize = fs.statSync(input).size;
    try {
      this.ensureOutputDir(output);
      const outputBuffer = await getSharp()(input)
        .extract({
          left: options.x,
          top: options.y,
          width: options.width,
          height: options.height,
        })
        .toBuffer();
      fs.writeFileSync(output, outputBuffer);
      return {
        success: true,
        filePath: output,
        originalSize,
        processedSize: outputBuffer.length,
        dimensions: this.getDimensions(output),
      };
    } catch (err) {
      void handleError(err, { module: 'media:image', action: 'crop' });
      const msg = err instanceof Error ? err.message : String(err);
      logger.error('图片裁剪失败', { input, error: msg });
      return {
        success: false,
        filePath: output,
        originalSize,
        processedSize: 0,
        error: msg,
      };
    }
  }

  /** 旋转图片 */
  async rotate(
    input: string,
    output: string,
    degrees: number
  ): Promise<ProcessResult> {
    const originalSize = fs.statSync(input).size;
    try {
      this.ensureOutputDir(output);
      const outputBuffer = await getSharp()(input).rotate(degrees).toBuffer();
      fs.writeFileSync(output, outputBuffer);
      return {
        success: true,
        filePath: output,
        originalSize,
        processedSize: outputBuffer.length,
        dimensions: this.getDimensions(output),
      };
    } catch (err) {
      void handleError(err, { module: 'media:image', action: 'rotate' });
      const msg = err instanceof Error ? err.message : String(err);
      logger.error('图片旋转失败', { input, error: msg });
      return {
        success: false,
        filePath: output,
        originalSize,
        processedSize: 0,
        error: msg,
      };
    }
  }

  /** 翻转图片 */
  async flip(
    input: string,
    output: string,
    direction: 'horizontal' | 'vertical' | 'both'
  ): Promise<ProcessResult> {
    const originalSize = fs.statSync(input).size;
    try {
      // Issue #1384：非法方向必须在写盘前明确失败，不能静默输出未翻转原图并报成功
      if (
        direction !== 'horizontal' &&
        direction !== 'vertical' &&
        direction !== 'both'
      ) {
        return {
          success: false,
          filePath: output,
          originalSize,
          processedSize: 0,
          error: `Unsupported direction: ${String(direction)}`,
        };
      }
      this.ensureOutputDir(output);
      let pipeline = getSharp()(input);
      if (direction === 'horizontal' || direction === 'both')
        pipeline = pipeline.flop();
      if (direction === 'vertical' || direction === 'both')
        pipeline = pipeline.flip();
      const outputBuffer = await pipeline.toBuffer();
      fs.writeFileSync(output, outputBuffer);
      return {
        success: true,
        filePath: output,
        originalSize,
        processedSize: outputBuffer.length,
        dimensions: this.getDimensions(output),
      };
    } catch (err) {
      void handleError(err, { module: 'media:image', action: 'flip' });
      const msg = err instanceof Error ? err.message : String(err);
      logger.error('图片翻转失败', { input, error: msg });
      return {
        success: false,
        filePath: output,
        originalSize,
        processedSize: 0,
        error: msg,
      };
    }
  }

  /** 添加水印文字 */
  async watermark(
    input: string,
    output: string,
    options: WatermarkOptions
  ): Promise<ProcessResult> {
    const originalSize = fs.statSync(input).size;
    // issue #2459：fontSize 必须在写盘/调用 sharp 前校验
    if (options.fontSize !== undefined) {
      const rawFontSize: unknown = options.fontSize;
      if (
        typeof rawFontSize !== 'number' ||
        !Number.isFinite(rawFontSize) ||
        rawFontSize <= 0 ||
        rawFontSize > 4096
      ) {
        return {
          success: false,
          filePath: output,
          originalSize,
          processedSize: 0,
          error: 'fontSize 必须是 1-4096 的有限正数',
        };
      }
    }
    try {
      this.ensureOutputDir(output);
      const meta = await getSharp()(input).metadata();
      const imgWidth = meta.width ?? 800;
      const imgHeight = meta.height ?? 600;
      const fontSize =
        options.fontSize ??
        Math.max(16, Math.round(Math.min(imgWidth, imgHeight) * 0.05));
      // Issue #1075：opacity 需真实作用于渲染；有限数字钳制到 0-1，非法值按未传处理。
      const opacity =
        typeof options.opacity === 'number' && Number.isFinite(options.opacity)
          ? Math.min(1, Math.max(0, options.opacity))
          : undefined;
      // 显式传 opacity 且未传 color 时使用不透明基础色，使 0 / 0.5 / 1 语义直观；
      // 未传 opacity 时保持既有默认半透明色。
      const fontColor =
        options.color ??
        (opacity !== undefined ? '#ffffff' : 'rgba(255,255,255,0.5)');
      const padding = fontSize;
      let x = padding,
        y = padding;
      switch (options.position ?? 'bottom-right') {
        case 'top-left':
          x = padding;
          y = padding + fontSize;
          break;
        case 'top-right':
          x = imgWidth - padding;
          y = padding + fontSize;
          break;
        case 'bottom-left':
          x = padding;
          y = imgHeight - padding;
          break;
        case 'bottom-right':
          x = imgWidth - padding;
          y = imgHeight - padding;
          break;
        case 'center':
          x = Math.round(imgWidth / 2);
          y = Math.round(imgHeight / 2);
          break;
      }
      const anchor =
        options.position === 'center'
          ? 'middle'
          : options.position?.endsWith('right')
            ? 'end'
            : 'start';
      const opacityAttr =
        opacity !== undefined ? ` fill-opacity="${opacity}"` : '';
      const svgText = `<svg width="${imgWidth}" height="${imgHeight}" xmlns="http://www.w3.org/2000/svg"><text x="${x}" y="${y}" font-size="${fontSize}" fill="${fontColor}" text-anchor="${anchor}" font-family="sans-serif"${opacityAttr}>${escapeXml(options.text)}</text></svg>`;
      const outputBuffer = await getSharp()(input)
        .composite([{ input: Buffer.from(svgText), top: 0, left: 0 }])
        .toBuffer();
      fs.writeFileSync(output, outputBuffer);
      return {
        success: true,
        filePath: output,
        originalSize,
        processedSize: outputBuffer.length,
        dimensions: this.getDimensions(output),
      };
    } catch (err) {
      void handleError(err, { module: 'media:image', action: 'watermark' });
      const msg = err instanceof Error ? err.message : String(err);
      logger.error('水印添加失败', { input, error: msg });
      return {
        success: false,
        filePath: output,
        originalSize,
        processedSize: 0,
        error: msg,
      };
    }
  }

  /** 调整亮度/对比度/饱和度/Gamma */
  async adjust(
    input: string,
    output: string,
    options: AdjustOptions
  ): Promise<ProcessResult> {
    const originalSize = fs.statSync(input).size;
    // issue #2346：adjust 数值参数有限范围校验
    const invalidAdjustParam = (() => {
      for (const [key, value, allowZero] of [
        ['brightness', options.brightness, false],
        ['saturation', options.saturation, true],
        ['contrast', options.contrast, true],
        ['gamma', options.gamma, false],
      ] as const) {
        if (value === undefined) continue;
        if (
          typeof value !== 'number' ||
          !Number.isFinite(value) ||
          (allowZero ? value < 0 : value <= 0)
        ) {
          return `${key} must be a finite ${allowZero ? 'non-negative' : 'positive'} number`;
        }
      }
      return null;
    })();
    if (invalidAdjustParam) {
      return {
        success: false,
        filePath: output,
        originalSize,
        processedSize: 0,
        error: invalidAdjustParam,
      };
    }
    try {
      this.ensureOutputDir(output);
      let pipeline = getSharp()(input);
      if (
        options.brightness !== undefined ||
        options.saturation !== undefined
      ) {
        // Issue #1427：sharp.modulate 拒绝 undefined 字段，只传已定义的参数
        const modulate: { brightness?: number; saturation?: number } = {};
        if (options.brightness !== undefined) {
          modulate.brightness = options.brightness;
        }
        if (options.saturation !== undefined) {
          modulate.saturation = options.saturation;
        }
        pipeline = pipeline.modulate(modulate);
      }
      // BUG-7 修复：contrast 原实现被忽略。sharp 无直接 contrast 选项，
      // 用 linear(a, b) 实现：pixel' = pixel*a + b，以 127.5 为中点缩放，
      // contrast=1 时恒等（b=0），>1 增强对比，<1 降低对比。
      if (options.contrast !== undefined) {
        const offset = 127.5 * (1 - options.contrast);
        pipeline = pipeline.linear(options.contrast, offset);
      }
      if (options.gamma !== undefined) pipeline = pipeline.gamma(options.gamma);
      const outputBuffer = await pipeline.toBuffer();
      fs.writeFileSync(output, outputBuffer);
      return {
        success: true,
        filePath: output,
        originalSize,
        processedSize: outputBuffer.length,
        dimensions: this.getDimensions(output),
      };
    } catch (err) {
      void handleError(err, { module: 'media:image', action: 'adjust' });
      const msg = err instanceof Error ? err.message : String(err);
      logger.error('图片调整失败', { input, error: msg });
      return {
        success: false,
        filePath: output,
        originalSize,
        processedSize: 0,
        error: msg,
      };
    }
  }

  /** 获取图片尺寸（基于魔数检测） */
  getDimensions(filePath: string): ImageDimensions | undefined {
    const magicResult = imageFormatDetector.detectDimensions(filePath);
    if (magicResult)
      return {
        width: magicResult.width,
        height: magicResult.height,
        aspectRatio: magicResult.aspectRatio,
      };
    return undefined;
  }

  /** 获取图片的 Base64 编码 */
  toBase64(filePath: string): string {
    const buffer = fs.readFileSync(filePath);
    // #2306：规范化扩展名与 MIME 映射，未知类型不伪装成 image/<ext>
    const ext = path.extname(filePath).slice(1).toLowerCase();
    const mimeMap: Record<string, string> = {
      jpg: 'image/jpeg',
      jpeg: 'image/jpeg',
      png: 'image/png',
      webp: 'image/webp',
      gif: 'image/gif',
      bmp: 'image/bmp',
      svg: 'image/svg+xml',
    };
    const mimeType = mimeMap[ext] ?? 'application/octet-stream';
    return `data:${mimeType};base64,${buffer.toString('base64')}`;
  }

  /** 检查是否支持该格式 */
  isFormatSupported(format: string): boolean {
    // P2-11 修复：与 convert() 的 switch 实际支持的输出格式对齐。
    // 原实现含 bmp/svg/heic/heif（convert 不支持），传这些格式时
    // isFormatSupported 返回 true 但 convert 返回 "Unsupported"，前端无提示。
    const supported: ImageFormat[] = ['png', 'jpeg', 'webp', 'gif'];
    return supported.includes(format as ImageFormat);
  }

  // ============================================================
  // P2-1: EXIF 方向归一化
  // ============================================================

  /**
   * EXIF 方向归一化
   * 读取 JPEG EXIF Orientation 标签，自动旋转/翻转图片到正确方向
   */
  async normalizeExifOrientation(
    inputPath: string,
    outputPath?: string
  ): Promise<string> {
    const outPath = outputPath || inputPath;

    try {
      // sharp 的 rotate() 会自动读取并应用 EXIF Orientation
      await getSharp()(inputPath)
        .rotate() // auto-orient based on EXIF
        .toFile(outPath + '.tmp');

      fs.renameSync(outPath + '.tmp', outPath);
      logger.info('ImageProcessor.normalizeExifOrientation() · 完成', {
        outPath,
      });
      return outPath;
    } catch (error) {
      void handleError(error, {
        module: 'media:image',
        action: 'normalizeExifOrientation',
      });
      logger.warn('ImageProcessor.normalizeExifOrientation() · 失败', {
        error: (error as Error).message,
      });
      return inputPath; // 归一化失败时返回原文件
    }
  }
}

function escapeXml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

export const imageProcessor = new ImageProcessor();
