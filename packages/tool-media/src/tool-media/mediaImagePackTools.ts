/**
 * media-image 子能力包工具工厂（T4）。
 *
 * 只静态 import 图像子域模块；不拖入 video/audio 代码。
 */

import type { Tool } from '@openliri/infra/utils/toolContract/Tool';
import { ImageTool } from './ImageTool';
import { ImageAnalysisTool } from './ImageAnalysisTool';
import { ImageSvgTool } from './ImageSvgTool';
import { ImageDisplayTool } from './ImageDisplayTool';
import { ImageGenerateTool } from './ImageGenerateTool/ImageGenerateTool';
import { createImageConvertTool } from './ImageConvertTool';
import { createImageResizeTool } from './ImageResizeTool';
import { createImageCropTool } from './ImageCropTool';
import { createImageRotateTool } from './ImageRotateTool';
import { createImageWatermarkTool } from './ImageWatermarkTool';
import { createImageAdjustTool } from './ImageAdjustTool';
import { createMediaInfoTool } from './MediaInfoTool';
import { createMediaDeleteTool } from './MediaDeleteTool';
import { createMediaDeleteBatchTool } from './MediaDeleteBatchTool';
import { createQRGenerateTool } from './QRGenerateTool';
import { createQRDecodeTool } from './QRDecodeTool';

export { ImageGenerateTool };

export function createMediaImagePackTools(): Tool[] {
  return [
    new ImageTool(),
    new ImageGenerateTool(),
    new ImageAnalysisTool(),
    new ImageSvgTool(),
    new ImageDisplayTool(),
    createImageConvertTool(),
    createImageResizeTool(),
    createImageCropTool(),
    createImageRotateTool(),
    createImageWatermarkTool(),
    createImageAdjustTool(),
    createMediaInfoTool(),
    createQRGenerateTool(),
    createQRDecodeTool(),
    createMediaDeleteTool(),
    createMediaDeleteBatchTool(),
  ];
}
