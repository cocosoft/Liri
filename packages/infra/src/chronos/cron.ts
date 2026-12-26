/**
 * Cron expression parsing and scheduling module
 *
 * Supports three schedule input modes (aligned with OpenClaw):
 *   1. Standard 5-field cron: "0 8 * * *"
 *   2. Every-style: "every 30m" / "every 2 hours"
 *   3. At-style: "at 14:00" / "at 9:30"
 *   4. Macro aliases: @daily, @hourly, @weekly, @monthly, @yearly
 */

import {
  computeNextCronRunMs,
  MACRO_ALIASES,
  parseSchedule,
  type ParsedSchedule,
} from '../utils/cron';

export { parseSchedule } from '../utils/cron';
export type { ParsedSchedule, ScheduleKind } from '../utils/cron';

export type CronFields = {
  minute: number[];
  hour: number[];
  dayOfMonth: number[];
  month: number[];
  dayOfWeek: number[];
};

type FieldRange = { min: number; max: number };

// ─── At-style parsing ───
const AT_STYLE_EXPR = /^at\s+(\d{1,2}):(\d{2})$/i;

/**
 * Convert a ParsedSchedule to a standard 5-field cron expression.
 */
export function scheduleToCron(schedule: ParsedSchedule): string {
  if (schedule.kind === 'cron') return schedule.expr;
  if (schedule.kind === 'at') {
    const m = schedule.at.match(AT_STYLE_EXPR);
    if (m) return `${parseInt(m[2]!, 10)} ${parseInt(m[1]!, 10)} * * *`;
    return schedule.at;
  }
  // every
  const ms = schedule.everyMs;
  const minuteMs = 60_000;
  const hourMs = 3_600_000;
  const dayMs = 86_400_000;
  if (ms < minuteMs) return `*/${Math.round(ms / minuteMs)} * * * *`;
  if (ms < hourMs) return `*/${Math.round(ms / minuteMs)} * * * *`;
  if (ms < dayMs) return `0 */${Math.round(ms / hourMs)} * * *`;
  return `0 0 */${Math.round(ms / dayMs)} * *`;
}

/**
 * Normalize any schedule expression (cron/every/at/macro) to a 5-field cron string.
 * Returns null if the expression is invalid.
 */
export function normalizeSchedule(expr: string): string | null {
  const parsed = parseSchedule(expr);
  if (!parsed) return null;
  const cron = scheduleToCron(parsed);
  // Validate the resulting cron expression
  if (!parseCronExpression(cron)) return null;
  return cron;
}

const FIELD_RANGES: FieldRange[] = [
  { min: 0, max: 59 },
  { min: 0, max: 23 },
  { min: 1, max: 31 },
  { min: 1, max: 12 },
  { min: 0, max: 6 },
];

/**
 * Parse single cron field into array of matching values.
 * Supports: wildcard, N, step expressions, ranges, and lists.
 */
function expandField(field: string, range: FieldRange): number[] | null {
  const { min, max } = range;
  const out = new Set<number>();

  for (const part of field.split(',')) {
    const stepMatch = part.match(/^\*(?:\/(\d+))?$/);
    if (stepMatch) {
      const step = stepMatch[1] ? parseInt(stepMatch[1], 10) : 1;
      if (step < 1) return null;
      for (let i = min; i <= max; i += step) out.add(i);
      continue;
    }

    const rangeMatch = part.match(/^(\d+)-(\d+)(?:\/(\d+))?$/);
    if (rangeMatch) {
      const lo = parseInt(rangeMatch[1]!, 10);
      const hi = parseInt(rangeMatch[2]!, 10);
      const step = rangeMatch[3] ? parseInt(rangeMatch[3], 10) : 1;
      const isDow = min === 0 && max === 6;
      const effMax = isDow ? 7 : max;
      if (lo > hi || step < 1 || lo < min || hi > effMax) return null;
      for (let i = lo; i <= hi; i += step) {
        out.add(isDow && i === 7 ? 0 : i);
      }
      continue;
    }

    const singleMatch = part.match(/^\d+$/);
    if (singleMatch) {
      let n = parseInt(part, 10);
      if (min === 0 && max === 6 && n === 7) n = 0;
      if (n < min || n > max) return null;
      out.add(n);
      continue;
    }

    return null;
  }

  if (out.size === 0) return null;
  return Array.from(out).sort((a, b) => a - b);
}

