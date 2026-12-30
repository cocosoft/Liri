/**
 * 语音输入工具
 */

import { existsSync, statSync } from 'fs';
import { readFile } from 'fs/promises';

/** 单次录音最大 PCM16 字节数（5 分钟 @16kHz mono 16bit） */
export const MAX_RECORDING_BYTES = 5 * 60 * 16000 * 2;
/** 单文件转写最大字节数（100MB） */
export const MAX_TRANSCRIBE_FILE_BYTES = 100 * 1024 * 1024;
import { isAbsolute } from 'path';
import { getLogger } from '@openliri/infra/monitoring';
import { handleError } from '@openliri/infra/error';
import { configManager } from '@openliri/infra/config';
import {
  Tool,
  ToolInfo,
  ToolTag,
  ToolValidationResult,
} from '@openliri/infra/utils/toolContract/Tool';
import {
  ToolResult,
  ToolExecutionStatus,
} from '@openliri/infra/utils/toolContract/ToolResult';
import { ToolUseContext } from '@openliri/infra/utils/toolContract/ToolUseContext';
import { VOICE_INPUT_TOOL_NAME } from './constants';
import {
  VOICE_INPUT_OUTPUT_JSON_SCHEMA,
  VoiceInputOutputSchema,
} from './schemas';
import voiceService, {
  STTRegistry,
  ensureSTTProvidersReady,
  STT_MIN_TRANSCRIBE_BYTES,
  trimAudioWindow,
} from '@openliri/service/services/voice';
import {
  isWakeListening,
  loadVoiceWakeConfig,
  startWakeListening,
  stopWakeListening,
  setVoiceWakeTriggers,
} from '@openliri/service/voice';
import type { STTResult } from '@openliri/service/services/voice';
import { buildRemediation, formatRemediationText } from './sttRemediation';
import { pcm16ToWav, segmentAudioFile } from './audioSegmenter';

const logger = getLogger('tools:voiceInput');

const VOICE_INPUT_PARAMS = [
  {
    name: 'action',
    type: 'string' as const,
    description:
      '操作类型：start, stop, check, transcribeFile, partial（录音中实时字幕）, wakeStatus, wakeStart, wakeStop',
    required: true,
    enum: [
      'start',
      'stop',
      'check',
      'transcribeFile',
      'partial',
      'wakeStatus',
      'wakeStart',
      'wakeStop',
    ],
  },
  {
    name: 'language',
    type: 'string' as const,
    description: '识别语言',
    required: false,
    default: 'zh-CN',
  },
  {
    name: 'inputPath',
    type: 'string' as const,
    description: '待转写的音频文件绝对路径（transcribeFile 必填）',
    required: false,
  },
  {
    name: 'segment',
    type: 'boolean' as const,
    description: '是否按静音切段（长音频建议开启，默认 true）',
    required: false,
    default: true,
  },
  {
    name: 'wakeWords',
    type: 'array' as const,
    description: '唤醒词列表（wakeStart 可选；提供时更新并持久化）',
    required: false,
    items: { type: 'string' as const },
  },
];

function providerIdOf(provider: STTResult['provider']): string | undefined {
  if (!provider) return undefined;
  return typeof provider === 'string' ? provider : provider.id;
}

function pickRecognitionData(
  result: STTResult,
  fallbackLanguage: string
): Record<string, unknown> {
  const provider = providerIdOf(result.provider);
  const durationMs =
    result.duration !== undefined
      ? Math.round(result.duration * 1000)
      : undefined;
  return {
    text: result.text,
    language: result.language ?? fallbackLanguage,
    confidence: result.confidence,
    ...(result.duration !== undefined ? { duration: result.duration } : {}),
    ...(durationMs !== undefined ? { durationMs } : {}),
    ...(provider !== undefined ? { provider } : {}),
    ...(result.segments && result.segments.length > 0
      ? {
          segments: result.segments.map(({ start, end, text }) => ({
            start,
            end,
            text,
          })),
        }
      : {}),
  };
}

export class VoiceInputTool implements Tool {
  name: string = VOICE_INPUT_TOOL_NAME;
  /** 非 BaseTool：显式声明风险档（录音/转写/本地文件读写 ⇒ write） */
  readonly riskClass = 'write' as const;

