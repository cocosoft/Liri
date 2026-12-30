/**
 * media-video 子能力包工具工厂（T4）。
 *
 * 只静态 import 视频子域模块；不拖入 image/audio 代码。
 */

import type { Tool } from '@openliri/infra/utils/toolContract/Tool';
import { VideoTool } from './VideoTool';
import { VideoAnalysisTool } from './VideoAnalysisTool';
import { VideoDisplayTool } from './VideoDisplayTool';
import { VideoGenerateTool } from './VideoGenerateTool/VideoGenerateTool';
import { CameraTool } from './CameraTool/CameraTool';
import { createVideoCompressTool } from './VideoCompressTool';
import { createVideoExtractAudioTool } from './VideoExtractAudioTool';
import { createVideoExtractThumbnailTool } from './VideoExtractThumbnailTool';

export function createMediaVideoPackTools(): Tool[] {
  return [
    new VideoTool(),
    new VideoAnalysisTool(),
    new VideoDisplayTool(),
    new VideoGenerateTool(),
    new CameraTool(),
    createVideoCompressTool(),
    createVideoExtractAudioTool(),
    createVideoExtractThumbnailTool(),
  ];
}
