/**
 * Media Service — 前端媒体工具 API 封装
 *
 * 封装后端 /v1/tools 调用，提供媒体操作的统一接口。
 */

import { toolService } from "./toolService";

/** 工具执行结果 */
interface ToolResult {
  status: string;
  error?: string;
  metadata?: Record<string, unknown>;
  result?: string;
  outputPath?: string;
  outputSize?: number;
  warning?: string;
}

export interface MediaInfoResult {
  format?: string;
  fileSize?: number;
  dimensions?: { width: number; height: number };
  createdAt?: number;
}

export interface MediaProcessResult {
  success: boolean;
  outputPath?: string;
  outputSize?: number;
  error?: string;
  warning?: string;
}

export const mediaService = {
  /** 获取媒体文件元数据 */
  async info(filePath: string): Promise<MediaInfoResult | null> {
    const result = (await toolService.execute("media_info", {
      filePath,
    })) as ToolResult;
    if (result.status === "success" && result.metadata) {
      return result.metadata as MediaInfoResult;
    }
    return null;
  },

  /** 转换图片格式 */
  async convert(
    input: string,
    output: string,
    format: string,
  ): Promise<MediaProcessResult> {
    const result = await toolService.execute("media_image_convert", {
      input,
      output,
      format,
    });
    return _mapResult(result);
  },

  /** 缩放图片 */
  async resize(
    input: string,
    output: string,
    maxWidth?: number,
    maxHeight?: number,
    quality?: number,
  ): Promise<MediaProcessResult> {
    const result = await toolService.execute("media_image_resize", {
      input,
      output,
      maxWidth,
      maxHeight,
      quality,
    });
    return _mapResult(result);
  },

  /** 裁剪图片 */
  async crop(
    input: string,
    output: string,
    x: number,
    y: number,
    width: number,
    height: number,
  ): Promise<MediaProcessResult> {
    const result = await toolService.execute("media_image_crop", {
      input,
      output,
      x,
      y,
      width,
      height,
    });
    return _mapResult(result);
  },

  /** 旋转图片 */
  async rotate(
    input: string,
    output: string,
    degrees: number,
  ): Promise<MediaProcessResult> {
    const result = await toolService.execute("media_image_rotate", {
      input,
      output,
      degrees,
    });
    return _mapResult(result);
  },

  /** 添加水印 */
  async watermark(
    input: string,
    output: string,
    text: string,
    position?: string,
    fontSize?: number,
    opacity?: number,
  ): Promise<MediaProcessResult> {
    const result = await toolService.execute("media_image_watermark", {
      input,
      output,
      text,
      position,
      fontSize,
      opacity,
    });
    return _mapResult(result);
  },

  /** 调整图片 */
  async adjust(
    input: string,
    output: string,
    brightness?: number,
    contrast?: number,
    saturation?: number,
  ): Promise<MediaProcessResult> {
    const result = await toolService.execute("media_image_adjust", {
      input,
      output,
      brightness,
      contrast,
      saturation,
    });
    return _mapResult(result);
  },

  /** 压缩视频 */
  async compressVideo(
    input: string,
    output: string,
    quality?: number,
  ): Promise<MediaProcessResult> {
    const result = await toolService.execute("media_video_compress", {
      input,
      output,
      quality,
    });
    return _mapResult(result);
  },

  /** 提取视频音频 */
  async extractAudio(
    input: string,
    output: string,
  ): Promise<MediaProcessResult> {
    // 2026-10-06 订正：改用工具真名（下划线）。原写连字符形态，注册表 `getTool()` 只按
    // 真名/声明别名解析（`tool.name = media_video_extract_audio`；别名仅 `video_extract_audio`）
    // ⇒ 连字符形态**必然解析不到**（本条当前无调用方，属死包装方法，但留着即为隐患）。
    const result = await toolService.execute("media_video_extract_audio", {
      input,
      output,
    });
    return _mapResult(result);
  },

  /** 提取视频缩略图 */
  async extractThumbnail(
    input: string,
    output: string,
    time?: number,
  ): Promise<MediaProcessResult> {
    const result = await toolService.execute("media_video_extract_thumbnail", {
      input,
      output,
      time,
    });
    return _mapResult(result);
  },

  /** 生成二维码 */
  async generateQR(
    text: string,
    output: string,
    size?: number,
  ): Promise<MediaProcessResult> {
    const result = await toolService.execute("media_qr_generate", {
      text,
      output,
      size,
    });
    return _mapResult(result);
  },

  /** 解码二维码 */
  async decodeQR(input: string): Promise<string | null> {
    const result = (await toolService.execute("media_qr_decode", {
      input,
    })) as ToolResult;
    if (result.status === "success" && result.result) {
      return result.result as string;
    }
    return null;
  },

  /** 提取 PDF 页面（render 模式：只出图片；文本/OCR 请走后端工具的参数） */
  async extractPDF(
    input: string,
    startPage?: number,
    endPage?: number,
    dpi?: number,
  ): Promise<MediaProcessResult> {
    // 2026-12-13（方案C）：工具默认 mode=auto（文本/OCR），页面预览必须显式要求渲染
    const pages =
      startPage === undefined
        ? undefined
        : endPage !== undefined
          ? `${startPage}-${endPage}`
          : `${startPage}`;
    const result = await toolService.execute("media_pdf_extract", {
      input,
      mode: "render",
      ...(pages !== undefined ? { pages } : {}),
      ...(dpi !== undefined ? { dpi } : {}),
    });
    return _mapResult(result);
  },

  /** 删除媒体文件（需审批） */
  async deleteFile(filePath: string): Promise<ToolResult> {
    return toolService.execute("media_delete", {
      filePath,
    }) as Promise<ToolResult>;
  },

  /** 批量删除媒体文件（需审批） */
  async deleteBatch(filePaths: string[]): Promise<ToolResult> {
    return toolService.execute("media_deleteBatch", {
      filePaths: JSON.stringify(filePaths),
    }) as Promise<ToolResult>;
  },
};

function _mapResult(result: unknown): MediaProcessResult {
  const r = result as ToolResult;
  return {
    success: r.status === "success",
    outputPath: r.outputPath,
    outputSize: r.outputSize,
    error: r.error,
    warning: r.warning,
  };
}
