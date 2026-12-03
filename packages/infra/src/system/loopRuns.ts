/**
 * LoopRun 台账（P1-1，2026-12-03）
 *
 * 方案：`dev_docs/20261203/Agent与循环优化方案-20261203.md` §5 P1-1。
 *
 * 目的：给「循环 / 迭代执行」一份**独立于 `agent_runs`** 的运行台账 ——
 * `agent_runs` 只记 AgentTool 子代理，循环（ReAct / TAOR / PDCA / cron / selfWake…）
 * 此前没有统一归因。本表只回答四件事：
 *   ① 哪个循环（`loop_type`）；② 用了哪个角色（`role_id`，可空）；
 *   ③ 为什么停（`stop_reason`）；④ 触发依据（`trigger_kind` / `policy_version`）。
 *
 * 纪律：
 * - **不改 `agent_runs` 语义**（两类指标分源）；
 * - **fail-open**：台账写失败只 warn，不阻断循环（观测设施不得成为业务单点）；
 * - 状态/原因**一律带 `loop_` 前缀**（`lint:state-ratchet` 的域前缀约定，
 *   避免把跨域通用词 `completed` / `failed` 划进词汇表）。
 */
import { randomUUID } from 'node:crypto';
import { Database } from '@openliri/infra/external';
import { resolveDbPath } from '@openliri/infra/environment';
import { getLogger } from '@openliri/infra/monitoring';

const logger = getLogger('infra:loop-runs');

export const LOOP_RUNS_TABLE = 'loop_runs';

/** 统一停止原因（域前缀，避免与其它域状态词冲突） */
export const LOOP_STOP_REASONS = [
  'loop_completed',
  'loop_max_turns',
  'loop_budget_exhausted',
  'loop_aborted',
  'loop_timeout',
  'loop_environment_blocked',
  'loop_blocked',
  'loop_error',
] as const;
export type LoopStopReason = (typeof LOOP_STOP_REASONS)[number];

/** 运行状态（由 stopReason 派生，不单独写入业务判断） */
export const LOOP_RUN_STATUSES = [
  'loop_succeeded',
  'loop_failed',
  'loop_aborted',
] as const;
export type LoopRunStatus = (typeof LOOP_RUN_STATUSES)[number];

/** 触发来源（P1-3：触发依据的最小投影） */
export const LOOP_TRIGGER_KINDS = [
  'chat',
  'schedule',
  'self_wake',
  'goal',
  'pdca',
  'manual',
  'system',
] as const;
export type LoopTriggerKind = (typeof LOOP_TRIGGER_KINDS)[number];

/** 循环类型（已知值；未知值也允许写入，便于新循环先观测后登记） */
export type LoopType = 'react' | 'taor' | 'pdca' | 'cron' | 'selfwake' | string;

export interface LoopRunInput {
  loopType: LoopType;
  /** 循环实例键（cron jobId / taskId / sessionId；可空） */
  loopKey?: string;
  sessionId?: string;
  /** 本次运行的角色（PDCA 阶段角色 / 未来 cron 角色） */
  roleId?: string;
  stopReason: LoopStopReason;
  triggerKind?: LoopTriggerKind;
  /** 触发时所依据的命令策略版本（P1-3；无则省略） */
  policyVersion?: string;
  /** 重试次数（循环自身的重试；无则 0） */
  retries?: number;
  startedAt: number;
  endedAt: number;
  metadata?: Record<string, unknown>;
}

export interface LoopRunRow extends LoopRunInput {
  id: string;
  status: LoopRunStatus;
}

export interface LoopRunAggregate {
  loopType: string;
  total: number;
  succeeded: number;
  failed: number;
  aborted: number;
  /** stopReason → 次数 */
  byStopReason: Record<string, number>;
}

/**
 * `TerminationReason`（packages/query 的统一终止枚举）→ 台账停止原因。
 *
 * 为什么用 `string` 入参：infra 不得依赖 query（反向依赖）；调用方传自己的终止原因即可。
 */
export function mapTerminationToStopReason(
  reason: string | undefined
): LoopStopReason {
  switch (reason) {
    case 'completed':
      return 'loop_completed';
    case 'max_turns':
      return 'loop_max_turns';
    case 'budget_exhausted':
    case 'output_budget_exhausted':
      return 'loop_budget_exhausted';
    case 'aborted':
    case 'system_aborted':
      return 'loop_aborted';
    case 'timeout':
      return 'loop_timeout';
    case 'environment_blocked':
      return 'loop_environment_blocked';
    case 'awaiting_approval':
      return 'loop_blocked';
    case undefined:
    case '':
      return 'loop_error';
    default:
      return 'loop_error';
  }
}

/** 由停止原因派生运行状态（唯一派生点，避免各调用方各自判断） */
export function statusForStopReason(reason: LoopStopReason): LoopRunStatus {
  if (reason === 'loop_completed') return 'loop_succeeded';
  if (reason === 'loop_aborted') return 'loop_aborted';
  return 'loop_failed';
}

