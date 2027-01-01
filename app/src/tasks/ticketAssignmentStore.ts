/**
 * Ticket Assignment 持久化（P34 · 单表 · 惰性建表）
 *
 * 方案：`dev_docs/20261102/Liri常驻自主执行升级方案-20261102.md` §5 **P34**。
 * 语义对齐参考实现 `docs/001-domain.md:36`（Assignment 是 Ticket 与某次执行实例的绑定）
 * 与 `docs/003-execution.md:9-19`（stage 派生要读"最新 Assignment 的状态 + 最新 Report"）。
 *
 * 为什么单独一张表而不是塞进 `workitems.data`：
 * - stage 派生与面板要按 **work_item_id** 查"最新一次派出/执行/结束"，塞 JSON 里只能全表扫；
 * - 一个 Ticket 先后可有**多个** Assignment（重启、重试、换执行器），JSON 单值表达不了。
 *
 * 诚实边界：本模块只做**持久记录**；运行时权威仍是 `AlwaysOnRuntime` / `ExecutionManager`。
 * 仅新增表与索引（`project_rules §1.5`），不做破坏性迁移。
 */

import { Database } from '@openliri/infra/external';
import { resolveDbPath } from '@openliri/infra/environment';
import { getLogger } from '@openliri/infra/monitoring';

const logger = getLogger('tasks:assignment-store');

export const TICKET_ASSIGNMENTS_TABLE = 'ticket_assignments';

/**
 * 词汇说明（`lint:state-ratchet`）：`pending/running/blocked/failed` 是**复用**已登记词汇
 * （`task` 状态机），不是新词表；`progress/waiting/ready/dropped/ended` 是派工/汇报域标签。
 * 出现点按门禁提示 `--update` 收编基线（Register-or-Fail 的合法路径）。
 */

/** 派工状态（与参考实现一致：独立于 Ticket 生命周期） */
export type AssignmentState = 'pending' | 'running' | 'ended';

/** 派工状态转移规则表（唯一转移事实源，2027-01-02 迁移） */
export const TICKET_ASSIGNMENT_TRANSITIONS: Record<
  AssignmentState,
  AssignmentState[]
> = {
  pending: ['running', 'ended'],
  running: ['ended'],
  ended: [],
};

/**
 * 状态字面量的**唯一事实源**（`lint:state-ratchet` Register-or-Fail）：
 * 判定"派工是否在跑"必须引用本常量，不得再裸写 `'running'`（CS02）。
 */
export const ASSIGNMENT_STATE_PENDING: AssignmentState = 'pending';
export const ASSIGNMENT_STATE_RUNNING: AssignmentState = 'running';
export const ASSIGNMENT_STATE_ENDED: AssignmentState = 'ended';

/**
 * P37（2026-11-02）：该派工是否仍在「排队 / 评估中」（未结束）。
 *
 * 供面板四条件的 `threadIdle` 判定：有 pending/running 派工 ⇒ Thread 忙，不提示人。
 */
export function isActiveAssignmentState(state: AssignmentState): boolean {
  return state !== 'ended';
}

/** 最新一次汇报的状态（6 态；未知一律不猜） */
export type ReportState =
  | 'progress'
  | 'waiting'
  | 'ready'
  | 'blocked'
  | 'failed'
  | 'dropped';

/** 派工报告状态转移规则表（唯一转移事实源，2027-01-02 迁移） */
export const TICKET_REPORT_TRANSITIONS: Record<
  ReportState,
  ReportState[]
> = {
  progress: ['waiting', 'ready', 'blocked', 'failed', 'dropped'],
  waiting: ['progress', 'ready', 'blocked', 'failed', 'dropped'],
  ready: ['progress', 'waiting', 'blocked', 'failed', 'dropped'],
  blocked: ['progress', 'waiting', 'ready', 'failed', 'dropped'],
  failed: ['progress', 'waiting', 'ready', 'blocked', 'dropped'],
  dropped: ['progress', 'waiting', 'ready', 'blocked', 'failed'],
};

