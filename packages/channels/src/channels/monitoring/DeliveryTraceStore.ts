// MIT License
// Copyright (c) 2026 190615273@qq.com
//
// Permission is hereby granted, free of charge, to any person obtaining a copy
// of this software and associated documentation files (the "Software"), to deal
// in the Software without restriction, including without limitation the rights
// to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
// copies of the Software, and to permit persons to whom the Software is
// furnished to do so, subject to the following conditions:
//
// The above copyright notice and this permission notice shall be included in all
// copies or substantial portions of the Software.
//
// THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
// IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
// FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
// AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
// LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
// OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
// SOFTWARE.

/**
 * DeliveryTraceStore — **出站投递轨迹**持久化 + 失败死信（2026-12-09，P2）
 *
 * 背景：入站已有 `channel_message_traces`（G2），出站只有内存指标与 OTel span；
 * 进程重启后「这条消息发没发出去、为什么失败」不可追溯。
 *
 * 边界：
 * - **只写终态**（success / failed）：投递开始不落盘，避免半成品行；
 * - **best-effort**：写盘/裁剪失败只留痕，**不得**反噬投递主流程（观测面不是新故障源）；
 * - 失败同时落**死信表**（同一 `delivery_id`，便于关联排查）；
 * - 复用仓内既定 DB 模式（单例 + 惰性 `CREATE TABLE IF NOT EXISTS`，对标 `MessageTraceStore`）；
 * - 只新增表（`project_rules §1.5`）；保留策略 = 7 天 + 最多 5000 行（每 6h 裁剪）。
 */

import { Database } from '@openliri/infra/external';
import { getLogger } from '@openliri/infra/monitoring';

const logger = getLogger('channels:monitoring:delivery-trace-store');

export const DELIVERY_TRACES_TABLE = 'channel_delivery_traces';
export const DELIVERY_DEADLETTER_TABLE = 'channel_delivery_deadletter';
/** 失败投递的完整内容快照（仅失败；供人工重投） */
export const DELIVERY_PAYLOADS_TABLE = 'channel_delivery_payloads';
/** 死信重投占位/完成记录（防并发重复发送） */
export const DELIVERY_REPLAYS_TABLE = 'channel_delivery_replays';

/** 保留窗口（7 天）与行数上限（5000）—— 与入站轨迹同口径 */
export const DELIVERY_TRACE_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
export const DELIVERY_TRACE_MAX_ROWS = 5000;
/** 死信内容预览上限（避免把整条消息写进排查表） */
export const DELIVERY_PREVIEW_MAX = 200;

/** 裁剪周期（6 小时） */
const DELIVERY_PRUNE_INTERVAL_MS = 6 * 60 * 60 * 1000;

/**
 * 重投占位的租约（2026-12-09，Kimi 复查 #2）。
 *
 * claim 与 complete 之间进程崩溃时，占位行不能再永久锁死死信：
 * 超过该租约的「仅 claim、未 complete」可被下一次重投重新认领。
 */
const DELIVERY_REPLAY_CLAIM_TTL_MS = 10 * 60 * 1000;

/** 出站投递记录状态（终态词汇；唯一事实源，状态机目录登记见 `channelDeliveryRecordStatus`） */
export const DELIVERY_TRACE_STATUS = {
  success: 'success',
  failed: 'failed',
} as const;

export type DeliveryTraceStatus =
  (typeof DELIVERY_TRACE_STATUS)[keyof typeof DELIVERY_TRACE_STATUS];

/** 失败投递的完整内容快照（仅失败时落盘，供人工重投；不写入成功投递） */
export type DeliveryPayload =
  | { format: 'text' | 'markdown'; content: string }
  | {
      format: 'interactive';
      card: Record<string, unknown>;
      fallbackText: string;
    };

/** 死信可重投性判定（单一事实源；前端只展示服务端结论） */
export interface DeliveryReplayability {
  replayable: boolean;
  reason?:
    | 'no_payload'
    | 'ambiguous'
    | 'tenant_unsupported'
    | 'already_replayed';
}

/** 写入一条终态投递轨迹（`deliveryId` 缺省自动生成） */
export interface DeliveryTraceInput {
  deliveryId?: string;
  channel: string;
  chatId?: string;
  threadId?: string;
  ownerKey?: string;
  /** 请求格式（text / markdown / interactive） */
  format: string;
  /** 实际落地的格式（降级后） */
  actualFormat: string;
  status: DeliveryTraceStatus;
  error?: string;
  /** 不确定态（可能已送达）：重投会重复发送，必须显式标记而非靠错误文案判断 */
  ambiguous?: boolean;
  durationMs: number;
  fallbackSteps?: string[];
  startedAtMs: number;
  finishedAtMs?: number;
  /** 内容预览（存储层统一截断到 `DELIVERY_PREVIEW_MAX`） */
  contentPreview?: string;
  /** 失败时的完整内容快照（仅 status=failed 且提供时落盘） */
  payload?: DeliveryPayload;
}