/** 分组维度（P1-1 验收：可按 loopType / roleId 聚合） */
export type LoopRunGroupBy = 'loopType' | 'roleId';

/** 按任意维度聚合的结果（`key` = loopType 值或 roleId） */
export interface LoopRunGroupAggregate {
  key: string;
  total: number;
  succeeded: number;
  failed: number;
  aborted: number;
  /** stopReason → 次数 */
  byStopReason: Record<string, number>;
}

/** 台账查询条件（HTTP 端点 / 测试共用） */
export interface LoopRunQuery {
  limit?: number;
  loopType?: string;
  roleId?: string;
  triggerKind?: string;
}

/**
 * 按 `loopType` 或 `roleId` 聚合（纯函数）。
 *
 * `roleId` 缺失的运行归入 `unassigned`（如实展示"未归属角色"，不臆造）。
 */
export function aggregateLoopRunsBy(
  rows: readonly LoopRunRow[],
  groupBy: LoopRunGroupBy
): LoopRunGroupAggregate[] {
  const byKey = new Map<string, LoopRunGroupAggregate>();
  for (const row of rows) {
    const key =
      groupBy === 'roleId' ? (row.roleId ?? 'unassigned') : row.loopType;
    const current = byKey.get(key) ?? {
      key,
      total: 0,
      succeeded: 0,
      failed: 0,
      aborted: 0,
      byStopReason: {},
    };
    current.total += 1;
    if (row.status === 'loop_succeeded') current.succeeded += 1;
    else if (row.status === 'loop_aborted') current.aborted += 1;
    else current.failed += 1;
    current.byStopReason[row.stopReason] =
      (current.byStopReason[row.stopReason] ?? 0) + 1;
    byKey.set(key, current);
  }
  return [...byKey.values()].sort((a, b) => b.total - a.total);
}

/** 按 loopType 聚合（既有口径；等价于 `aggregateLoopRunsBy(rows,'loopType')`） */
export function aggregateLoopRuns(
  rows: readonly LoopRunRow[]
): LoopRunAggregate[] {
  return aggregateLoopRunsBy(rows, 'loopType').map((group) => ({
    loopType: group.key,
    total: group.total,
    succeeded: group.succeeded,
    failed: group.failed,
    aborted: group.aborted,
    byStopReason: group.byStopReason,
  }));
}

/** 本模块表结构（域前缀，避免同名 DDL 常量被判重） */
const LOOP_RUNS_DDL = [
  `CREATE TABLE IF NOT EXISTS ${LOOP_RUNS_TABLE} (
    id             TEXT PRIMARY KEY,
    loop_type      TEXT NOT NULL,
    loop_key       TEXT,
    session_id     TEXT,
    role_id        TEXT,
    status         TEXT NOT NULL,
    stop_reason    TEXT NOT NULL,
    trigger_kind   TEXT,
    policy_version TEXT,
    retries        INTEGER NOT NULL DEFAULT 0,
    started_at     INTEGER NOT NULL,
    ended_at       INTEGER NOT NULL,
    metadata_json  TEXT
  )`,
  `CREATE INDEX IF NOT EXISTS idx_loop_runs_type_time
     ON ${LOOP_RUNS_TABLE}(loop_type, ended_at)`,
  `CREATE INDEX IF NOT EXISTS idx_loop_runs_role_time
     ON ${LOOP_RUNS_TABLE}(role_id, ended_at)`,
];

interface LoopRunRawRow {
  id: string;
  loop_type: string;
  loop_key: string | null;
  session_id: string | null;
  role_id: string | null;
  status: string;
  stop_reason: string;
  trigger_kind: string | null;
  policy_version: string | null;
  retries: number;
  started_at: number;
  ended_at: number;
  metadata_json: string | null;
}

function toRow(raw: LoopRunRawRow): LoopRunRow {
  let metadata: Record<string, unknown> | undefined;
  if (raw.metadata_json) {
    try {
      const parsed: unknown = JSON.parse(raw.metadata_json);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        metadata = parsed as Record<string, unknown>;
      }
    } catch {
      // 坏 JSON ⇒ 不猜（台账边界校验）
    }
  }
  return {
    id: raw.id,
    loopType: raw.loop_type,
    ...(raw.loop_key ? { loopKey: raw.loop_key } : {}),
    ...(raw.session_id ? { sessionId: raw.session_id } : {}),
    ...(raw.role_id ? { roleId: raw.role_id } : {}),
    status: raw.status as LoopRunStatus,
    stopReason: raw.stop_reason as LoopStopReason,
    ...(raw.trigger_kind
      ? { triggerKind: raw.trigger_kind as LoopTriggerKind }
      : {}),
    ...(raw.policy_version ? { policyVersion: raw.policy_version } : {}),
    retries: Number(raw.retries ?? 0),
    startedAt: Number(raw.started_at ?? 0),
    endedAt: Number(raw.ended_at ?? 0),
    ...(metadata ? { metadata } : {}),
  };
}