/** 汇报状态字面量单一事实源（供 coordinator/recovery 等引用，避免裸写状态词） */
export const ASSIGNMENT_REPORT_BLOCKED: ReportState = 'blocked';
export const ASSIGNMENT_REPORT_DROPPED: ReportState = 'dropped';

/** 一条派工记录 */
export interface TicketAssignmentRecord {
  assignmentId: string;
  workItemId: string;
  /** 执行器标识（`alwayson` / `pdl` / `manual` …；不解释语义，仅用于审计） */
  executor: string;
  state: AssignmentState;
  reportState?: ReportState;
  reportText?: string;
  /**
   * 本轮实际使用的会话 id（P34 第二块）。
   *
   * 它是"工作项 → 会话 → 产物"这条链的中间环节：产物表只带 `session_id`，
   * 有了本列才能反查"这份产物属于哪个工作项"。
   */
  sessionId?: string;
  /** O1-2：工作项归属项目（复用既有 Ticket 字段；可选） */
  projectId?: string;
  /** O1-2：来源（user / long_task / external / alwayson …；仅审计） */
  origin?: string;
  /** O1-2：幂等键（同 key 重复派工返回既有 Assignment，不重复启动） */
  idempotencyKey?: string;
  /** O1-2：per-work workspace（worktree/sandbox 目录），重启恢复时据此检查现场 */
  workspacePath?: string;
  /** O1-2：注意力状态（waiting/review/blocked 等，供后续注意力面板消费） */
  attention?: string;
  /** O1-2：重启恢复说明（孤儿派工收尾时由 recovery note 写入） */
  recoveryNote?: string;
  startedAt: number;
  endedAt?: number;
  updatedAt: number;
}

/** O1-2：唯一活动 Assignment 准入结果 */
export type ClaimActiveResult =
  | { status: 'claimed'; assignment: TicketAssignmentRecord }
  | { status: 'existing'; assignment: TicketAssignmentRecord }
  | {
      status: 'conflict';
      activeAssignmentId: string;
      active: TicketAssignmentRecord;
    };

const DDL = [
  `CREATE TABLE IF NOT EXISTS ${TICKET_ASSIGNMENTS_TABLE} (
    assignment_id TEXT PRIMARY KEY,
    work_item_id  TEXT NOT NULL,
    executor      TEXT NOT NULL DEFAULT '',
    state         TEXT NOT NULL DEFAULT 'pending',
    report_state  TEXT,
    report_text   TEXT,
    session_id    TEXT,
    project_id    TEXT,
    origin        TEXT,
    idempotency_key TEXT,
    workspace_path  TEXT,
    attention       TEXT,
    recovery_note   TEXT,
    started_at    INTEGER NOT NULL,
    ended_at      INTEGER,
    updated_at    INTEGER NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_ticket_assignments_work_item
     ON ${TICKET_ASSIGNMENTS_TABLE}(work_item_id, started_at)`,
  `CREATE INDEX IF NOT EXISTS idx_ticket_assignments_state
     ON ${TICKET_ASSIGNMENTS_TABLE}(state)`,
];

/**
 * 存量库补列（本表首版无 `session_id`；幂等，只增不改）。
 *
 * ⚠️ 该列的**索引必须在该列补好之后**再建（见 `openAndCreate`）——
 * 旧库先 `CREATE INDEX(session_id)` 会因缺列而让整个初始化失败
 * （`app/src/tasks/db/schema.ts:102-103` 记录过同型事故）。
 */
const ENSURE_COLUMNS: ReadonlyArray<readonly [string, string]> = [
  ['session_id', 'TEXT'],
  ['project_id', 'TEXT'],
  ['origin', 'TEXT'],
  ['idempotency_key', 'TEXT'],
  ['workspace_path', 'TEXT'],
  ['attention', 'TEXT'],
  ['recovery_note', 'TEXT'],
];

class TicketAssignmentStore {
  private db: Database | null = null;
  private initPromise: Promise<Database> | null = null;