/** 读取到的轨迹行 */
export interface DeliveryTrace {
  deliveryId: string;
  channel: string;
  chatId?: string;
  threadId?: string;
  ownerKey?: string;
  format: string;
  actualFormat: string;
  status: DeliveryTraceStatus;
  error?: string;
  durationMs: number;
  fallbackSteps: string[];
  contentPreview: string;
  startedAtMs: number;
  finishedAtMs: number;
}

/** 轨迹查询条件 */
export interface DeliveryTraceQuery {
  channel?: string;
  status?: DeliveryTraceStatus;
  /** 起始时间（epoch ms，含） */
  fromMs?: number;
  /** 结束时间（epoch ms，含） */
  toMs?: number;
  /** 单页条数（默认 100，上限 500） */
  limit?: number;
  /** 复合游标 `${startedAtMs}:${deliveryId}` */
  cursor?: string;
}

export interface DeliveryTracePage {
  traces: DeliveryTrace[];
  total: number;
  nextCursor: string | null;
}

/** 死信查询条件 */
export interface DeliveryDeadLetterQuery {
  channel?: string;
  /** 起始时间（epoch ms，含） */
  fromMs?: number;
  /** 结束时间（epoch ms，含） */
  toMs?: number;
  /** 单页条数（默认 100，上限 500） */
  limit?: number;
}

/** 读取到的死信行 */
export interface DeliveryDeadLetter {
  deliveryId: string;
  channel: string;
  target: string;
  ownerKey?: string;
  error?: string;
  contentPreview: string;
  attempts: number;
  createdAtMs: number;
  /** 已重投时间（无 ⇒ 未重投） */
  replayedAtMs?: number;
  /** 是否可重投（服务端统一判定） */
  replayable: boolean;
  /** 不可重投原因（`replayable=false` 时给出） */
  replayBlockedReason?: DeliveryReplayability['reason'];
}

/** 统计查询条件（只读聚合） */
export interface DeliveryStatsQuery {
  channel?: string;
  /** 起始时间（epoch ms，含） */
  fromMs?: number;
  /** 结束时间（epoch ms，含） */
  toMs?: number;
}

/** 单渠道出站统计（终态轨迹 + 死信聚合） */
export interface DeliveryChannelStats {
  channel: string;
  total: number;
  success: number;
  failed: number;
  /** 失败率 0–1（total=0 ⇒ 0） */
  failureRate: number;
  avgDurationMs: number;
  /** 最近一次失败时间（无失败 ⇒ undefined） */
  lastFailureAtMs?: number;
  /** 同窗口内死信行数 */
  deadLetters: number;
}

export interface DeliveryStats {
  channels: DeliveryChannelStats[];
  total: number;
  success: number;
  failed: number;
  deadLetters: number;
}

interface StatsRow {
  channel: string;
  total: number;
  success: number;
  failed: number;
  avg_duration: number | null;
  last_failure_at: number | null;
}

interface TraceRow {
  delivery_id: string;
  channel: string;
  chat_id: string | null;
  thread_id: string | null;
  owner_key: string | null;
  format: string;
  actual_format: string;
  status: string;
  error: string | null;
  fallback_steps: string;
  duration_ms: number;
  content_preview: string;
  started_at: number;
  finished_at: number;
}

interface DeadLetterRow {
  delivery_id: string;
  channel: string;
  target: string;
  owner_key: string | null;
  error: string | null;
  content_preview: string;
  attempts: number;
  created_at: number;
  /** LEFT JOIN payloads：有快照 ⇒ 非 null */
  payload_id: string | null;
  /** 不确定态（可能已送达）标记 */
  ambiguous: number | null;
  /** LEFT JOIN replays：已重投 ⇒ 非 null */
  replayed_at: number | null;
}

interface PayloadRow {
  delivery_id: string;
  format: string;
  payload_json: string;
  ambiguous: number;
  created_at: number;
}

/** 死信可重投性判定（单一事实源） */
export function resolveReplayability(dead: {
  ownerKey?: string;
  replayedAtMs?: number;
  hasPayload: boolean;
  ambiguous: boolean;
}): DeliveryReplayability {
  if (dead.replayedAtMs !== undefined) {
    return { replayable: false, reason: 'already_replayed' };
  }
  if (!dead.hasPayload) {
    return { replayable: false, reason: 'no_payload' };
  }
  if (dead.ambiguous) {
    return { replayable: false, reason: 'ambiguous' };
  }
  if (dead.ownerKey) {
    return { replayable: false, reason: 'tenant_unsupported' };
  }
  return { replayable: true };
}

/** 进程内自增序号：与毫秒时间戳组合成投递 ID（同毫秒并发不冲突） */
let deliverySeq = 0;

function nextDeliveryId(now: number): string {
  deliverySeq += 1;
  return `dly-${now}-${deliverySeq}`;
}

function clampLimit(limit: number | undefined): number {
  return Math.min(Math.max(limit ?? 100, 1), 500);
}

