import { TOOL_NAME_CONSTANTS } from '@openliri/infra/constants';
/**
 * TTSTool 语音合成工具（Text-to-Speech）
 * 让 Agent 将文本转换为语音输出
 *
 * 实际调用 voiceService → TTS Provider → PCMAudioPlayer 完整链路。
 * 同步维护 speak 队列，避免多轮会话冲突。
 */
import { getLogger, getOTelTracing } from '@openliri/infra/monitoring';
import { handleError } from '@openliri/infra/error';
import { BaseTool } from '@openliri/tool-base';
import type {
  ToolParam,
  ToolResult,
  ToolUseContext,
} from '@openliri/infra/utils/toolContract';
import voiceService, {
  TTSRegistry,
  EdgeTTSProvider,
  type TTSVoice,
} from '@openliri/service/services/voice';
import { configManager } from '@openliri/infra/config';
import { globalEventBus } from '@openliri/kernel';
import type { EventSubscription } from '@openliri/kernel';
import { parse, join, resolve, relative, isAbsolute, dirname } from 'path';
import { sanitizeFileName } from '@openliri/service/services/file/fileNaming';
import { sanitizeForSpeech } from './speechSanitizer';

const logger = getLogger('tools:tts');

/** 保存文件扩展名 → 合成目标格式（与 VoiceService.synthesizeSpeech 契约对齐） */
function formatFromExtension(
  ext: string
): 'wav' | 'mp3' | 'opus' | 'pcm16' | undefined {
  switch (ext.replace(/^\./, '').toLowerCase()) {
    case 'wav':
      return 'wav';
    case 'mp3':
      return 'mp3';
    case 'opus':
    case 'ogg':
      return 'opus';
    case 'pcm':
    case 'pcm16':
      return 'pcm16';
    default:
      return undefined;
  }
}

/**
 * 令牌桶限流
 * 用于控制 TTS 调用频率，防止短时间内过量请求。
 */
class TokenBucket {
  private tokens: number;
  private lastRefill: number;

  /**
   * @param maxTokens 桶容量上限
   * @param refillRate 每秒补充的令牌数
   */
  constructor(
    private readonly maxTokens: number,
    private readonly refillRate: number
  ) {
    this.tokens = maxTokens;
    this.lastRefill = Date.now();
  }

  /**
   * 消耗一个令牌
   * 如果没有足够令牌，等待直到补充
   */
  async consume(): Promise<void> {
    this.refill();
    if (this.tokens >= 1) {
      this.tokens -= 1;
      return;
    }
    // 等待足够的令牌补充
    const waitMs = Math.ceil(1000 / this.refillRate);
    await new Promise((resolve) => setTimeout(resolve, waitMs));
    this.refill();
    if (this.tokens >= 1) {
      this.tokens -= 1;
    }
  }

  /** 补充令牌 */
  private refill(): void {
    const now = Date.now();
    const elapsed = (now - this.lastRefill) / 1000;
    if (elapsed <= 0) return;
    this.tokens = Math.min(
      this.maxTokens,
      this.tokens + elapsed * this.refillRate
    );
    this.lastRefill = now;
  }
}

interface TTSInput {
  action: 'speak' | 'list-voices' | 'save';
  text?: string;
  voice?: string;
  language?: string;
  speed?: number;
  filename?: string;
}

/** 从 TTSRegistry 动态汇总可用音色；未注册时回退默认 Edge 音色 */
function getAvailableVoices(): TTSVoice[] {
  const voices: TTSVoice[] = [];
  const seen = new Set<string>();
  for (const name of TTSRegistry.getProviderNames()) {
    const provider = TTSRegistry.getProvider(name);
    if (!provider) continue;
    for (const voice of provider.getVoices()) {
      if (seen.has(voice.id)) continue;
      seen.add(voice.id);
      voices.push(voice);
    }
  }
  if (voices.length === 0) {
    for (const voice of new EdgeTTSProvider().getVoices()) {
      if (seen.has(voice.id)) continue;
      seen.add(voice.id);
      voices.push(voice);
    }
  }
  return voices;
}

/**
 * U-03（2026-10-19）：`tts` 的**模型可见出参结构**（JSON Schema）。
 *
 * 出口随 action 分三类：
 * - `voices`：`{ voices[], count }`；
 * - `save`：`{ filename, voice, language, textLength, audioDurationSec }`；
 * - `speak`：`{ voice, language, textLength, speed }`。
 * ⇒ 不设根级 required。
 */