  constructor(private readonly dbPath: string = resolveDbPath()) {}

  private init(): Promise<Database> {
    if (this.db) return Promise.resolve(this.db);
    this.initPromise ??= this.openAndCreate();
    return this.initPromise;
  }

  private async openAndCreate(): Promise<Database> {
    const db = await new Promise<Database>((resolve, reject) => {
      const d = new Database(this.dbPath, (err) => {
        if (err) reject(err);
        else resolve(d);
      });
    });
    try {
      for (const sql of DDL) {
        await new Promise<void>((resolve, reject) => {
          db.run(sql, (err) => (err ? reject(err) : resolve()));
        });
      }
      await this.ensureColumns(db);
      // 补列之后才能建该列索引（旧库首版无 session_id）
      await new Promise<void>((resolve, reject) => {
        db.run(
          `CREATE INDEX IF NOT EXISTS idx_ticket_assignments_session
             ON ${TICKET_ASSIGNMENTS_TABLE}(session_id)`,
          (err) => (err ? reject(err) : resolve())
        );
      });
      // O1-2：幂等键索引在补列之后建立（旧库缺列先建索引会失败）
      await new Promise<void>((resolve, reject) => {
        db.run(
          `CREATE INDEX IF NOT EXISTS idx_ticket_assignments_idempotency
             ON ${TICKET_ASSIGNMENTS_TABLE}(idempotency_key)`,
          (err) => (err ? reject(err) : resolve())
        );
      });
    } catch (err) {
      db.close(() => {
        // @ignore-catch: 建表失败路径下尽力释放连接
      });
      this.initPromise = null;
      throw err;
    }
    this.db = db;
    return db;
  }

  /** 幂等补列：`PRAGMA table_info` 查已有列，缺哪列补哪列 */
  private async ensureColumns(db: Database): Promise<void> {
    const rows = await new Promise<Array<Record<string, unknown>>>(
      (resolve, reject) => {
        db.all(
          `PRAGMA table_info(${TICKET_ASSIGNMENTS_TABLE})`,
          (err, result) => {
            if (err) reject(err);
            else resolve((result as Array<Record<string, unknown>>) ?? []);
          }
        );
      }
    );
    const existing = new Set(rows.map((r) => String(r.name)));
    for (const [name, type] of ENSURE_COLUMNS) {
      if (existing.has(name)) continue;
      await new Promise<void>((resolve, reject) => {
        db.run(
          `ALTER TABLE ${TICKET_ASSIGNMENTS_TABLE} ADD COLUMN ${name} ${type}`,
          (err) => (err ? reject(err) : resolve())
        );
      });
    }
  }

  private async run(sql: string, params: unknown[] = []): Promise<void> {
    const db = await this.init();
    await new Promise<void>((resolve, reject) => {
      db.run(sql, params, (err) => (err ? reject(err) : resolve()));
    });
  }

  private async allRows(
    sql: string,
    params: unknown[] = []
  ): Promise<Array<Record<string, unknown>>> {
    const db = await this.init();
    return new Promise((resolve, reject) => {
      db.all(sql, params, (err, rows) => {
        if (err) reject(err);
        else
          resolve((rows as Array<Record<string, unknown>> | undefined) ?? []);
      });
    });
  }

  /** O1-2：串行化「检查 + 写入」临界区（单进程 + 单连接 SQLite；防并发 claim 双启动） */
  private writeQueue: Promise<void> = Promise.resolve();