  /**
   * 出参契约（P1-3 A 档；2026-09-29 **T6 批次 3 接线**）。
   *
   * 该 schema **早已存在却零消费者**；且本工具**手写 `ToolResult`、载荷放在 `result`**（非 `data`）
   * —— 这正是本次顺带补上「载荷缺省**回退 `result`**」的原因（否则声明的契约会**静默永不校验**）。
   * 实测三个成功分支的 `result` 分别是 `{recording, language}`（`start`）、识别结果对象（`stop`）、
   * `{recording, available, dependenciesAvailable, missing}`（`check`）——**全在 schema 的 8 个
   * 可选字段之内**（这就是它把字段全写成 optional 的原因：三个 action 形态的并集）⇒ 接线。
   * 失败分支 `result: null` ⇒ 命中「**无载荷不校验**」⇒ 不会误报。
   *
   * 2026-09-30（P1-3 **B2-a**，spec `architecture-benchmark-20260928.md` §2.2.1）：载荷已由
   * `result` **迁至 `data`**（对齐 `createToolResult` 家族）⇒ 不再依赖"校验器回退读 `result`"；
   * 上文的历史说明保留作沿革。
   */
  outputSchema = VoiceInputOutputSchema;
  outputJsonSchema = VOICE_INPUT_OUTPUT_JSON_SCHEMA;
  description: string = '语音输入工具，用于将语音转换为文本';
  params = VOICE_INPUT_PARAMS;
  private isActive: boolean = false;
  /** 录音器已停止但仍有待 stop 识别/消费的缓冲音频（自然结束场景） */
  private hasPendingRecording: boolean = false;
  private audioChunks: Buffer[] = [];
  /** #2489：录音结束（进程退出/onEnd）信号，stop 时等待尾部音频块到达 */
  private recordingEnded: Promise<void> | null = null;
  private resolveRecordingEnded: (() => void) | null = null;
  /** 已缓存录音字节数（用于录音大小上限） */
  private recordedBytes: number = 0;
  /** 录音是否因超过大小上限被截断 */
  private recordingTruncated: boolean = false;
  /** 当前录音使用的识别语言（partial 沿用，避免与 start 口径不一致） */
  private activeLanguage: string = 'zh-CN';

  async execute(
    input: Record<string, unknown>,
    _context?: ToolUseContext
  ): Promise<ToolResult> {
    let voiceDisabled = false;
    try {
      voiceDisabled = configManager.getGlobalConfig().voiceEnabled === false;
    } catch {
      // @ignore-catch — 配置读取失败时默认语音未禁用
      voiceDisabled = false;
    }
    if (voiceDisabled) {
      return this.failResult(
        '语音模式已禁用，请先执行 /voice enable',
        '语音模式已禁用'
      );
    }

    const action = input.action as string;

    logger.info('VoiceInputTool · 执行', { action, language: input.language });
    switch (action) {
      case 'start':
        return await this.handleStart(input);
      case 'stop':
        return await this.handleStop(input);
      case 'check':
        return await this.handleCheck();
      case 'transcribeFile':
        return await this.handleTranscribeFile(input);
      case 'partial':
        return await this.handlePartial(input);
      case 'wakeStatus':
        return await this.handleWakeStatus();
      case 'wakeStart':
        return await this.handleWakeStart(input);
      case 'wakeStop':
        return await this.handleWakeStop();
      default:
        logger.warn('VoiceInputTool · 未知操作', { action });
        return {
          status: ToolExecutionStatus.FAILURE,
          data: null,
          error: `Unknown action: ${action}`,
          executionTime: 0,
          output: '',
          errorOutput: `未知操作: ${action}`,
          metadata: {},
          executionId: '',
          toolName: this.name,
          timestamp: Date.now(),
        };
    }
  }