/**
 * Parse 5-field cron expression
 *
 * ⚠️ 2026-10-06 标签订正（P2-8 ② C 类复核，CS06）：原文指向
 * `@modules/tasks/cron/CronParser` —— **该路径已不存在**（台账 D-161 已把 `CronParser.ts`
 * 整模块搬迁至 **`@modules/utils/cron`**，见 `utils/cron.ts` 头注）。
 * 规范替代 = `@modules/utils/cron` 的 `computeNextCronRunMs` / `isValidCronExpr`。
 * **非死码**：仍有 4 处生产消费者（`chronos/recovery/CronLostTaskDetector.ts:2` ·
 * `chronos/CronTasks.ts:11` · `chronos/cronJitterConfig.ts:135` · `chronos/index.ts:39` 桶），
 * 且本函数返回 `CronFields` **字段集**（规范侧只给「下一次运行时刻」）⇒
 * **迁移需类型/语义改写 ⇒ 暂不删除、不排期**。
 *
 * @param expr cron expression string
 * @returns Parsed fields or null
 */
export function parseCronExpression(expr: string): CronFields | null {
  const parts = expr.trim().split(/\s+/);
  if (parts.length !== 5) return null;

  const expanded: number[][] = [];
  for (let i = 0; i < 5; i++) {
    const result = expandField(parts[i]!, FIELD_RANGES[i]!);
    if (!result) return null;
    expanded.push(result);
  }

  return {
    minute: expanded[0]!,
    hour: expanded[1]!,
    dayOfMonth: expanded[2]!,
    month: expanded[3]!,
    dayOfWeek: expanded[4]!,
  };
}

/**
 * Compute next cron run time
 *
 * ⚠️ 2026-10-06 标签订正（P2-8 ② C 类复核，CS06）：原文指向已不存在的
 * `@modules/tasks/cron/CronParser`（D-161 已迁 `@modules/utils/cron`）。
 * **非死码**：仍有生产消费者（`CronLostTaskDetector.ts:64` · `cronJitterConfig.ts:145`）；
 * 且本函数入参为 `CronFields`、返回 `Date`，规范侧 `computeNextCronRun(expr, nowMs)`
 * 入参为字符串、返回 **ISO 字符串** ⇒ **迁移需语义改写 ⇒ 暂不删除、不排期**。
 *
 * @param fields Parsed cron fields
 * @param from Start time
 * @returns Next run time
 */
function fieldsToCronExpression(fields: CronFields): string {
  const encode = (values: number[], min: number, max: number): string => {
    if (values.length === 0) return '*';
    const sorted = Array.from(new Set(values)).sort((a, b) => a - b);
    if (
      sorted.length === max - min + 1 &&
      sorted[0] === min &&
      sorted[sorted.length - 1] === max
    ) {
      return '*';
    }
    return sorted.join(',');
  };
  return [
    encode(fields.minute, 0, 59),
    encode(fields.hour, 0, 23),
    encode(fields.dayOfMonth, 1, 31),
    encode(fields.month, 1, 12),
    encode(fields.dayOfWeek, 0, 6),
  ].join(' ');
}

export function computeNextCronRun(
  fields: CronFields,
  from: Date
): Date | null {
  const nextMs = computeNextCronRunMs(
    fieldsToCronExpression(fields),
    from.getTime()
  );
  return nextMs === undefined ? null : new Date(nextMs);
}

const DAY_NAMES = [
  'Sunday',
  'Monday',
  'Tuesday',
  'Wednesday',
  'Thursday',
  'Friday',
  'Saturday',
];

/**
 * ⚠️ **有意 `en-US`**（硬编码治理 `HD-P2-5`，2026-10-14）：
 * 本模块产出的 cron 描述**以英文呈现**（同文件 `DAY_NAMES` 为英文），时间格式用 `en-US`（`3:30 PM`）
 * 与模块内文案**口径一致** ⇒ 它**不是**"忽略用户语言"缺陷。
 * 若将来把该模块整体 i18n，须连同 `DAY_NAMES` 一并改造（届时本条注释一并移除）。
 */
function formatLocalTime(minute: number, hour: number): string {
  const d = new Date(2000, 0, 1, hour, minute);
  return d.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' });
}

/**
 * 计算下次运行时间
 */
export function nextCronRunMs(cron: string, fromMs: number): number | null {
  const normalized = normalizeSchedule(cron) ?? cron;
  const fields = parseCronExpression(normalized);
  if (!fields) return null;
  const next = computeNextCronRun(fields, new Date(fromMs));
  return next ? next.getTime() : null;
}

/**
 * Convert cron expression to human-readable format
 * @param cron cron expression
 * @param utc use UTC timezone
 * @returns Human-readable time description
 */
