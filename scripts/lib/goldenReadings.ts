/**
 * L3 golden 回归 —— 事件骨架归一化 + 六读数（「长链路执行治理体系」S5）
 *
 * 上位方案：`dev_docs/20261130/长链路执行治理体系-方案.md` §4.1（四标本）/§4.2（六读数）。
 *
 * 设计边界（刻意保持极窄）：
 *  - **只读事件骨架**：不含消息正文、工具参数、工具结果、文件路径与消息 ID。
 *    正文一律在**提取期**脱落（`normalizeEvents`），fixtures 里不存在可泄漏内容。
 *  - **纯函数**：六读数只依赖事件序列，不读 DB / 不读会话目录 / 不联网 ⇒ CI 与本地同结论。
 *  - **不判业务好坏**：只回答「契约读数相对基线有没有退化」，模型答得好不好由 eval 负责。
 *
 * 读数口径（与方案 §4.2 一一对应）：
 *  1. `awaitingApprovalTurns`   —— 等待审批的轮数。双口径（L5 起）：历史日志的
 *                                  `turn/end.terminationReason = awaiting_approval` +
 *                                  新日志的 `session/suspension{phase:'suspended'}`（挂起轮
 *                                  不再写 `turn/end`，见 INV-EC-C3 / L5）。
 *  2. `safetyInterception`      —— `tool/result.failureKind ∈ {safety_blocked, permission_denied}` / 结果数。
 *  3. `compactionApplied`       —— `context/compaction.phase = done`（即"压缩已 applied"）/ 压缩事件数。
 *  4. `abortedAttribution`      —— `turn/end.terminationReason = aborted` 中，同轮存在可辨识中断意图
 *                                  （用户新消息 / 系统关停 / 预算）的比例。
 *  5. `argsEmpty`               —— `assistant/tool_call.args` 为**空对象**的调用数 / 有 args 记录的调用数
 *                                  （`args` 缺失 = 该工具确实无参，不计入空对象兜底）。
 *  6. `isErrorConsistency`      —— `isError` 与 `failureKind` 语义一致的结果数 / 结果数
 *                                  （`not_found` / `expected_nonzero_exit` 按「非错误」处理）。
 *
 * 为什么用「计数/分母」而不是浮点：基线比对用整数交叉相乘，**精确**且可人工复核；
 * 浮点只用于展示。
 */

import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

// `TOOL_FAILURE_KINDS` 是失败分型的**唯一事实源**（R02/CS01）；此处按相对路径引用源码，
// 避免在门禁里复制第二份清单。根脚本无法用 `@openliri/*` 别名解析（仓库根无 tsconfig）。
import { TOOL_FAILURE_KINDS } from '../../packages/infra/src/utils/toolContract/ToolResult';

/**
 * 语义上**不是错误**的失败分型（`isError` 必须为 false）：
 *  - `not_found`：事实性回答（INV-EC-O2 明确要求不置 isError）；
 *  - `expected_nonzero_exit`：检查/测试命令「未通过」本身就是有效证据。
 *
 * 其余分型全部按「错误」处理（默认 fail-closed：新增分型若语义特殊，必须在此显式登记）。
 */
export const NON_ERROR_FAILURE_KINDS: readonly string[] = [
  'not_found',
  'expected_nonzero_exit',
];

/** 安全拦截分型（准入判定说「不」）：安全分析器拦截 + 权限/审批拒绝。 */
export const SAFETY_INTERCEPTION_KINDS: readonly string[] = [
  'safety_blocked',
  'permission_denied',
];

const ERROR_FAILURE_KINDS: ReadonlySet<string> = new Set(
  TOOL_FAILURE_KINDS.filter((k) => !NON_ERROR_FAILURE_KINDS.includes(k))
);

// ─── 骨架事件（fixtures 的唯一形态） ─────────────────────────────────────────

/**
 * 归一化后的事件骨架。**键名刻意用短名**：fixtures 有数千行，短键控制体积。
 * 只保留读数/对账需要的结构位；任何正文类字段都不应出现在这里。
 */