  private async handleStart(
    input: Record<string, unknown>
  ): Promise<ToolResult> {
    try {
      const language = (input.language as string) || 'zh-CN';

      if (this.isActive || this.hasPendingRecording) {
        logger.warn('VoiceInputTool · 录音已在进行中');
        return {
          status: ToolExecutionStatus.FAILURE,
          data: null,
          error: 'Recording already in progress',
          executionTime: 0,
          output: '',
          errorOutput: '录音已经在进行中',
          metadata: {},
          executionId: '',
          toolName: this.name,
          timestamp: Date.now(),
        };
      }

      // 先占用状态再 await，避免 onEnd 先回调后又被置回 active（竞态）
      this.isActive = true;
      this.hasPendingRecording = false;
      this.audioChunks = [];
      this.recordingEnded = new Promise<void>((resolve) => {
        this.resolveRecordingEnded = resolve;
      });
      this.recordedBytes = 0;
      this.recordingTruncated = false;
      this.activeLanguage = language;
      const started = await voiceService.startRecording(
        (chunk: Buffer) => {
          const remaining = MAX_RECORDING_BYTES - this.recordedBytes;
          if (remaining <= 0) {
            this.recordingTruncated = true;
            return;
          }
          const slice =
            chunk.length > remaining ? chunk.subarray(0, remaining) : chunk;
          this.audioChunks.push(slice);
          this.recordedBytes += slice.length;
          if (slice.length < chunk.length) {
            this.recordingTruncated = true;
          }
        },
        () => {
          this.isActive = false;
          this.resolveRecordingEnded?.();
          this.resolveRecordingEnded = null;
        }
      );

      if (!started) {
        this.isActive = false;
        logger.error('VoiceInputTool · 启动录音失败');
        return {
          status: ToolExecutionStatus.FAILURE,
          data: null,
          error: 'Failed to start recording',
          executionTime: 0,
          output: '',
          errorOutput: '启动录音失败',
          metadata: {},
          executionId: '',
          toolName: this.name,
          timestamp: Date.now(),
        };
      }

      // 录音已成功启动：缓冲音频在 stop 前始终可被消费（即使录音器随后自然结束）
      this.hasPendingRecording = true;
      logger.info('VoiceInputTool · 录音已启动', { language });

      return {
        status: ToolExecutionStatus.SUCCESS,
        data: { action: 'start', recording: true, language },
        error: undefined,
        executionTime: 0,
        output: '语音输入已启动，请开始说话',
        errorOutput: '',
        metadata: { language },
        executionId: `voice-input-${Date.now()}`,
        toolName: this.name,
        timestamp: Date.now(),
      };
    } catch (error) {
      this.isActive = false;
      this.audioChunks = [];
      const errorMsg = error instanceof Error ? error.message : String(error);
      void handleError(error, {
        module: 'tools:voiceInput',
        action: '启动录音异常',
      });
      return {
        status: ToolExecutionStatus.FAILURE,
        data: null,
        error: errorMsg,
        executionTime: 0,
        output: '',
        errorOutput: `启动语音输入失败: ${error}`,
        metadata: {},
        executionId: '',
        toolName: this.name,
        timestamp: Date.now(),
      };
    }
  }

  private async handleStop(
    input: Record<string, unknown>
  ): Promise<ToolResult> {
    try {
      if (!this.isActive && !this.hasPendingRecording) {
        logger.warn('VoiceInputTool · 没有正在进行的录音');
        return {
          status: ToolExecutionStatus.FAILURE,
          data: null,
          error: 'No recording in progress',
          executionTime: 0,
          output: '',
          errorOutput: '没有正在进行的录音',
          metadata: {},
          executionId: '',
          toolName: this.name,
          timestamp: Date.now(),
        };
      }

      const endedPromise = this.recordingEnded;
      if (this.isActive) {
        voiceService.stopRecording();
        this.isActive = false;
      }
      // #2489：等待录音器真正结束（onEnd/进程退出）再拼接，避免丢弃尾部音频块
      if (endedPromise) {
        let settleTimer: ReturnType<typeof setTimeout> | undefined;
        try {
          await Promise.race([
            endedPromise,
            new Promise<void>((resolve) => {
              settleTimer = setTimeout(resolve, 1000);
            }),
          ]);
        } finally {
          if (settleTimer) clearTimeout(settleTimer);
        }
      }

      const audioData = Buffer.concat(this.audioChunks);
      this.hasPendingRecording = false;
      // G3（2026-12-16 修复）：start→stop 路径此前直接 recognize 未 bootstrap
      // ⇒ 默认 STT Provider 未注册时永远失败（与 transcribeFile/check 不同源）。
      const readiness = await ensureSTTProvidersReady();
      if (!readiness.ready) {
        this.audioChunks = [];
        return this.sttNotReadyResult(readiness);
      }
      const result = await voiceService.recognize(audioData, {
        language: this.activeLanguage,
      });

      this.audioChunks = [];
      const provider = providerIdOf(result.provider);
      if (!provider) {
        return this.failResult(
          'STT 引擎未就绪或识别失败：没有可用的 STT Provider',
          '语音识别失败：没有可用的 STT Provider'
        );
      }
      // R1 同口径（2026-12-16）：空文本不得报成功 ⇒ 显式失败（静音/空音频可解释）
      if (!result.text.trim()) {
        return this.failResult(
          '未识别到语音内容（音频为空或静音）',
          '语音识别失败：未识别到语音内容'
        );
      }
      logger.info('VoiceInputTool · 语音识别完成', {
        text: result.text,
        confidence: result.confidence,
        provider,
      });

      return {
        status: ToolExecutionStatus.SUCCESS,
        data: {
          action: 'stop',
          ...pickRecognitionData(result, 'zh-CN'),
          ...(this.recordingTruncated ? { truncated: true } : {}),
        },
        error: undefined,
        executionTime: 0,
        output: `识别结果: ${result.text}`,
        errorOutput: '',
        metadata: {
          confidence: result.confidence,
          duration: result.duration,
          ...(provider !== undefined ? { provider } : {}),
        },
        executionId: `voice-input-${Date.now()}`,
        toolName: this.name,
        timestamp: Date.now(),
      };
    } catch (error) {
      this.hasPendingRecording = false;
      this.audioChunks = [];
      const errorMsg = error instanceof Error ? error.message : String(error);
      void handleError(error, {
        module: 'tools:voiceInput',
        action: '停止录音异常',
      });
      return {
        status: ToolExecutionStatus.FAILURE,
        data: null,
        error: errorMsg,
        executionTime: 0,
        output: '',
        errorOutput: `停止语音输入失败: ${error}`,
        metadata: {},
        executionId: '',
        toolName: this.name,
        timestamp: Date.now(),
      };
    }
  }

