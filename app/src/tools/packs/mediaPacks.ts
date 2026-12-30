/**
 * Media 能力包 manifest 与**按子域独立**动态加载器（T2/T4）。
 *
 * 每个 loader 只 import 自己子域的工具模块（subpath），不经过 `@openliri/tool-media`
 * barrel ⇒ 只启用 image 包不会加载 video/audio 代码。
 */

import { feature as buildFeature } from 'bun:bundle';
import { installImagePixelLimitResolverFor } from '../factories/imagePixelLimitResolver';
import { tryLoadMediaMcpTools } from './mediaMcpBridge';
import type { CapabilityPackLoader, CapabilityPackManifest } from './types';

export const MEDIA_IMAGE_PACK: CapabilityPackManifest = {
  id: 'media-image',
  tools: [
    'image',
    'image_analysis',
    'image_generate',
    'image_svg_generate',
    'image_display',
    'media_image_convert',
    'media_image_resize',
    'media_image_crop',
    'media_image_rotate',
    'media_image_watermark',
    'media_image_adjust',
    'media_info',
    'media_qr_generate',
    'media_qr_decode',
    'media_delete',
    'media_deleteBatch',
  ],
  // #2702：当前没有 media-image 技能，不声明不存在的技能
  skills: [],
  risk: 'write',
  npmDependencies: ['sharp'],
  sidecars: ['sharp'],
  mcpServer: 'media-image-mcp',
  moduleId: 'media',
  fallback: 'builtin',
  defaultIn: ['standard', 'full'],
};

export const MEDIA_VIDEO_PACK: CapabilityPackManifest = {
  id: 'media-video',
  tools: [
    'video',
    'video_analysis',
    'video_generate',
    'video_display',
    'camera',
    'media_video_compress',
    'media_video_extract_audio',
    'media_video_extract_thumbnail',
  ],
  // #2702：当前没有 media-video 技能，不声明不存在的技能
  skills: [],
  risk: 'write',
  sidecars: ['ffmpeg'],
  mcpServer: 'media-video-mcp',
  moduleId: 'media',
  fallback: 'builtin',
  defaultIn: ['standard', 'full'],
};

export const MEDIA_AUDIO_PACK: CapabilityPackManifest = {
  id: 'media-audio',
  tools: ['audio_play', 'music', 'music_generate', 'tts', 'voice_input'],
  // #2702：当前没有 media-audio 技能，不声明不存在的技能
  skills: [],
  risk: 'write',
  sidecars: ['ffmpeg'],
  mcpServer: 'media-audio-mcp',
  moduleId: 'media',
  fallback: 'builtin',
  defaultIn: ['standard', 'full'],
};

export const MEDIA_PACK_MANIFESTS: readonly CapabilityPackManifest[] = [
  MEDIA_IMAGE_PACK,
  MEDIA_VIDEO_PACK,
  MEDIA_AUDIO_PACK,
];

const loadMediaImagePack: CapabilityPackLoader = async () => {
  if (buildFeature('DROP_MEDIA')) return { tools: [] };
  const mcp = await tryLoadMediaMcpTools('image');
  if (mcp && mcp.tools.length > 0) {
    return { tools: mcp.tools, cleanup: mcp.cleanup, backend: 'mcp' };
  }
  const mod = buildFeature('DROP_MEDIA')
    ? null
    : await import('@openliri/tool-media/mediaImagePackTools');
  if (!mod) return { tools: [] };
  installImagePixelLimitResolverFor(mod.ImageGenerateTool);
  return {
    backend: 'builtin',
    degradedReason: 'mcp_unavailable',
    tools: mod.createMediaImagePackTools(),
  };
};

const loadMediaVideoPack: CapabilityPackLoader = async () => {
  if (buildFeature('DROP_MEDIA')) return { tools: [] };
  const mcp = await tryLoadMediaMcpTools('video');
  if (mcp && mcp.tools.length > 0) {
    return { tools: mcp.tools, cleanup: mcp.cleanup, backend: 'mcp' };
  }
  const mod = buildFeature('DROP_MEDIA')
    ? null
    : await import('@openliri/tool-media/mediaVideoPackTools');
  if (!mod) return { tools: [] };
  return {
    backend: 'builtin',
    degradedReason: 'mcp_unavailable',
    tools: mod.createMediaVideoPackTools(),
  };
};

const loadMediaAudioPack: CapabilityPackLoader = async () => {
  if (buildFeature('DROP_MEDIA')) return { tools: [] };
  const mcp = await tryLoadMediaMcpTools('audio');
  if (mcp && mcp.tools.length > 0) {
    return { tools: mcp.tools, cleanup: mcp.cleanup, backend: 'mcp' };
  }
  const mod = buildFeature('DROP_MEDIA')
    ? null
    : await import('@openliri/tool-media/mediaAudioPackTools');
  if (!mod) return { tools: [] };
  return {
    backend: 'builtin',
    degradedReason: 'mcp_unavailable',
    tools: mod.createMediaAudioPackTools(),
  };
};

export const MEDIA_PACK_LOADERS: Readonly<
  Record<string, CapabilityPackLoader>
> = {
  'media-image': loadMediaImagePack,
  'media-video': loadMediaVideoPack,
  'media-audio': loadMediaAudioPack,
};
