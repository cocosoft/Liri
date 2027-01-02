/**
 * Loop Shadow —— 循环自动执行的「只记录不执行」灰度台账（P3-3，2026-12-03）
 *
 * 方案：`dev_docs/20261203/Agent与循环优化方案-20261203.md` §5 P3-3。
 *
 * 参考 `ProactiveShadowLedger`：放开自动执行前，先观察"如果现在执行，会做什么"，
 * 避免一上线就跑模型 / 调工具 / 投递通知。
 *
 * 口径（默认关 ⇒ 行为与改造前逐字一致）：
 * - 开关 `LOOP_SHADOW=observe`（或 `true`）⇒ 自动循环只写 `<dataDir>/loops/shadow.jsonl`，不执行；
 * - 其它值 / 未设置 ⇒ `off`，照常执行；
 * - 台账不是模型可见输入（`project_rules §1.6` 只管模型可见 ⇔ 已落盘）⇒ 独立 JSONL，
 *   不为观测新增会话事件类型（R02）。
 *
 * 纪律：写盘失败只告警，不阻断调度（影子面不得成为业务单点）。
 *
 * 分工（P4）：本表记**决策依据**（若没拦会执行什么）；`loop_runs` 记**结果语义**
 * （谁跑的、为什么停）。两表共用 `LoopType` / `LoopTriggerKind`，互不重复记同一事实。
 */

import { appendFile, mkdir, readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

import { getRuntimeConfig } from '@openliri/infra/config';
import { resolveDataDir } from '@openliri/infra/environment';
import { handleError } from '@openliri/infra/error';
import { getLogger } from '@openliri/infra/monitoring';

// P0-4（2026-12-10）：影子台账与 loop_runs 共用同一套类型，避免字段自由字符串
// 在「灰度观察」与「正式台账」之间形成第二套口径。
import type { LoopTriggerKind, LoopType } from './loopRuns';

const logger = getLogger('infra:loop-shadow');

export type LoopShadowMode = 'off' | 'observe';

/** 当前灰度模式（只认显式 `observe` / `true`） */
export function getLoopShadowMode(): LoopShadowMode {
  const raw = getRuntimeConfig<string>('loops.shadowMode')?.trim().toLowerCase();
  return raw === 'observe' || raw === 'true' ? 'observe' : 'off';
}

/** 是否处于「只记录不执行」模式 */
export function isLoopShadowObserve(): boolean {
  return getLoopShadowMode() === 'observe';
}

/**
 * 台账路径：`<dataDir>/loops/shadow.jsonl`。
 *
 * `LOOP_SHADOW_FILE` 可覆盖（运维 / 测试指定落点）。
 */
export function resolveLoopShadowPath(): string {
  const override = getRuntimeConfig<string>('loops.shadowFile')?.trim();
  if (override) return override;
  return join(resolveDataDir(), 'loops', 'shadow.jsonl');
}

/** 一条「本应执行」记录（字段扁平，不含正文/提示词全文） */
export interface LoopShadowRecord {
  at: number;
  /** 循环类型（与 `loop_runs.loop_type` 同口径，如 cron / selfwake / knowledge_compile） */
  loopType: LoopType;
  /** 循环键（作业 ID / 唤醒 ID / 编译任务键） */
  loopKey: string;
  sessionId?: string;
  triggerKind: LoopTriggerKind;
  roleId?: string;
  /** 执行摘要（名称 / 模型 / 角色等，不含敏感正文） */
  detail?: Record<string, string | number | boolean | null>;
}

/**
 * 追加一条影子记录（失败只告警）。
 *
 * `opts.file` / `opts.now` 供测试注入。
 */
export async function recordLoopShadow(
  record: LoopShadowRecord,
  opts: { file?: string; now?: number } = {}
): Promise<void> {
  const file = opts.file ?? resolveLoopShadowPath();
  const row: LoopShadowRecord = {
    ...record,
    at: opts.now ?? record.at,
  };
  try {
    await mkdir(dirname(file), { recursive: true });
    await appendFile(file, `${JSON.stringify(row)}\n`, 'utf8');
    logger.info('loop_shadow_recorded', {
      loopType: row.loopType,
      loopKey: row.loopKey,
      triggerKind: row.triggerKind,
    });
  } catch (error) {
    await handleError(error, {
      module: 'infra:loop-shadow',
      action: 'append',
      context: { loopType: row.loopType, loopKey: row.loopKey },
    });
  }
}

/**
 * 读取最近的影子记录（新的在末尾）。
 *
 * - 文件不存在 ⇒ 空数组（灰度未开启时属正常状态，不记错误）；
 * - 单行损坏 ⇒ 跳过该行（不因一条坏记录丢整份台账）。
 */
export async function readLoopShadow(
  opts: { file?: string; limit?: number } = {}
): Promise<LoopShadowRecord[]> {
  const file = opts.file ?? resolveLoopShadowPath();
  const limit = Math.min(Math.max(Math.trunc(opts.limit ?? 50), 1), 500);
  try {
    const raw = await readFile(file, 'utf8');
    const lines = raw.split('\n').filter((line) => line.trim().length > 0);
    const rows: LoopShadowRecord[] = [];
    for (const line of lines.slice(-limit)) {
      try {
        rows.push(JSON.parse(line) as LoopShadowRecord);
      } catch {
        // 单行损坏：跳过（@ignore-catch — 观测面不因坏行整体失败）
      }
    }
    return rows;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    await handleError(error, {
      module: 'infra:loop-shadow',
      action: 'read',
    });
    return [];
  }
}