export interface GoldenEvent {
  /** 事件类型（原样） */
  t: string;
  /** 事件序号 */
  s?: number;
  /** 调用序号（原 `callSeq`） */
  cs?: number;
  /** 轮次编号（turn/start / turn/end） */
  turn?: number;
  /** 工具调用 ID（归一化为 c1/c2…，仅用于 call↔result 对账） */
  id?: string;
  /** 工具名 */
  n?: string;
  /** 参数**字段数**；缺省 = 无 args 记录（不是空对象） */
  ac?: number;
  /** isError（1/0；缺省 = 历史事件未记录） */
  e?: 0 | 1;
  /** 失败分型（ToolFailureKind） */
  fk?: string;
  /** 压缩阶段（start/compacting/done/failed/truncated） */
  ph?: string;
  /** 压缩原因 / 状态迁移原因 */
  rs?: string;
  /** 压缩前 token */
  bt?: number;
  /** 压缩后 token（仅 done） */
  at?: number;
  /** 丢弃消息数（仅 truncated） */
  dm?: number;
  /** provider 结束原因 */
  fr?: string;
  /** 主循环终止判定 */
  tr?: string;
  /** 挂起在调用 N（awaiting_approval 时） */
  sus?: number;
  /** 崩溃恢复合成 closer（1） */
  syn?: 0 | 1;
  /** 从调用 N 续跑（turn/start） */
  rfc?: number;
  /** steering 来源 */
  src?: string;
  /** 状态机名 */
  m?: string;
  /** 迁移起点 */
  from?: string;
  /** 迁移终点 */
  to?: string;
  /** wake 类型 */
  k?: string;
  /** wake 结果 */
  o?: string;
}

/** 原始事件（只声明用到的位；其余字段在归一化时丢弃） */
export interface RawEvent {
  type?: unknown;
  seq?: unknown;
  data?: Record<string, unknown> | null;
}

function asNum(v: unknown): number | undefined {
  return typeof v === 'number' && Number.isFinite(v) ? v : undefined;
}

function asStr(v: unknown): string | undefined {
  return typeof v === 'string' && v !== '' ? v : undefined;
}

/**
 * 把原始事件流归一化为骨架（**脱敏在这里发生**）。
 *
 * 只拷贝白名单字段：`content` / `result` / `args` 内容 / `messageId` / 路径永不进入结果。
 * 工具调用 ID 按出现顺序重编为 `c1…`，保证 fixtures 稳定且不可回溯到真实会话。
 */