  private failResult(
    error: string,
    errorOutput: string,
    metadata: Record<string, unknown> = {}
  ): ToolResult {
    return {
      status: ToolExecutionStatus.FAILURE,
      data: null,
      error,
      executionTime: 0,
      output: '',
      errorOutput,
      metadata,
      executionId: `voice-input-${Date.now()}`,
      toolName: this.name,
      timestamp: Date.now(),
    };
  }

  /** STT 引擎未就绪的统一失败结果（stop / transcribeFile 共用，带可执行补救建议） */
  private sttNotReadyResult(readiness: {
    ready: boolean;
    missing: string[];
  }): ToolResult {
    const missing = readiness.missing.join(', ') || 'faster_whisper';
    const remediation = buildRemediation(readiness.missing);
    const hint = formatRemediationText(remediation);
    return this.failResult(
      `STT 引擎未就绪（缺少: ${missing}）。${hint ? `补救建议：${hint}` : '请安装本地 STT 引擎：pip install faster-whisper'}`,
      `STT 引擎未就绪，缺失: ${missing}`,
      { missing: readiness.missing, remediation }
    );
  }

  private async handleTranscribeFile(
    input: Record<string, unknown>
  ): Promise<ToolResult> {
    try {
      const inputPath =
        typeof input.inputPath === 'string' ? input.inputPath.trim() : '';
      if (!inputPath) {
        return this.failResult(
          'Missing required parameter: inputPath',
          '缺少必填参数 inputPath（音频文件路径）'
        );
      }
      if (!isAbsolute(inputPath)) {
        return this.failResult(
          `inputPath must be an absolute path: ${inputPath}`,
          `inputPath 必须是绝对路径: ${inputPath}`
        );
      }
      if (!existsSync(inputPath)) {
        return this.failResult(
          `音频文件不存在: ${inputPath}`,
          `文件不存在: ${inputPath}`
        );
      }
      if (!statSync(inputPath).isFile()) {
        return this.failResult(
          `输入路径不是文件: ${inputPath}`,
          `不是音频文件: ${inputPath}`
        );
      }
      if (statSync(inputPath).size > MAX_TRANSCRIBE_FILE_BYTES) {
        return this.failResult(
          `音频文件过大（上限 ${MAX_TRANSCRIBE_FILE_BYTES} 字节）: ${inputPath}`,
          `音频文件过大（上限 100MB）: ${inputPath}`
        );
      }

      const readiness = await ensureSTTProvidersReady();
      if (!readiness.ready) {
        return this.sttNotReadyResult(readiness);
      }

      const language =
        typeof input.language === 'string' && input.language
          ? input.language
          : 'zh-CN';
      const audioData = await readFile(inputPath);

      // G7：长音频（>=256KB）优先 VAD 切段，逐段识别后拼接；失败回落整段识别
      if (input.segment !== false && audioData.length >= 256 * 1024) {
        try {
          const pieces = await segmentAudioFile(inputPath);
          if (pieces.length > 1) {
            const segments: Array<{
              start: number;
              end: number;
              text: string;
            }> = [];
            const failedSegments: Array<{ start: number; end: number }> = [];
            let provider: string | undefined;
            let detectedLanguage = language;
            let totalSeconds = 0;
            for (const piece of pieces) {
              const res = await voiceService.recognizeSpeech(
                pcm16ToWav(piece.pcm),
                { language }
              );
              totalSeconds = Math.max(totalSeconds, piece.end);
              if (!res) {
                // issue #2533：失败段必须留痕，不得静默跳过
                failedSegments.push({ start: piece.start, end: piece.end });
                continue;
              }
              const pid = providerIdOf(res.provider);
              if (pid && !provider) provider = pid;
              if (res.language) detectedLanguage = res.language;
              segments.push({
                start: piece.start,
                end: piece.end,
                text: res.text.trim(),
              });
            }
            const text = segments
              .map((s) => s.text)
              .filter(Boolean)
              .join('\n');
            if (provider && text) {
              const partial = failedSegments.length > 0;
              return {
                status: ToolExecutionStatus.SUCCESS,
                data: {
                  action: 'transcribeFile',
                  text,
                  language: detectedLanguage,
                  confidence: 0,
                  duration: totalSeconds,
                  durationMs: Math.round(totalSeconds * 1000),
                  provider,
                  segments,
                  partial,
                  ...(partial ? { failedSegments } : {}),
                },
                error: undefined,
                executionTime: 0,
                output: `识别结果: ${text}`,
                errorOutput: '',
                metadata: {
                  provider,
                  durationMs: Math.round(totalSeconds * 1000),
                  inputPath,
                  segments: segments.length,
                  failedSegments: failedSegments.length,
                },
                executionId: `voice-input-transcribe-${Date.now()}`,
                toolName: this.name,
                timestamp: Date.now(),
              };
            }
          }
        } catch (error) {
          logger.warn('长音频切段失败，回落整段识别', {
            error: error instanceof Error ? error.message : String(error),
            inputPath,
          });
        }
      }

      const result = await voiceService.recognizeSpeech(audioData, {
        language,
      });
      if (!result) {
        return this.failResult(
          'STT 转录未返回结果（音频为空或引擎不可用）',
          '转录未返回结果'
        );
      }
      const provider = providerIdOf(result.provider);
      if (!provider) {
        return this.failResult(
          'STT 转录失败：没有可用的 STT Provider',
          '转录失败：STT Provider 未返回结果'
        );
      }
      if (!result.text.trim()) {
        return this.failResult(
          '未识别到语音内容（音频为空或静音）',
          '未识别到语音内容'
        );
      }

      const data: Record<string, unknown> = {
        action: 'transcribeFile',
        ...pickRecognitionData(result, language),
      };
      return {
        status: ToolExecutionStatus.SUCCESS,
        data,
        error: undefined,
        executionTime: 0,
        output: `识别结果: ${result.text}`,
        errorOutput: '',
        metadata: {
          provider,
          durationMs: data.durationMs,
          inputPath,
        },
        executionId: `voice-input-transcribe-${Date.now()}`,
        toolName: this.name,
        timestamp: Date.now(),
      };
    } catch (error) {
      const errorMsg = error instanceof Error ? error.message : String(error);
      void handleError(error, {
        module: 'tools:voiceInput',
        action: '音频文件转写异常',
      });
      return this.failResult(errorMsg, `音频文件转写失败: ${errorMsg}`);
    }
  }

