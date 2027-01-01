/**
 * WakeWordEngine — 唤醒词引擎
 *
 * 基于 VAD（语音活动检测）+ LocalSTT 热词方案的轻量级唤醒词检测引擎。
 * 零第三方依赖，复用现有 VadDetector 和 STTRegistry。
 *
 * 工作流程：
 * 1. 外部（WebSocket / HTTP stream）持续向 `feedAudio()` 送入音频 PCM 样本
 * 2. VadDetector 内部检测语音活动，非语音段不启动 STT
 * 3. 检测到语音段结束后，将语音片段送入 STTRegistry.transcribe() 并传入唤醒词作为 keyterms
 * 4. 回调通知唤醒检测结果
 *
 * 用法：
 * ```ts
 * const engine = new WakeWordEngine({ triggers: ['小鸟小鸟', 'Hi Liri'] });
 * await engine.initialize();
 * engine.onWake = (result) => { ... };
 *
 * // 持续送入音频
 * engine.feedAudio(float32Samples);
 *
 * // 停止
 * engine.destroy();
 * ```
 */

import { getLogger } from '@openliri/infra/monitoring';
import { handleError } from '@openliri/infra/error/handleError';
// Q-H2（2026-10-13）：默认语言统一走 `constants/common.ts` 唯一真源（原写死 'zh-CN'）
import { DEFAULT_LOCALE } from '@openliri/infra/constants';
import { StateMachine } from '@openliri/infra/state/engine/StateMachine';
import { StateMachineRegistry } from '@openliri/infra/state/engine/StateMachineRegistry';
import type { TransitionRules } from '@openliri/infra/state/engine/types';
import { VadDetector } from '@openliri/service/services/voice/services/vadDetector';
import { STTRegistry } from '@openliri/service/services/voice/services/sttRegistry';

const logger = getLogger('voice:wakeword');

/** 唤醒检测回调结果 */
export interface WakeWordResult {
  /** 是否检测到唤醒词 */
  detected: boolean;
  /** 匹配的唤醒词 */
  matchedTrigger: string | null;
  /** 去除唤醒词后的剩余文本 */
  remainingText: string | null;
  /** STT 原始转写文本 */
  transcript: string;
  /** VAD 语音段持续时间（秒） */
  speechDuration: number;
}

/** 唤醒词引擎配置 */
export interface WakeWordEngineConfig {
  /** 唤醒词列表（默认 ["小鸟小鸟"、"Hi Liri"]） */
  triggers?: string[];
  /** 语音段结束后静默保持时间（ms，默认 500） */
  silenceHoldMs?: number;
  /** 最小语音段长度（ms，低于此值不启动 STT，默认 200） */
  minSpeechDurationMs?: number;
  /** 语音段最大长度（ms，超过后强制截断，默认 8000） */
  maxSpeechDurationMs?: number;
  /** STT 语言（默认 "zh-CN"） */
  language?: string;
  /** 采样率（默认 16000） */
  sampleRate?: number;
}

/** 唤醒词引擎状态 */
export type WakeWordEngineStatus =
  | 'idle'
  | 'listening'
  | 'processing'
  | 'destroyed';

/** 唤醒词引擎状态转移规则表（唯一转移事实源，2027-01-02 迁移） */
export const WAKE_WORD_ENGINE_TRANSITIONS: TransitionRules<WakeWordEngineStatus> =
  {
    idle: ['listening', 'destroyed'],
    listening: ['processing', 'destroyed', 'idle'],
    processing: ['listening', 'destroyed'],
    destroyed: ['listening', 'idle'],
  };

let wakeWordEngineSeq = 0;

/** 触发词规范化：trim 并过滤空白项，避免空字符串匹配任意语音 */
function normalizeTriggers(triggers: string[]): string[] {
  return triggers
    .map((trigger) => (typeof trigger === 'string' ? trigger.trim() : ''))
    .filter((trigger) => trigger.length > 0);
}

/**
 * WakeWordEngine — 唤醒词检测引擎
 *
 * 基于 VAD + LocalSTT 热词方案，无第三方依赖。
 */
export class WakeWordEngine {
  /** 唤醒词列表 */
  private triggers: string[];
  /** VAD 检测器 */
  private vad: VadDetector;
  /** 语音片段累积缓冲区 */
  private speechBuffer: Float64Array = new Float64Array(0);
  /** 语音段开始时间戳 */
  private speechStartMs: number = 0;
  /** 当前引擎状态机（唯一状态事实源；注册到 StateMachineRegistry） */
  private readonly machine: StateMachine<WakeWordEngineStatus>;
  private readonly registryId: string;
  /** 采样率 */
  private readonly sampleRate: number;
  /** STT 语言 */
  private readonly language: string;
  /** 最大语音段长度（样本数） */
  private readonly maxSpeechSamples: number;
  /** 最小语音段长度（样本数） */
  private readonly minSpeechSamples: number;

