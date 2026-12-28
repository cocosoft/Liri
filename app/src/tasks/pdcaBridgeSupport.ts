/**
 * PDCA ↔ WorkItem 表/列常量、行映射辅助与留存配置（P2 切片 16 / issue #1556 自 PdcaWorkItemBridge.ts 抽出）
 */
import { statSync } from 'fs';
import { getLogger } from '@openliri/infra/monitoring';
import { MS_PER_DAY } from '@openliri/infra/constants';

export const DAY_MS = MS_PER_DAY;

const logger = getLogger('tasks:pdcaBridge');
// ─── 表名（新增表；`app.db` 无同名表，见 spec §3.1 冲突前置校验） ───
export const PDCA_CHECKPOINT_TABLE = 'pdca_checkpoints';
export const WORKITEM_TABLE = 'workitems';

/**
 * P34（2026-11-02）：工作项语义列（全部可空，存量行不受影响）。
 *
 * 这些列只做**查询与索引**用途；完整记录仍以 `data` JSON 为准（单一事实源不变）。
 * 新增列必须同时扩 `writeWorkItem` 的 INSERT 与 `WORK_ITEM_COLUMN_FIELDS` 的映射。
 */
export const WORK_ITEM_COLUMNS: ReadonlyArray<readonly [string, string]> = [
  ['source_id', 'TEXT'],
  ['origin_channel', 'TEXT'],
  ['origin_thread_id', 'TEXT'],
  ['workspace_dir', 'TEXT'],
  ['session_id', 'TEXT'],
  ['policy_id', 'TEXT'],
  ['parent_id', 'TEXT'],
  ['artifacts', 'TEXT'],
  ['mandate', 'TEXT'],
  // P34（2026-11-02）：订阅 / 输入 / 预算（触发→工单的授权与成本事实）
  ['subscriptions', 'TEXT'],
  ['inputs', 'TEXT'],
  ['budget_max_tokens', 'INTEGER'],
  ['budget_used_tokens', 'INTEGER'],
  ['budget_max_usd', 'REAL'],
  ['budget_used_usd', 'REAL'],
];

/** 从记录中取非空字符串（否则 null，用于提升列） */
export function strOrNull(value: unknown): string | null {
  return typeof value === 'string' && value ? value : null;
}

/** 列值 → 数字（仅接受有限数字；SQLite NULL/文本 ⇒ undefined） */
export function numberOrUndefined(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value)
    ? value
    : undefined;
}

/** 有限数字 → INTEGER 列；非法/缺省 ⇒ null（用于提升列） */
export function intOrNull(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value)
    ? Math.trunc(value)
    : null;
}

/** 有限数字 → REAL 列；非法/缺省 ⇒ null（用于提升列） */
export function realOrNull(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

/** 对象/数组 → JSON 文本；空值 ⇒ null（用于提升列） */
export function jsonOrNull(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  if (Array.isArray(value) && value.length === 0) return null;
  try {
    return JSON.stringify(value);
  } catch {
    // @ignore-catch — 不可序列化（循环引用等）时放弃提升列，data 仍完整落库
    return null;
  }
}

/** 列里的 JSON 文本 → 值；损坏/为空 ⇒ undefined（不抛，`data` 仍是事实源） */
export function parseJsonColumn(value: unknown): unknown {
  if (typeof value !== 'string' || !value) return undefined;
  try {
    return JSON.parse(value);
  } catch {
    // @ignore-catch — 提升列损坏不影响读取（data 完整）
    return undefined;
  }
}

/** 解析 ISO 时间戳；无法解析返回 null */
export function parseTimestampMs(value: unknown): number | null {
  if (typeof value !== 'string' || !value) return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

/** 读取文件 mtime（ISO）；失败返回 null */
export function fileMtimeIso(filePath: string): string | null {
  try {
    return statSync(filePath).mtime.toISOString();
  } catch {
    // @ignore-catch: readdir 与 stat 之间文件被删除的竞态 ⇒ 视为无 mtime
    return null;
  }
}

/** 解析 `data` 列 JSON；损坏时留痕并返回 null（KB-PDCA-READ-LOG 保留） */
export function parseCheckpointData(
  raw: unknown
): Record<string, unknown> | null {
  if (typeof raw !== 'string') return null;
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object'
      ? (parsed as Record<string, unknown>)
      : null;
  } catch (err) {
    logger.warn('PDCA 检查点 JSON 解析失败，按无记录处理', {
      error: err instanceof Error ? err.message : String(err),
    });
    return null;
  }
}

/**
 * 检查点**终态 status** 集合（2026-09-29，另案 ⑥ 留存）。
 *
 * 与 [`pdca-handlers.findExistingTask`](../infrastructure/http/handlers/pdca-handlers.ts) 的
 * "非活跃"判据**同源** ⇒ 收敛为单一事实源（GR02），并与 `core` 的 `PDCA_TERMINAL_PHASES`
 * （按 **phase** 判定）互为补充：本仓检查点**两个字段并用** ⇒ 二者任一为终态即算终态。
 */
export const PDCA_TERMINAL_STATUSES: ReadonlySet<string> = new Set([
  'completed',
  'failed',
  'abort',
]);

/**
 * **活跃 status**（2026-09-29，另案 ⑥ 留存扩展）：这些状态视为"正在跑"，留存**一律保留**。
 */
export const PDCA_ACTIVE_STATUSES: ReadonlySet<string> = new Set([
  'started',
  'running',
]);

/**
 * **待审批 phase**（同批）：等待用户/审批入口处理，留存**一律保留**。
 */
export const PDCA_AWAITING_APPROVAL_PHASES: ReadonlySet<string> = new Set([
  'plan_pending',
  'stage_awaiting_approval',
]);

/**
 * 检查点留存天数（2026-09-29，另案 ⑥ · 留存策略）。
 *
 * **可删条件 = 超期 且 下列任一**：
 * 1. **终态**：`phase ∈ PDCA_TERMINAL_PHASES` **或** `status ∈ PDCA_TERMINAL_STATUSES`；
 * 2. **孤儿**：非终态 **且** `status ∉ PDCA_ACTIVE_STATUSES`
 *    **且** `phase ∉ PDCA_AWAITING_APPROVAL_PHASES`。
 *
 * **一律保留**：`started`/`running`（可能在跑）、`plan_pending`/`stage_awaiting_approval`（待审批）、
 * 以及**未超期**的一切。超期判据：`updated_at` 早于 `now - 天数`。
 */
export const PDCA_CHECKPOINT_RETENTION_DAYS = 30;

/** 留存清理结果（供日志与测试断言） */
export interface PdcaCheckpointPruneResult {
  /** 扫描到的检查点数 */
  scanned: number;
  /** 已删除总数（= prunedTerminal + prunedOrphan） */
  pruned: number;
  /** 其中：终态超期 */
  prunedTerminal: number;
  /** 其中：超期孤儿（非终态且非活跃、非待审批） */
  prunedOrphan: number;
  /** 保留：未超期 */
  keptFresh: number;
  /** 保留：未超期以外的不可删项（非终态且活跃/待审批，或无 taskId） */
  keptActive: number;
  /** 删除失败数 */
  errors: number;
}

/** 检查点一次性迁移结果 */
export interface PdcaCheckpointMigrationResult {
  /** 成功导入数 */
  imported: number;
  /** 表中已存在而跳过数 */
  skipped: number;
  /** 失败数（仅 warn，不抛出） */
  errors: number;
}
