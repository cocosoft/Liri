/**
 * media-mcp 工具目录与执行适配（T4）。
 *
 * 按子域（image/video/audio）只暴露本域工具；产物落工作区路径，不返回 base64。
 */

import { copyFileSync, existsSync, mkdirSync, statSync } from 'node:fs';
import { basename, isAbsolute, resolve } from 'node:path';
import type {
  CallToolResult,
  Tool as McpToolDefinition,
} from '@modelcontextprotocol/sdk/types.js';

export const MEDIA_MCP_DOMAINS = ['image', 'video', 'audio'] as const;
export type MediaMcpDomain = (typeof MEDIA_MCP_DOMAINS)[number];

interface MediaToolSpec {
  name: string;
  domain: MediaMcpDomain;
  description: string;
  params: readonly {
    name: string;
    type: string;
    description: string;
    required?: boolean;
    enum?: readonly string[];
  }[];
}

const MAX_DESCRIPTION_CHARS = 800;

const SPECS: readonly MediaToolSpec[] = [
  // image domain
  {
    name: 'image',
    domain: 'image',
    description:
      'Edit an existing local image (resize/crop/rotate/convert/watermark/adjust) and write result to a workspace path.',
    params: [
      {
        name: 'action',
        type: 'string',
        description: 'Operation',
        enum: ['resize', 'crop', 'rotate', 'convert', 'watermark', 'adjust'],
      },
      {
        name: 'input',
        type: 'string',
        description: 'Input image path',
        required: true,
      },
      {
        name: 'output',
        type: 'string',
        description: 'Output image path',
        required: true,
      },
    ],
  },
  {
    name: 'image_generate',
    domain: 'image',
    description:
      'Generate an image from a prompt via configured provider and save it to a workspace path.',
    params: [
      {
        name: 'prompt',
        type: 'string',
        description: 'Image generation prompt',
        required: true,
      },
      {
        name: 'size',
        type: 'string',
        description: 'Output size, e.g. 1024x1024',
      },
      {
        name: 'model',
        type: 'string',
        description: 'Model ref (configured by host/DB)',
      },
      {
        name: 'output',
        type: 'string',
        description: 'Output path or directory',
      },
    ],
  },
  {
    name: 'image_analysis',
    domain: 'image',
    description:
      'Analyze a local image or public image URL (vision/OCR). Prefer local file paths.',
    params: [
      {
        name: 'inputPath',
        type: 'string',
        description: 'Local image path',
        required: true,
      },
      { name: 'prompt', type: 'string', description: 'Analysis question' },
    ],
  },
  {
    name: 'image_svg_generate',
    domain: 'image',
    description:
      'Generate or convert an SVG image file into a workspace artifact path.',
    params: [
      {
        name: 'prompt',
        type: 'string',
        description: 'SVG description',
        required: true,
      },
      { name: 'output', type: 'string', description: 'Output SVG path' },
    ],
  },
  {
    name: 'image_display',
    domain: 'image',
    description:
      'Display an image artifact by path (host renders it; no base64 inline).',
    params: [
      {
        name: 'imagePath',
        type: 'string',
        description: 'Image path',
        required: true,
      },
      { name: 'caption', type: 'string', description: 'Optional caption' },
    ],
  },
  {
    name: 'media_image_convert',
    domain: 'image',
    description:
      'Convert image format (png/jpg/webp/svg/bmp) to a workspace output file.',
    params: [
      {
        name: 'input',
        type: 'string',
        description: 'Input image path',
        required: true,
      },
      {
        name: 'output',
        type: 'string',
        description: 'Output image path',
        required: true,
      },
      { name: 'format', type: 'string', description: 'Target format' },
    ],
  },
  {
    name: 'media_image_resize',
    domain: 'image',
    description: 'Resize an image to target dimensions.',
    params: [
      {
        name: 'input',
        type: 'string',
        description: 'Input image path',
        required: true,
      },
      {
        name: 'output',
        type: 'string',
        description: 'Output image path',
        required: true,
      },
      { name: 'width', type: 'number', description: 'Target width' },
      { name: 'height', type: 'number', description: 'Target height' },
    ],
  },
  {
    name: 'media_image_crop',
    domain: 'image',
    description: 'Crop an image region to a workspace output file.',
    params: [
      {
        name: 'input',
        type: 'string',
        description: 'Input image path',
        required: true,
      },
      {
        name: 'output',
        type: 'string',
        description: 'Output image path',
        required: true,
      },
      { name: 'x', type: 'number', description: 'Left offset' },
      { name: 'y', type: 'number', description: 'Top offset' },
      { name: 'width', type: 'number', description: 'Crop width' },
      { name: 'height', type: 'number', description: 'Crop height' },
    ],
  },
  {
    name: 'media_image_rotate',
    domain: 'image',
    description: 'Rotate an image by degrees and save to workspace.',
    params: [
      {
        name: 'input',
        type: 'string',
        description: 'Input image path',
        required: true,
      },
      {
        name: 'output',
        type: 'string',
        description: 'Output image path',
        required: true,
      },
      { name: 'angle', type: 'number', description: 'Rotation angle' },
    ],
  },
  {
    name: 'media_image_watermark',
    domain: 'image',
    description: 'Add a text watermark to an image and save to workspace.',
    params: [
      {
        name: 'input',
        type: 'string',
        description: 'Input image path',
        required: true,
      },
      {
        name: 'output',
        type: 'string',
        description: 'Output image path',
        required: true,
      },
      { name: 'text', type: 'string', description: 'Watermark text' },
    ],
  },
  {
    name: 'media_image_adjust',
    domain: 'image',
    description: 'Adjust image brightness/contrast/saturation/gamma.',
    params: [
      {
        name: 'input',
        type: 'string',
        description: 'Input image path',
        required: true,
      },
      {
        name: 'output',
        type: 'string',
        description: 'Output image path',
        required: true,
      },
      { name: 'brightness', type: 'number', description: 'Brightness delta' },
      { name: 'contrast', type: 'number', description: 'Contrast delta' },
      { name: 'saturation', type: 'number', description: 'Saturation delta' },
    ],
  },
  {
    name: 'media_info',
    domain: 'image',
    description:
      'Read media metadata (dimensions/duration/format) from a workspace file.',
    params: [
      {
        name: 'filePath',
        type: 'string',
        description: 'Media path',
        required: true,
      },
    ],
  },
  {
    name: 'media_qr_generate',
    domain: 'image',
    description: 'Generate a QR code image into a workspace path.',
    params: [
      {
        name: 'content',
        type: 'string',
        description: 'QR content',
        required: true,
      },
      {
        name: 'output',
        type: 'string',
        description: 'Output image path',
        required: true,
      },
    ],
  },
  {
    name: 'media_qr_decode',
    domain: 'image',
    description: 'Decode a QR code image from a workspace path.',
    params: [
      {
        name: 'input',
        type: 'string',
        description: 'QR image path',
        required: true,
      },
    ],
  },
  // video domain
  {
    name: 'video',
    domain: 'video',
    description:
      'Edit a video (trim/convert/rotate/watermark) into a workspace artifact path.',
    params: [
      { name: 'action', type: 'string', description: 'Operation' },
      {
        name: 'input',
        type: 'string',
        description: 'Input video path',
        required: true,
      },
      {
        name: 'output',
        type: 'string',
        description: 'Output video path',
        required: true,
      },
    ],
  },
  {
    name: 'video_generate',
    domain: 'video',
    description:
      'Generate a video from prompt/image via configured provider, saving artifact to workspace.',
    params: [
      {
        name: 'prompt',
        type: 'string',
        description: 'Video prompt',
        required: true,
      },
      {
        name: 'imagePath',
        type: 'string',
        description: 'Optional source image path',
      },
      { name: 'output', type: 'string', description: 'Output path' },
    ],
  },
  {
    name: 'video_analysis',
    domain: 'video',
    description: 'Analyze a local video file (frames/transcript/scenes).',
    params: [
      {
        name: 'inputPath',
        type: 'string',
        description: 'Video path',
        required: true,
      },
      { name: 'prompt', type: 'string', description: 'Analysis question' },
    ],
  },
  {
    name: 'video_display',
    domain: 'video',
    description: 'Display a video artifact by path.',
    params: [
      {
        name: 'videoPath',
        type: 'string',
        description: 'Video path',
        required: true,
      },
    ],
  },
  {
    name: 'camera',
    domain: 'video',
    description:
      'Capture camera list/snapshot/record (host approval required).',
    params: [
      { name: 'action', type: 'string', description: 'list/snapshot/record' },
    ],
  },
  {
    name: 'media_video_compress',
    domain: 'video',
    description: 'Compress a video file to workspace output with ffmpeg.',
    params: [
      {
        name: 'input',
        type: 'string',
        description: 'Input video path',
        required: true,
      },
      {
        name: 'output',
        type: 'string',
        description: 'Output video path',
        required: true,
      },
    ],
  },
  {
    name: 'media_video_extract_audio',
    domain: 'video',
    description: 'Extract audio track from a video into a workspace artifact.',
    params: [
      {
        name: 'input',
        type: 'string',
        description: 'Input video path',
        required: true,
      },
      {
        name: 'output',
        type: 'string',
        description: 'Output audio path',
        required: true,
      },
    ],
  },
  {
    name: 'media_video_extract_thumbnail',
    domain: 'video',
    description:
      'Extract a thumbnail image from a video into a workspace artifact.',
    params: [
      {
        name: 'input',
        type: 'string',
        description: 'Input video path',
        required: true,
      },
      {
        name: 'output',
        type: 'string',
        description: 'Output image path',
        required: true,
      },
    ],
  },
  // audio domain
  {
    name: 'audio_play',
    domain: 'audio',
    description: 'Play an audio artifact by path (host audio playback).',
    params: [
      {
        name: 'filePath',
        type: 'string',
        description: 'Audio path',
        required: true,
      },
    ],
  },
  {
    name: 'music',
    domain: 'audio',
    description: 'Generate or edit music into a workspace audio artifact.',
    params: [
      { name: 'prompt', type: 'string', description: 'Music prompt' },
      { name: 'output', type: 'string', description: 'Output audio path' },
    ],
  },
  {
    name: 'music_generate',
    domain: 'audio',
    description:
      'Generate music from prompt and write an audio file to workspace.',
    params: [
      {
        name: 'prompt',
        type: 'string',
        description: 'Music prompt',
        required: true,
      },
      { name: 'output', type: 'string', description: 'Output audio path' },
    ],
  },
  {
    name: 'tts',
    domain: 'audio',
    description:
      'Synthesize speech from text (voice/speed controls) into a workspace audio file.',
    params: [
      {
        name: 'text',
        type: 'string',
        description: 'Text to speak',
        required: true,
      },
      { name: 'voice', type: 'string', description: 'Voice id' },
      { name: 'speed', type: 'number', description: 'Speech speed' },
      { name: 'output', type: 'string', description: 'Output audio path' },
    ],
  },
  {
    name: 'voice_input',
    domain: 'audio',
    description: 'Record/transcribe voice input; host permission required.',
    params: [
      { name: 'action', type: 'string', description: 'record/transcribe' },
    ],
  },
];