function parseCursor(
  cursor: string | undefined
): { startedAt: number; deliveryId: string } | null {
  if (!cursor) return null;
  const sep = cursor.indexOf(':');
  if (sep <= 0) return null;
  const startedAt = Number(cursor.slice(0, sep));
  const deliveryId = cursor.slice(sep + 1);
  if (!Number.isFinite(startedAt) || !deliveryId) return null;
  return { startedAt, deliveryId };
}

export class DeliveryTraceStore {
  private db: Database | null = null;
  private dbPath?: string;
  private initPromise: Promise<void> | null = null;
  private pruneTimer: ReturnType<typeof setInterval> | null = null;

  /** @param dbPath 显式库路径（测试用）；缺省惰性解析 `resolveDbPath()` */
  constructor(dbPath?: string) {
    this.dbPath = dbPath;
  }

  async init(): Promise<void> {
    if (this.db) return;
    if (!this.initPromise) {
      this.initPromise = this.doInit();
    }
    try {
      await this.initPromise;
    } catch (err) {
      this.initPromise = null;
      throw err;
    }
  }

  private async doInit(): Promise<void> {
    const dbPath =
      this.dbPath ??
      (await import('@openliri/infra/environment')).resolveDbPath();
    this.db = await new Promise<Database>((resolve, reject) => {
      const db = new Database(dbPath, (err: Error | null) =>
        err ? reject(err) : resolve(db)
      );
    });
    await this.run(
      `CREATE TABLE IF NOT EXISTS ${DELIVERY_TRACES_TABLE} (
        delivery_id     TEXT PRIMARY KEY,
        channel         TEXT NOT NULL,
        chat_id         TEXT,
        thread_id       TEXT,
        owner_key       TEXT,
        format          TEXT NOT NULL,
        actual_format   TEXT NOT NULL,
        status          TEXT NOT NULL,
        error           TEXT,
        fallback_steps  TEXT NOT NULL DEFAULT '[]',
        duration_ms     INTEGER NOT NULL,
        content_preview TEXT NOT NULL DEFAULT '',
        started_at      INTEGER NOT NULL,
        finished_at     INTEGER NOT NULL
      )`
    );
    await this.run(
      `CREATE INDEX IF NOT EXISTS idx_chdt_started
       ON ${DELIVERY_TRACES_TABLE} (started_at)`
    );
    await this.run(
      `CREATE INDEX IF NOT EXISTS idx_chdt_channel_started
       ON ${DELIVERY_TRACES_TABLE} (channel, started_at)`
    );
    await this.run(
      `CREATE TABLE IF NOT EXISTS ${DELIVERY_DEADLETTER_TABLE} (
        delivery_id     TEXT PRIMARY KEY,
        channel         TEXT NOT NULL,
        target          TEXT NOT NULL DEFAULT '',
        owner_key       TEXT,
        error           TEXT,
        content_preview TEXT NOT NULL DEFAULT '',
        attempts        INTEGER NOT NULL DEFAULT 1,
        created_at      INTEGER NOT NULL
      )`
    );
    await this.run(
      `CREATE INDEX IF NOT EXISTS idx_chdd_created
       ON ${DELIVERY_DEADLETTER_TABLE} (created_at)`
    );
    await this.run(
      `CREATE INDEX IF NOT EXISTS idx_chdd_channel_created
       ON ${DELIVERY_DEADLETTER_TABLE} (channel, created_at)`
    );
    // 失败内容快照（仅失败；与死信同 delivery_id）
    await this.run(
      `CREATE TABLE IF NOT EXISTS ${DELIVERY_PAYLOADS_TABLE} (
        delivery_id  TEXT PRIMARY KEY,
        format       TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        ambiguous    INTEGER NOT NULL DEFAULT 0,
        created_at   INTEGER NOT NULL
      )`
    );
    await this.run(
      `CREATE INDEX IF NOT EXISTS idx_chdp_created
       ON ${DELIVERY_PAYLOADS_TABLE} (created_at)`
    );
    // 重投占位/完成记录（PK = 原 delivery_id ⇒ 天然防重复）
    // `owner_token`（P1-1，2026-12-09）：claim 所有权凭证，迟到完成不得覆盖接管者。
    await this.run(
      `CREATE TABLE IF NOT EXISTS ${DELIVERY_REPLAYS_TABLE} (
        delivery_id TEXT PRIMARY KEY,
        replayed_at INTEGER NOT NULL DEFAULT 0,
        claimed_at INTEGER NOT NULL DEFAULT 0,
        owner_token TEXT NOT NULL DEFAULT ''
      )`
    );
    // 兼容旧表：补 claimed_at / owner_token（列已存在则忽略）
    for (const ddl of [
      `ALTER TABLE ${DELIVERY_REPLAYS_TABLE} ADD COLUMN claimed_at INTEGER NOT NULL DEFAULT 0`,
      `ALTER TABLE ${DELIVERY_REPLAYS_TABLE} ADD COLUMN owner_token TEXT NOT NULL DEFAULT ''`,
    ]) {
      try {
        await this.run(ddl, []);
      } catch {
        // @ignore-catch — 迁移幂等：旧表已有该列
      }
    }
    await this.run(
      `CREATE INDEX IF NOT EXISTS idx_chdr_replayed
       ON ${DELIVERY_REPLAYS_TABLE} (replayed_at)`
    );
    // 启动即裁剪一次；此后每 6h 一次（unref ⇒ 不阻止进程退出）
    // 注意：这里**不能**调 `this.prune()`（它会 await `init()`，而本函数正处在 init 中 ⇒ 死锁）
    await this.pruneRows(Date.now()).catch((err) => {
      // @ignore-catch 裁剪失败只留痕，不影响读写
      logger.warn('出站轨迹裁剪失败（非致命）', { error: String(err) });
    });
    // P1-1：legacy 重投记录审计（只报告，不自动删）
    await this.auditLegacyReplaysInternal(5)
      .then(({ count, samples }) => {
        if (count > 0) {
          logger.warn('发现 legacy 重投记录（仅报告，需人工复核）', {
            count,
            samples,
          });
        }
      })
      .catch((err) => {
        // @ignore-catch 审计失败只留痕，不影响初始化
        logger.warn('legacy 重投记录审计失败（非致命）', {
          error: String(err),
        });
      });
    this.startPruneTimer();
  }

