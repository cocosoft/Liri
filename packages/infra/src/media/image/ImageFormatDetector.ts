import { getLogger } from '@openliri/infra/monitoring';
import fs from 'fs';

const logger = getLogger('media:image:imageFormatDetector');

/**
 * 已知图片格式的魔数签名
 */
const MAGIC_BYTES: Record<string, { signature: number[]; offset: number }[]> = {
  png: [
    { signature: [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], offset: 0 },
  ],
  gif: [
    { signature: [0x47, 0x49, 0x46, 0x38, 0x37, 0x61], offset: 0 },
    { signature: [0x47, 0x49, 0x46, 0x38, 0x39, 0x61], offset: 0 },
  ],
  bmp: [{ signature: [0x42, 0x4d], offset: 0 }],
};

/**
 * 图片格式检测结果
 */
export interface FormatDetectionResult {
  format: string;
  mimeType: string;
  confidence: 'high' | 'medium' | 'low';
}

/**
 * 图片维度检测结果
 */
export interface DimensionDetectionResult {
  width: number;
  height: number;
  aspectRatio: number;
}

/**
 * ImageFormatDetector
 * 基于魔数（Magic Bytes）的图片格式与维度检测器
 * 不依赖文件扩展名，通过读取文件头部的魔数签名判断真实格式
 */
export class ImageFormatDetector {
  /**
   * 检测图片格式（基于魔数）
   */
  detectFormat(buffer: Buffer): FormatDetectionResult | null {
    // JPEG：SOI(FF D8) + 任意 marker 前缀 FF（APPn/DQT/DHT/SOF/COM 等），
    // 不再只认 APP0/APP1/APP2（2026-12-19，参考 DSH read_image 的完整格式嗅探）。
    if (
      buffer.length >= 3 &&
      buffer[0] === 0xff &&
      buffer[1] === 0xd8 &&
      buffer[2] === 0xff
    ) {
      return {
        format: 'jpeg',
        mimeType: 'image/jpeg',
        confidence: 'high',
      };
    }

    // WebP：必须同时满足 RIFF....WEBP；仅 RIFF 开头可能是 WAV/AVI 等容器
    // （旧实现只看 offset 0 的 RIFF ⇒ 会把 WAV 误判成 WebP 图片）。
    if (
      buffer.length >= 12 &&
      buffer.toString('ascii', 0, 4) === 'RIFF' &&
      buffer.toString('ascii', 8, 12) === 'WEBP'
    ) {
      return {
        format: 'webp',
        mimeType: 'image/webp',
        confidence: 'high',
      };
    }

    for (const [format, signatures] of Object.entries(MAGIC_BYTES)) {
      for (const sig of signatures) {
        if (this.matchesMagic(buffer, sig.signature, sig.offset)) {
          const mimeType = this.formatToMime(format);
          return { format, mimeType, confidence: 'high' };
        }
      }
    }

    return null;
  }

  /**
   * 从文件路径检测图片格式
   * 优先使用魔数，魔数无法识别时回退到扩展名
   */
  detectFormatFromFile(filePath: string): FormatDetectionResult | null {
    try {
      const fd = fs.openSync(filePath, 'r');
      const buffer = Buffer.alloc(12);
      fs.readSync(fd, buffer, 0, 12, 0);
      fs.closeSync(fd);

      const magicResult = this.detectFormat(buffer);
      if (magicResult) return magicResult;

      logger.warn('魔数检测失败，回退到扩展名检测', { filePath });
    } catch {
      logger.warn('图片文件不可读，回退到扩展名检测', { filePath });
    }

    const ext = filePath.split('.').pop()?.toLowerCase();
    if (!ext) return null;

    const extMap: Record<string, string> = {
      png: 'png',
      jpg: 'jpeg',
      jpeg: 'jpeg',
      webp: 'webp',
      gif: 'gif',
      bmp: 'bmp',
    };

    const format = extMap[ext];
    if (!format) return null;

    logger.info('通过扩展名检测图片格式', {
      filePath,
      format,
      confidence: 'low',
    });
    return { format, mimeType: this.formatToMime(format), confidence: 'low' };
  }

  /**
   * 读取图片尺寸（基于魔数解析位置信息）
   *
   * 2026-12-19（参考 DSH `read_image` 的完整格式嗅探）：探测缓冲从 48B 提升到 64KB，
   * 否则带 EXIF 的 JPEG / 带扩展头的 WebP 在 48B 内读不到尺寸；JPEG 走真实段遍历，
   * 支持任意 SOF（含渐进式 SOF2）；WebP 支持 VP8 / VP8L / VP8X。
   */
  detectDimensions(filePath: string): DimensionDetectionResult | null {
    try {
      const format = this.detectFormatFromFile(filePath);
      if (!format) return null;

      const fd = fs.openSync(filePath, 'r');
      const buffer = Buffer.alloc(65536);
      let bytesRead = 0;
      try {
        bytesRead = fs.readSync(fd, buffer, 0, buffer.length, 0);
      } finally {
        fs.closeSync(fd);
      }
      if (bytesRead <= 0) return null;

      return this.parseDimensionsFromBuffer(
        buffer.subarray(0, bytesRead),
        format.format
      );
    } catch {
      return null;
    }
  }

