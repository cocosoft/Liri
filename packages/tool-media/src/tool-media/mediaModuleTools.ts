// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * media 模块运行期工具清单（A6-1-1 归位）
 *
 * 把原先散落在 app `MediaModule.onReady()` 的 16 个 `media_*` / `doc_inspect` 工具
 * 创建顺序集中到工具包内；app 侧只保留「注册到 ToolManager + 广播运行期元数据 +
 * 生命周期状态」的薄适配，不再持有具体工具构造清单。
 * 2026-12-18（T-11 Phase A）：新增 `document_render`（第 17 个）。
 */
import type { Tool } from '@openliri/infra/utils/toolContract/Tool';
import { createImageConvertTool } from './ImageConvertTool';
import { createImageResizeTool } from './ImageResizeTool';
import { createImageCropTool } from './ImageCropTool';
import { createImageRotateTool } from './ImageRotateTool';
import { createImageWatermarkTool } from './ImageWatermarkTool';
import { createImageAdjustTool } from './ImageAdjustTool';
import { createMediaInfoTool } from './MediaInfoTool';
import { createMediaDeleteTool } from './MediaDeleteTool';
import { createMediaDeleteBatchTool } from './MediaDeleteBatchTool';
import { createVideoCompressTool } from './VideoCompressTool';
import { createVideoExtractAudioTool } from './VideoExtractAudioTool';
import { createVideoExtractThumbnailTool } from './VideoExtractThumbnailTool';
import { createQRGenerateTool } from './QRGenerateTool';
import { createQRDecodeTool } from './QRDecodeTool';
import { createPdfExtractTool } from './PdfExtractTool';
import { createDocInspectTool } from './DocInspectTool';
import { createDocumentRenderTool } from './DocumentRenderTool';

/** 创建 media 模块运行期注册的 17 个工具（顺序即注册顺序） */
export function createMediaModuleTools(): Tool[] {
  return [
    // 图像工具（6）
    createImageConvertTool(),
    createImageResizeTool(),
    createImageCropTool(),
    createImageRotateTool(),
    createImageWatermarkTool(),
    createImageAdjustTool(),
    // 信息工具（1）
    createMediaInfoTool(),
    // 删除工具（2，含 Inbox 审批）
    createMediaDeleteTool(),
    createMediaDeleteBatchTool(),
    // 视频工具（3）
    createVideoCompressTool(),
    createVideoExtractAudioTool(),
    createVideoExtractThumbnailTool(),
    // QR 工具（2）
    createQRGenerateTool(),
    createQRDecodeTool(),
    // PDF 工具（1）
    createPdfExtractTool(),
    // 文档概览工具（1）
    createDocInspectTool(),
    // 页面渲染工具（1，T-11 Phase A）
    createDocumentRenderTool(),
  ];
}
