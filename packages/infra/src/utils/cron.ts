/**
 * Cron 表达式解析器
 * 基于 croner 库，替代自实现的简易 5 段式解析
 * 对标 openclaw src/cron/schedule.ts
 *
 * 2026-10-01 D-161（`R00-001` 倒挂收口）：本模块由 `tasks/cron/CronParser.ts` **整模块搬迁**
 * 至此（`utils` = infra）。原因：`monitoring`(infra) 的归档调度需要 `computeNextCronRunMs`，
 * 而原位置在 `tasks`(app) ⇒ 构成 `monitoring -> tasks` 倒挂。cron 表达式求值是**跨层共用的
 * 纯工具**（无跨模块依赖，仅 `croner` + logger）⇒ 归入 infra 通用工具层，各层（app/infra）
 * 均可合法引用（app→infra / infra→infra）。函数体**逐字迁移**，零语义变更。
 */

import { Cron } from 'croner';
import { getLogger } from '@openliri/kernel/loggerFacade';
const logger = getLogger('utils:cron');

const CRON_EVAL_CACHE_MAX = 512;
const cronEvalCache = new Map<string, Cron>();
const tzFormatterCache = new Map<string, Intl.DateTimeFormat>();

/** Phase 3 / Task 3-1：schedule 解析单一事实源（原 chronos/cron.ts 上移） */
export type ScheduleKind = 'cron' | 'every' | 'at';

export type ParsedSchedule =
  | { kind: 'cron'; expr: string }
  | { kind: 'every'; everyMs: number }
  | { kind: 'at'; at: string };

export const MACRO_ALIASES: Record<string, string> = {
  '@yearly': '0 0 1 1 *',
  '@annually': '0 0 1 1 *',
  '@monthly': '0 0 1 * *',
  '@weekly': '0 0 * * 0',
  '@daily': '0 0 * * *',
  '@midnight': '0 0 * * *',
  '@hourly': '0 * * * *',
};

const EVERY_REGEX =
  /^every\s+(\d+)\s*(m(?:in(?:ute)?s?)?|hr?s?|h(?:our)?s?|d(?:ay)?s?)$/i;
const EVERY_MS_MAP: Record<string, number> = {
  m: 60_000,
  min: 60_000,
  mins: 60_000,
  minute: 60_000,
  minutes: 60_000,
  h: 3_600_000,
  hr: 3_600_000,
  hrs: 3_600_000,
  hour: 3_600_000,
  hours: 3_600_000,
  d: 86_400_000,
  day: 86_400_000,
  days: 86_400_000,
};

const AT_REGEX = /^at\s+(\d{1,2}):(\d{2})$/i;

/**
 * Parse a human-friendly schedule expression into a ParsedSchedule.
 * Accepts: cron 5-field, @macro, every-style, at-style.
 */
export function parseSchedule(expr: string): ParsedSchedule | null {
  const trimmed = expr.trim();
  if (!trimmed) return null;

  const macro = MACRO_ALIASES[trimmed.toLowerCase()];
  if (macro) return { kind: 'cron', expr: macro };

  const everyMatch = trimmed.match(EVERY_REGEX);
  if (everyMatch) {
    const value = parseInt(everyMatch[1]!, 10);
    const unit = everyMatch[2]!.toLowerCase();
    const msPerUnit = EVERY_MS_MAP[unit];
    if (msPerUnit && value > 0) {
      return { kind: 'every', everyMs: value * msPerUnit };
    }
  }

  const atMatch = trimmed.match(AT_REGEX);
  if (atMatch) {
    const hour = parseInt(atMatch[1]!, 10);
    const minute = parseInt(atMatch[2]!, 10);
    if (hour >= 0 && hour <= 23 && minute >= 0 && minute <= 59) {
      return { kind: 'at', at: trimmed };
    }
  }

  if (trimmed.split(/\s+/).length === 5) {
    return { kind: 'cron', expr: trimmed };
  }

  return null;
}

