/** media-mcp resources / prompts（T4）。 */

export const MEDIA_MCP_RESOURCES = [
  {
    uri: 'media://capabilities',
    name: 'Media capabilities and artifact contract',
    description:
      'Image/video/audio domains, sidecar requirements, and artifact path/no-base64 contract.',
    mimeType: 'application/json',
  },
] as const;

export const MEDIA_MCP_PROMPTS = [
  {
    name: 'media-generate',
    description: 'Guided workflow for generating/editing media artifacts.',
    arguments: [
      { name: 'domain', description: 'image/video/audio', required: true },
      { name: 'prompt', description: 'Creative brief', required: true },
    ],
  },
] as const;

export function readMediaResource(uri: string): string | null {
  if (uri !== 'media://capabilities') return null;
  return JSON.stringify(
    {
      domains: {
        image: [
          'image',
          'image_generate',
          'image_analysis',
          'image_svg_generate',
          'image_display',
          'media_image_*',
          'media_info',
          'media_qr_*',
        ],
        video: [
          'video',
          'video_generate',
          'video_analysis',
          'video_display',
          'camera',
          'media_video_*',
        ],
        audio: [
          'audio_play',
          'music',
          'music_generate',
          'tts',
          'voice_input',
        ],
      },
      sidecars: ['sharp', 'ffmpeg', 'local ASR/TTS engines (optional)'],
      credentials:
        'Cloud provider credentials stay in host/server credential store, never in tool schema.',
      artifacts:
        'Write outputs to host-approved workspace paths and return path references; no base64 inline.',
    },
    null,
    2
  );
}

export function buildMediaPrompt(
  name: string,
  args: Record<string, string | undefined>
): string | null {
  if (name !== 'media-generate') return null;
  return [
    `Domain: ${args.domain ?? 'image'}`,
    `Brief: ${args.prompt ?? '<prompt>'}`,
    'Generate or edit the media with the domain tools.',
    'Return artifact paths and metadata; never inline base64.',
  ].join('\n');
}