const TTS_OUTPUT_JSON_SCHEMA: Record<string, unknown> = {
  type: 'object',
  properties: {
    voices: {
      type: 'array',
      description: '可用音色列表（voices 分支）',
      items: {
        type: 'object',
        properties: {
          id: { type: 'string', description: '音色 ID' },
          name: { type: 'string', description: '音色名称' },
          language: { type: 'string', description: '语言代码' },
          gender: { type: 'string', description: '性别' },
        },
        required: ['id', 'name', 'language', 'gender'],
      },
    },
    count: { type: 'number', description: '音色数量（voices 分支）' },
    filename: { type: 'string', description: '保存的音频文件名（save 分支）' },
    voice: { type: 'string', description: '实际使用的音色（save/speak 分支）' },
    language: {
      type: 'string',
      description: '实际使用的语言（save/speak 分支）',
    },
    textLength: {
      type: 'number',
      description: '可朗读文本长度（sanitized 后，save/speak 分支）',
    },
    originalTextLength: {
      type: 'number',
      description: '调用方传入的原始文本长度（save/speak 分支）',
    },
    omittedCount: {
      type: 'number',
      description: '因不适合朗读而被省略/改写的片段数量（save/speak 分支）',
    },
    omitted: {
      type: 'array',
      description: '省略片段回执（kind + preview）',
      items: {
        type: 'object',
        properties: {
          kind: { type: 'string' },
          preview: { type: 'string' },
        },
        required: ['kind', 'preview'],
      },
    },
    audioDurationSec: {
      type: 'number',
      description: '估算音频时长（秒，save 分支）',
    },
    speed: { type: 'number', description: '语速倍数（speak 分支）' },
  },
};

export class TTSTool extends BaseTool<Record<string, unknown>> {
  name = TOOL_NAME_CONSTANTS.tts;
  description =
    'Convert text to speech using neural voices. Supports multiple languages and voices for generating spoken audio output.';

  /** U-03（2026-10-19）：模型可见出参结构（按 action 分支） */
  override outputJsonSchema = TTS_OUTPUT_JSON_SCHEMA;
  /** TTS 调用限流器（默认每秒 10 次，桶容量 20） */
  private tokenBucket = new TokenBucket(20, 10);

  /** 当前是否正在合成 */
  private isSynthesizing = false;

  /**
   * 人设解析结果缓存（方案 6：订阅驱动缓存）
   * 键为人设 ID，值为解析后的语音/语速等配置
   * 配置变更时主动失效对应 key，无需 TTL
   */
  private personaCache = new Map<string, unknown>();
  /** 配置变更订阅句柄 */
  private configSubscription: EventSubscription | null = null;

  /**
   * 初始化缓存（注册配置变更监听）
   * 监听 config:tts:changed 事件，配置变更时精准失效对应 key
   */
  initCache(): void {
    this.configSubscription = globalEventBus.subscribe(
      'config:tts:changed',
      (event: any) => {
        const personaId = event?.payload?.personaId;
        if (personaId) {
          this.personaCache.delete(personaId);
        } else {
          this.personaCache.clear();
        }
      }
    );
  }

  /**
   * 销毁缓存和订阅
   * 清理缓存并取消配置变更监听，防止内存泄漏
   */
  dispose(): void {
    this.configSubscription?.unsubscribe();
    this.personaCache.clear();
  }

  params: ToolParam[] = [
    {
      name: 'action',
      type: 'string',
      description:
        'Action: speak (generate speech), list-voices (available voices), save (save to file)',
      required: true,
      enum: ['speak', 'list-voices', 'save'],
    },
    {
      name: 'text',
      type: 'string',
      description: 'Text to convert to speech (required for speak/save)',
      required: false,
    },
    {
      name: 'voice',
      type: 'string',
      description: 'Voice ID to use (default: zh-CN-XiaoxiaoNeural)',
      required: false,
    },
    {
      name: 'language',
      type: 'string',
      description: 'Language code (e.g., zh-CN, en-US, ja-JP)',
      required: false,
    },
    {
      name: 'speed',
      type: 'number',
      description: 'Speech speed (0.5 to 2.0, default: 1.0)',
      required: false,
      minimum: 0.5,
      maximum: 2.0,
    },
    {
      name: 'filename',
      type: 'string',
      description: 'Output audio filename (required for save action)',
      required: false,
    },
  ];

  override aliases = ['speak', 'text-to-speech', 'speech'];
  override searchHint = 'Convert text to speech audio';