/**
 * 计算下次运行毫秒时间戳
 * @param expr cron 表达式 (5 段或 6 段)
 * @param nowMs 当前时间基准 (毫秒)
 * @param tz 时区 (如 Asia/Shanghai)，默认使用系统时区
 * @returns 下次运行毫秒时间戳，或 undefined 表示无下次
 */
export function computeNextCronRunMs(
  expr: string,
  nowMs: number,
  tz?: string
): number | undefined {
  const cron = resolveCachedCron(expr, tz);
  if (!cron) return undefined;

  let next = cron.nextRun(new Date(nowMs));
  if (!next) return undefined;

  let nextMs = next.getTime();
  if (!Number.isFinite(nextMs)) return undefined;

  // croner 有时区 bug 会导致返回过去的时间，尝试重新计算
  if (nextMs <= nowMs) {
    const nextSecondMs = Math.floor(nowMs / 1000) * 1000 + 1000;
    const retry = cron.nextRun(new Date(nextSecondMs));
    if (retry) {
      const retryMs = retry.getTime();
      if (Number.isFinite(retryMs) && retryMs > nowMs) return retryMs;
    }
    // 从明天 UTC 开始尝试
    const tomorrowMs = new Date(nowMs).setUTCHours(24, 0, 0, 0);
    const retry2 = cron.nextRun(new Date(tomorrowMs));
    if (retry2) {
      const retry2Ms = retry2.getTime();
      if (Number.isFinite(retry2Ms) && retry2Ms > nowMs) return retry2Ms;
    }
    return undefined;
  }

  // Task 1-2 DST 契约：croner 会把不存在的本地时间（春季跳变）顺延到跳变后的
  // 同分钟（如 02:30 → 03:30）；要求“不存在本地时间跳过”，因此校验候选是否
  // 真匹配表达式的本地墙钟字段，不匹配则推进到下一个有效发生点。
  const timezone = resolveTimezone(tz);
  if (!matchesLocalWallTime(expr, nextMs, timezone)) {
    let cursor = nextMs + 1;
    for (let i = 0; i < 4; i += 1) {
      const candidate = cron.nextRun(new Date(cursor));
      if (!candidate) return undefined;
      const candidateMs = candidate.getTime();
      if (!Number.isFinite(candidateMs)) return undefined;
      if (matchesLocalWallTime(expr, candidateMs, timezone)) {
        return candidateMs;
      }
      cursor = candidateMs + 1;
    }
    return undefined;
  }

  return nextMs;
}

/**
 * 计算上次运行毫秒时间戳
 * @param expr cron 表达式
 * @param nowMs 当前时间基准 (毫秒)
 * @param tz 时区
 * @returns 上次运行毫秒时间戳，或 undefined
 */
export function computePreviousCronRunMs(
  expr: string,
  nowMs: number,
  tz?: string
): number | undefined {
  const cron = resolveCachedCron(expr, tz);
  if (!cron) return undefined;

  const previousRuns = cron.previousRuns(1, new Date(nowMs));
  const previous = previousRuns[0];
  if (!previous) return undefined;

  const previousMs = previous.getTime();
  if (!Number.isFinite(previousMs) || previousMs >= nowMs) return undefined;

  return previousMs;
}

/**
 * 计算从上次运行到当前时间应执行次数（missed job catch-up 用）
 */
export function computeMissedRuns(
  expr: string,
  lastRunMs: number,
  nowMs: number,
  tz?: string
): number {
  const cron = resolveCachedCron(expr, tz);
  if (!cron) return 0;

  let count = 0;
  let cursorMs = lastRunMs + 1;
  const maxIterations = 100;

  for (let i = 0; i < maxIterations; i++) {
    const next = cron.nextRun(new Date(cursorMs));
    if (!next) break;
    const nextMs = next.getTime();
    if (nextMs > nowMs) break;
    count++;
    cursorMs = nextMs;
  }

  return count;
}

