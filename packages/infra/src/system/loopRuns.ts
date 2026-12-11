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
import { AppError, ErrorCategory, ErrorSeverity } from '@openliri/infra/error';
// P1（2026-12-10）：循环语义 facet —— 22 个终止原因的无损投影（见 loopFacets.ts）
import {
  LOOP_UNCLASSIFIED_STOP_REASON,
  facetForStopReason,
  facetForTerminationReason,
  type LoopOutcome,
} from './loopFacets';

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
  // 2026-12-11：**强制收敛**独立成桶（探索疲劳 / 探索预算触顶，未完成但可续）。
  // 此前借用 loop_error（聚合把"收敛"计成失败）或 loop_max_turns（把"收敛"计成"轮次耗尽"）。
  'loop_converged',
  // P1（2026-12-10）：未登记 / 空终止原因的显式桶 —— 可聚合计数，不再混入 loop_error
  LOOP_UNCLASSIFIED_STOP_REASON,
] as const;
export type LoopStopReason = (typeof LOOP_STOP_REASONS)[number];

/** 运行状态（由 facet.outcome 派生，不单独写入业务判断） */
export const LOOP_RUN_STATUSES = [
  'loop_succeeded',
  'loop_failed',
  'loop_aborted',
  // P2（2026-12-10）：审批挂起 / 环境阻塞 / 验证升级 —— 可续、需人，不再伪装成 failed
  'loop_paused',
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

/**
 * 已知循环类型（P0-3，2026-12-10）。
 *
 * 旧定义为 `... | string`：名义受控、实际失守 —— 2026-12-10 实测生产代码已出现 11 种
 * 字面量，远超原声明 5 个。现收敛为**已知值 union**：
 * - 新增循环类型必须先加入本清单（编译期可见）；
 * - 插件 / 实验等**运行时**写入须先 `registerLoopType()` 登记，再经 `resolveLoopType()` 取值；
 *   未登记即抛错（fail-fast，不静默接受野值）。
 */
export const KNOWN_LOOP_TYPES = [
  'react',
  'taor',
  'pdca',
  'goal',
  'selfwake',
  'cron',
  'dream',
  'knowledge_compile',
  'alwayson',
  'stage',
  'adaptation',
] as const;
export type LoopType = (typeof KNOWN_LOOP_TYPES)[number];

/** 运行时登记表（初始 = 已知值；只增不删） */
const runtimeLoopTypes = new Set<string>(KNOWN_LOOP_TYPES);

/** 显式登记新循环类型（插件 / 实验循环）；已登记则幂等 */
export function registerLoopType(loopType: string, registeredBy: string): void {
  if (!/^[a-z][a-z0-9_]{1,40}$/.test(loopType)) {
    throw new AppError(
      `非法循环类型「${loopType}」：只接受小写蛇形标识（a-z0-9_，2-41 字符）。`,
      ErrorCategory.CONFIGURATION,
      ErrorSeverity.HIGH,
      '1000'
    );
  }
  if (runtimeLoopTypes.has(loopType)) return;
  runtimeLoopTypes.add(loopType);
  logger.warn('loop_type_registered', { loopType, registeredBy });
}

/** 运行时解析循环类型：未登记 ⇒ 抛错（fail-fast，不静默接受野值） */
export function resolveLoopType(raw: string): LoopType {
  if (!runtimeLoopTypes.has(raw)) {
    throw new AppError(
      `未登记的循环类型「${raw}」：请先在 packages/infra/src/system/loopRuns.ts 的` +
        ' KNOWN_LOOP_TYPES 登记，或在运行时调用 registerLoopType()。',
      ErrorCategory.CONFIGURATION,
      ErrorSeverity.HIGH,
      '1000'
    );
  }
  return raw as LoopType;
}

export interface LoopRunInput {
  loopType: LoopType;
  /** 循环实例键（cron jobId / taskId / sessionId；可空） */
  loopKey?: string;
  /**
   * 外层循环的 `loopKey`（P3，显式传）。
   *
   * 语义：`parent_id` 存的是**父循环的 loop_key**（不是父行主键 —— loop_key 可多次运行）；
   * 由内层调用方在自己确知外层身份时显式传入，不做运行上下文注入（隐式状态不可测）。
   */
  parentLoopKey?: string;
  sessionId?: string;
  /** 本次运行的角色（PDCA 阶段角色 / 未来 cron 角色） */
  roleId?: string;
  stopReason: LoopStopReason;
  /**
   * 原始终止原因（`TerminationReason` 等）。
   *
   * 粗桶有损（`awaiting_approval` 与「跳过」共用 `loop_blocked`）⇒ 提供时按原始原因
   * 派生 facet/status，并**自动并入 `metadata.terminationReason` 落库**（P4）：
   * facet 是 `reason → facet` 的纯函数，持久化输入即可在读取侧无损重算。
   */
  terminationReason?: string;
  triggerKind?: LoopTriggerKind;
  /** 触发时所依据的命令策略版本（P1-3；无则省略） */
  policyVersion?: string;
  /** 重试次数（循环自身的重试；无则 0） */
  retries?: number;
  startedAt: number;
  endedAt: number;
  metadata?: Record<string, unknown>;
}

export interface LoopRunRow extends Omit<
  LoopRunInput,
  'loopType' | 'parentLoopKey' | 'terminationReason'
> {
  /**
   * 读侧容忍历史值：库内可能留有 `LoopType` 收紧前写入的未登记类型
   * （写侧是 `LoopType` + `resolveLoopType()` fail-fast，读侧不因历史行报错）。
   */
  loopType: string;
  /** 外层循环的 `loop_key`（P3；历史行无此列 ⇒ 省略） */
  parentId?: string;
  id: string;
  status: LoopRunStatus;
}

export interface LoopRunAggregate {
  loopType: string;
  total: number;
  succeeded: number;
  failed: number;
  aborted: number;
  /** P2：暂停 / 等待人介入（与 failed 分开计数） */
  paused: number;
  /** P1：未分类原因计数（不混入 failed，便于发现失配写入点） */
  unclassified: number;
  /** P4：outcome=incomplete（可续但未完成）计数 */
  incomplete: number;
  /** P4：facet.resumable 计数（含 failed-but-resumable，如 compaction_failed） */
  resumable: number;
  /** P4：facet.needsHuman 计数（审批挂起 / 环境阻塞 / 验证升级） */
  needsHuman: number;
  /** stopReason（或原始原因）→ 次数 */
  byStopReason: Record<string, number>;
}

/**
 * `TerminationReason`（packages/query 的统一终止枚举）→ 台账粗桶。
 *
 * 为什么用 `string` 入参：infra 不得依赖 query（反向依赖）；调用方传自己的终止原因即可。
 * 未登记原因返回 `loop_unclassified`（不再塌陷成 `loop_error`，否则无法计数）。
 */
export function mapTerminationToStopReason(
  reason: string | undefined
): LoopStopReason {
  return facetForTerminationReason(reason).bucket;
}

/**
 * outcome → 运行状态（穷尽映射：新增 outcome 不补此处即编译失败）。
 *
 * P2 决策「先 facet-only」：`incomplete` 仍落 `loop_failed`，不新增 `loop_incomplete`。
 */
const STATUS_BY_OUTCOME: Readonly<Record<LoopOutcome, LoopRunStatus>> = {
  success: 'loop_succeeded',
  aborted: 'loop_aborted',
  paused: 'loop_paused',
  incomplete: 'loop_failed',
  failed: 'loop_failed',
};

/** outcome → 运行状态（P1 起唯一派生入口） */
function statusForOutcome(outcome: LoopOutcome): LoopRunStatus {
  return STATUS_BY_OUTCOME[outcome];
}

/** 由停止原因派生运行状态（桶默认 facet；历史行与直接写桶的调用方用） */
export function statusForStopReason(reason: LoopStopReason): LoopRunStatus {
  return statusForOutcome(facetForStopReason(reason).outcome);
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
  /** P2：暂停 / 等待人介入（与 failed 分开计数） */
  paused: number;
  /** P1：未分类原因计数（不混入 failed，便于发现失配写入点） */
  unclassified: number;
  /** P4：outcome=incomplete（可续但未完成）计数 */
  incomplete: number;
  /** P4：facet.resumable 计数（含 failed-but-resumable，如 compaction_failed） */
  resumable: number;
  /** P4：facet.needsHuman 计数（审批挂起 / 环境阻塞 / 验证升级） */
  needsHuman: number;
  /** stopReason（或原始原因）→ 次数 */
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
      paused: 0,
      unclassified: 0,
      incomplete: 0,
      resumable: 0,
      needsHuman: 0,
      byStopReason: {},
    };
    current.total += 1;
    if (row.status === 'loop_succeeded') current.succeeded += 1;
    else if (row.status === 'loop_aborted') current.aborted += 1;
    else if (row.status === 'loop_paused') current.paused += 1;
    else current.failed += 1;
    // P4：从落库的原始原因还原 facet（历史行无原因 ⇒ 用桶默认；粗桶无法还原 resumable）
    const rawReason =
      typeof row.metadata?.terminationReason === 'string'
        ? row.metadata.terminationReason
        : undefined;
    const facet = rawReason
      ? facetForTerminationReason(rawReason)
      : facetForStopReason(row.stopReason);
    // 显式未分类桶与「库内历史/损坏的未知 stop_reason」都计入未分类（可数）
    if (
      row.stopReason === LOOP_UNCLASSIFIED_STOP_REASON ||
      facet.unclassified
    ) {
      current.unclassified += 1;
    }
    if (facet.outcome === 'incomplete') current.incomplete += 1;
    if (facet.resumable) current.resumable += 1;
    if (facet.needsHuman) current.needsHuman += 1;
    // 分布键优先用原始原因（粗桶会把 max_turns / compaction_failed 等同桶值合并）
    const reasonKey = rawReason ?? row.stopReason;
    current.byStopReason[reasonKey] =
      (current.byStopReason[reasonKey] ?? 0) + 1;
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
    paused: group.paused,
    unclassified: group.unclassified,
    incomplete: group.incomplete,
    resumable: group.resumable,
    needsHuman: group.needsHuman,
    byStopReason: group.byStopReason,
  }));
}