function truncate(text: string): string {
  return text.length <= MAX_DESCRIPTION_CHARS
    ? text
    : `${text.slice(0, MAX_DESCRIPTION_CHARS - 1)}…`;
}

export function getMediaMcpToolDefinitions(
  domain: MediaMcpDomain
): McpToolDefinition[] {
  return SPECS.filter((spec) => spec.domain === domain).map((spec) => ({
    name: spec.name,
    description: truncate(spec.description),
    inputSchema: {
      type: 'object' as const,
      properties: Object.fromEntries(
        spec.params.map((p) => [
          p.name,
          {
            type: p.type,
            description: p.description,
            ...(p.enum ? { enum: [...p.enum] } : {}),
          },
        ])
      ),
      required: spec.params.filter((p) => p.required).map((p) => p.name),
    },
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
    },
  }));
}

type LiriTool = {
  execute: (
    input: Record<string, unknown>,
    context: never
  ) => Promise<Record<string, unknown>>;
};

async function createLiriTool(name: string): Promise<LiriTool> {
  switch (name) {
    case 'image': {
      const { ImageTool } = await import('@openliri/tool-media/ImageTool');
      return new ImageTool() as unknown as LiriTool;
    }
    case 'image_generate': {
      const { ImageGenerateTool } =
        await import('@openliri/tool-media/ImageGenerateTool/ImageGenerateTool');
      return new ImageGenerateTool() as unknown as LiriTool;
    }
    case 'image_analysis': {
      const { ImageAnalysisTool } =
        await import('@openliri/tool-media/ImageAnalysisTool');
      return new ImageAnalysisTool() as unknown as LiriTool;
    }
    case 'image_svg_generate': {
      const { ImageSvgTool } =
        await import('@openliri/tool-media/ImageSvgTool');
      return new ImageSvgTool() as unknown as LiriTool;
    }
    case 'image_display': {
      const { ImageDisplayTool } =
        await import('@openliri/tool-media/ImageDisplayTool');
      return new ImageDisplayTool() as unknown as LiriTool;
    }
    case 'media_image_convert': {
      const { createImageConvertTool } =
        await import('@openliri/tool-media/ImageConvertTool');
      return createImageConvertTool() as unknown as LiriTool;
    }
    case 'media_image_resize': {
      const { createImageResizeTool } =
        await import('@openliri/tool-media/ImageResizeTool');
      return createImageResizeTool() as unknown as LiriTool;
    }
    case 'media_image_crop': {
      const { createImageCropTool } =
        await import('@openliri/tool-media/ImageCropTool');
      return createImageCropTool() as unknown as LiriTool;
    }
    case 'media_image_rotate': {
      const { createImageRotateTool } =
        await import('@openliri/tool-media/ImageRotateTool');
      return createImageRotateTool() as unknown as LiriTool;
    }
    case 'media_image_watermark': {
      const { createImageWatermarkTool } =
        await import('@openliri/tool-media/ImageWatermarkTool');
      return createImageWatermarkTool() as unknown as LiriTool;
    }
    case 'media_image_adjust': {
      const { createImageAdjustTool } =
        await import('@openliri/tool-media/ImageAdjustTool');
      return createImageAdjustTool() as unknown as LiriTool;
    }
    case 'media_info': {
      const { createMediaInfoTool } =
        await import('@openliri/tool-media/MediaInfoTool');
      return createMediaInfoTool() as unknown as LiriTool;
    }
    case 'media_qr_generate': {
      const { createQRGenerateTool } =
        await import('@openliri/tool-media/QRGenerateTool');
      return createQRGenerateTool() as unknown as LiriTool;
    }
    case 'media_qr_decode': {
      const { createQRDecodeTool } =
        await import('@openliri/tool-media/QRDecodeTool');
      return createQRDecodeTool() as unknown as LiriTool;
    }
    case 'video': {
      const { VideoTool } = await import('@openliri/tool-media/VideoTool');
      return new VideoTool() as unknown as LiriTool;
    }
    case 'video_generate': {
      const { VideoGenerateTool } =
        await import('@openliri/tool-media/VideoGenerateTool/VideoGenerateTool');
      return new VideoGenerateTool() as unknown as LiriTool;
    }
    case 'video_analysis': {
      const { VideoAnalysisTool } =
        await import('@openliri/tool-media/VideoAnalysisTool');
      return new VideoAnalysisTool() as unknown as LiriTool;
    }
    case 'video_display': {
      const { VideoDisplayTool } =
        await import('@openliri/tool-media/VideoDisplayTool');
      return new VideoDisplayTool() as unknown as LiriTool;
    }
    case 'camera': {
      const { CameraTool } =
        await import('@openliri/tool-media/CameraTool/CameraTool');
      return new CameraTool() as unknown as LiriTool;
    }
    case 'media_video_compress': {
      const { createVideoCompressTool } =
        await import('@openliri/tool-media/VideoCompressTool');
      return createVideoCompressTool() as unknown as LiriTool;
    }
    case 'media_video_extract_audio': {
      const { createVideoExtractAudioTool } =
        await import('@openliri/tool-media/VideoExtractAudioTool');
      return createVideoExtractAudioTool() as unknown as LiriTool;
    }
    case 'media_video_extract_thumbnail': {
      const { createVideoExtractThumbnailTool } =
        await import('@openliri/tool-media/VideoExtractThumbnailTool');
      return createVideoExtractThumbnailTool() as unknown as LiriTool;
    }
    case 'audio_play': {
      const { AudioPlayTool } =
        await import('@openliri/tool-media/AudioPlayTool');
      return new AudioPlayTool() as unknown as LiriTool;
    }
    case 'music': {
      const { MusicTool } = await import('@openliri/tool-media/MusicTool');
      return new MusicTool() as unknown as LiriTool;
    }
    case 'music_generate': {
      const { createMusicGenerateTool } =
        await import('@openliri/tool-media/MusicGenerateTool');
      return createMusicGenerateTool() as unknown as LiriTool;
    }
    case 'tts': {
      const { createTTSTool } = await import('@openliri/tool-media/TTSTool');
      return createTTSTool() as unknown as LiriTool;
    }
    case 'voice_input': {
      const { VoiceInputTool } =
        await import('@openliri/tool-media/VoiceInputTool/VoiceInputTool');
      return new VoiceInputTool() as unknown as LiriTool;
    }
    default:
      throw new Error(`Unknown media tool: ${name}`);
  }
}

