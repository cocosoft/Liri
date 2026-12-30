/**
 * STTStreamServer
 * 流式 STT WebSocket 端点（语音系统升级 3.4 / P1-1）
 *
 * 前端"按住说话"时通过 `/v1/voice/stt` 端点实时推 PCM16 16kHz mono chunks，
 * 后端累积音频，每达到节流阈值（时长/字节数）调用 `STTRegistry.transcribe`
 * 产生 interim 字幕回推；松手发 `finalize` 返回最终转录。
 * 字幕与最终转录走同一后端链路，消除浏览器 SpeechRecognition 双轨矛盾。
 *
 * 协议：
 *   客户端 TEXT   {"type":"config","language":"zh-CN","keyterms":[],"providerId":"local"}
 *                 {"type":"finalize"}   {"type":"abort"}
 *   客户端 BINARY PCM16 16kHz mono 原始字节（无容器头）
 *   服务端 TEXT   {"type":"ready"}
 *                 {"type":"interim","text":"...","confidence":0.9}
 *                 {"type":"final","text":"...","segments":[...],"language":"zh"}
 *                 {"type":"error","message":"..."}
 */

import type { IncomingMessage, ServerResponse } from 'http';
import { getLogger } from '@openliri/infra/monitoring';
import { handleError } from '@openliri/infra/error';
import { STTRegistry } from '@openliri/service/services/voice/services/sttRegistry';
import {
  STT_MIN_TRANSCRIBE_BYTES,
  STT_STREAM_WINDOW_SECONDS,
  trimAudioWindow,
} from '@openliri/service/services/voice/services/audioWindow';
import { upgradeToVoiceConnection } from './upgrade';
import type { VoiceConnection } from './types';

const logger = getLogger('voice:sttStream');

/** interim 转写节流：音频达到该时长（秒）即触发 */
const INTERIM_MIN_SECONDS = 2.5;
/** interim 转写节流：音频达到该字节数即触发（2.5s * 16kHz * 2B ≈ 80KB） */
const INTERIM_MIN_BYTES = 80 * 1024;

/** 会话配置 */
interface STTSessionConfig {
  language?: string;
  keyterms?: string[];
  providerId?: string;
}

/**
 * 单个流式 STT 会话
 * 累积 PCM → 节流转写（interim）→ finalize 最终转录
 */
class STTStreamSession {
  /** 分片缓冲：避免每个二进制块 Buffer.concat 造成 O(n²) 复制 */
  private audioChunks: Buffer[] = [];
  private bufferedBytes = 0;
  private config: STTSessionConfig = {};
  private configured = false;
  private finalized = false;
  private transcribing: Promise<void> | null = null;
  /** 上一次 interim 转写的起始时间戳 */
  private lastInterimAt = 0;
  /** 最近一次活动时间（用于空闲 TTL 清理） */
  private lastActivityAt = Date.now();
  /** 累计接收字节数 */
  private receivedBytes = 0;
  /** 上一次 interim 触发时的累计接收字节数（用于按新增音频节流） */
  private lastInterimBytes = 0;

  constructor(
    private conn: VoiceConnection,
    private remove: (id: string) => void
  ) {
    this.conn.onMessage((event) =>
      this.handleMessage(event as unknown as Record<string, unknown>)
    );
    this.conn.onBinary((data) => this.handleBinary(data));
    this.conn.onClose(() => this.cleanup());
  }

  private handleMessage(event: Record<string, unknown>): void {
    this.lastActivityAt = Date.now();
    const type = String(event.type ?? '');

    if (type === 'config') {
      this.config = {
        language:
          typeof event.language === 'string' ? event.language : undefined,
        keyterms: Array.isArray(event.keyterms)
          ? (event.keyterms as string[])
          : undefined,
        providerId:
          typeof event.providerId === 'string' ? event.providerId : undefined,
      };
      this.configured = true;
      this.conn.send({ type: 'ready' } as never);
      return;
    }

    if (type === 'finalize') {
      this.finalize();
      return;
    }

    if (type === 'abort') {
      this.audioChunks = [];
      this.bufferedBytes = 0;
      this.conn.close(1000, 'aborted');
      this.remove(this.conn.id);
      return;
    }
  }