  /**
   * G14：录音进行中返回实时字幕（interim），不结束录音。
   *
   * 与 `/v1/voice/stt` 共用 `trimAudioWindow`（尾部 30s 滑窗）与 `STTRegistry.transcribe`；
   * 空结果如实标 `pending:true`（尚无可用字幕），STT 未就绪/异常仍显式失败。
   */
  private async handlePartial(
    input: Record<string, unknown>
  ): Promise<ToolResult> {
    try {
      if (!this.isActive && !this.hasPendingRecording) {
        return this.failResult(
          'No recording in progress',
          '没有正在进行的录音（请先调用 start）'
        );
      }
      const readiness = await ensureSTTProvidersReady();
      if (!readiness.ready) {
        return this.sttNotReadyResult(readiness);
      }
      const language =
        typeof input.language === 'string' && input.language
          ? input.language
          : this.activeLanguage;
      const snapshot = trimAudioWindow(Buffer.concat(this.audioChunks));
      if (snapshot.length < STT_MIN_TRANSCRIBE_BYTES) {
        return {
          status: ToolExecutionStatus.SUCCESS,
          data: {
            action: 'partial',
            text: '',
            language,
            recording: this.isActive,
            isFinal: false,
            pending: true,
          },
          error: undefined,
          executionTime: 0,
          output: '暂无可用实时字幕（录音中，音频过短）',
          errorOutput: '',
          metadata: {
            partial: true,
            pending: true,
            audioBytes: snapshot.length,
          },
          executionId: `voice-input-partial-${Date.now()}`,
          toolName: this.name,
          timestamp: Date.now(),
        };
      }

      const result = await STTRegistry.transcribe(snapshot, { language });
      const provider = providerIdOf(result.provider);
      if (!provider || result.error) {
        const reason = result.error?.message
          ? `：${result.error.message}`
          : '：没有可用的 STT Provider';
        logger.warn('VoiceInputTool · 实时字幕识别失败', { reason });
        return this.failResult(
          `实时字幕识别失败${reason}`,
          `获取实时字幕失败${reason}`
        );
      }
      const text = (result.text ?? '').trim();
      const data = {
        action: 'partial',
        ...pickRecognitionData(result, language),
        recording: this.isActive,
        isFinal: false,
        pending: text.length === 0,
      };
      return {
        status: ToolExecutionStatus.SUCCESS,
        data,
        error: undefined,
        executionTime: 0,
        output: text ? `实时字幕: ${text}` : '暂无可用实时字幕（录音中）',
        errorOutput: '',
        metadata: {
          partial: true,
          pending: text.length === 0,
          audioBytes: snapshot.length,
          ...(provider !== undefined ? { provider } : {}),
        },
        executionId: `voice-input-partial-${Date.now()}`,
        toolName: this.name,
        timestamp: Date.now(),
      };
    } catch (error) {
      const errorMsg = error instanceof Error ? error.message : String(error);
      void handleError(error, {
        module: 'tools:voiceInput',
        action: '实时字幕异常',
      });
      return this.failResult(errorMsg, `获取实时字幕失败: ${errorMsg}`);
    }
  }

