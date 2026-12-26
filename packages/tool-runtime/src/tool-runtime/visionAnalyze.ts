// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * 视觉模型分析（单一入口，2026-11-21；2026-12-25 收敛为 infra 服务的薄适配）
 *
 * 供 `browser_vision` 与 `computer_use(analyze=true)` 共用：把一张图片交给
 * `RouteKey.IMAGE_ANALYZE` 路由到的视觉 Provider，返回**文字结论**（不返回 base64）。
 *
 * 实现已下沉到 `@openliri/infra/media/vision/cloudVisionService`（视觉能力域唯一
 * 模型路由/映射/规范化/空结果守卫实现点，R49）；本文件只保留既有公共 API 兼容出口。
 */

export type { AnalyzeImageResult } from '@openliri/infra/media/vision/cloudVisionService';
export { analyzeImageBufferWithCloudVision as analyzeImageBuffer } from '@openliri/infra/media/vision/cloudVisionService';