  private startPruneTimer(): void {
    if (this.pruneTimer) return;
    this.pruneTimer = setInterval(() => {
      void this.prune().catch((err) => {
        // @ignore-catch 周期裁剪失败只留痕
        logger.warn('出站轨迹周期裁剪失败（非致命）', {
          error: String(err),
        });
      });
    }, DELIVERY_PRUNE_INTERVAL_MS);
    this.pruneTimer.unref?.();
  }

  /**
   * 写入一条**终态**投递轨迹；失败同时落死信（同一 delivery_id）。
   *
   * 同一 delivery_id 重复写入按覆盖处理（幂等）。
   */
  async record(trace: DeliveryTraceInput): Promise<void> {
    await this.init();
    const deliveryId =
      trace.deliveryId ?? nextDeliveryId(trace.startedAtMs || Date.now());
    const preview = (trace.contentPreview ?? '').slice(0, DELIVERY_PREVIEW_MAX);

    await this.run(
      `INSERT INTO ${DELIVERY_TRACES_TABLE}
        (delivery_id, channel, chat_id, thread_id, owner_key, format,
         actual_format, status, error, fallback_steps, duration_ms,
         content_preview, started_at, finished_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(delivery_id) DO UPDATE SET
         actual_format = excluded.actual_format,
         status = excluded.status,
         error = excluded.error,
         fallback_steps = excluded.fallback_steps,
         duration_ms = excluded.duration_ms,
         content_preview = excluded.content_preview,
         finished_at = excluded.finished_at`,
      [
        deliveryId,
        trace.channel,
        trace.chatId ?? null,
        trace.threadId ?? null,
        trace.ownerKey ?? null,
        trace.format,
        trace.actualFormat,
        trace.status,
        trace.error ?? null,
        JSON.stringify(trace.fallbackSteps ?? []),
        trace.durationMs,
        preview,
        trace.startedAtMs,
        trace.finishedAtMs ?? trace.startedAtMs,
      ]
    );

    if (trace.status === 'failed') {
      await this.run(
        `INSERT INTO ${DELIVERY_DEADLETTER_TABLE}
          (delivery_id, channel, target, owner_key, error, content_preview,
           attempts, created_at)
         VALUES (?, ?, ?, ?, ?, ?, 1, ?)
         ON CONFLICT(delivery_id) DO UPDATE SET
           error = excluded.error,
           content_preview = excluded.content_preview,
           attempts = ${DELIVERY_DEADLETTER_TABLE}.attempts + 1,
           created_at = excluded.created_at`,
        [
          deliveryId,
          trace.channel,
          trace.chatId ?? trace.threadId ?? '',
          trace.ownerKey ?? null,
          trace.error ?? null,
          preview,
          trace.finishedAtMs ?? trace.startedAtMs,
        ]
      );

      if (trace.payload) {
        await this.run(
          `INSERT INTO ${DELIVERY_PAYLOADS_TABLE}
            (delivery_id, format, payload_json, ambiguous, created_at)
           VALUES (?, ?, ?, ?, ?)
           ON CONFLICT(delivery_id) DO UPDATE SET
             payload_json = excluded.payload_json,
             ambiguous = excluded.ambiguous`,
          [
            deliveryId,
            trace.payload.format,
            JSON.stringify(trace.payload),
            trace.ambiguous ? 1 : 0,
            trace.finishedAtMs ?? trace.startedAtMs,
          ]
        );
      }
    }
  }