export function cronToHuman(cron: string, utc: boolean = false): string {
  const parts = cron.trim().split(/\s+/);
  if (parts.length !== 5) return cron;

  const [minute, hour, dayOfMonth, month, dayOfWeek] = parts as [
    string,
    string,
    string,
    string,
    string,
  ];

  if (
    minute === '*' &&
    hour === '*' &&
    dayOfMonth === '*' &&
    month === '*' &&
    dayOfWeek === '*'
  ) {
    return 'Every minute';
  }

  const everyMinMatch = minute.match(/^\*\/(\d+)$/);
  if (
    everyMinMatch &&
    hour === '*' &&
    dayOfMonth === '*' &&
    month === '*' &&
    dayOfWeek === '*'
  ) {
    const n = parseInt(everyMinMatch[1]!, 10);
    return `Every ${n} minutes`;
  }

  if (
    minute.match(/^\d+$/) &&
    hour === '*' &&
    dayOfMonth === '*' &&
    month === '*' &&
    dayOfWeek === '*'
  ) {
    const m = parseInt(minute, 10);
    if (m === 0) return 'Every hour';
    return `Every hour at :${m.toString().padStart(2, '0')}`;
  }

  const everyHourMatch = hour.match(/^\*\/(\d+)$/);
  if (
    minute.match(/^\d+$/) &&
    everyHourMatch &&
    dayOfMonth === '*' &&
    month === '*' &&
    dayOfWeek === '*'
  ) {
    const n = parseInt(everyHourMatch[1]!, 10);
    const m = parseInt(minute, 10);
    const suffix = m === 0 ? '' : ` at :${m.toString().padStart(2, '0')}`;
    return n === 1 ? `Every hour${suffix}` : `Every ${n} hours${suffix}`;
  }

  if (!minute.match(/^\d+$/) || !hour.match(/^\d+$/)) return cron;
  const m = parseInt(minute, 10);
  const h = parseInt(hour, 10);

  if (dayOfMonth === '*' && month === '*' && dayOfWeek === '*') {
    return `Every day at ${formatLocalTime(m, h)}`;
  }

  if (dayOfMonth === '*' && month === '*' && dayOfWeek.match(/^\d$/)) {
    const dayIndex = parseInt(dayOfWeek, 10) % 7;
    const dayName = DAY_NAMES[dayIndex];
    if (dayName) return `Every ${dayName} at ${formatLocalTime(m, h)}`;
  }

  if (dayOfMonth === '*' && month === '*' && dayOfWeek === '1-5') {
    return `Weekdays at ${formatLocalTime(m, h)}`;
  }

  return cron;
}

/**
 * Validate a schedule expression (supports cron, every, at, macro).
 *
 * ⚠️ 2026-10-06 标签订正（P2-8 ② C 类复核，CS06）：原文指向已不存在的
 * `@modules/tasks/cron/CronParser`（D-161 已迁 `@modules/utils/cron`）。
 * **非死码**：仍有生产消费者（`CronTasks.ts:58/101`）；且本函数额外支持
 * `every` / `at` / macro 三种 **非 cron** 形态（规范侧 `isValidCronExpr` 只管 croner
 * 表达式）⇒ **能力并不等价 ⇒ 暂不删除、不排期**。
 *
 * @param expr schedule expression string
 * @returns Whether valid
 */
export function isValidCronExpression(expr: string): boolean {
  const parsed = parseSchedule(expr);
  if (!parsed) return false;
  if (parsed.kind === 'every') return true;
  if (parsed.kind === 'at') return true;
  return parseCronExpression(parsed.expr) !== null;
}

/**
 * Get display text for a ParsedSchedule (human-friendly label).
 */
export function scheduleToDisplayText(
  expr: string,
  fallback: string = '—'
): string {
  const parsed = parseSchedule(expr);
  if (!parsed) return fallback;

  if (parsed.kind === 'every') {
    const ms = parsed.everyMs;
    if (ms >= 86_400_000) {
      const days = Math.round(ms / 86_400_000);
      return days === 1 ? 'Every day' : `Every ${days} days`;
    }
    if (ms >= 3_600_000) {
      const hours = Math.round(ms / 3_600_000);
      return hours === 1 ? 'Every hour' : `Every ${hours} hours`;
    }
    const minutes = Math.round(ms / 60_000);
    return minutes === 1 ? 'Every minute' : `Every ${minutes} minutes`;
  }

  if (parsed.kind === 'at') {
    const m = parsed.at.match(AT_STYLE_EXPR);
    if (m) {
      const h = parseInt(m[1]!, 10);
      const min = parseInt(m[2]!, 10);
      return `At ${h.toString().padStart(2, '0')}:${min.toString().padStart(2, '0')} daily`;
    }
    return parsed.at;
  }

  // cron - check for macro aliases
  const trimmed = expr.trim().toLowerCase();
  for (const [alias, expanded] of Object.entries(MACRO_ALIASES)) {
    if (trimmed === alias || expanded === parsed.expr) {
      const labels: Record<string, string> = {
        '@yearly': 'Yearly',
        '@annually': 'Yearly',
        '@monthly': 'Monthly',
        '@weekly': 'Weekly',
        '@daily': 'Daily',
        '@midnight': 'Daily',
        '@hourly': 'Hourly',
      };
      return labels[alias] || alias;
    }
  }

  return cronToHuman(parsed.expr);
}