function isWithin(root: string, target: string): boolean {
  const resolvedRoot = resolve(root);
  const resolved = resolve(target);
  return (
    resolved === resolvedRoot ||
    resolved.startsWith(
      `${resolvedRoot}${process.platform === 'win32' ? '\\' : '/'}`
    )
  );
}

function normalizeArgs(
  args: Record<string, unknown>,
  workspaceRoot: string
): { args?: Record<string, unknown>; error?: string } {
  const out: Record<string, unknown> = { ...args };
  for (const [key, raw] of Object.entries(out)) {
    if (!/path|file|dir/iu.test(key) && key !== 'input' && key !== 'output')
      continue;
    if (typeof raw !== 'string' || raw.trim() === '') continue;
    const target = isAbsolute(raw) ? raw : resolve(workspaceRoot, raw);
    if (!isWithin(workspaceRoot, target)) {
      return { error: `Path escapes workspace root: ${raw}` };
    }
    out[key] = isAbsolute(raw) ? raw : target;
  }
  return { args: out };
}

function stripBinary(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stripBinary);
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [key, val] of Object.entries(value as Record<string, unknown>)) {
      if (
        /base64|imageData|audioData|image_data|audio_data|dataurl/iu.test(key)
      )
        continue;
      if (typeof val === 'string' && /^data:[^;]+;base64,/iu.test(val)) {
        out[key] = '<inline binary omitted>';
        continue;
      }
      out[key] = stripBinary(val);
    }
    return out;
  }
  return value;
}