export function normalizeEvents(raws: readonly RawEvent[]): GoldenEvent[] {
  const callIds = new Map<string, string>();
  const out: GoldenEvent[] = [];

  const mapCallId = (value: unknown): string | undefined => {
    const raw = asStr(value);
    if (!raw) return undefined;
    const hit = callIds.get(raw);
    if (hit) return hit;
    const next = `c${callIds.size + 1}`;
    callIds.set(raw, next);
    return next;
  };

  for (const raw of raws) {
    const type = asStr(raw?.type);
    if (!type) continue;
    const d = raw.data ?? {};
    const ev: GoldenEvent = { t: type };
    const seq = asNum(raw.seq);
    if (seq !== undefined) ev.s = seq;
    const cs = asNum(d.callSeq);
    if (cs !== undefined) ev.cs = cs;

    switch (type) {
      case 'turn/start': {
        const turn = asNum(d.turn);
        if (turn !== undefined) ev.turn = turn;
        const rfc = asNum(d.resumedFromCallSeq);
        if (rfc !== undefined) ev.rfc = rfc;
        break;
      }
      case 'turn/end': {
        const turn = asNum(d.turn);
        if (turn !== undefined) ev.turn = turn;
        const fr = asStr(d.finishReason);
        if (fr !== undefined) ev.fr = fr;
        const tr = asStr(d.terminationReason);
        if (tr !== undefined) ev.tr = tr;
        const sus = asNum(d.suspendedAtCallSeq);
        if (sus !== undefined) ev.sus = sus;
        if (d.synthetic === true) ev.syn = 1;
        break;
      }
      case 'session/suspension': {
        // L5（2026-12-12）：挂起轮不写 turn/end ⇒ 审批等待的读数改由本事件承担
        const ph = asStr(d.phase);
        if (ph !== undefined) ev.ph = ph;
        const turn = asNum(d.turn);
        if (turn !== undefined) ev.turn = turn;
        const sus = asNum(d.suspendedAtCallSeq);
        if (sus !== undefined) ev.sus = sus;
        break;
      }
      case 'assistant/tool_call': {
        const id = mapCallId(d.toolCallId);
        if (id !== undefined) ev.id = id;
        const name = asStr(d.name);
        if (name !== undefined) ev.n = name;
        const args = d.args;
        // 只有「对象形式的参数」才记录字段数：`args:{}` ⇒ 0（空对象兜底），
        // `args` 缺失 ⇒ 不写 ac（该工具本就无参，不是兜底）。
        if (args !== null && typeof args === 'object' && !Array.isArray(args)) {
          ev.ac = Object.keys(args as Record<string, unknown>).length;
        }
        break;
      }
      case 'tool/result': {
        const id = mapCallId(d.toolCallId);
        if (id !== undefined) ev.id = id;
        if (d.isError === true) ev.e = 1;
        else if (d.isError === false) ev.e = 0;
        const fk = asStr(d.failureKind);
        if (fk !== undefined) ev.fk = fk;
        break;
      }
      case 'context/compaction': {
        const ph = asStr(d.phase);
        if (ph !== undefined) ev.ph = ph;
        const reason = asStr(d.reason) ?? asStr(d.truncateReason);
        if (reason !== undefined) ev.rs = reason;
        const bt = asNum(d.beforeTokens);
        if (bt !== undefined) ev.bt = bt;
        const at = asNum(d.afterTokens);
        if (at !== undefined) ev.at = at;
        const dm = asNum(d.droppedMessages);
        if (dm !== undefined) ev.dm = dm;
        break;
      }
      case 'context/steering': {
        const src = asStr(d.source);
        if (src !== undefined) ev.src = src;
        break;
      }
      case 'state/transition': {
        const machine = asStr(d.machine);
        if (machine !== undefined) ev.m = machine;
        const from = asStr(d.from);
        if (from !== undefined) ev.from = from;
        const to = asStr(d.to);
        if (to !== undefined) ev.to = to;
        const reason = asStr(d.reason);
        if (reason !== undefined) ev.rs = reason;
        break;
      }
      case 'session/wake': {
        const kind = asStr(d.kind);
        if (kind !== undefined) ev.k = kind;
        const outcome = asStr(d.outcome);
        if (outcome !== undefined) ev.o = outcome;
        break;
      }
      // user/message 只保留"出现过"这一事实（中断归因需要），正文与 ID 一律不落。
      default:
        break;
    }

    out.push(ev);
  }
  return out;
}

// ─── 读数 ───────────────────────────────────────────────────────────────────

/** 比例读数：`count / total`（total=0 ⇒ 该标本无该类样本，读数不适用）。 */
export interface Fraction {
  count: number;
  total: number;
}

export interface SpecimenReadings {
  awaitingApprovalTurns: number;
  safetyInterception: Fraction;
  compactionApplied: Fraction;
  abortedAttribution: Fraction;
  argsEmpty: Fraction;
  isErrorConsistency: Fraction;
}

export type ReadingKey = keyof SpecimenReadings;
export type ReadingDirection = 'lower' | 'higher';

/** 读数方向（棘轮）：拦截/空参/不一致/审批轮数**只许降**；applied/归因**只许升**。 */
export const READING_DIRECTIONS: Record<ReadingKey, ReadingDirection> = {
  awaitingApprovalTurns: 'lower',
  safetyInterception: 'lower',
  compactionApplied: 'higher',
  abortedAttribution: 'higher',
  argsEmpty: 'lower',
  isErrorConsistency: 'higher',
};

/** 展示顺序（与方案 §4.2 一致） */
export const READING_ORDER: readonly ReadingKey[] = [
  'awaitingApprovalTurns',
  'safetyInterception',
  'compactionApplied',
  'abortedAttribution',
  'argsEmpty',
  'isErrorConsistency',
];