  /** G14：查询唤醒词监听状态与已配置唤醒词 */
  private async handleWakeStatus(): Promise<ToolResult> {
    try {
      const config = await loadVoiceWakeConfig();
      const listening = isWakeListening();
      return {
        status: ToolExecutionStatus.SUCCESS,
        data: { action: 'wakeStatus', listening, wakeWords: config.triggers },
        error: undefined,
        executionTime: 0,
        output: `唤醒词监听：${listening ? '监听中' : '未监听'}；唤醒词：${config.triggers.join('、')}`,
        errorOutput: '',
        metadata: { listening, wakeWords: config.triggers },
        executionId: `voice-input-wake-status-${Date.now()}`,
        toolName: this.name,
        timestamp: Date.now(),
      };
    } catch (error) {
      const errorMsg = error instanceof Error ? error.message : String(error);
      void handleError(error, {
        module: 'tools:voiceInput',
        action: '查询唤醒词状态异常',
      });
      return this.failResult(errorMsg, `查询唤醒词状态失败: ${errorMsg}`);
    }
  }

  /** G14：启动唤醒词监听 */
  private async handleWakeStart(
    input: Record<string, unknown>
  ): Promise<ToolResult> {
    if (
      input.wakeWords !== undefined &&
      (!Array.isArray(input.wakeWords) ||
        input.wakeWords.length === 0 ||
        input.wakeWords.some(
          (w) => typeof w !== 'string' || w.trim().length === 0
        ))
    ) {
      return this.failResult(
        'wakeWords must be a non-empty array of non-empty strings',
        'wakeWords 必须是非空字符串数组'
      );
    }
    const readiness = await ensureSTTProvidersReady();
    if (!readiness.ready) {
      const remediation = buildRemediation(readiness.missing);
      const remediationText = formatRemediationText(remediation);
      return this.failResult(
        'STT 引擎未就绪，无法启动唤醒监听',
        `启动唤醒词监听失败：STT 引擎未就绪${remediationText ? `。${remediationText}` : ''}`,
        { listening: false, missing: readiness.missing }
      );
    }
    try {
      const requested = Array.isArray(input.wakeWords)
        ? (input.wakeWords as string[]).map((w) => w.trim())
        : undefined;
      if (requested) await setVoiceWakeTriggers(requested);
      const config = await loadVoiceWakeConfig();
      const triggers = requested ?? config.triggers;
      await startWakeListening(triggers);
      // #2491：校验实际监听状态，启动被跳过/并发启动失败时不得返回成功
      const listening = isWakeListening();
      if (!listening) {
        return this.failResult(
          'Wake listening did not start (already starting or unavailable)',
          '唤醒词监听未能启动（可能正在启动中或当前不可用）',
          { listening: false, wakeWords: triggers }
        );
      }
      return {
        status: ToolExecutionStatus.SUCCESS,
        data: {
          action: 'wakeStart',
          listening,
          wakeWords: triggers,
        },
        error: undefined,
        executionTime: 0,
        output: `唤醒词监听已启动；唤醒词：${triggers.join('、')}`,
        errorOutput: '',
        metadata: { listening: isWakeListening(), wakeWords: triggers },
        executionId: `voice-input-wake-start-${Date.now()}`,
        toolName: this.name,
        timestamp: Date.now(),
      };
    } catch (error) {
      const errorMsg = error instanceof Error ? error.message : String(error);
      void handleError(error, {
        module: 'tools:voiceInput',
        action: '启动唤醒词监听异常',
      });
      return this.failResult(errorMsg, `启动唤醒词监听失败: ${errorMsg}`, {
        listening: false,
      });
    }
  }