  /**
   * 轨迹分页查询（`started_at DESC, delivery_id DESC`）。
   *
   * 游标用 `(started_at, delivery_id)` 复合键：同毫秒多条时单列游标会漏/重。
   */
  async history(query: DeliveryTraceQuery = {}): Promise<DeliveryTracePage> {
    await this.init();
    const limit = clampLimit(query.limit);
    const conditions: string[] = [];
    const values: (string | number)[] = [];

    if (query.channel) {
      conditions.push('channel = ?');
      values.push(query.channel);
    }
    if (query.status) {
      conditions.push('status = ?');
      values.push(query.status);
    }
    if (query.fromMs !== undefined) {
      conditions.push('started_at >= ?');
      values.push(query.fromMs);
    }
    if (query.toMs !== undefined) {
      conditions.push('started_at <= ?');
      values.push(query.toMs);
    }

    const where =
      conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
    const total = await this.get<{ cnt: number }>(
      `SELECT COUNT(*) AS cnt FROM ${DELIVERY_TRACES_TABLE} ${where}`,
      values
    );

    const pageConditions = [...conditions];
    const pageValues = [...values];
    const cursor = parseCursor(query.cursor);
    if (cursor) {
      pageConditions.push(
        '(started_at < ? OR (started_at = ? AND delivery_id < ?))'
      );
      pageValues.push(cursor.startedAt, cursor.startedAt, cursor.deliveryId);
    }
    const pageWhere =
      pageConditions.length > 0 ? `WHERE ${pageConditions.join(' AND ')}` : '';

    // 多取 1 条用于判定"是否还有下一页"
    const rows = await this.all<TraceRow>(
      `SELECT * FROM ${DELIVERY_TRACES_TABLE} ${pageWhere}
       ORDER BY started_at DESC, delivery_id DESC
       LIMIT ?`,
      [...pageValues, limit + 1]
    );

    const hasMore = rows.length > limit;
    const traces = rows.slice(0, limit).map((row) => this.toTrace(row));
    const last = traces[traces.length - 1];
    const nextCursor =
      hasMore && last ? `${last.startedAtMs}:${last.deliveryId}` : null;
    return { traces, total: total?.cnt ?? 0, nextCursor };
  }

  /** 死信列表（`created_at DESC`；联表带出快照/重投状态） */
  async deadLetters(
    query: DeliveryDeadLetterQuery = {}
  ): Promise<DeliveryDeadLetter[]> {
    await this.init();
    const limit = clampLimit(query.limit);
    const conditions: string[] = [];
    const values: (string | number)[] = [];

    if (query.channel) {
      conditions.push('d.channel = ?');
      values.push(query.channel);
    }
    if (query.fromMs !== undefined) {
      conditions.push('d.created_at >= ?');
      values.push(query.fromMs);
    }
    if (query.toMs !== undefined) {
      conditions.push('d.created_at <= ?');
      values.push(query.toMs);
    }

    const where =
      conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
    const rows = await this.all<DeadLetterRow>(
      `SELECT d.*, p.delivery_id AS payload_id, p.ambiguous AS ambiguous,
              r.replayed_at AS replayed_at
       FROM ${DELIVERY_DEADLETTER_TABLE} d
       LEFT JOIN ${DELIVERY_PAYLOADS_TABLE} p ON p.delivery_id = d.delivery_id
       LEFT JOIN ${DELIVERY_REPLAYS_TABLE} r ON r.delivery_id = d.delivery_id
       ${where}
       ORDER BY d.created_at DESC, d.delivery_id DESC
       LIMIT ?`,
      [...values, limit]
    );
    return rows.map((row) => this.toDeadLetter(row));
  }

  /** 按 deliveryId 查轨迹（重投需要目标 chat/thread） */
  async findTrace(deliveryId: string): Promise<DeliveryTrace | undefined> {
    await this.init();
    const row = await this.get<TraceRow>(
      `SELECT * FROM ${DELIVERY_TRACES_TABLE} WHERE delivery_id = ?`,
      [deliveryId]
    );
    return row ? this.toTrace(row) : undefined;
  }

  /** 读取失败内容快照（含不确定态标记）；缺失/损坏 ⇒ undefined */
  async getPayload(
    deliveryId: string
  ): Promise<{ payload: DeliveryPayload; ambiguous: boolean } | undefined> {
    await this.init();
    const row = await this.get<PayloadRow>(
      `SELECT * FROM ${DELIVERY_PAYLOADS_TABLE} WHERE delivery_id = ?`,
      [deliveryId]
    );
    if (!row) return undefined;
    try {
      return {
        payload: JSON.parse(row.payload_json) as DeliveryPayload,
        ambiguous: row.ambiguous === 1,
      };
    } catch (err) {
      // @ignore-catch 单行 JSON 损坏 ⇒ 按"无快照"处理（不可重投，不臆造内容）
      logger.warn('出站内容快照解析失败（按无快照处理）', {
        deliveryId,
        error: String(err),
      });
      return undefined;
    }
  }

