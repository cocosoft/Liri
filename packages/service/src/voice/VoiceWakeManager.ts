/**
 * VoiceWakeManager
 * 实时语音唤醒管理
 * 基于 OpenClaw voicewake.ts 设计思路
 * 负责唤醒词配置持久化、唤醒词检测、触发路由
 */

import { getLogger } from '@openliri/infra/monitoring';
import { handleError } from '@openliri/infra/error/handleError';
import { join } from 'path';
import { mkdir, readFile, writeFile } from 'fs/promises';
import { existsSync } from 'fs';
import { resolvePyappHome } from '@openliri/infra/environment';
import { WakeWordEngine } from './WakeWordEngine';
import type { WakeWordResult } from './WakeWordEngine';
import type { WakeDetectionResult } from './types';
import { broadcastWakeEvent, setWakeAudioSink } from './WakeWebSocketServer';

const logger = getLogger('voice:wakemanager');

/** 唤醒词配置 */
export interface VoiceWakeConfig {
  triggers: string[];
  updatedAtMs: number;
}

// ========== 默认配置 ==========

/** 默认唤醒词列表（中文 + 英文） */
const DEFAULT_TRIGGERS: string[] = ['小鸟小鸟', 'Hi Liri', 'pyapp'];

// ========== 持久化 ==========

/** JSON 文件读锁防止并发写入冲突 */
let writeLock: Promise<void> = Promise.resolve();

/**
 * 获取唤醒词配置文件路径
 */
function getConfigPath(): string {
  return join(resolvePyappHome(), 'settings', 'voicewake.json');
}

/**
 * 获取默认唤醒词列表副本
 */
export function defaultVoiceWakeTriggers(): string[] {
  return [...DEFAULT_TRIGGERS];
}

/**
 * 规范化唤醒词：去空格、转小写、去空
 */
export function sanitizeTriggers(triggers: string[]): string[] {
  const cleaned = triggers
    .map((w) => w.trim().toLowerCase())
    .filter((w) => w.length > 0);
  return cleaned.length > 0 ? cleaned : defaultVoiceWakeTriggers();
}

/**
 * 确保配置目录存在
 */
async function ensureConfigDir(): Promise<void> {
  const configPath = getConfigPath();
  const dir = join(configPath, '..');
  if (!existsSync(dir)) {
    await mkdir(dir, { recursive: true });
  }
}

/**
 * 加载唤醒词配置
 * 配置文件不存在时返回默认值
 */
export async function loadVoiceWakeConfig(): Promise<VoiceWakeConfig> {
  const configPath = getConfigPath();

  try {
    const content = await readFile(configPath, 'utf-8');
    const parsed = JSON.parse(content) as VoiceWakeConfig;
    logger.info('VoiceWakeManager · 配置已加载', {
      triggers: parsed.triggers,
    });
    return {
      triggers: sanitizeTriggers(parsed.triggers),
      updatedAtMs:
        typeof parsed.updatedAtMs === 'number' && parsed.updatedAtMs > 0
          ? parsed.updatedAtMs
          : 0,
    };
  } catch (e) {
    void handleError(e, { module: 'voice:wakemanager', action: 'loadConfig' });
    logger.warn('VoiceWakeManager · 配置文件不存在，使用默认值', {
      defaultTriggers: defaultVoiceWakeTriggers(),
    });
    return { triggers: defaultVoiceWakeTriggers(), updatedAtMs: 0 };
  }
}

/**
 * 保存唤醒词配置
 * 使用原子写入（write-lock 防并发）
 */
export async function setVoiceWakeTriggers(
  triggers: string[]
): Promise<VoiceWakeConfig> {
  const sanitized = sanitizeTriggers(triggers);
  const configPath = getConfigPath();

  const task = writeLock.then(async () => {
    await ensureConfigDir();
    const config: VoiceWakeConfig = {
      triggers: sanitized,
      updatedAtMs: Date.now(),
    };
    await writeFile(configPath, JSON.stringify(config, null, 2), 'utf-8');
  });
  // 保持锁链可继续：本次调用者仍收到真实失败，但不让 writeLock 永久 rejected
  writeLock = task.catch(() => {});
  await task;
  logger.info('VoiceWakeManager · 唤醒词已保存', { triggers: sanitized });

  // 如果引擎正在运行，同步更新触发词
  if (engine && engine.status === 'listening') {
    engine.setTriggers(sanitized);
  }

  return { triggers: sanitized, updatedAtMs: Date.now() };
}

/**
 * 在转录文本中检测唤醒词
 * 返回匹配的唤醒词及去除唤醒词后的剩余文本
 * @param transcript 语音转录文本
 * @param triggers 唤醒词列表（可选，默认从配置加载）
 */
export async function detectWakeWord(
  transcript: string,
  triggers?: string[]
): Promise<WakeDetectionResult> {
  if (!transcript || transcript.trim().length === 0) {
    return { detected: false, matchedTrigger: null, remainingText: null };
  }

  const rawTriggers = triggers ?? (await loadVoiceWakeConfig()).triggers;
  const activeTriggers = rawTriggers
    .map((trigger) => (typeof trigger === 'string' ? trigger.trim() : ''))
    .filter((trigger) => trigger.length > 0);
  const trimmed = transcript.trim();
  const normalized = trimmed.toLowerCase();

  // 按长度降序排列，优先匹配较长（更精确）的唤醒词
  const sorted = [...activeTriggers].sort((a, b) => b.length - a.length);

  for (const trigger of sorted) {
    const idx = normalized.indexOf(trigger.toLowerCase());
    if (idx !== -1) {
      // 提取唤醒词后的剩余文本（与匹配使用同一 trim 后字符串，避免前导空白导致下标错位）
      const afterTrigger = trimmed.slice(idx + trigger.length).trim();
      logger.info('VoiceWakeManager · 检测到唤醒词', {
        trigger,
        remainingText: afterTrigger?.slice(0, 80),
      });
      return {
        detected: true,
        matchedTrigger: trigger,
        remainingText: afterTrigger.length > 0 ? afterTrigger : null,
      };
    }
  }

  return { detected: false, matchedTrigger: null, remainingText: null };
}