  /** G14：停止唤醒词监听 */
  private async handleWakeStop(): Promise<ToolResult> {
    try {
      await stopWakeListening();
      const config = await loadVoiceWakeConfig();
      const listening = isWakeListening();
      return {
        status: ToolExecutionStatus.SUCCESS,
        data: { action: 'wakeStop', listening, wakeWords: config.triggers },
        error: undefined,
        executionTime: 0,
        output: `唤醒词监听已停止；唤醒词：${config.triggers.join('、')}`,
        errorOutput: '',
        metadata: { listening, wakeWords: config.triggers },
        executionId: `voice-input-wake-stop-${Date.now()}`,
        toolName: this.name,
        timestamp: Date.now(),
      };
    } catch (error) {
      const errorMsg = error instanceof Error ? error.message : String(error);
      void handleError(error, {
        module: 'tools:voiceInput',
        action: '停止唤醒词监听异常',
      });
      return this.failResult(errorMsg, `停止唤醒词监听失败: ${errorMsg}`);
    }
  }

  private async resolveProviderMode(): Promise<'local' | 'cloud'> {
    try {
      // 按真实可用性判定模式，而不是仅看是否注册了云端 Provider
      const providers = await STTRegistry.getAvailableProviders();
      return providers.some((p) => p.type === 'cloud') ? 'cloud' : 'local';
    } catch (error) {
      logger.warn('读取 STT provider 失败，回落本地模式', {
        error: error instanceof Error ? error.message : String(error),
      });
      return 'local';
    }
  }

  private async handleCheck(): Promise<ToolResult> {
    const availability = await voiceService.checkRecordingAvailability();
    const dependencies = await voiceService.checkVoiceDependencies();
    // G3/G6（2026-12-16 修复）：check 此前只看录音依赖，未探测 STT Provider 就绪
    // ⇒ 未装 faster-whisper 的机器仍报 available:true / missing:[]（与 transcribeFile 实际失败矛盾）。
    const readiness = await ensureSTTProvidersReady();
    const missing = [
      ...new Set([
        ...dependencies.missing,
        ...availability.missing,
        ...readiness.missing,
      ]),
    ];
    const remediation = buildRemediation(missing);
    const providerMode = await this.resolveProviderMode();
    const modeText = providerMode === 'cloud' ? '云端' : '本地';
    const remediationText = formatRemediationText(remediation);
    const ready = availability.available && readiness.ready;
    const output = [
      availability.reason || (ready ? '语音输入就绪' : '语音输入未就绪'),
      `当前 STT 识别模式：${modeText}`,
      ...(remediationText ? [remediationText] : []),
    ].join('\n');

    return {
      status: ToolExecutionStatus.SUCCESS,
      data: {
        action: 'check',
        recording: this.isActive,
        available: ready,
        dependenciesAvailable: dependencies.available && readiness.ready,
        missing,
        ...(remediation.length > 0 ? { remediation } : {}),
        providerMode,
      },
      error: undefined,
      executionTime: 0,
      output,
      errorOutput: '',
      metadata: { providerMode },
      executionId: `voice-input-check-${Date.now()}`,
      toolName: this.name,
      timestamp: Date.now(),
    };
  }