  private withWriteLock<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.writeQueue.then(fn, fn);
    this.writeQueue = run.then(
      () => undefined,
      () => undefined
    );
    return run;
  }

  /** UPSERT（同一 assignmentId 重写即更新；用于状态推进与报告回填） */
  async upsert(record: TicketAssignmentRecord): Promise<void> {
    await this.run(
      `INSERT INTO ${TICKET_ASSIGNMENTS_TABLE}
        (assignment_id, work_item_id, executor, state, report_state, report_text,
         session_id, project_id, origin, idempotency_key, workspace_path, attention,
         recovery_note, started_at, ended_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(assignment_id) DO UPDATE SET
         state = excluded.state,
         report_state = excluded.report_state,
         report_text = excluded.report_text,
         session_id = COALESCE(excluded.session_id, ${TICKET_ASSIGNMENTS_TABLE}.session_id),
         project_id = COALESCE(excluded.project_id, ${TICKET_ASSIGNMENTS_TABLE}.project_id),
         origin = COALESCE(excluded.origin, ${TICKET_ASSIGNMENTS_TABLE}.origin),
         idempotency_key = COALESCE(excluded.idempotency_key, ${TICKET_ASSIGNMENTS_TABLE}.idempotency_key),
         workspace_path = COALESCE(excluded.workspace_path, ${TICKET_ASSIGNMENTS_TABLE}.workspace_path),
         attention = COALESCE(excluded.attention, ${TICKET_ASSIGNMENTS_TABLE}.attention),
         recovery_note = COALESCE(excluded.recovery_note, ${TICKET_ASSIGNMENTS_TABLE}.recovery_note),
         ended_at = excluded.ended_at,
         updated_at = excluded.updated_at`,
      [
        record.assignmentId,
        record.workItemId,
        record.executor,
        record.state,
        record.reportState ?? null,
        record.reportText ?? null,
        record.sessionId ?? null,
        record.projectId ?? null,
        record.origin ?? null,
        record.idempotencyKey ?? null,
        record.workspacePath ?? null,
        record.attention ?? null,
        record.recoveryNote ?? null,
        record.startedAt,
        record.endedAt ?? null,
        record.updatedAt,
      ]
    );
  }

  /**
   * O1-2：**唯一活动 Assignment 准入 + 幂等派工**（先检查后写入，串行化）。
   *
   * - 同 `idempotencyKey` 已存在 ⇒ 返回既有派工（不重复启动）；
   * - 该工作项已有未结束（pending/running）派工 ⇒ 返回 conflict（同工作项唯一 owner）；
   * - 否则写入记录并返回 claimed。
   */
  async claimActive(record: TicketAssignmentRecord): Promise<ClaimActiveResult> {
    return this.withWriteLock(async () => {
      if (record.idempotencyKey) {
        const existing = await this.findByIdempotencyKey(record.idempotencyKey);
        if (existing) return { status: 'existing', assignment: existing };
      }
      const active = await this.findActiveByWorkItem(record.workItemId);
      if (active) {
        if (active.assignmentId === record.assignmentId) {
          return { status: 'existing', assignment: active };
        }
        return {
          status: 'conflict',
          activeAssignmentId: active.assignmentId,
          active,
        };
      }
      await this.upsert(record);
      return { status: 'claimed', assignment: record };
    });
  }

  private async findByIdempotencyKey(
    key: string
  ): Promise<TicketAssignmentRecord | undefined> {
    const rows = await this.allRows(
      `SELECT * FROM ${TICKET_ASSIGNMENTS_TABLE}
        WHERE idempotency_key = ? ORDER BY started_at ASC LIMIT 1`,
      [key]
    );
    const row = rows[0];
    return row ? toRecord(row) : undefined;
  }

  private async findActiveByWorkItem(
    workItemId: string
  ): Promise<TicketAssignmentRecord | undefined> {
    const rows = await this.allRows(
      `SELECT * FROM ${TICKET_ASSIGNMENTS_TABLE}
        WHERE work_item_id = ? AND state != 'ended'
        ORDER BY started_at ASC LIMIT 1`,
      [workItemId]
    );
    const row = rows[0];
    return row ? toRecord(row) : undefined;
  }

  /** 按 assignmentId 读取单条派工（缺省 ⇒ undefined） */
  async getById(
    assignmentId: string
  ): Promise<TicketAssignmentRecord | undefined> {
    const rows = await this.allRows(
      `SELECT * FROM ${TICKET_ASSIGNMENTS_TABLE} WHERE assignment_id = ? LIMIT 1`,
      [assignmentId]
    );
    const row = rows[0];
    return row ? toRecord(row) : undefined;
  }

  /** 局部更新已有派工（保留未提供字段）；不存在 ⇒ undefined */
  async update(
    assignmentId: string,
    patch: Partial<TicketAssignmentRecord>
  ): Promise<TicketAssignmentRecord | undefined> {
    return this.withWriteLock(async () => {
      const current = await this.getById(assignmentId);
      if (!current) return undefined;
      const next: TicketAssignmentRecord = {
        ...current,
        ...patch,
        assignmentId: current.assignmentId,
        workItemId: patch.workItemId ?? current.workItemId,
      };
      await this.upsert(next);
      return next;
    });
  }

  /**
   * P36-b（2026-11-02）：启动期**孤儿派工收尾**（读侧投影的"永不解除持有"根因修复）。
   *
   * 背景：`resolveSessionOwner` 以"最新一条 `running` 派工"判定会话持有者；进程崩溃时
   * 派工走不到 `ended`（`AlwaysOnBridge.report` 未执行）⇒ 重启后该会话被**永久**判为自主持有
   * （`MESSAGE_OWNERSHIP` 开启时消息只会排队/超时拒绝，永远拿不到所有权）。
   *
   * 判据：**单进程 + SQLite 是既有上限**（`消息归属与交还方案` §9.1）⇒ 启动瞬间不可能有本进程
   * 的执行在跑，所有 `state='running'` 的行都是**上一进程遗留** ⇒ 统一收尾为
   * `ended` + `reportState='dropped'`（"执行器未产出结果"），读侧随即返回 `none`。
   *
   * 幂等：只改 `running`；再调一次返回 0。
   *
   * @returns 本次收尾的行数（供启动日志）
   */
  async closeOrphanRunning(now: number): Promise<number> {
    const recovered = await this.recoverOrphanRunning(now);
    return recovered.length;
  }

  /**
   * O1-2：重启时收尾上一进程遗留的 pending（排队未执行）派工。
   *
   * 为什么必须收尾：pending 仍算 active（`isActiveAssignmentState` / claimActive 唯一活动约束），
   * 若跨进程保留，重启后同一工作项的新派工会一直冲突 `duplicate_active` ⇒ 永久无法再跑。
   * 排队项从未执行（无外部副作用）⇒ 以 ended/blocked + recovery note 取消，工作项仍可重试，
   * 历史记录不丢失（不删除行）。
   */
  async cancelOrphanPending(
    now: number,
    recoveryNote?: string
  ): Promise<TicketAssignmentRecord[]> {
    return this.withWriteLock(async () => {
      const rows = await this.allRows(
        `SELECT * FROM ${TICKET_ASSIGNMENTS_TABLE} WHERE state = 'pending' ORDER BY started_at ASC`
      );
      const pending = rows.map(toRecord);
      if (pending.length === 0) return [];
      const db = await this.init();
      const reportText = '进程重启：排队未执行，已取消（工作项可重试）';
      await new Promise<void>((resolve, reject) => {
        db.run(
          `UPDATE ${TICKET_ASSIGNMENTS_TABLE}
              SET state = 'ended',
                  report_state = 'blocked',
                  report_text = COALESCE(report_text, ?),
                  ended_at = COALESCE(ended_at, ?),
                  recovery_note = COALESCE(recovery_note, ?),
                  updated_at = ?
            WHERE state = 'pending'`,
          [reportText, now, recoveryNote ?? null, now],
          (err: Error | null) => (err ? reject(err) : resolve())
        );
      });
      return pending.map((row) => ({
        ...row,
        state: ASSIGNMENT_STATE_ENDED,
        reportState: 'blocked',
        reportText: row.reportText ?? reportText,
        endedAt: row.endedAt ?? now,
        ...(row.recoveryNote
          ? {}
          : recoveryNote
            ? { recoveryNote }
            : {}),
        updatedAt: now,
      }));
    });
  }

  /** O1-2：列出全部待恢复的 pending 派工（按 started_at 升序） */
  async listPending(): Promise<TicketAssignmentRecord[]> {
    const rows = await this.allRows(
      `SELECT * FROM ${TICKET_ASSIGNMENTS_TABLE} WHERE state = 'pending' ORDER BY started_at ASC`
    );
    return rows.map(toRecord);
  }

  /**
   * O1-2：按 id 取消单条 pending 派工（供通用恢复协议逐个交给 resumer；
   * 未被恢复器接管的条目才取消为 ended/blocked + recovery note）。
   */
  async cancelPendingById(
    assignmentId: string,
    now: number,
    recoveryNote?: string
  ): Promise<TicketAssignmentRecord | undefined> {
    return this.withWriteLock(async () => {
      const rows = await this.allRows(
        `SELECT * FROM ${TICKET_ASSIGNMENTS_TABLE} WHERE assignment_id = ? AND state = 'pending'`,
        [assignmentId]
      );
      const current = rows[0] ? toRecord(rows[0]) : undefined;
      if (!current) return undefined;
      const db = await this.init();
      const reportText = '进程重启：排队未执行，已取消（工作项可重试）';
      await new Promise<void>((resolve, reject) => {
        db.run(
          `UPDATE ${TICKET_ASSIGNMENTS_TABLE}
              SET state = 'ended',
                  report_state = 'blocked',
                  report_text = COALESCE(report_text, ?),
                  ended_at = COALESCE(ended_at, ?),
                  recovery_note = COALESCE(recovery_note, ?),
                  updated_at = ?
            WHERE assignment_id = ? AND state = 'pending'`,
          [reportText, now, recoveryNote ?? null, now, assignmentId],
          (err: Error | null) => (err ? reject(err) : resolve())
        );
      });
      return {
        ...current,
        state: ASSIGNMENT_STATE_ENDED,
        reportState: 'blocked',
        reportText: current.reportText ?? reportText,
        endedAt: current.endedAt ?? now,
        ...(current.recoveryNote
          ? {}
          : recoveryNote
            ? { recoveryNote }
            : {}),
        updatedAt: now,
      };
    });
  }

  /**
   * O1-2：恢复并返回上一进程遗留的 running 派工（带 recovery note）。
   * 语义与 P36-b 一致：running ⇒ ended + reportState='dropped'；不覆盖既有 ended_at。
   */
  async recoverOrphanRunning(
    now: number,
    recoveryNote?: string
  ): Promise<TicketAssignmentRecord[]> {
    return this.withWriteLock(async () => {
      const rows = await this.allRows(
        `SELECT * FROM ${TICKET_ASSIGNMENTS_TABLE} WHERE state = 'running' ORDER BY started_at ASC`
      );
      const running = rows.map(toRecord);
      if (running.length === 0) return [];
      const db = await this.init();
      await new Promise<void>((resolve, reject) => {
        db.run(
          `UPDATE ${TICKET_ASSIGNMENTS_TABLE}
              SET state = 'ended',
                  report_state = 'dropped',
                  ended_at = COALESCE(ended_at, ?),
                  recovery_note = COALESCE(recovery_note, ?),
                  updated_at = ?
            WHERE state = 'running'`,
          [now, recoveryNote ?? null, now],
          (err) => (err ? reject(err) : resolve())
        );
      });
      return running.map((row) => ({
        ...row,
        state: 'ended',
        reportState: 'dropped',
        endedAt: row.endedAt ?? now,
        ...(row.recoveryNote
          ? {}
          : recoveryNote
            ? { recoveryNote }
            : {}),
        updatedAt: now,
      }));
    });
  }

  /** 按工作项列出派工（时间正序；"最新"即末条） */
  async listByWorkItem(workItemId: string): Promise<TicketAssignmentRecord[]> {
    const rows = await this.allRows(
      `SELECT * FROM ${TICKET_ASSIGNMENTS_TABLE}
        WHERE work_item_id = ? ORDER BY started_at ASC`,
      [workItemId]
    );
    return rows.map(toRecord);
  }

  /** 按会话列出派工（用于"这份产物属于哪个工作项"的反查） */
  async listBySession(sessionId: string): Promise<TicketAssignmentRecord[]> {
    const rows = await this.allRows(
      `SELECT * FROM ${TICKET_ASSIGNMENTS_TABLE}
        WHERE session_id = ? ORDER BY started_at ASC`,
      [sessionId]
    );
    return rows.map(toRecord);
  }

  close(): void {
    const db = this.db;
    this.db = null;
    this.initPromise = null;
    if (!db) return;
    db.close((err) => {
      if (err) {
        logger.warn('ticket_assignments DB 关闭失败', { error: err.message });
      }
    });
  }
}