  /** 读取重投完成时间（真正重投成功 ⇒ epoch ms；未完成/仅占位 ⇒ undefined） */
  async getReplayTime(deliveryId: string): Promise<number | undefined> {
    await this.init();
    const row = await this.get<{ replayed_at: number }>(
      `SELECT replayed_at FROM ${DELIVERY_REPLAYS_TABLE} WHERE delivery_id = ?`,
      [deliveryId]
    );
    return row && row.replayed_at > 0 ? row.replayed_at : undefined;
  }

  /**
   * 抢占重投（原子防并发）：同一 `delivery_id` 仅第一个请求成功。
   *
   * 返回 `true` = 抢到（可发送）；`false` = 已被其他请求占用/已重投。
   * P1-1：`owner_token` 为主张所有权凭证；`replayed_at = 0` 表示未完成；
   * 超过 `DELIVERY_REPLAY_CLAIM_TTL_MS` 的旧占位可被重新认领（崩溃恢复）。
   */
  async claimReplay(
    deliveryId: string,
    now: number,
    ownerToken: string
  ): Promise<boolean> {
    await this.init();
    const staleBefore = now - DELIVERY_REPLAY_CLAIM_TTL_MS;
    const changes = await this.run(
      `INSERT INTO ${DELIVERY_REPLAYS_TABLE}
        (delivery_id, replayed_at, claimed_at, owner_token)
        VALUES (?, 0, ?, ?)
       ON CONFLICT(delivery_id) DO UPDATE SET
         claimed_at = excluded.claimed_at,
         owner_token = excluded.owner_token
       WHERE ${DELIVERY_REPLAYS_TABLE}.replayed_at = 0
         AND ${DELIVERY_REPLAYS_TABLE}.claimed_at < ?`,
      [deliveryId, now, ownerToken, staleBefore]
    );
    return changes > 0;
  }

  /**
   * 重投成功：记录完成时间（仅当 `owner_token` 仍匹配时生效）。
   * @returns 是否写入成功（`false` = 占位已被接管，迟到完成不得覆盖）
   */
  async completeReplay(
    deliveryId: string,
    now: number,
    ownerToken: string
  ): Promise<boolean> {
    await this.init();
    const changes = await this.run(
      `UPDATE ${DELIVERY_REPLAYS_TABLE}
          SET replayed_at = ?
        WHERE delivery_id = ? AND replayed_at = 0 AND owner_token = ?`,
      [now, deliveryId, ownerToken]
    );
    return changes > 0;
  }

  /**
   * 重投失败：释放占位，允许人工再次尝试（仅释放自己持有的占位）。
   * @returns 是否释放成功
   */
  async releaseReplay(
    deliveryId: string,
    ownerToken: string
  ): Promise<boolean> {
    await this.init();
    const changes = await this.run(
      `DELETE FROM ${DELIVERY_REPLAYS_TABLE}
        WHERE delivery_id = ? AND replayed_at = 0 AND owner_token = ?`,
      [deliveryId, ownerToken]
    );
    return changes > 0;
  }

  /**
   * legacy 重投记录审计（P1-1，**只报告不自动删**）。
   *
   * 旧版本 claim 直接写 `replayed_at`、无 `owner_token` ⇒ 无法区分「真完成」与
   * 「claim 后崩溃」。这里只统计 `replayed_at > 0 AND owner_token = ''` 的行供人工复核；
   * 新记录（带 token）不会被误报。
   */
  async auditLegacyReplays(
    limit: number = 20
  ): Promise<{ count: number; samples: string[] }> {
    await this.init();
    return this.auditLegacyReplaysInternal(limit);
  }

  /** 审计实现（要求 DB 已就绪；init 期间可直接调用，避免重入死锁） */
  private async auditLegacyReplaysInternal(
    limit: number
  ): Promise<{ count: number; samples: string[] }> {
    const rows = await this.all<{ delivery_id: string; replayed_at: number }>(
      `SELECT delivery_id, replayed_at FROM ${DELIVERY_REPLAYS_TABLE}
        WHERE replayed_at > 0 AND owner_token = ''
        ORDER BY replayed_at DESC LIMIT ?`,
      [limit]
    );
    const countRow = await this.get<{ n: number }>(
      `SELECT COUNT(*) AS n FROM ${DELIVERY_REPLAYS_TABLE}
        WHERE replayed_at > 0 AND owner_token = ''`
    );
    return {
      count: countRow?.n ?? 0,
      samples: rows.map((row) => `${row.delivery_id}@${row.replayed_at}`),
    };
  }