  getInfo(): ToolInfo {
    return {
      name: this.name,
      description: this.description,
      params: this.params,
      enabled: true,
      readOnly: false,
      destructive: false,
      concurrencySafe: true,
      deferred: false,
      alwaysLoad: false,
      interruptBehavior: 'block',
      tags: [ToolTag.AI],
    };
  }

  isEnabled(): boolean {
    return true;
  }

  isReadOnly(_input?: Record<string, unknown>): boolean {
    return false;
  }

  isDestructive(_input?: Record<string, unknown>): boolean {
    return false;
  }

  isConcurrencySafe(input?: Record<string, unknown>): boolean {
    const action = typeof input?.action === 'string' ? input.action : '';
    return action !== 'start' && action !== 'stop' && action !== 'partial';
  }

  validateInput(input: Record<string, unknown>): ToolValidationResult {
    if (!input.action) {
      return { result: false, message: 'Missing required parameter: action' };
    }

    const validActions = [
      'start',
      'stop',
      'check',
      'transcribeFile',
      'partial',
      'wakeStatus',
      'wakeStart',
      'wakeStop',
    ];
    if (!validActions.includes(input.action as string)) {
      return {
        result: false,
        message: `action must be one of: ${validActions.join(', ')}`,
      };
    }
    if (
      input.action === 'transcribeFile' &&
      (typeof input.inputPath !== 'string' || !input.inputPath.trim())
    ) {
      return {
        result: false,
        message: 'Missing required parameter: inputPath',
      };
    }
    if (
      input.wakeWords !== undefined &&
      (!Array.isArray(input.wakeWords) ||
        input.wakeWords.some(
          (w) => typeof w !== 'string' || w.trim().length === 0
        ))
    ) {
      return {
        result: false,
        message: 'wakeWords must be an array of non-empty strings',
      };
    }

    return { result: true };
  }

  userFacingName(input?: Partial<any>): string {
    const action = input?.action as string;
    if (action === 'start') {
      return 'Voice Input (Recording)';
    }
    if (action === 'stop' || action === 'transcribeFile') {
      return 'Voice Input (Processing)';
    }
    if (action === 'partial') {
      return 'Voice Input (Live Captions)';
    }
    if (
      action === 'wakeStatus' ||
      action === 'wakeStart' ||
      action === 'wakeStop'
    ) {
      return 'Voice Input (Wake Word)';
    }
    return 'Voice Input';
  }

  getActivityDescription(input?: Partial<any>): string | null {
    const action = input?.action as string;
    if (action === 'start') {
      return 'Starting voice input';
    }
    if (action === 'stop' || action === 'transcribeFile') {
      return 'Processing voice input';
    }
    if (action === 'check') {
      return 'Checking voice input status';
    }
    if (action === 'partial') {
      return 'Listening for live captions';
    }
    if (action === 'wakeStatus') {
      return 'Checking wake word status';
    }
    if (action === 'wakeStart') {
      return 'Starting wake word listening';
    }
    if (action === 'wakeStop') {
      return 'Stopping wake word listening';
    }
    return null;
  }

  getToolUseSummary(input?: Partial<any>): string | null {
    const action = input?.action as string;
    if (action === 'start') {
      return 'Start voice recording';
    }
    if (action === 'stop') {
      return 'Stop recording and recognize speech';
    }
    if (action === 'check') {
      return 'Check voice input availability';
    }
    if (action === 'transcribeFile') {
      return 'Transcribe audio file to text';
    }
    if (action === 'partial') {
      return 'Get live voice captions';
    }
    if (action === 'wakeStatus') {
      return 'Check wake word listening status';
    }
    if (action === 'wakeStart') {
      return 'Start wake word listening';
    }
    if (action === 'wakeStop') {
      return 'Stop wake word listening';
    }
    return null;
  }
}

export const voiceInputTool = new VoiceInputTool();
export default voiceInputTool;