/**
 * P2-3（2026-12-10）：历史状态回填 —— 把能证明「暂停 / 需人」的旧行从 `failed` 还原为 `loop_paused`。
 *
 * 为什么不只按 `stop_reason='loop_blocked'` 回填：该桶同时承载「跳过未执行」
 * （dream / adaptation / shadow 冻结），一律改 paused 会把「没跑」谎报成「等人」。
 * 只回填两类可证明的旧行：
 * - `loop_environment_blocked`：权限 / 环境阻塞（facet 恒为 paused）；
 * - `loop_blocked` 且 `metadata_json` 记有 `terminationReason: "awaiting_approval"`。
 *
 * 幂等：只改 `status='loop_failed'` 且条件命中的行，重复执行为 0 行。
 */
export async function backfillPausedStatus(db: Database): Promise<number> {
  const sql = `UPDATE ${LOOP_RUNS_TABLE}
       SET status = 'loop_paused'
     WHERE status = 'loop_failed'
       AND (
         stop_reason = 'loop_environment_blocked'
         OR (
           stop_reason = 'loop_blocked'
           AND metadata_json LIKE '%"terminationReason":"awaiting_approval"%'
         )
       )`;
  await new Promise<void>((resolve, reject) => {
    db.run(sql, (err: Error | null) => (err ? reject(err) : resolve()));
  });
  return await new Promise<number>((resolve, reject) => {
    db.get(
      'SELECT changes() AS n',
      (err: Error | null, row: { n?: number } | undefined) =>
        err ? reject(err) : resolve(Number(row?.n ?? 0))
    );
  });
}