function toRecord(row: Record<string, unknown>): TicketAssignmentRecord {
  return {
    assignmentId: String(row.assignment_id ?? ''),
    workItemId: String(row.work_item_id ?? ''),
    executor: String(row.executor ?? ''),
    state: (row.state ?? 'pending') as AssignmentState,
    reportState: (row.report_state ?? undefined) as ReportState | undefined,
    reportText: (row.report_text ?? undefined) as string | undefined,
    sessionId: (row.session_id ?? undefined) as string | undefined,
    projectId: (row.project_id ?? undefined) as string | undefined,
    origin: (row.origin ?? undefined) as string | undefined,
    idempotencyKey: (row.idempotency_key ?? undefined) as string | undefined,
    workspacePath: (row.workspace_path ?? undefined) as string | undefined,
    attention: (row.attention ?? undefined) as string | undefined,
    recoveryNote: (row.recovery_note ?? undefined) as string | undefined,
    startedAt: Number(row.started_at ?? 0),
    endedAt: row.ended_at === null ? undefined : Number(row.ended_at),
    updatedAt: Number(row.updated_at ?? 0),
  };
}

// ─── 惰性单例（按 DB 路径键控；测试切换隔离目录时自动重建） ───

let store: TicketAssignmentStore | null = null;
let storePath: string | null = null;