  async execute(
    input: Record<string, unknown>,
    context: ToolUseContext
  ): Promise<ToolResult> {
    const otel = getOTelTracing();
    return otel.wrap(
      {
        name: 'tool.tts.execute',
        attributes: {
          action: String(input.action ?? 'unknown'),
          textLength: typeof input.text === 'string' ? input.text.length : 0,
        },
      },
      // 返回类型显式标注：让各分支的 `failureKind` 字面量保持窄类型（否则并集被拓宽成 string）
      async (): Promise<ToolResult> => {
        try {
          let voiceDisabled = false;
          try {
            voiceDisabled =
              configManager.getGlobalConfig().voiceEnabled === false;
          } catch {
            // @ignore-catch — 配置读取失败时默认语音未禁用
            voiceDisabled = false;
          }
          if (voiceDisabled) {
            return {
              failureKind: 'tool_error',
              success: false,
              error: 'Voice mode is disabled. Run /voice enable first.',
            };
          }

          const { action, text, voice, language, speed, filename } =
            input as unknown as TTSInput;

          const validActions = ['speak', 'list-voices', 'save'];
          if (!action || !validActions.includes(action)) {
            logger.warn('TTSTool · 无效操作', { action });
            return {
              failureKind: 'tool_error',
              success: false,
              error: `action must be one of: ${validActions.join(', ')}`,
            };
          }

          logger.info('TTSTool · 执行', { action, voice, language, speed });
          switch (action) {
            case 'list-voices': {
              const voices = getAvailableVoices();
              return {
                success: true,
                data: {
                  voices,
                  count: voices.length,
                },
                output: `Available voices (${voices.length}):\n${voices
                  .map(
                    (v) =>
                      `  - ${v.id} (${v.name}, ${v.language}, ${v.gender ?? 'unknown'})`
                  )
                  .join('\n')}`,
              };
            }

            case 'speak':
            case 'save': {
              if (!text || typeof text !== 'string') {
                logger.warn('TTSTool · 缺少文本内容');
                return {
                  failureKind: 'tool_error',
                  success: false,
                  error: 'text is required and must be a string',
                };
              }

              const sanitized = sanitizeForSpeech(text);
              const speakableText = sanitized.speakable;
              if (!speakableText) {
                logger.warn('TTSTool · 无可朗读文本', {
                  action,
                  originalLength: text.length,
                });
                return {
                  failureKind: 'tool_error',
                  success: false,
                  error:
                    'text contains no speakable content after sanitization',
                };
              }

              const selectedVoice = voice || 'zh-CN-XiaoxiaoNeural';
              const availableVoices = getAvailableVoices();
              const validVoiceIds = availableVoices.map((v) => v.id);
              if (!validVoiceIds.includes(selectedVoice)) {
                logger.warn('TTSTool · 无效语音', { selectedVoice });
                return {
                  failureKind: 'tool_error',
                  success: false,
                  error: `Invalid voice "${selectedVoice}". Use list-voices to see available voices.`,
                };
              }

              const lang =
                language || selectedVoice.split('-').slice(0, 2).join('-');
              // Issue #1581：0 不能当 falsy 回退默认；NaN/非数值不能绕过范围校验
              const rawSpeed: unknown = speed ?? 1.0;
              if (
                typeof rawSpeed !== 'number' ||
                !Number.isFinite(rawSpeed) ||
                rawSpeed < 0.5 ||
                rawSpeed > 2.0
              ) {
                logger.warn('TTSTool · 语速非法或超出范围', {
                  speed: rawSpeed,
                });
                return {
                  failureKind: 'tool_error',
                  success: false,
                  error: 'speed must be between 0.5 and 2.0',
                };
              }
              const spd = rawSpeed;

              if (this.isSynthesizing) {
                logger.warn('TTSTool · 正在合成中，拒绝并发请求');
                return {
                  failureKind: 'tool_error',
                  success: false,
                  error: 'A TTS synthesis is already in progress. Please wait.',
                };
              }
              // Issue #1588：检查与置位必须同步完成于任何 await 之前；finally 统一复位
              this.isSynthesizing = true;
              try {
                // 令牌桶限流 — 必须在 speak 调用之前，否则限流不生效
                await this.tokenBucket.consume();

                if (action === 'save') {
                  if (!filename) {
                    logger.warn('TTSTool · 缺少文件名');
                    return {
                      failureKind: 'tool_error',
                      success: false,
                      error: 'filename is required for save action',
                    };
                  }

                  // 清理文件名中的非法字符（含全角符号），保留路径结构
                  // filename 可能是完整路径或仅文件名，分离后只清理文件名部分
                  const pathInfo = parse(filename);
                  const safeFilename = pathInfo.dir
                    ? join(
                        pathInfo.dir,
                        sanitizeFileName(pathInfo.name) + pathInfo.ext
                      )
                    : sanitizeFileName(pathInfo.name) + pathInfo.ext;
                  // 路径守卫：只允许写入当前工作目录（或上下文 cwd）内
                  const workspaceRoot = resolve(
                    context?.options?.cwd || process.cwd()
                  );
                  const targetPath = resolve(workspaceRoot, safeFilename);
                  const rel = relative(workspaceRoot, targetPath);
                  if (rel.startsWith('..') || isAbsolute(rel)) {
                    logger.warn('TTSTool · 拒绝写入工作区外路径', {
                      filename,
                      workspaceRoot,
                    });
                    return {
                      failureKind: 'tool_error',
                      success: false,
                      error: `filename must be within the workspace: ${workspaceRoot}`,
                    };
                  }

                  const targetFormat = formatFromExtension(pathInfo.ext);
                  if (pathInfo.ext && !targetFormat) {
                    logger.warn('TTSTool · 不支持的保存音频格式', {
                      filename,
                      ext: pathInfo.ext,
                    });
                    return {
                      failureKind: 'tool_error',
                      success: false,
                      error: `Unsupported audio format "${pathInfo.ext}". Supported: .wav, .mp3, .opus, .ogg, .pcm`,
                    };
                  }

                  try {
                    logger.info('TTSTool · 语音保存', {
                      filename: safeFilename,
                      voice: selectedVoice,
                    });

                    // 通过 voiceService.synthesizeSpeech 获取音频数据（透传音色/语速/目标格式）
                    const audioBuffer = await voiceService.synthesizeSpeech(
                      speakableText,
                      targetFormat,
                      { voice: selectedVoice, speed: spd }
                    );

                    if (!audioBuffer) {
                      return {
                        failureKind: 'tool_error',
                        success: false,
                        error: 'TTS synthesis returned no audio data',
                      };
                    }

                    // 使用 fs 保存文件（Issue #1597：确保输出父目录存在）
                    const { mkdir, writeFile } = await import('fs/promises');
                    await mkdir(dirname(targetPath), { recursive: true });
                    await writeFile(targetPath, audioBuffer);

                    return {
                      success: true,
                      data: {
                        filename: targetPath,
                        voice: selectedVoice,
                        language: lang,
                        textLength: speakableText.length,
                        originalTextLength: text.length,
                        omittedCount: sanitized.omitted.length,
                        omitted: sanitized.omitted,
                        audioDurationSec: Math.round(speakableText.length / 15),
                      },
                      output:
                        `Speech saved to "${targetPath}". Voice: ${selectedVoice}.` +
                        (sanitized.omitted.length > 0
                          ? ` (${sanitized.omitted.length} part(s) omitted from speech)`
                          : ''),
                    };
                  } catch (error) {
                    const errorMsg =
                      error instanceof Error ? error.message : String(error);
                    void handleError(error, {
                      module: 'tools:tts',
                      action: 'save',
                      context: { filename: targetPath, voice: selectedVoice },
                    });
                    return {
                      failureKind: 'tool_error',
                      success: false,
                      error: `TTS save failed: ${errorMsg}`,
                    };
                  }
                }

                // speak 分支 — 真实调用 voiceService
                try {
                  logger.info('TTSTool · 语音生成', {
                    voice: selectedVoice,
                    speed: spd,
                    textLength: speakableText.length,
                  });

                  await voiceService.speak({
                    text: speakableText,
                    voice: selectedVoice,
                    speed: spd,
                  });

                  return {
                    success: true,
                    data: {
                      voice: selectedVoice,
                      language: lang,
                      textLength: speakableText.length,
                      originalTextLength: text.length,
                      omittedCount: sanitized.omitted.length,
                      omitted: sanitized.omitted,
                      speed: spd,
                    },
                    output:
                      `Spoken ${speakableText.length} characters. Voice: ${selectedVoice}, Language: ${lang}, Speed: ${spd}x.` +
                      (sanitized.omitted.length > 0
                        ? ` (${sanitized.omitted.length} part(s) omitted from speech)`
                        : ''),
                  };
                } catch (error) {
                  const errorMsg =
                    error instanceof Error ? error.message : String(error);
                  void handleError(error, {
                    module: 'tools:tts',
                    action: 'speak',
                    context: {
                      voice: selectedVoice,
                      speed: spd,
                      textLength: text.length,
                    },
                  });
                  return {
                    failureKind: 'tool_error',
                    success: false,
                    error: `TTS synthesis failed: ${errorMsg}`,
                  };
                }
              } finally {
                this.isSynthesizing = false;
              }
            }

            default:
              return {
                success: false,
                failureKind: 'tool_error',
                error: `Unhandled action: ${action}`,
              };
          }
        } catch (error) {
          const errorMsg =
            error instanceof Error ? error.message : String(error);
          void handleError(error, {
            module: 'tools:tts',
            action: 'execute',
          });
          return {
            failureKind: 'tool_error',
            success: false,
            error: `TTS tool failed: ${errorMsg}`,
          };
        }
      }
    )();
  }
}

export function createTTSTool(): TTSTool {
  return new TTSTool();
}