function relocateArtifacts(
  data: unknown,
  workspaceRoot: string
): { data: unknown; pathMap: Map<string, string> } {
  const pathMap = new Map<string, string>();
  const rewrite = (value: unknown): unknown => {
    if (typeof value === 'string') return pathMap.get(value) ?? value;
    if (Array.isArray(value)) return value.map(rewrite);
    if (value && typeof value === 'object') {
      const out: Record<string, unknown> = {};
      for (const [key, val] of Object.entries(
        value as Record<string, unknown>
      )) {
        if (
          typeof val === 'string' &&
          /path|file/iu.test(key) &&
          isAbsolute(val) &&
          !isWithin(workspaceRoot, val) &&
          existsSync(val) &&
          statSync(val).isFile()
        ) {
          const destDir = resolve(workspaceRoot, 'artifacts');
          mkdirSync(destDir, { recursive: true });
          const dest = resolve(destDir, basename(val));
          if (!existsSync(dest)) copyFileSync(val, dest);
          pathMap.set(val, dest);
          out[key] = dest;
          continue;
        }
        out[key] = rewrite(val);
      }
      return out;
    }
    return value;
  };
  return { data: rewrite(data), pathMap };
}

export interface ExecuteMediaMcpOptions {
  workspaceRoot?: string;
  signal?: AbortSignal;
}