/**
 * ⚠️ **作用域决策（2026-11-03 复核，勿"顺手"改成按租户分区）**
 *
 * 本表固定落在**设备级**库（`resolveDbPath()`），不按请求身份分区。原因是**写入侧**：
 * 唯一的写入方是 AlwaysOn 后台的 `recordAssignment`（`entrypoints/alwaysOnEntry.ts`）——
 * 该链路**没有请求身份**（无 `runWithPrincipal`），拿到的只能是本地身份。
 *
 * 若改成 `TaskGoalStore` 那种「租户 ⇒ `resolveTenantDbPath(principal)`」：
 * 后台写入仍会进本地库，而租户请求里的读（`getSessionOwner` → 本模块）会去**空的**租户库
 * ⇒ owner 恒为 `none` ⇒ P36-b 的"自主持有时消息排队"对租户**静默失效**（比现状更糟）。
 *
 * 结论：派工记录是**设备级事实源**（与 `resolveDbPath()` 的 tasks/cron 同域），
 * 不做租户分区；跨租户可见性由"该表只存 sessionId/workItemId/执行器名"这一数据面约束兜住。
 * 对照：`TaskGoalStore` 按租户分区（见其 `getInstance`）—— 两者取舍不同，不可互相套用。
 */
function getStore(): TicketAssignmentStore {
  const path = resolveDbPath();
  if (store && storePath === path) return store;
  if (store) store.close();
  store = new TicketAssignmentStore(path);
  storePath = path;
  return store;
}