/**
 * 将 cron 表达式转换为 ISO 时间字符串
 * @param expr cron 表达式
 * @param nowMs 当前时间基准
 * @param tz 时区
 * @returns ISO 时间字符串，或 null
 */
export function computeNextCronRun(
  expr: string,
  nowMs: number,
  tz?: string
): string | null {
  const ms = computeNextCronRunMs(expr, nowMs, tz);
  if (ms === undefined) return null;
  return new Date(ms).toISOString();
}

/**
 * 验证 cron 表达式是否合法
 */
export function isValidCronExpr(expr: string): boolean {
  const trimmed = expr.trim();
  if (!trimmed) return false;
  try {
    // 使用 catch: true 来避免 croner 抛出异常
    new Cron(expr, { catch: true });
    return true;
  } catch {
    return false;
  }
}

/**
 * 获取 croner 实例的易读描述
 */
export function getCronDescription(expr: string, tz?: string): string {
  const cron = resolveCachedCron(expr, tz);
  if (!cron) return expr;
  try {
    // croner 的 pattern 属性返回可读的英文描述
    const pattern = (cron as unknown as Record<string, unknown>).pattern;
    if (typeof pattern === 'string') return pattern;
    const next = cron.nextRun();
    return next ? `Next: ${next.toISOString()}` : expr;
  } catch {
    return expr;
  }
}

/** 解析系统时区 */
function resolveTimezone(tz?: string): string {
  return tz?.trim() || Intl.DateTimeFormat().resolvedOptions().timeZone;
}

function formatterForTimeZone(
  timezone: string
): Intl.DateTimeFormat | undefined {
  const cached = tzFormatterCache.get(timezone);
  if (cached) return cached;
  try {
    const formatter = new Intl.DateTimeFormat('en-US', {
      timeZone: timezone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hourCycle: 'h23',
    });
    if (tzFormatterCache.size >= CRON_EVAL_CACHE_MAX) {
      const oldest = tzFormatterCache.keys().next().value;
      if (oldest) tzFormatterCache.delete(oldest);
    }
    tzFormatterCache.set(timezone, formatter);
    return formatter;
  } catch {
    // @ignore-catch — 非法时区无法校验本地墙钟，交由调用方按原候选继续
    return undefined;
  }
}

/**
 * 候选时间点的本地墙钟是否真的匹配 cron 表达式（UTC 无 DST，借同一 croner
 * 求值精确判定；用于识别春季 DST 不存在本地时间被 croner 顺延的情况）。
 */
function matchesLocalWallTime(
  expr: string,
  candidateMs: number,
  timezone: string
): boolean {
  const formatter = formatterForTimeZone(timezone);
  if (!formatter) return true;
  const parts = formatter.formatToParts(new Date(candidateMs));
  const read = (type: string): number => {
    const raw = parts.find((part) => part.type === type)?.value;
    return raw === undefined ? NaN : Number(raw);
  };
  const year = read('year');
  const month = read('month');
  const day = read('day');
  const hour = read('hour');
  const minute = read('minute');
  const second = read('second');
  if (
    ![year, month, day, hour, minute, second].every((n) => Number.isFinite(n))
  ) {
    return true;
  }
  const naiveMs = Date.UTC(year, month - 1, day, hour, minute, second);
  const utcCron = resolveCachedCron(expr, 'UTC');
  if (!utcCron) return true;
  const match = utcCron.nextRun(new Date(naiveMs - 1));
  return match?.getTime() === naiveMs;
}