export const READING_LABELS: Record<ReadingKey, string> = {
  awaitingApprovalTurns: 'awaiting_approval 轮数',
  safetyInterception: '安全拦截率',
  compactionApplied: 'compaction.applied 率',
  abortedAttribution: 'aborted 归因正确率',
  argsEmpty: 'args 空参率',
  isErrorConsistency: 'isError 一致率',
};

/**
 * 一轮的中断意图（结构判定，**不看文案** —— CS02）。
 *
 * 判定顺序即优先级：用户新消息 > 系统关停 > 预算。
 */
function abortIntentOf(turnEvents: readonly GoldenEvent[]): string | null {
  for (const ev of turnEvents) {
    if (ev.t === 'user/message') return 'user';
  }
  for (const ev of turnEvents) {
    if (
      ev.t === 'state/transition' &&
      /shutdown|abort|system/i.test(ev.rs ?? '')
    ) {
      return 'system';
    }
  }
  for (const ev of turnEvents) {
    if (ev.t === 'context/steering' && ev.src === 'budget') return 'budget';
  }
  return null;
}

/**
 * 计算六读数。
 *
 * `turn/end{tr:'aborted'}` 的归因证据取**本轮区间**（最近一次 `turn/start` 之后、
 * 该 `turn/end` 之前）；无 `turn/start`（历史/恢复日志）时以文件开头为界。
 */
export function computeReadings(
  events: readonly GoldenEvent[]
): SpecimenReadings {
  let awaiting = 0;
  let results = 0;
  let intercepted = 0;
  let compactions = 0;
  let applied = 0;
  let callsWithArgs = 0;
  let emptyArgs = 0;
  let consistent = 0;
  let abortedTurns = 0;
  let attributedTurns = 0;

  let turnEvents: GoldenEvent[] = [];

  for (const ev of events) {
    if (ev.t === 'turn/start') turnEvents = [];
    turnEvents.push(ev);

    if (ev.t === 'assistant/tool_call') {
      if (ev.ac !== undefined) {
        callsWithArgs += 1;
        if (ev.ac === 0) emptyArgs += 1;
      }
      continue;
    }

    if (ev.t === 'tool/result') {
      results += 1;
      if (ev.fk && SAFETY_INTERCEPTION_KINDS.includes(ev.fk)) intercepted += 1;
      const flagged = ev.e === 1;
      const kindIsError = ev.fk !== undefined && ERROR_FAILURE_KINDS.has(ev.fk);
      if (flagged === kindIsError) consistent += 1;
      continue;
    }

    if (ev.t === 'context/compaction') {
      compactions += 1;
      // `phase:'done'` 即「压缩已 applied」（方案里的 applied 口径）。
      if (ev.ph === 'done') applied += 1;
      continue;
    }

    if (ev.t === 'turn/end') {
      if (ev.tr === 'awaiting_approval') awaiting += 1;
      if (ev.tr === 'aborted') {
        abortedTurns += 1;
        if (abortIntentOf(turnEvents) !== null) attributedTurns += 1;
      }
    }

    // L5（2026-12-12）：挂起轮不写 `turn/end` ⇒ 「等待审批」的同一事实由本事件表达。
    // 与上面的历史口径**互斥**（新日志只有本事件，旧日志只有 turn/end），不会双计。
    if (ev.t === 'session/suspension' && ev.ph === 'suspended') awaiting += 1;
  }

  return {
    awaitingApprovalTurns: awaiting,
    safetyInterception: { count: intercepted, total: results },
    compactionApplied: { count: applied, total: compactions },
    abortedAttribution: { count: attributedTurns, total: abortedTurns },
    argsEmpty: { count: emptyArgs, total: callsWithArgs },
    isErrorConsistency: { count: consistent, total: results },
  };
}

// ─── 基线比对（棘轮） ────────────────────────────────────────────────────────

export interface ReadingRegression {
  specimen: string;
  key: ReadingKey;
  baseline: string;
  current: string;
}

function fractionText(f: Fraction): string {
  if (f.total === 0) return 'N/A';
  return `${f.count}/${f.total}（${((f.count / f.total) * 100).toFixed(2)}%）`;
}

function sampleText(key: ReadingKey, value: number | Fraction): string {
  return typeof value === 'number' ? String(value) : fractionText(value);
}