/** 写一条派工记录（UPSERT） */
export function upsertTicketAssignment(
  record: TicketAssignmentRecord
): Promise<void> {
  return getStore().upsert(record);
}

/** 列出某工作项的全部派工（时间正序） */
export function listTicketAssignments(
  workItemId: string
): Promise<TicketAssignmentRecord[]> {
  return getStore().listByWorkItem(workItemId);
}

/** O1-2：唯一活动 Assignment 准入 + 幂等派工（先检查后写入，串行化） */
export function claimActiveTicketAssignment(
  record: TicketAssignmentRecord
): Promise<ClaimActiveResult> {
  return getStore().claimActive(record);
}

/** O1-2：读单条派工 */
export function getTicketAssignment(
  assignmentId: string
): Promise<TicketAssignmentRecord | undefined> {
  return getStore().getById(assignmentId);
}

/** O1-2：局部更新派工（保留未提供字段） */
export function updateTicketAssignment(
  assignmentId: string,
  patch: Partial<TicketAssignmentRecord>
): Promise<TicketAssignmentRecord | undefined> {
  return getStore().update(assignmentId, patch);
}

/**
 * O1-2：启动期恢复遗留 running 派工，返回带 recovery note 的记录。
 * 与 `closeOrphanRunningAssignments` 区别：调用方需要拿到工作项/workspace 以便附恢复提示时用本函数。
 */