  /** 追加音频分片并保持最近 STT_STREAM_WINDOW_SECONDS 滑窗 */
  private appendAudio(data: Buffer): void {
    this.audioChunks.push(data);
    this.bufferedBytes += data.length;
    const maxBytes = STT_STREAM_WINDOW_SECONDS * 16000 * 2;
    let excess = this.bufferedBytes - maxBytes;
    while (excess > 0 && this.audioChunks.length > 0) {
      const first = this.audioChunks[0]!;
      if (first.length <= excess) {
        this.audioChunks.shift();
        this.bufferedBytes -= first.length;
        excess -= first.length;
      } else {
        this.audioChunks[0] = first.subarray(excess);
        this.bufferedBytes -= excess;
        excess = 0;
      }
    }
  }

  private handleBinary(data: Buffer): void {
    if (!this.configured || this.finalized || data.length === 0) return;
    this.lastActivityAt = Date.now();
    this.receivedBytes += data.length;
    // 内存保护（§6 同类防御）：只保留最近 30s 音频；分片累积仅在需要转写时拼接
    this.appendAudio(data);

    // 节流：按自上次 interim 以来的新增字节（或时间）触发，避免滑窗满后每块都整段重转
    const newBytes = this.receivedBytes - this.lastInterimBytes;
    if (
      !this.transcribing &&
      (newBytes >= INTERIM_MIN_BYTES ||
        (this.lastInterimAt > 0 &&
          Date.now() - this.lastInterimAt >= INTERIM_MIN_SECONDS * 1000))
    ) {
      this.triggerInterim();
    }
  }

  /** 触发一次 interim 转写（节流 + 防并发） */
  private triggerInterim(): void {
    const snapshot = this.trimSnapshot();
    if (snapshot.length < STT_MIN_TRANSCRIBE_BYTES) return; // 过短音频跳过（与缓存阈值同源）

    this.lastInterimAt = Date.now();
    this.lastInterimBytes = this.receivedBytes;
    this.transcribing = this.runTranscribe(snapshot, 'interim').finally(() => {
      this.transcribing = null;
    });
  }

  /** 截取用于转写的音频快照（限长取尾，复用共享滑窗口径） */
  private trimSnapshot(): Buffer {
    if (this.audioChunks.length === 0) return Buffer.alloc(0);
    const merged =
      this.audioChunks.length === 1
        ? this.audioChunks[0]!
        : Buffer.concat(this.audioChunks, this.bufferedBytes);
    return trimAudioWindow(merged);
  }

  /** 执行一次转写并回推结果 */
  private async runTranscribe(
    audio: Buffer,
    kind: 'interim' | 'final'
  ): Promise<void> {
    try {
      const result = await STTRegistry.transcribe(
        audio,
        {
          language: this.config.language,
          keyterms: this.config.keyterms,
        },
        this.config.providerId
      );

      // issue #2095：失败结果必须回传 error，不能伪装为空 final 成功
      if (result.error) {
        this.conn.send({
          type: 'error',
          code: result.error.code || 'TRANSCRIBE_FAILED',
          message: result.error.message || '转录失败',
        });
        return;
      }
      if (kind === 'final' || (result.text && result.text.trim())) {
        this.conn.send({
          type: kind,
          text: result.text || '',
          confidence: result.confidence ?? 0,
          segments: result.segments ?? [],
          language: result.language,
        } as never);
      }
    } catch (error) {
      void handleError(error, {
        module: 'voice:sttStream',
        action: `转写失败:${kind}`,
      });
      this.conn.send({
        type: 'error',
        message: error instanceof Error ? error.message : String(error),
      } as never);
    }
  }