  /**
   * 出站统计（按渠道聚合；只读，供告警阈值校准与运维报表）。
   *
   * 轨迹按 `started_at` 取窗口；死信按 `created_at` 取同一窗口，两者口径一致。
   */
  async stats(query: DeliveryStatsQuery = {}): Promise<DeliveryStats> {
    await this.init();

    const conditions: string[] = [];
    const values: (string | number)[] = [];
    if (query.channel) {
      conditions.push('channel = ?');
      values.push(query.channel);
    }
    if (query.fromMs !== undefined) {
      conditions.push('started_at >= ?');
      values.push(query.fromMs);
    }
    if (query.toMs !== undefined) {
      conditions.push('started_at <= ?');
      values.push(query.toMs);
    }
    const where =
      conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';

    const rows = await this.all<StatsRow>(
      `SELECT channel,
         COUNT(*) AS total,
         SUM(CASE WHEN status = '${DELIVERY_TRACE_STATUS.success}' THEN 1 ELSE 0 END) AS success,
         SUM(CASE WHEN status = '${DELIVERY_TRACE_STATUS.failed}' THEN 1 ELSE 0 END) AS failed,
         AVG(duration_ms) AS avg_duration,
         MAX(CASE WHEN status = '${DELIVERY_TRACE_STATUS.failed}' THEN finished_at END) AS last_failure_at
       FROM ${DELIVERY_TRACES_TABLE} ${where}
       GROUP BY channel`,
      values
    );

    const deadConditions: string[] = [];
    const deadValues: (string | number)[] = [];
    if (query.channel) {
      deadConditions.push('channel = ?');
      deadValues.push(query.channel);
    }
    if (query.fromMs !== undefined) {
      deadConditions.push('created_at >= ?');
      deadValues.push(query.fromMs);
    }
    if (query.toMs !== undefined) {
      deadConditions.push('created_at <= ?');
      deadValues.push(query.toMs);
    }
    const deadWhere =
      deadConditions.length > 0 ? `WHERE ${deadConditions.join(' AND ')}` : '';
    const deadRows = await this.all<{ channel: string; cnt: number }>(
      `SELECT channel, COUNT(*) AS cnt FROM ${DELIVERY_DEADLETTER_TABLE}
       ${deadWhere} GROUP BY channel`,
      deadValues
    );
    const deadMap = new Map(deadRows.map((row) => [row.channel, row.cnt]));

    const channels = rows.map((row): DeliveryChannelStats => {
      const total = row.total ?? 0;
      const failed = row.failed ?? 0;
      return {
        channel: row.channel,
        total,
        success: row.success ?? 0,
        failed,
        failureRate: total > 0 ? failed / total : 0,
        avgDurationMs: Math.round(row.avg_duration ?? 0),
        lastFailureAtMs: row.last_failure_at ?? undefined,
        deadLetters: deadMap.get(row.channel) ?? 0,
      };
    });
    channels.sort(
      (a, b) =>
        b.failed - a.failed ||
        b.total - a.total ||
        a.channel.localeCompare(b.channel)
    );

    return {
      channels,
      total: channels.reduce((sum, item) => sum + item.total, 0),
      success: channels.reduce((sum, item) => sum + item.success, 0),
      failed: channels.reduce((sum, item) => sum + item.failed, 0),
      deadLetters: channels.reduce((sum, item) => sum + item.deadLetters, 0),
    };
  }

  /** 裁剪：先按时间（7 天），再按行数（各表保留最近 5000 行）；返回删除行数 */
  async prune(now: number = Date.now()): Promise<number> {
    await this.init();
    return this.pruneRows(now);
  }

  /** 裁剪实现（要求 DB 已就绪；init 期间直接调用，避免重入 init 死锁） */
  private async pruneRows(now: number): Promise<number> {
    const cutoff = now - DELIVERY_TRACE_RETENTION_MS;
    const traceByAge = await this.run(
      `DELETE FROM ${DELIVERY_TRACES_TABLE} WHERE started_at < ?`,
      [cutoff]
    );
    const traceByRows = await this.run(
      `DELETE FROM ${DELIVERY_TRACES_TABLE} WHERE delivery_id IN (
         SELECT delivery_id FROM ${DELIVERY_TRACES_TABLE}
         ORDER BY started_at DESC, delivery_id DESC
         LIMIT -1 OFFSET ?
       )`,
      [DELIVERY_TRACE_MAX_ROWS]
    );
    const deadByAge = await this.run(
      `DELETE FROM ${DELIVERY_DEADLETTER_TABLE} WHERE created_at < ?`,
      [cutoff]
    );
    const deadByRows = await this.run(
      `DELETE FROM ${DELIVERY_DEADLETTER_TABLE} WHERE delivery_id IN (
         SELECT delivery_id FROM ${DELIVERY_DEADLETTER_TABLE}
         ORDER BY created_at DESC, delivery_id DESC
         LIMIT -1 OFFSET ?
       )`,
      [DELIVERY_TRACE_MAX_ROWS]
    );
    const payloadByAge = await this.run(
      `DELETE FROM ${DELIVERY_PAYLOADS_TABLE} WHERE created_at < ?`,
      [cutoff]
    );
    const payloadByRows = await this.run(
      `DELETE FROM ${DELIVERY_PAYLOADS_TABLE} WHERE delivery_id IN (
         SELECT delivery_id FROM ${DELIVERY_PAYLOADS_TABLE}
         ORDER BY created_at DESC, delivery_id DESC
         LIMIT -1 OFFSET ?
       )`,
      [DELIVERY_TRACE_MAX_ROWS]
    );
    const replayByAge = await this.run(
      `DELETE FROM ${DELIVERY_REPLAYS_TABLE}
        WHERE (replayed_at > 0 AND replayed_at < ?)
           OR (replayed_at = 0 AND claimed_at < ?)`,
      [cutoff, now - DELIVERY_REPLAY_CLAIM_TTL_MS]
    );
    return (
      traceByAge +
      traceByRows +
      deadByAge +
      deadByRows +
      payloadByAge +
      payloadByRows +
      replayByAge
    );
  }

