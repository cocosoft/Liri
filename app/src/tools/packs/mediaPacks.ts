/**
 * Media 能力包 manifest 与**按子域独立**动态加载器（T2/T4）。
 *
 * 每个 loader 只 import 自己子域的工具模块（subpath），不经过 `@openliri/tool-media`
 * barrel ⇒ 只启用 image 包不会加载 video/audio 代码。
 */

import { installImagePixelLimitResolverFor } from '../factories/imagePixelLimitResolver';
import type {
  CapabilityPackLoader,
  CapabilityPackManifest,
} from './types';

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
  skills: ['media-image'],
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
  skills: ['media-video'],
  risk: 'write',
  sidecars: ['ffmpeg'],
  mcpServer: 'media-video-mcp',
  moduleId: 'media',
  fallback: 'builtin',
  defaultIn: ['standard', 'full'],
};

export const MEDIA_AUDIO_PACK: CapabilityPackManifest = {
  id: 'media-audio',
  tools: [
    'audio_play',
    'music',
    'music_generate',
    'tts',
    'voice_input',
  ],
  skills: ['media-audio'],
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
  const { createMediaImagePackTools, ImageGenerateTool } = await import(
    '@openliri/tool-media/mediaImagePackTools'
  );
  installImagePixelLimitResolverFor(ImageGenerateTool);
  return { tools: createMediaImagePackTools() };
};

const loadMediaVideoPack: CapabilityPackLoader = async () => {
  const { createMediaVideoPackTools } = await import(
    '@openliri/tool-media/mediaVideoPackTools'
  );
  return { tools: createMediaVideoPackTools() };
};

const loadMediaAudioPack: CapabilityPackLoader = async () => {
  const { createMediaAudioPackTools } = await import(
    '@openliri/tool-media/mediaAudioPackTools'
  );
  return { tools: createMediaAudioPackTools() };
};

export const MEDIA_PACK_LOADERS: Readonly<
  Record<string, CapabilityPackLoader>
> = {
  'media-image': loadMediaImagePack,
  'media-video': loadMediaVideoPack,
  'media-audio': loadMediaAudioPack,
};