  /** 唤醒检测回调 */
  public onWake: ((result: WakeWordResult) => void) | null = null;

  /**
   * @param config 引擎配置
   */
  constructor(config: WakeWordEngineConfig = {}) {
    const silenceHoldMs = config.silenceHoldMs ?? 500;
    const minSpeechDurationMs = config.minSpeechDurationMs ?? 200;
    const maxSpeechDurationMs = config.maxSpeechDurationMs ?? 8000;
    this.sampleRate = config.sampleRate ?? 16000;
    // issue #2062：非法时长/采样率会导致语音段永远无法进入识别
    if (!Number.isFinite(this.sampleRate) || this.sampleRate <= 0) {
      throw new RangeError('sampleRate must be a positive number');
    }
    if (
      !Number.isFinite(minSpeechDurationMs) ||
      minSpeechDurationMs <= 0 ||
      !Number.isFinite(maxSpeechDurationMs) ||
      maxSpeechDurationMs <= 0
    ) {
      throw new RangeError(
        'speech duration limits must be positive finite numbers'
      );
    }
    if (maxSpeechDurationMs < minSpeechDurationMs) {
      throw new RangeError(
        'maxSpeechDurationMs must be greater than or equal to minSpeechDurationMs'
      );
    }
    this.language = config.language ?? DEFAULT_LOCALE;
    this.triggers = normalizeTriggers(
      config.triggers ?? ['小鸟小鸟', 'Hi Liri']
    );

    this.vad = new VadDetector(this.sampleRate, {
      silenceHoldMs,
      minSpeechDurationMs,
      frameSize: 480, // 30ms @ 16kHz
    });

    this.maxSpeechSamples = Math.floor(
      (this.sampleRate * maxSpeechDurationMs) / 1000
    );
    this.minSpeechSamples = Math.floor(
      (this.sampleRate * minSpeechDurationMs) / 1000
    );
    this.registryId = `voice:wakeWord:${++wakeWordEngineSeq}`;
    this.machine = new StateMachine<WakeWordEngineStatus>({
      initialState: 'idle',
      rules: WAKE_WORD_ENGINE_TRANSITIONS,
      contextId: this.registryId,
      criticalStates: ['destroyed'],
    });
    StateMachineRegistry.getInstance().register(
      this.registryId,
      this.machine as unknown as StateMachine<string>
    );
  }

  /** 获取状态机实例（R09-002：注册到 StateMachineRegistry） */
  getStateMachine(): StateMachine<WakeWordEngineStatus> {
    const registry = StateMachineRegistry.getInstance();
    if (
      registry.find(this.registryId) !==
      (this.machine as unknown as StateMachine<string>)
    ) {
      registry.register(
        this.registryId,
        this.machine as unknown as StateMachine<string>
      );
    }
    return this.machine;
  }

  private get _status(): WakeWordEngineStatus {
    return this.getStateMachine().getState();
  }

  private set _status(next: WakeWordEngineStatus) {
    this.getStateMachine().transition(next, 'wake-word-status');
  }

  /** 当前引擎状态 */
  get status(): WakeWordEngineStatus {
    return this._status;
  }

  /** 唤醒词列表（只读副本） */
  get triggerKeywords(): readonly string[] {
    return [...this.triggers];
  }

  /**
   * 初始化引擎
   * 预置状态，准备接收音频数据
   */
  async initialize(): Promise<void> {
    this.vad.reset();
    this.speechBuffer = new Float64Array(0);
    this.speechStartMs = 0;
    this._status = 'listening';
    logger.info('唤醒引擎已就绪', { triggers: this.triggers });
  }

  /**
   * 送入音频 PCM 样本，驱动 VAD 检测和唤醒词匹配
   *
   * @param samples 归一化 PCM 样本（Float32Array，范围 [-1, 1]）
   */
  feedAudio(samples: Float32Array): void {
    if (this._status !== 'listening') return;

    const float64Samples = new Float64Array(samples);
    const result = this.vad.process(float64Samples);

    if (result.isSpeech) {
      // 语音段开始
      if (this.speechBuffer.length === 0) {
        this.speechStartMs = Date.now();
      }
      // 累积到缓冲区，超长则强制截断
      if (this.speechBuffer.length < this.maxSpeechSamples) {
        this.speechBuffer = this.concatFloat64(
          this.speechBuffer,
          float64Samples
        );
        if (this.speechBuffer.length >= this.maxSpeechSamples) {
          // 达到最大长度，立即处理
          this.flushSpeechSegment();
        }
      }
    } else if (this.speechBuffer.length > 0) {
      // 语音段结束，处理累积的语音片段
      this.flushSpeechSegment();
    }
  }