  close(): void {
    if (this.pruneTimer) {
      clearInterval(this.pruneTimer);
      this.pruneTimer = null;
    }
    if (this.db) {
      this.db.close();
      this.db = null;
    }
    this.initPromise = null;
  }

  private toTrace(row: TraceRow): DeliveryTrace {
    let fallbackSteps: string[] = [];
    try {
      fallbackSteps = JSON.parse(row.fallback_steps) as string[];
    } catch (err) {
      // @ignore-catch 单行 JSON 损坏不应打断整页历史查询
      logger.warn('出站降级步骤 JSON 解析失败（按空数组返回）', {
        deliveryId: row.delivery_id,
        error: String(err),
      });
    }
    return {
      deliveryId: row.delivery_id,
      channel: row.channel,
      chatId: row.chat_id ?? undefined,
      threadId: row.thread_id ?? undefined,
      ownerKey: row.owner_key ?? undefined,
      format: row.format,
      actualFormat: row.actual_format,
      status: row.status as DeliveryTraceStatus,
      error: row.error ?? undefined,
      durationMs: row.duration_ms,
      fallbackSteps,
      contentPreview: row.content_preview,
      startedAtMs: row.started_at,
      finishedAtMs: row.finished_at,
    };
  }

  private toDeadLetter(row: DeadLetterRow): DeliveryDeadLetter {
    // 0 = 仅重投占位（未完成）⇒ 对外仍视为「未重投」
    const replayedAtMs =
      row.replayed_at && row.replayed_at > 0 ? row.replayed_at : undefined;
    const replayability = resolveReplayability({
      ownerKey: row.owner_key ?? undefined,
      replayedAtMs,
      hasPayload: row.payload_id !== null,
      ambiguous: row.ambiguous === 1,
    });
    return {
      deliveryId: row.delivery_id,
      channel: row.channel,
      target: row.target,
      ownerKey: row.owner_key ?? undefined,
      error: row.error ?? undefined,
      contentPreview: row.content_preview,
      attempts: row.attempts,
      createdAtMs: row.created_at,
      replayedAtMs,
      replayable: replayability.replayable,
      replayBlockedReason: replayability.reason,
    };
  }

  private run(sql: string, params: unknown[] = []): Promise<number> {
    const db = this.db;
    if (!db) throw new Error('Database not initialized');
    return new Promise<number>((resolve, reject) => {
      db.run(
        sql,
        params,
        function (this: { changes?: number }, err: Error | null) {
          if (err) reject(err);
          else resolve(this.changes ?? 0);
        }
      );
    });
  }

  private get<T>(sql: string, params: unknown[] = []): Promise<T | undefined> {
    const db = this.db;
    if (!db) throw new Error('Database not initialized');
    return new Promise<T | undefined>((resolve, reject) => {
      db.get(sql, params, (err: Error | null, row: T | undefined) =>
        err ? reject(err) : resolve(row)
      );
    });
  }

  private all<T>(sql: string, params: unknown[] = []): Promise<T[]> {
    const db = this.db;
    if (!db) throw new Error('Database not initialized');
    return new Promise<T[]>((resolve, reject) => {
      db.all(sql, params, (err: Error | null, rows: T[] | undefined) =>
        err ? reject(err) : resolve(rows ?? [])
      );
    });
  }
}

let _instance: DeliveryTraceStore | null = null;

/** 全局单例（惰性建表；与 `getMessageTraceStore` 同构） */
export function getDeliveryTraceStore(): DeliveryTraceStore {
  if (!_instance) _instance = new DeliveryTraceStore();
  return _instance;
}

/** 重置单例（仅测试用） */
export function resetDeliveryTraceStoreForTest(): void {
  _instance?.close();
  _instance = null;
}

/**
 * best-effort 持久化一条终态投递轨迹（fire-and-forget）。
 *
 * 失败只 `logger.warn`，**不向上抛** —— 观测面写盘不得阻塞/影响投递主流程。
 */
export function persistDeliveryTrace(trace: DeliveryTraceInput): void {
  void getDeliveryTraceStore()
    .record(trace)
    .catch((err) => {
      // @ignore-catch 观测面写盘失败不得反噬投递主流程
      logger.warn('出站投递轨迹持久化失败（非致命）', {
        channel: trace.channel,
        error: String(err),
      });
    });
}