export async function executeMediaMcpTool(
  name: string,
  args: Record<string, unknown>,
  options: ExecuteMediaMcpOptions = {}
): Promise<CallToolResult> {
  const spec = SPECS.find((item) => item.name === name);
  if (!spec) {
    return {
      isError: true,
      content: [
        {
          type: 'text',
          text: JSON.stringify({
            ok: false,
            tool: name,
            error: `Unknown media tool: ${name}`,
            failureKind: 'invalid_tool',
          }),
        },
      ],
    };
  }
  const workspaceRoot = resolve(
    options.workspaceRoot ??
      process.env['MEDIA_MCP_WORKSPACE_ROOT'] ??
      process.cwd()
  );
  const normalized = normalizeArgs(args, workspaceRoot);
  if (normalized.error) {
    return {
      isError: true,
      content: [
        {
          type: 'text',
          text: JSON.stringify({
            ok: false,
            tool: name,
            error: normalized.error,
            failureKind: 'workspace_escape',
            retryable: false,
          }),
        },
      ],
    };
  }
  const safeArgs = normalized.args ?? args;
  const controller = new AbortController();
  if (options.signal) {
    if (options.signal.aborted) controller.abort();
    else
      options.signal.addEventListener('abort', () => controller.abort(), {
        once: true,
      });
  }
  const context = {
    sessionId: 'media-mcp',
    toolUseId: `media-mcp:${name}`,
    abortController: controller,
    options: { cwd: workspaceRoot },
    getAppState: () => ({}),
    setAppState: () => {},
  } as never;

  try {
    const tool = await createLiriTool(name);
    const result = (await tool.execute(safeArgs, context)) as {
      status?: string;
      success?: boolean;
      data?: unknown;
      output?: unknown;
      error?: unknown;
      errorOutput?: unknown;
      metadata?: { failureKind?: string };
    };
    const failed =
      result.status === 'failure' ||
      (result.status === undefined && result.success === false);
    if (failed) {
      const errorText =
        typeof result.error === 'string'
          ? result.error
          : typeof result.errorOutput === 'string'
            ? result.errorOutput
            : 'media tool execution failed';
      return {
        isError: true,
        content: [
          {
            type: 'text',
            text: JSON.stringify({
              ok: false,
              tool: name,
              error: errorText,
              failureKind: result.metadata?.failureKind ?? 'tool_failure',
              retryable: false,
            }),
          },
        ],
      };
    }
    const stripped = stripBinary(result.data ?? null);
    const relocated = relocateArtifacts(stripped, workspaceRoot);
    let output: unknown = stripBinary(result.output);
    if (typeof output === 'string') {
      let rewritten = output;
      for (const [from, to] of relocated.pathMap) {
        rewritten = rewritten.split(from).join(to);
      }
      output = rewritten;
    }
    return {
      content: [
        {
          type: 'text',
          text: JSON.stringify({
            ok: true,
            domain: spec.domain,
            tool: name,
            data: relocated.data,
            ...(output !== undefined ? { output } : {}),
          }),
        },
      ],
      structuredContent: {
        ok: true,
        domain: spec.domain,
        tool: name,
      },
    };
  } catch (error) {
    return {
      isError: true,
      content: [
        {
          type: 'text',
          text: JSON.stringify({
            ok: false,
            tool: name,
            error: error instanceof Error ? error.message : String(error),
            failureKind: 'exception',
            retryable: false,
          }),
        },
      ],
    };
  }
}