export class LoopRunStore {
  private db: Database | null = null;
  private initPromise: Promise<void> | null = null;

  constructor(private readonly dbPath: string = resolveDbPath()) {}

  async init(): Promise<void> {
    if (this.db) return;
    // 初始化失败时清空缓存，下次写入可重试（与 getLoopRunStore 的注释一致）
    this.initPromise ??= this.doInit().catch((err: unknown) => {
      this.initPromise = null;
      throw err;
    });
    await this.initPromise;
  }

  private async doInit(): Promise<void> {
    this.db = await new Promise<Database>((resolve, reject) => {
      const db = new Database(this.dbPath, (err: Error | null) =>
        err ? reject(err) : resolve(db)
      );
    });
    for (const sql of LOOP_RUNS_DDL) {
      await new Promise<void>((resolve, reject) => {
        this.db!.run(sql, (err: Error | null) => (err ? reject(err) : resolve()));
      });
    }
  }

  /**
   * 记录一次循环运行（**fail-open**：写失败只 warn，不抛给循环）。
   */
  async record(input: LoopRunInput): Promise<void> {
    try {
      await this.init();
      const status = statusForStopReason(input.stopReason);
      const metadataJson = input.metadata
        ? JSON.stringify(input.metadata)
        : null;
      await new Promise<void>((resolve, reject) => {
        this.db!.run(
          `INSERT INTO ${LOOP_RUNS_TABLE}
             (id, loop_type, loop_key, session_id, role_id, status, stop_reason,
              trigger_kind, policy_version, retries, started_at, ended_at, metadata_json)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [
            randomUUID(),
            input.loopType,
            input.loopKey ?? null,
            input.sessionId ?? null,
            input.roleId ?? null,
            status,
            input.stopReason,
            input.triggerKind ?? null,
            input.policyVersion ?? null,
            input.retries ?? 0,
            input.startedAt,
            input.endedAt,
            metadataJson,
          ],
          (err: Error | null) => (err ? reject(err) : resolve())
        );
      });
    } catch (err) {
      logger.warn('loop_runs 写入失败（不影响循环）', {
        loopType: input.loopType,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  /** 最近 N 条（按结束时间倒序） */
  async listRecent(limit = 100): Promise<LoopRunRow[]> {
    return this.query({ limit });
  }

  /** 条件查询（精确匹配；按结束时间倒序） */
  async query(filter: LoopRunQuery = {}): Promise<LoopRunRow[]> {
    await this.init();
    const safeLimit = Math.max(
      1,
      Math.min(1000, Math.floor(filter.limit ?? 100))
    );
    const clauses: string[] = [];
    const params: string[] = [];
    if (filter.loopType) {
      clauses.push('loop_type = ?');
      params.push(filter.loopType);
    }
    if (filter.roleId) {
      clauses.push('role_id = ?');
      params.push(filter.roleId);
    }
    if (filter.triggerKind) {
      clauses.push('trigger_kind = ?');
      params.push(filter.triggerKind);
    }
    const where = clauses.length > 0 ? ` WHERE ${clauses.join(' AND ')}` : '';
    return await new Promise<LoopRunRow[]>((resolve, reject) => {
      this.db!.all(
        `SELECT * FROM ${LOOP_RUNS_TABLE}${where} ORDER BY ended_at DESC LIMIT ?`,
        [...params, safeLimit],
        (err: Error | null, rows: LoopRunRawRow[]) =>
          err ? reject(err) : resolve((rows ?? []).map(toRow))
      );
    });
  }

  /** 最近 N 条的按类型聚合（HTTP 端点用） */
  async aggregate(limit = 1000): Promise<LoopRunAggregate[]> {
    return aggregateLoopRuns(await this.listRecent(limit));
  }

  /** 测试/退出清理 */
  async close(): Promise<void> {
    const db = this.db;
    this.db = null;
    this.initPromise = null;
    if (!db) return;
    await new Promise<void>((resolve) => db.close(() => resolve()));
  }
}

let instance: LoopRunStore | null = null;

/** 全局单例（与 `getAgentRunStore` 同形态） */
export function getLoopRunStore(): LoopRunStore {
  if (!instance) {
    instance = new LoopRunStore();
    void instance.init().catch((err: unknown) => {
      logger.warn('loop_runs 初始化失败（首次写入时会再试）', {
        error: err instanceof Error ? err.message : String(err),
      });
    });
  }
  return instance;
}

/** 测试专用：替换/复位全局单例 */
export function setLoopRunStoreForTest(store: LoopRunStore | null): void {
  instance = store;
}