export function recoverOrphanRunningAssignments(
  now: number = Date.now(),
  recoveryNote?: string
): Promise<TicketAssignmentRecord[]> {
  return getStore().recoverOrphanRunning(now, recoveryNote);
}

/** O1-2：启动期收尾遗留 pending（排队未执行）派工，避免陈旧活动态阻塞同工作项重试 */
export function cancelOrphanPendingAssignments(
  now: number = Date.now(),
  recoveryNote?: string
): Promise<TicketAssignmentRecord[]> {
  return getStore().cancelOrphanPending(now, recoveryNote);
}

/** O1-2：列出全部 pending 派工（供启动恢复逐个交给注入的恢复器） */
export function listPendingAssignments(): Promise<TicketAssignmentRecord[]> {
  return getStore().listPending();
}

/** O1-2：按 id 取消单条 pending 派工（未被恢复器接管的条目） */
export function cancelPendingAssignmentById(
  assignmentId: string,
  now: number = Date.now(),
  recoveryNote?: string
): Promise<TicketAssignmentRecord | undefined> {
  return getStore().cancelPendingById(assignmentId, now, recoveryNote);
}

/**
 * 取某工作项的**最新**派工（`undefined` = 从未派工）。
 *
 * 供 `deriveTicketStage()` 消费（`dsh:src/core/stage.ts:13` 的 `latestAssignment`）。
 */
export async function latestTicketAssignment(
  workItemId: string
): Promise<TicketAssignmentRecord | undefined> {
  const rows = await getStore().listByWorkItem(workItemId);
  return rows.at(-1);
}

/** 按会话列出派工（时间正序） */
export function listTicketAssignmentsBySession(
  sessionId: string
): Promise<TicketAssignmentRecord[]> {
  return getStore().listBySession(sessionId);
}

/**
 * P36-b（2026-11-02）：**启动期**收尾上一进程遗留的 `running` 派工。
 *
 * 只在启动链里显式调用一次（`main.ts` 的 `Recovery`，紧跟 `executionManager.recover()`）——
 * 不挂定时器、不在读路径隐式改写（CS03：不做没有真实场景的兜底）。
 *
 * @returns 收尾行数（0 = 无遗留，正常关机的常态）
 */
export function closeOrphanRunningAssignments(
  now: number = Date.now()
): Promise<number> {
  return getStore().closeOrphanRunning(now);
}

/**
 * 由**会话**反查最近一次派工所属的工作项（产物归属链的最后一跳）。
 *
 * 产物表只记 `session_id`；该方法把它映射回工作项，失败/无记录 ⇒ `undefined`
 * （**不猜**：宁可不归属，也不张冠李戴）。
 */
export async function findWorkItemIdBySession(
  sessionId: string
): Promise<string | undefined> {
  const rows = await getStore().listBySession(sessionId);
  return rows.at(-1)?.workItemId;
}

/** 关闭并重置单例（供测试隔离/清理前调用；生产不调用） */
export function closeTicketAssignmentStore(): void {
  const current = store;
  store = null;
  storePath = null;
  if (current) current.close();
}
