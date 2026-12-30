// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * MediaErrorCodes — Media 工具统一错误码
 */
export enum MediaErrorCode {
  FILE_NOT_FOUND = 'MEDIA_FILE_NOT_FOUND',
  FORMAT_UNSUPPORTED = 'MEDIA_FORMAT_UNSUPPORTED',
  FILE_CORRUPTED = 'MEDIA_FILE_CORRUPTED',
  PATH_INSECURE = 'MEDIA_PATH_INSECURE',
  PROCESS_FAILED = 'MEDIA_PROCESS_FAILED',
  FFMPEG_UNAVAILABLE = 'MEDIA_FFMPEG_UNAVAILABLE',
  /** `media_pdf_extract` 的 `pages` 语法非法或越界 */
  PAGE_RANGE_INVALID = 'MEDIA_PAGE_RANGE_INVALID',
  /** `media_pdf_extract`：调用方未显式允许把页面图外传云端 */
  CLOUD_UPLOAD_DENIED = 'MEDIA_CLOUD_UPLOAD_DENIED',
  /** `media_pdf_extract`：本机 OCR（L2 EasyOCR）不可用，且未允许云端降级 */
  OCR_UNAVAILABLE = 'MEDIA_OCR_UNAVAILABLE',
  /** `document_render`：缺少渲染后端（如未安装 LibreOffice / PDF 渲染器不可用） */
  RENDER_BACKEND_UNAVAILABLE = 'MEDIA_RENDER_BACKEND_UNAVAILABLE',
  /** `document_render`：页数 / 输入大小 / 渲染图字节超过上限 */
  RENDER_OUTPUT_TOO_LARGE = 'MEDIA_RENDER_OUTPUT_TOO_LARGE',
  /** #2429：输入文档超过上限 */
  RENDER_INPUT_TOO_LARGE = 'MEDIA_RENDER_INPUT_TOO_LARGE',
  /** #2429：参数非法 */
  INVALID_ARGUMENT = 'MEDIA_INVALID_ARGUMENT',
  /** #2429：渲染超时 */
  TIMEOUT = 'MEDIA_TIMEOUT',
}

/** 错误码对应的中文消息 */
export const MEDIA_ERROR_MESSAGES: Record<MediaErrorCode, string> = {
  [MediaErrorCode.FILE_NOT_FOUND]: '文件不存在',
  [MediaErrorCode.FORMAT_UNSUPPORTED]: '不支持的格式',
  [MediaErrorCode.FILE_CORRUPTED]: '文件已损坏',
  [MediaErrorCode.PATH_INSECURE]: '路径越权，拒绝访问',
  [MediaErrorCode.PROCESS_FAILED]: '处理失败',
  [MediaErrorCode.FFMPEG_UNAVAILABLE]: 'FFmpeg 不可用',
  [MediaErrorCode.PAGE_RANGE_INVALID]: '页码范围无效',
  [MediaErrorCode.CLOUD_UPLOAD_DENIED]: '未允许向云端外传页面图像',
  [MediaErrorCode.OCR_UNAVAILABLE]: '本机 OCR 不可用',
  [MediaErrorCode.RENDER_BACKEND_UNAVAILABLE]: '文档渲染后端不可用',
  [MediaErrorCode.RENDER_OUTPUT_TOO_LARGE]: '渲染产物超过上限',
  [MediaErrorCode.RENDER_INPUT_TOO_LARGE]: '输入文档超过上限',
  [MediaErrorCode.INVALID_ARGUMENT]: '参数非法',
  [MediaErrorCode.TIMEOUT]: '操作超时',
};