/**
 * P3-1（2026-12-10）：旧库补列 `parent_id`（幂等）。
 *
 * `CREATE TABLE IF NOT EXISTS` 不会给已存在的表加列 ⇒ 先 `PRAGMA table_info` 探测，
 * 缺列才 `ALTER TABLE ... ADD COLUMN`（SQLite 只允许新增可空列，符合「只增列」红线）。
 */
async function ensureParentIdColumn(db: Database): Promise<void> {
  const columns = await new Promise<Array<{ name: string }>>(
    (resolve, reject) => {
      db.all(
        `PRAGMA table_info(${LOOP_RUNS_TABLE})`,
        (err: Error | null, rows: Array<{ name: string }>) =>
          err ? reject(err) : resolve(rows ?? [])
      );
    }
  );
  if (columns.some((column) => column.name === 'parent_id')) return;
  await new Promise<void>((resolve, reject) => {
    db.run(
      `ALTER TABLE ${LOOP_RUNS_TABLE} ADD COLUMN parent_id TEXT`,
      (err: Error | null) => (err ? reject(err) : resolve())
    );
  });
}

/** 本模块表结构（域前缀，避免同名 DDL 常量被判重） */
const LOOP_RUNS_DDL = [
  `CREATE TABLE IF NOT EXISTS ${LOOP_RUNS_TABLE} (
    id             TEXT PRIMARY KEY,
    loop_type      TEXT NOT NULL,
    loop_key       TEXT,
    parent_id      TEXT,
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
  parent_id: string | null;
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
    ...(raw.parent_id ? { parentId: raw.parent_id } : {}),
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
        this.db!.run(sql, (err: Error | null) =>
          err ? reject(err) : resolve()
        );
      });
    }
    // P3-1：旧库补 parent_id 列（幂等）
    await ensureParentIdColumn(this.db!);
    // P2-3：历史行回填（幂等；无命中不写日志）
    const backfilled = await backfillPausedStatus(this.db!);
    if (backfilled > 0) {
      logger.info('loop_runs 历史状态回填完成', {
        count: backfilled,
        status: 'loop_paused',
      });
    }
  }

  /**
   * 记录一次循环运行（**fail-open**：写失败只 warn，不抛给循环）。
   */
  async record(input: LoopRunInput): Promise<void> {
    // P4：写入前校验循环类型（未登记 ⇒ 拒写并单独告警，不与 SQLite 写失败混为一谈）
    let loopType: LoopType;
    try {
      loopType = resolveLoopType(input.loopType);
    } catch (err) {
      logger.warn('loop_type_rejected', {
        loopType: input.loopType,
        error: err instanceof Error ? err.message : String(err),
      });
      return;
    }
    try {
      await this.init();
      // 有原始原因时优先按其 facet 派生（粗桶无法区分审批挂起与跳过）
      const facet = input.terminationReason
        ? facetForTerminationReason(input.terminationReason)
        : facetForStopReason(input.stopReason);
      const status = statusForOutcome(facet.outcome);
      // 单一事实源：给了原始原因 ⇒ stop_reason 必须取 facet.bucket，避免与 status 各源一处
      const stopReason = input.terminationReason
        ? facet.bucket
        : input.stopReason;
      // P4：原始原因随 metadata 落库（facet 纯函数 ⇒ 落输入即可无损重算 outcome）
      const metadata = input.terminationReason
        ? {
            ...(input.metadata ?? {}),
            terminationReason: input.terminationReason,
          }
        : input.metadata;
      const metadataJson = metadata ? JSON.stringify(metadata) : null;
      await new Promise<void>((resolve, reject) => {
        this.db!.run(
          `INSERT INTO ${LOOP_RUNS_TABLE}
             (id, loop_type, loop_key, parent_id, session_id, role_id, status,
              stop_reason, trigger_kind, policy_version, retries, started_at,
              ended_at, metadata_json)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [
            randomUUID(),
            loopType,
            input.loopKey ?? null,
            input.parentLoopKey ?? null,
            input.sessionId ?? null,
            input.roleId ?? null,
            status,
            stopReason,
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
