/**
 * media-audio 子能力包工具工厂（T4）。
 *
 * 只静态 import 音频子域模块；不拖入 image/video 代码。
 */

import type { Tool } from '@openliri/infra/utils/toolContract/Tool';
import { AudioPlayTool } from './AudioPlayTool';
import { MusicTool } from './MusicTool';
import { createMusicGenerateTool } from './MusicGenerateTool';
import { createTTSTool } from './TTSTool';
import { VoiceInputTool } from './VoiceInputTool/VoiceInputTool';

export function createMediaAudioPackTools(): Tool[] {
  return [
    new AudioPlayTool(),
    new MusicTool(),
    createMusicGenerateTool(),
    createTTSTool(),
    new VoiceInputTool(),
  ];
}