/** LRU 缓存获取/创建 croner 实例 */
function resolveCachedCron(expr: string, tz?: string): Cron | undefined {
  const timezone = resolveTimezone(tz);
  const key = `${timezone}\u0000${expr}`;

  const cached = cronEvalCache.get(key);
  if (cached) {
    // LRU: 移到末尾
    cronEvalCache.delete(key);
    cronEvalCache.set(key, cached);
    return cached;
  }

  if (cronEvalCache.size >= CRON_EVAL_CACHE_MAX) {
    const oldest = cronEvalCache.keys().next().value;
    if (oldest) cronEvalCache.delete(oldest);
  }

  try {
    const next = new Cron(expr, { timezone, catch: false });
    cronEvalCache.set(key, next);
    return next;
  } catch {
    logger.warning('[utils:cron] 无效 cron 表达式', { expr, tz: timezone });
    return undefined;
  }
}

/** Phase 1 / Task 1-2：取某 UTC 毫秒在指定时区的本地墙钟字段 */
export interface ZonedDateTimeParts {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
}

export function getZonedDateTimeParts(
  ms: number,
  tz?: string
): ZonedDateTimeParts | undefined {
  const timezone = resolveTimezone(tz);
  const formatter = formatterForTimeZone(timezone);
  if (!formatter) return undefined;
  const parts = formatter.formatToParts(new Date(ms));
  const read = (type: string): number => {
    const raw = parts.find((part) => part.type === type)?.value;
    return raw === undefined ? NaN : Number(raw);
  };
  const year = read('year');
  const month = read('month');
  const day = read('day');
  const hour = read('hour');
  const minute = read('minute');
  const second = read('second');
  if (
    ![year, month, day, hour, minute, second].every((n) => Number.isFinite(n))
  ) {
    return undefined;
  }
  return { year, month, day, hour, minute, second };
}

/**
 * Phase 1 / Task 1-2：把指定时区的本地墙钟时间换算为 UTC 毫秒。
 * DST 契约：不存在的本地时间返回 undefined（跳过）；重叠时间取较早时刻。
 */
export function localDateTimeToUtcMs(
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
  tz?: string
): number | undefined {
  const timezone = resolveTimezone(tz);
  const formatter = formatterForTimeZone(timezone);
  if (!formatter) return undefined;
  const utcGuess = Date.UTC(year, month - 1, day, hour, minute, 0, 0);
  const readParts = (ms: number): ZonedDateTimeParts | undefined => {
    const parts = formatter.formatToParts(new Date(ms));
    const read = (type: string): number => {
      const raw = parts.find((part) => part.type === type)?.value;
      return raw === undefined ? NaN : Number(raw);
    };
    const values = {
      year: read('year'),
      month: read('month'),
      day: read('day'),
      hour: read('hour'),
      minute: read('minute'),
      second: read('second'),
    };
    return Object.values(values).every((n) => Number.isFinite(n))
      ? values
      : undefined;
  };
  const offsetMinutesAt = (ms: number): number | undefined => {
    const parts = readParts(ms);
    if (!parts) return undefined;
    const asUtc = Date.UTC(
      parts.year,
      parts.month - 1,
      parts.day,
      parts.hour,
      parts.minute,
      parts.second
    );
    return Math.round((asUtc - ms) / 60_000);
  };
  const offsets = new Set<number>();
  for (const delta of [-86_400_000, 0, 86_400_000]) {
    const offset = offsetMinutesAt(utcGuess + delta);
    if (offset !== undefined) offsets.add(offset);
  }
  const candidates: number[] = [];
  for (const offset of offsets) {
    const candidateMs = utcGuess - offset * 60_000;
    const parts = readParts(candidateMs);
    if (
      parts &&
      parts.year === year &&
      parts.month === month &&
      parts.day === day &&
      parts.hour === hour &&
      parts.minute === minute &&
      parts.second === 0
    ) {
      candidates.push(candidateMs);
    }
  }
  if (candidates.length === 0) return undefined;
  return Math.min(...candidates);
}

/** 测试用：清空缓存 */
export function clearCronCacheForTest(): void {
  cronEvalCache.clear();
  tzFormatterCache.clear();
}

/** 测试用：获取缓存大小 */
export function getCronCacheSizeForTest(): number {
  return cronEvalCache.size;
}
