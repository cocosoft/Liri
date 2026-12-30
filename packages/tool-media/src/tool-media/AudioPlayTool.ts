import { TOOL_NAME_CONSTANTS } from '@openliri/infra/constants';
/**
 * AudioPlayTool
 * AI 可调用的音频播放工具 — 在聊天中直接播放音频
 *
 * 参数: audios (string[]) — 音频路径或 URL 列表
 * 输出: { audios: DisplayAudio[] } — 前端渲染音频播放器
 */
import { getLogger } from '@openliri/infra/monitoring';
import { BaseTool } from '@openliri/tool-base';
import {
  ToolResult,
  ToolUseContext,
  ToolParam,
  ToolTag,
} from '@openliri/infra/utils/toolContract';
import { AudioUrlHelper } from './AudioUrlHelper';
import { statSync } from 'fs';
import path from 'path';
import { resolveMediaDir } from '@openliri/infra/environment';
import { resolveAccessibleMediaUrl } from './MediaUrlResolver';

const logger = getLogger('tools:audioPlay');

export interface DisplayAudio {
  url: string;
  name: string;
  size?: number;
  originalPath: string;
}

export interface AudioPlayOutput {
  audios: DisplayAudio[];
  count: number;
}

/**
 * U-03（2026-10-19）：`audio_play` 的**模型可见出参结构**（JSON Schema），
 * 与 `AudioPlayOutput` 逐字段对齐（失败分支无 `data` 载荷）。
 */
const AUDIO_PLAY_OUTPUT_JSON_SCHEMA: Record<string, unknown> = {
  type: 'object',
  properties: {
    audios: {
      type: 'array',
      description: '可播放的音频列表',
      items: {
        type: 'object',
        properties: {
          url: { type: 'string', description: '可访问的播放地址' },
          name: { type: 'string', description: '音频名称' },
          size: { type: 'number', description: '文件大小（字节）' },
          originalPath: {
            type: 'string',
            description: '原始路径或 URL（入参回显）',
          },
        },
        required: ['url', 'name', 'originalPath'],
      },
    },
    count: { type: 'number', description: '有效音频数量' },
  },
  required: ['audios', 'count'],
};

export class AudioPlayTool extends BaseTool {
  name = TOOL_NAME_CONSTANTS.audio_play;

  override tags = [ToolTag.READ];

  description =
    'Play audio files directly in the chat conversation. MUST call this after generating music/audio with music_generate to let users listen. ' +
    'Users cannot open file paths themselves — audio is only playable when you use this tool. ' +
    'Accepts local file paths or URLs. Supports audio playback with controls.';

  /** U-03（2026-10-19）：模型可见出参结构（audios/count） */
  override outputJsonSchema = AUDIO_PLAY_OUTPUT_JSON_SCHEMA;

  params: ToolParam[] = [
    {
      name: 'audios',
      type: 'array',
      description:
        'Array of audio file paths or URLs to play. ' +
        'e.g. ["/path/to/music.mp3", "https://example.com/audio.wav"]',
      required: true,
      items: {
        type: 'string',
        description: '音频文件路径或 URL',
      },
    },
  ];

  async execute(
    params: { audios: string[] },
    _context: ToolUseContext
  ): Promise<ToolResult<AudioPlayOutput>> {
    const { audios } = params;

    if (!Array.isArray(audios) || audios.length === 0) {
      return {
        failureKind: 'tool_error',
        success: false,
        error: 'audios 参数必须是非空数组',
      };
    }

    const displayAudios: DisplayAudio[] = [];

    for (const input of audios) {
      if (typeof input !== 'string' || !input.trim()) {
        continue;
      }

      const trimmed = input.trim();

      if (/^(?:https?:\/\/|data:|blob:|\/\/)/i.test(trimmed)) {
        // #2297：data: URI 不按 / 切分，避免名称变成 base64 载荷
        let name: string;
        if (/^data:/i.test(trimmed)) {
          const mime = trimmed.slice(5).split(/[;,]/)[0];
          const subtype = mime.includes('/') ? mime.split('/')[1] : '';
          name = `embedded.${subtype ? subtype.replace(/[^a-z0-9.+-]/gi, '') : 'audio'}`;
        } else {
          const urlParts = trimmed.split('/');
          name = urlParts[urlParts.length - 1]?.split('?')[0] || 'audio';
        }
        displayAudios.push({
          url: trimmed,
          name,
          originalPath: trimmed,
        });
        continue;
      }

      const resolvedPath = path.resolve(trimmed);
      let fileStat: ReturnType<typeof statSync>;
      try {
        fileStat = statSync(resolvedPath);
      } catch {
        logger.warn('音频文件不存在或不可访问，跳过', { path: resolvedPath });
        continue;
      }
      // Issue #1174：仅接受常规文件且扩展名属于音频白名单，
      // 避免任意本地文件/目录被复制进可静态访问的 imported/ 目录。
      if (
        !fileStat.isFile() ||
        !AudioUrlHelper.looksLikeAudioPath(resolvedPath)
      ) {
        logger.warn('不是受支持的音频文件，跳过', { path: resolvedPath });
        continue;
      }

      // 2026-08-12 统一修复：按文件实际位置生成可访问 URL（音频库内直接映射，非安全根复制到音频库 imported/）
      const displayUrl = resolveAccessibleMediaUrl(resolvedPath, {
        mediaRoot: path.join(resolveMediaDir(), 'audio'),
        mediaPrefix: '/v1/audio/static/',
      });
      const name =
        AudioUrlHelper.extractFilename(resolvedPath) ||
        resolvedPath.split(/[\\/]/).pop() ||
        'audio';

      displayAudios.push({
        url: displayUrl,
        name,
        size: fileStat.size,
        originalPath: resolvedPath,
      });
    }

    if (displayAudios.length === 0) {
      return {
        failureKind: 'not_found',
        success: false,
        error: '没有有效的音频可播放（文件不存在或路径无效）',
      };
    }

    logger.info(`播放 ${displayAudios.length} 个音频`, {
      count: displayAudios.length,
    });

    return {
      success: true,
      data: {
        audios: displayAudios,
        count: displayAudios.length,
      },
    };
  }
}