  /**
   * 校验文件是否为受支持的图片格式
   */
  isValidImage(filePath: string): boolean {
    return this.detectFormatFromFile(filePath) !== null;
  }

  private matchesMagic(
    buffer: Buffer,
    signature: number[],
    offset: number
  ): boolean {
    if (buffer.length < offset + signature.length) return false;

    for (let i = 0; i < signature.length; i++) {
      if (buffer[offset + i] !== signature[i]) return false;
    }
    return true;
  }

  private formatToMime(format: string): string {
    const mimeMap: Record<string, string> = {
      png: 'image/png',
      jpeg: 'image/jpeg',
      gif: 'image/gif',
      webp: 'image/webp',
      bmp: 'image/bmp',
    };
    return mimeMap[format] || `image/${format}`;
  }

  private parseDimensionsFromBuffer(
    buffer: Buffer,
    format: string
  ): DimensionDetectionResult | null {
    let width = 0;
    let height = 0;

    switch (format) {
      case 'png': {
        if (buffer.length < 24) return null;
        width = buffer.readUInt32BE(16);
        height = buffer.readUInt32BE(20);
        break;
      }
      case 'jpeg': {
        const dims = this.parseJpegDimensions(buffer);
        if (!dims) return null;
        width = dims.width;
        height = dims.height;
        break;
      }
      case 'gif': {
        if (buffer.length < 10) return null;
        width = buffer.readUInt16LE(6);
        height = buffer.readUInt16LE(8);
        break;
      }
      case 'webp': {
        const dims = this.parseWebpDimensions(buffer);
        if (!dims) return null;
        width = dims.width;
        height = dims.height;
        break;
      }
      case 'bmp': {
        if (buffer.length < 26) return null;
        width = buffer.readInt32LE(18);
        height = Math.abs(buffer.readInt32LE(22));
        break;
      }
    }

    if (width > 0 && height > 0) {
      return {
        width,
        height,
        aspectRatio: parseFloat((width / height).toFixed(2)),
      };
    }

    return null;
  }

  /**
   * JPEG 尺寸：遍历段结构直到 SOF（C0–CF 中除 C4/C8/CC 外的所有帧类型，
   * 兼容渐进式 SOF2 与 EXIF/ICC 等前置大段）。
   */
  private parseJpegDimensions(
    buffer: Buffer
  ): { width: number; height: number } | null {
    const SOF_MARKERS = new Set([
      0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce,
      0xcf,
    ]);
    let offset = 2;
    while (offset + 4 <= buffer.length) {
      if (buffer[offset] !== 0xff) {
        offset++;
        continue;
      }
      // 连续 0xFF 为填充字节，取最后一个作为 marker 前缀
      while (offset + 1 < buffer.length && buffer[offset + 1] === 0xff) {
        offset++;
      }
      if (offset + 3 >= buffer.length) break;
      const marker = buffer[offset + 1]!;
      // 无长度字段的独立 marker
      if (
        marker === 0x01 ||
        marker === 0xd8 ||
        (marker >= 0xd0 && marker <= 0xd7)
      ) {
        offset += 2;
        continue;
      }
      if (marker === 0xd9 || marker === 0xda) break;
      const segmentLength = buffer.readUInt16BE(offset + 2);
      if (segmentLength < 2) break;
      if (SOF_MARKERS.has(marker)) {
        if (offset + 9 > buffer.length) return null;
        const height = buffer.readUInt16BE(offset + 5);
        const width = buffer.readUInt16BE(offset + 7);
        return width > 0 && height > 0 ? { width, height } : null;
      }
      offset += 2 + segmentLength;
    }
    return null;
  }

  /** WebP 尺寸：兼容有损 VP8 / 无损 VP8L / 扩展 VP8X 三种块 */
  private parseWebpDimensions(
    buffer: Buffer
  ): { width: number; height: number } | null {
    if (buffer.length < 16) return null;
    const chunk = buffer.toString('ascii', 12, 16);
    if (chunk === 'VP8 ') {
      if (buffer.length < 30) return null;
      if (
        buffer[23] !== 0x9d ||
        buffer[24] !== 0x01 ||
        buffer[25] !== 0x2a
      ) {
        return null;
      }
      const width = buffer.readUInt16LE(26) & 0x3fff;
      const height = buffer.readUInt16LE(28) & 0x3fff;
      return width > 0 && height > 0 ? { width, height } : null;
    }
    if (chunk === 'VP8L') {
      if (buffer.length < 25 || buffer[20] !== 0x2f) return null;
      const bits = buffer.readUInt32LE(21);
      return {
        width: (bits & 0x3fff) + 1,
        height: ((bits >> 14) & 0x3fff) + 1,
      };
    }
    if (chunk === 'VP8X') {
      if (buffer.length < 30) return null;
      return {
        width: buffer.readUIntLE(24, 3) + 1,
        height: buffer.readUIntLE(27, 3) + 1,
      };
    }
    return null;
  }
}

export const imageFormatDetector = new ImageFormatDetector();
