// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * `@openliri/tool-media` 公共出口 —— media 域工具。
 *
 * - 17 个 `media_*` / `doc_*` / `document_render` 纯对象工具（image / video / qr / pdf / 文档概览 / 页面渲染 + 删除）；
 * - A 档（2026-11-22）由 app 迁入的模型面媒体工具：`image` / `image_svg` /
 *   `image_generate` / `image_analysis` / `video` / `video_analysis` /
 *   `video_generate` / `music` / `music_generate` / `tts` / `voice_input` /
 *   `voice_output` / `audio_play` / `image_display` / `video_display`。
 *
 * 注册动作（`globalToolManager.registerTool`）留在 app 的 `tools/media/MediaModule.ts`：
 * 本包只提供工具实现，不触碰全局单例与模块生命周期。
 */

// A6-1-1：media 模块运行期工具清单（app MediaModule 薄适配调用）
export { createMediaModuleTools } from './mediaModuleTools';
// T4：按 image/video/audio 子域拆分的独立动态 loader 工厂（各自只加载本域）
export {
  createMediaImagePackTools,
  ImageGenerateTool as MediaImageGenerateTool,
} from './mediaImagePackTools';
export { createMediaVideoPackTools } from './mediaVideoPackTools';
export { createMediaAudioPackTools } from './mediaAudioPackTools';
export { createImageConvertTool } from './ImageConvertTool';
export { createImageResizeTool } from './ImageResizeTool';
export { createImageCropTool } from './ImageCropTool';
export { createImageRotateTool } from './ImageRotateTool';
export { createImageWatermarkTool } from './ImageWatermarkTool';
export { createImageAdjustTool } from './ImageAdjustTool';
export { createMediaInfoTool } from './MediaInfoTool';
export { createMediaDeleteTool } from './MediaDeleteTool';
export { getManagedMediaAllowedDirs, resolveSafePath } from './MediaPathGuard';
export { createMediaDeleteBatchTool } from './MediaDeleteBatchTool';
export { createVideoCompressTool } from './VideoCompressTool';
export { createVideoExtractAudioTool } from './VideoExtractAudioTool';
export { createVideoExtractThumbnailTool } from './VideoExtractThumbnailTool';
export { createQRGenerateTool } from './QRGenerateTool';
export { createQRDecodeTool } from './QRDecodeTool';
export {
  applyCharBudget,
  buildAutoSparseFallbackWarning,
  createPdfExtractTool,
  emptyPdfExtractionError,
  renderPagesAsText,
  resolvePdfExtractMode,
  sparsePageFallbackError,
} from './PdfExtractTool';
export type { PdfExtractMode, PdfPageResult } from './PdfExtractTool';
// 2026-12-13（方案 §8 第 5 步）：任意文档的第一跳（只读概览）
export {
  classifyZipEntries,
  createDocInspectTool,
  detectDocFormat,
  nextCallHint,
  recommendDocChannel,
  renderFirstNextCall,
} from './DocInspectTool';
export type {
  DocContainer,
  DocEngines,
  DocFormat,
  DocFormatDetection,
  DocRecommend,
  DocTextCoverage,
} from './DocInspectTool';
// 2026-12-18（T-11 Phase A）：文档页面渲染（PDF 复用 / Office 走 LibreOffice headless）
export { createDocumentRenderTool } from './DocumentRenderTool';
// 2026-12-05：image_generate 失败归因（INV-EC-O2）—— 供单测与诊断复用
export { classifyImageGenerationFailure } from './ImageGenerateTool/failureKind';

// ── A 档（2026-11-22）：模型面媒体编辑 / 分析工具（由 app 迁入） ──
export { MusicTool, createMusicTool } from './MusicTool';
// 2026-12-16：摄像头采集工具（list/snapshot/record）
export { CameraTool, createCameraTool } from './CameraTool/CameraTool';
export type {
  CameraExecResult,
  CameraRunner,
  CameraToolDeps,
} from './CameraTool/CameraTool';
export { CameraOutputSchema } from './CameraTool/schemas';
export { VideoTool, createVideoTool } from './VideoTool';
export { VideoAnalysisTool } from './VideoAnalysisTool';
export {
  MusicGenerateTool,
  createMusicGenerateTool,
} from './MusicGenerateTool';
export { ImageTool } from './ImageTool';
export { ImageSvgTool } from './ImageSvgTool';
export { TTSTool, createTTSTool } from './TTSTool';
export {
  sanitizeForSpeech,
  type SpeechOmittedItem,
  type SpeechOmittedKind,
  type SpeechSanitizeResult,
} from './speechSanitizer';
export {
  VoiceInputTool,
  voiceInputTool,
} from './VoiceInputTool/VoiceInputTool';
export { VoiceInputOutputSchema } from './VoiceInputTool/schemas';
export {
  VoiceOutputTool,
  voiceOutputTool,
} from './VoiceOutputTool/VoiceOutputTool';
export {
  VoiceOutputOutputSchema,
  VoiceOutputOutputJsonSchema,
} from './VoiceOutputTool/schemas';
export { AudioPlayTool } from './AudioPlayTool';
export { ImageDisplayTool } from './ImageDisplayTool';
export { VideoDisplayTool } from './VideoDisplayTool';
export { CanvasTool, createCanvasTool } from './CanvasTool';
export type { CanvasOperation, CanvasResult } from './CanvasTool';
export {
  ImageAnalysisTool,
  MAX_PDF_PAGES,
  MAX_SEGMENT_POINTS,
  normalizePdfPages,
  normalizeSegmentPoints,
} from './ImageAnalysisTool';
export { getVisionCapabilities } from './visionDiagnostics';
export type { VisionCapabilities } from './visionDiagnostics';
export { getLocalVisionEngines } from '@openliri/infra/media/vision/visionEngines';
export type { LocalVisionEngines } from '@openliri/infra/media/vision/visionEngines';
export { probeVisionWorkerCapabilities } from '@openliri/tool-runtime/visionCapabilities';
export type { VisionWorkerCapabilities } from '@openliri/tool-runtime/visionCapabilities';
export { ImageGenerateTool } from './ImageGenerateTool/ImageGenerateTool';
export {
  ImageInputRouter,
  DEFAULT_MAX_VISION_BYTES,
} from './ImageGenerateTool/ImageInputRouter';
export {
  VideoGenerateTool,
  createVideoGenerateTool,
} from './VideoGenerateTool/VideoGenerateTool';
export { getVideoTaskPersistence } from './VideoGenerateTool/VideoTaskPersistence';
export { getMediaTemplates } from './VideoGenerateTool/MediaTemplates';