  /** finalize：等待进行中的 interim 完成，转写全部音频并回推 final */
  private finalize(): void {
    if (this.finalized) return;
    this.finalized = true;

    const snapshot = this.trimSnapshot();
    const finish = (): void => {
      void this.runTranscribe(snapshot, 'final').finally(() => {
        this.remove(this.conn.id);
        // final 发出后主动关闭连接，避免已移出 sessions 的 socket 泄漏/绕过容量限制
        this.conn.close(1000, 'finalized');
      });
    };

    if (this.transcribing) {
      this.transcribing.then(finish).catch(finish);
    } else {
      finish();
    }
  }

  private cleanup(): void {
    this.remove(this.conn.id);
  }

  isIdle(now: number, ttlMs: number): boolean {
    return now - this.lastActivityAt > ttlMs;
  }

  /** 服务端主动关闭（服务关闭/超时） */
  close(): void {
    this.finalized = true;
    this.conn.close(1001, 'server shutdown');
    this.remove(this.conn.id);
  }
}

/** 活跃会话映射 */
const sessions = new Map<string, STTStreamSession>();

/** 最大并发流式 STT 会话数（防资源耗尽） */
export const MAX_ACTIVE_STT_STREAM_SESSIONS = 32;
/** 流式 STT 会话空闲 TTL（超过后自动关闭） */
export const STT_STREAM_SESSION_IDLE_TTL_MS = 5 * 60 * 1000;

/** 关闭超过空闲 TTL 的会话，返回关闭数量 */
export function pruneIdleSTTStreamSessions(now: number = Date.now()): number {
  let closed = 0;
  for (const [, session] of sessions) {
    if (session.isIdle(now, STT_STREAM_SESSION_IDLE_TTL_MS)) {
      session.close();
      closed++;
    }
  }
  return closed;
}

/** issue #2241：空闲 TTL 定期清理定时器（不依赖下一次 upgrade 触发） */
let idlePruneTimer: NodeJS.Timeout | null = null;

function ensureIdlePruneTimer(): void {
  if (idlePruneTimer) return;
  idlePruneTimer = setInterval(() => {
    pruneIdleSTTStreamSessions();
    if (sessions.size === 0) stopIdlePruneTimer();
  }, 60_000);
  idlePruneTimer.unref?.();
}

function stopIdlePruneTimer(): void {
  if (!idlePruneTimer) return;
  clearInterval(idlePruneTimer);
  idlePruneTimer = null;
}

/**
 * 处理 `/v1/voice/stt` 端点的 WebSocket 升级请求
 * 由 LocalHTTPService 的 upgrade 事件分发调用。
 *
 * @returns VoiceConnection 实例，升级失败返回 null
 */
export function upgradeSTTStreamConnection(
  req: IncomingMessage,
  res: ServerResponse
): VoiceConnection | null {
  pruneIdleSTTStreamSessions();
  if (sessions.size >= MAX_ACTIVE_STT_STREAM_SESSIONS) {
    logger.warn('流式 STT 会话数已达上限，拒绝升级', {
      activeCount: sessions.size,
      limit: MAX_ACTIVE_STT_STREAM_SESSIONS,
    });
    try {
      res.writeHead(503, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'too_many_stt_stream_sessions' }));
    } catch (error) {
      void handleError(error, {
        module: 'voice:sttStream',
        action: 'reject_over_capacity',
      });
    }
    return null;
  }

  const conn = upgradeToVoiceConnection(req, res);
  if (!conn) return null;

  const session = new STTStreamSession(conn, (id) => {
    sessions.delete(id);
    if (sessions.size === 0) stopIdlePruneTimer();
  });
  sessions.set(conn.id, session);
  ensureIdlePruneTimer();

  logger.info('流式 STT 会话已建立', {
    sessionId: conn.id,
    activeCount: sessions.size,
  });

  return conn;
}

/**
 * 关闭所有活跃的流式 STT 会话（服务关闭时调用）
 */
export function closeAllSTTStreamSessions(): void {
  const count = sessions.size;
  for (const [, session] of sessions) {
    session.close();
  }
  sessions.clear();
  stopIdlePruneTimer();
  logger.info('所有流式 STT 会话已关闭', { count });
}

/**
 * 当前活跃会话数
 */
export function getActiveSTTStreamCount(): number {
  return sessions.size;
}