// ========== 唤醒监听生命周期 ==========

/** 全局唤醒引擎实例 */
let engine: WakeWordEngine | null = null;

/** 唤醒事件回调列表 */
const wakeCallbacks: Set<(result: WakeDetectionResult) => void> = new Set();

/** 当前是否正在唤醒监听中 */
let _isWakeListening: boolean = false;

/** 是否正在启动唤醒监听（防并发重复创建引擎） */
let _isWakeStarting: boolean = false;

/** 启动代际：stop/reset 递增，用于取消仍在 await 中的启动（#1959） */
let _wakeGeneration = 0;

/**
 * 当前是否正在监听唤醒词
 */
export function isWakeListening(): boolean {
  return _isWakeListening;
}

/**
 * 启动唤醒监听
 *
 * 初始化 WakeWordEngine 并开始侦听音频级唤醒词检测。
 * 引擎一旦检测到唤醒词，通过 VoiceWakeManager 做文本级二次确认后
 * 触发注册的 onWake 回调。
 *
 * @param triggers 唤醒词列表（可选，默认从配置加载）
 */
export async function startWakeListening(triggers?: string[]): Promise<void> {
  if (_isWakeListening || _isWakeStarting) {
    logger.warn('VoiceWakeManager · 唤醒监听已在运行或启动中');
    return;
  }
  _isWakeStarting = true;
  const generation = ++_wakeGeneration;

  try {
    const activeTriggers = triggers ?? (await loadVoiceWakeConfig()).triggers;
    if (generation !== _wakeGeneration) return;
    const created = new WakeWordEngine({
      triggers: activeTriggers,
      silenceHoldMs: 500,
      minSpeechDurationMs: 200,
      maxSpeechDurationMs: 8000,
    });
    engine = created;

    created.onWake = async (wakeResult: WakeWordResult) => {
      // 文本级二次确认
      const configTriggers = (await loadVoiceWakeConfig()).triggers;
      const detection = await detectWakeWord(
        wakeResult.transcript,
        configTriggers
      );

      if (detection.detected) {
        logger.info('VoiceWakeManager · 唤醒成功（音频+文本二次确认）', {
          trigger: detection.matchedTrigger,
          // 日志不记录完整敏感转写，仅保留截断预览
          transcriptPreview: wakeResult.transcript.slice(0, 80),
        });

        // 广播到所有连接的唤醒 WS 客户端
        broadcastWakeEvent(detection);

        // 通知所有注册的回调（如 VoiceServiceBridge）
        for (const cb of wakeCallbacks) {
          try {
            cb(detection);
          } catch (err) {
            void handleError(err, {
              module: 'voice:wakemanager',
              action: 'wakeCallback',
            });
            logger.error('VoiceWakeManager · 唤醒回调异常', {
              error: String(err),
            });
          }
        }
      }
    };

    await created.initialize();
    if (generation !== _wakeGeneration) {
      created.destroy();
      if (engine === created) engine = null;
      return;
    }
    setWakeAudioSink((samples) => engine?.feedAudio(samples));
    _isWakeListening = true;
    logger.info('VoiceWakeManager · 唤醒监听已启动', {
      triggers: activeTriggers,
    });
  } catch (err) {
    void handleError(err, {
      module: 'voice:wakemanager',
      action: 'startListening',
    });
    logger.error('VoiceWakeManager · 启动唤醒监听失败', {
      error: String(err),
    });
    setWakeAudioSink(null);
    engine?.destroy();
    engine = null;
    _isWakeListening = false;
    throw err;
  } finally {
    if (generation === _wakeGeneration) _isWakeStarting = false;
  }
}

/**
 * 停止唤醒监听
 */
export async function stopWakeListening(): Promise<void> {
  _wakeGeneration += 1;
  _isWakeStarting = false;
  setWakeAudioSink(null);
  if (engine) {
    engine.destroy();
    engine = null;
  }
  _isWakeListening = false;
  logger.info('VoiceWakeManager · 唤醒监听已停止');
}

/**
 * 送入音频数据给唤醒引擎
 * 仅在唤醒监听模式下有效，由上游（WebSocket / HTTP stream）调用
 *
 * @param samples Float32Array PCM 样本
 */
export function feedWakeAudio(samples: Float32Array): void {
  if (!_isWakeListening || !engine) return;
  engine.feedAudio(samples);
}

/**
 * 注册唤醒事件回调
 * @param callback 唤醒时调用的回调函数
 * @returns 取消注册的函数
 */
export function onWake(
  callback: (result: WakeDetectionResult) => void
): () => void {
  wakeCallbacks.add(callback);
  return () => {
    wakeCallbacks.delete(callback);
  };
}

/**
 * 重置唤醒管理器状态
 */
export function resetWakeManager(): void {
  _wakeGeneration += 1;
  _isWakeStarting = false;
  wakeCallbacks.clear();
  setWakeAudioSink(null);
  if (engine) {
    engine.destroy();
    engine = null;
  }
  _isWakeListening = false;
}