  /**
   * 处理累积的语音片段：送入 STT 并匹配唤醒词
   */
  private async flushSpeechSegment(): Promise<void> {
    if (this.speechBuffer.length < this.minSpeechSamples) {
      // 太短，丢弃
      this.speechBuffer = new Float64Array(0);
      return;
    }

    this._status = 'processing';

    const speechDuration = (this.speechBuffer.length / this.sampleRate) * 1000;
    const audioBuffer = this.float64ToBuffer(this.speechBuffer);
    const transcript = await this.transcribeWithKeyterms(audioBuffer);

    // 转录期间可能已 destroy()：不得把状态改回 listening 或继续触发唤醒回调
    // （跨 await 后 TS 仍按前面的赋值收窄为 processing，这里显式还原联合类型）
    if ((this._status as WakeWordEngineStatus) === 'destroyed') {
      this.speechBuffer = new Float64Array(0);
      this.speechStartMs = 0;
      return;
    }

    const normalizedTranscript = transcript.trim().toLowerCase();
    const matched = this.matchWakeWord(normalizedTranscript);

    if (matched.detected) {
      logger.info('唤醒词检测成功', {
        trigger: matched.matchedTrigger,
        transcript,
        durationMs: Math.round(speechDuration),
      });

      try {
        this.onWake?.({
          detected: true,
          matchedTrigger: matched.matchedTrigger,
          remainingText: null, // 由 VoiceWakeManager.detectWakeWord() 补全
          transcript,
          speechDuration: speechDuration / 1000,
        });
      } catch (callbackError) {
        void handleError(callbackError, {
          module: 'voice:wakeword',
          action: 'onWake',
        });
        logger.warn('唤醒引擎 · onWake 回调异常，已恢复监听', {
          error: String(callbackError),
        });
      }
    } else {
      logger.debug('语音段未匹配唤醒词', { transcript });
    }

    // 重置语音缓冲区并回到监听状态
    this.speechBuffer = new Float64Array(0);
    this._status = 'listening';
  }

  /**
   * 将语音片段送入 STT 并传入唤醒词作为 keyterms
   */
  private async transcribeWithKeyterms(audioBuffer: Buffer): Promise<string> {
    try {
      const result = await STTRegistry.transcribe(audioBuffer, {
        language: this.language,
        keyterms: this.triggers,
      });
      return result.text ?? '';
    } catch (err) {
      void handleError(err, { module: 'voice:wakeword', action: 'transcribe' });
      logger.warn('唤醒引擎 · STT 转录失败（静默降级）', {
        error: String(err),
      });
      return '';
    }
  }

  /**
   * 在转录文本中匹配唤醒词
   * 按长度降序匹配，优先匹配较长唤醒词
   */
  private matchWakeWord(normalizedTranscript: string): {
    detected: boolean;
    matchedTrigger: string | null;
  } {
    const sorted = [...this.triggers].sort((a, b) => b.length - a.length);

    for (const trigger of sorted) {
      if (normalizedTranscript.includes(trigger.toLowerCase())) {
        return { detected: true, matchedTrigger: trigger };
      }
    }

    return { detected: false, matchedTrigger: null };
  }

  /**
   * 冻结触发词列表（运行时替换需要重新初始化）
   */
  setTriggers(triggers: string[]): void {
    this.triggers = normalizeTriggers(triggers);
    logger.info('唤醒引擎 · 触发词已更新', { triggers: this.triggers });
  }

  /**
   * 销毁引擎，释放资源
   */
  destroy(): void {
    this._status = 'destroyed';
    this.vad.reset();
    this.speechBuffer = new Float64Array(0);
    this.speechStartMs = 0;
    this.onWake = null;
    logger.info('唤醒引擎已销毁');
  }

  // ========== 工具方法 ==========

  private concatFloat64(a: Float64Array, b: Float64Array): Float64Array {
    const result = new Float64Array(a.length + b.length);
    result.set(a);
    result.set(b);
    return result;
  }

  private float64ToBuffer(data: Float64Array): Buffer {
    // 将 Float64Array（归一化 [-1,1]）转换为 16-bit PCM Buffer
    const int16 = new Int16Array(data.length);
    for (let i = 0; i < data.length; i++) {
      const s = Math.max(-1, Math.min(1, data[i]));
      int16[i] = s < 0 ? s * 0x8000 : s * 0x7fff;
    }
    return Buffer.from(int16.buffer);
  }
}