/**
 * 是否退化。
 *
 * 比例用**整数交叉相乘**比较（精确）；`total=0` 视为「无该样本」：
 *  - 基线无样本、当前有样本 ⇒ 不算退化（新数据，无法比较）；
 *  - 基线有样本、当前无样本 ⇒ 视为退化（丢失了可观测性，fail-closed）。
 */
function isRegression(
  key: ReadingKey,
  baseline: number | Fraction,
  current: number | Fraction
): boolean {
  const dir = READING_DIRECTIONS[key];
  if (typeof baseline === 'number' || typeof current === 'number') {
    if (typeof baseline !== 'number' || typeof current !== 'number')
      return true;
    return dir === 'lower' ? current > baseline : current < baseline;
  }
  if (baseline.total === 0 && current.total === 0) return false;
  if (baseline.total === 0) return false;
  if (current.total === 0) return true;
  // count/total 与 base.count/base.total 的精确比较
  const left = current.count * baseline.total;
  const right = baseline.count * current.total;
  return dir === 'lower' ? left > right : left < right;
}

/** 逐标本逐读数比对基线；返回全部退化项（空 = 通过）。 */
export function compareReadings(
  specimen: string,
  current: SpecimenReadings,
  baseline: SpecimenReadings
): ReadingRegression[] {
  const out: ReadingRegression[] = [];
  for (const key of READING_ORDER) {
    const b = baseline[key];
    const c = current[key];
    if (isRegression(key, b, c)) {
      out.push({
        specimen,
        key,
        baseline: sampleText(key, b),
        current: sampleText(key, c),
      });
    }
  }
  return out;
}

/**
 * 硬契约断言（与基线无关，基线也不得豁免）。
 *
 *  - INV-EC-O1：`args` 空对象率必须为 0；
 *  - INV-EC-C1/C2：`aborted` 轮必须 100% 有结构归因。
 */
export function goldenContractProblems(
  specimen: string,
  readings: SpecimenReadings
): string[] {
  const problems: string[] = [];
  if (readings.argsEmpty.count > 0) {
    problems.push(
      `${specimen}: args 空对象 ${readings.argsEmpty.count}/${readings.argsEmpty.total}（INV-EC-O1 要求 0）`
    );
  }
  if (
    readings.abortedAttribution.total > 0 &&
    readings.abortedAttribution.count !== readings.abortedAttribution.total
  ) {
    problems.push(
      `${specimen}: aborted 归因 ${readings.abortedAttribution.count}/${readings.abortedAttribution.total}（INV-EC-C1/C2 要求 100%）`
    );
  }
  return problems;
}

// ─── fixtures 读取 ──────────────────────────────────────────────────────────

export interface GoldenFixtureMeta {
  specimen: string;
  schemaVersion: number;
  sourceSessionId?: string;
  eventCount?: number;
  redaction?: string;
}

export interface GoldenFixture {
  dir: string;
  meta: GoldenFixtureMeta;
  events: GoldenEvent[];
}

/** 读一个标本目录（`meta.json` + `events.jsonl`）；缺失即抛错（调用方决定是否 fail-closed）。 */
export function loadGoldenFixture(dir: string): GoldenFixture {
  const metaPath = join(dir, 'meta.json');
  const eventsPath = join(dir, 'events.jsonl');
  if (!existsSync(metaPath) || !existsSync(eventsPath)) {
    throw new Error(`fixture 不完整（缺 meta.json 或 events.jsonl）: ${dir}`);
  }
  const meta = JSON.parse(readFileSync(metaPath, 'utf8')) as GoldenFixtureMeta;
  const events = readFileSync(eventsPath, 'utf8')
    .split(/\r?\n/)
    .filter((line) => line.trim() !== '')
    .map((line) => JSON.parse(line) as GoldenEvent);
  return { dir, meta, events };
}

/** 读数的一行文本（日志/表格用） */
export function formatReadings(readings: SpecimenReadings): string {
  return READING_ORDER.map((key) => {
    const value = readings[key];
    return `${READING_LABELS[key]}=${sampleText(key, value)}`;
  }).join(' · ');
}
