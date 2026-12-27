/**
 * RFC 5545 RRULE 子集（Phase 1 / Task 1-2，对齐 DSH 七类型中的 rrule）
 *
 * 支持：FREQ=DAILY|WEEKLY|MONTHLY；INTERVAL 1-1000；COUNT 1-1000（与 UNTIL 互斥）；
 * UNTIL（ISO 或 YYYYMMDD[THHMMSSZ]）；WKST；BYDAY（序号仅 MONTHLY）；BYMONTHDAY（仅 MONTHLY）；
 * BYMONTH；BYHOUR；BYMINUTE。解析与下次时间计算单点复用，时间换算沿用
 * `@openliri/infra/utils/cron` 的时区/DST 契约（不存在跳过、重叠取较早）。
 */
import { AppError, ErrorCategory, ErrorSeverity } from '@openliri/infra/error';
import {
  getZonedDateTimeParts,
  localDateTimeToUtcMs,
} from '@openliri/infra/utils/cron';

export class RRuleValidationError extends AppError {
  constructor(message: string) {
    super(
      message,
      ErrorCategory.VALIDATION,
      ErrorSeverity.LOW,
      'RRULE_INVALID'
    );
    this.name = 'RRuleValidationError';
  }
}

export interface RRuleByDay {
  weekday: number; // ISO: 1=MO … 7=SU
  ordinal?: number;
}

export interface ParsedRRule {
  freq: 'DAILY' | 'WEEKLY' | 'MONTHLY';
  interval: number;
  count?: number;
  until?: string;
  wkst: number;
  byDay?: RRuleByDay[];
  byMonthDay?: number[];
  byMonth?: number[];
  byHour: number[];
  byMinute: number[];
  raw: string;
}

export interface NextRRuleOptions {
  anchorAt?: number;
  until?: string;
  maxDays?: number;
}

const RRULE_DAY_DURATION = 86_400_000;
const MAX_RRULE_SCAN_DAYS = 3660;
const WEEKDAY_MAP: Record<string, number> = {
  MO: 1,
  TU: 2,
  WE: 3,
  TH: 4,
  FR: 5,
  SA: 6,
  SU: 7,
};
const ALLOWED_KEYS = new Set([
  'FREQ',
  'INTERVAL',
  'COUNT',
  'UNTIL',
  'WKST',
  'BYDAY',
  'BYMONTHDAY',
  'BYMONTH',
  'BYHOUR',
  'BYMINUTE',
]);

function parseInteger(
  key: string,
  raw: string,
  min: number,
  max: number
): number {
  if (!/^[+-]?\d+$/.test(raw)) {
    throw new RRuleValidationError(`${key} 必须为整数`);
  }
  const value = Number(raw);
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new RRuleValidationError(`${key} 超出范围 ${min}-${max}`);
  }
  return value;
}

function parseIntegerList(
  key: string,
  raw: string,
  min: number,
  max: number,
  allowNegative = false
): number[] {
  const values = raw.split(',').map((part) => {
    const trimmed = part.trim();
    if (!trimmed) throw new RRuleValidationError(`${key} 存在空值`);
    if (!allowNegative && !/^\d+$/.test(trimmed)) {
      throw new RRuleValidationError(`${key} 不允许负数/非整数: ${trimmed}`);
    }
    return parseInteger(key, trimmed, min, max);
  });
  return Array.from(new Set(values)).sort((a, b) => a - b);
}

function parseWeekday(raw: string, key: string): number {
  const weekday = WEEKDAY_MAP[raw.toUpperCase()];
  if (!weekday) throw new RRuleValidationError(`${key} 非法星期: ${raw}`);
  return weekday;
}

function parseUntil(raw: string): string {
  const value = raw.trim();
  let ms = NaN;
  const compact = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/i.exec(value);
  if (compact) {
    ms = Date.UTC(
      Number(compact[1]),
      Number(compact[2]) - 1,
      Number(compact[3]),
      Number(compact[4]),
      Number(compact[5]),
      Number(compact[6])
    );
  } else if (/^\d{8}$/.test(value)) {
    ms = Date.UTC(
      Number(value.slice(0, 4)),
      Number(value.slice(4, 6)) - 1,
      Number(value.slice(6, 8)),
      23,
      59,
      59,
      999
    );
  } else {
    ms = Date.parse(value);
  }
  if (!Number.isFinite(ms)) {
    throw new RRuleValidationError(`UNTIL 非法时间: ${raw}`);
  }
  return new Date(ms).toISOString();
}

export function parseRRule(raw: string): ParsedRRule {
  const text = raw
    .trim()
    .replace(/^RRULE:/i, '')
    .trim();
  if (!text) throw new RRuleValidationError('RRULE 不能为空');
  const seen = new Set<string>();
  let freq: ParsedRRule['freq'] | undefined;
  let interval = 1;
  let count: number | undefined;
  let until: string | undefined;
  let wkst = 1;
  let byDay: RRuleByDay[] | undefined;
  let byMonthDay: number[] | undefined;
  let byMonth: number[] | undefined;
  let byHour: number[] | undefined;
  let byMinute: number[] | undefined;

  for (const pair of text.split(';')) {
    if (!pair) continue;
    const eq = pair.indexOf('=');
    if (eq <= 0 || eq === pair.length - 1) {
      throw new RRuleValidationError(`RRULE 片段非法: ${pair}`);
    }
    const key = pair.slice(0, eq).trim().toUpperCase();
    const value = pair.slice(eq + 1).trim();
    if (!ALLOWED_KEYS.has(key)) {
      throw new RRuleValidationError(`不支持的 RRULE 字段: ${key}`);
    }
    if (seen.has(key)) {
      throw new RRuleValidationError(`RRULE 字段重复: ${key}`);
    }
    seen.add(key);
    switch (key) {
      case 'FREQ': {
        const upper = value.toUpperCase();
        if (upper !== 'DAILY' && upper !== 'WEEKLY' && upper !== 'MONTHLY') {
          throw new RRuleValidationError(`不支持的 FREQ: ${value}`);
        }
        freq = upper;
        break;
      }
      case 'INTERVAL':
        interval = parseInteger('INTERVAL', value, 1, 1000);
        break;
      case 'COUNT':
        count = parseInteger('COUNT', value, 1, 1000);
        break;
      case 'UNTIL':
        until = parseUntil(value);
        break;
      case 'WKST':
        wkst = parseWeekday(value, 'WKST');
        break;
      case 'BYDAY': {
        const tokens = value.split(',').map((part) => part.trim());
        if (tokens.some((token) => !token)) {
          throw new RRuleValidationError('BYDAY 存在空值');
        }
        const parsedByDay: RRuleByDay[] = tokens.map((token) => {
          const match = /^([+-]?\d+)?(MO|TU|WE|TH|FR|SA|SU)$/i.exec(token);
          if (!match) {
            throw new RRuleValidationError(`BYDAY 非法: ${token}`);
          }
          const weekday = parseWeekday(match[2], 'BYDAY');
          if (match[1] === undefined) return { weekday };
          const ordinal = parseInteger('BYDAY 序号', match[1], -53, 53);
          if (ordinal === 0) {
            throw new RRuleValidationError('BYDAY 序号不能为 0');
          }
          return { weekday, ordinal };
        });
        byDay = parsedByDay;
        break;
      }
      case 'BYMONTHDAY':
        byMonthDay = parseIntegerList('BYMONTHDAY', value, -31, 31, true);
        if (byMonthDay.some((v) => v === 0)) {
          throw new RRuleValidationError('BYMONTHDAY 不能为 0');
        }
        break;
      case 'BYMONTH':
        byMonth = parseIntegerList('BYMONTH', value, 1, 12);
        break;
      case 'BYHOUR':
        byHour = parseIntegerList('BYHOUR', value, 0, 23);
        break;
      case 'BYMINUTE':
        byMinute = parseIntegerList('BYMINUTE', value, 0, 59);
        break;
    }
  }

  if (!freq) throw new RRuleValidationError('缺少 FREQ');
  if (count !== undefined && until !== undefined) {
    throw new RRuleValidationError('COUNT 与 UNTIL 互斥');
  }
  if (byMonthDay && freq !== 'MONTHLY') {
    throw new RRuleValidationError('BYMONTHDAY 仅支持 MONTHLY');
  }
  if (
    byDay &&
    freq !== 'MONTHLY' &&
    byDay.some((entry) => entry.ordinal !== undefined)
  ) {
    throw new RRuleValidationError('序号 BYDAY 仅支持 MONTHLY');
  }
  const normalized: ParsedRRule = {
    freq,
    interval,
    wkst,
    byHour: byHour && byHour.length > 0 ? byHour : [0],
    byMinute: byMinute && byMinute.length > 0 ? byMinute : [0],
    raw: text,
  };
  if (count !== undefined) normalized.count = count;
  if (until !== undefined) normalized.until = until;
  if (byDay) normalized.byDay = byDay;
  if (byMonthDay) normalized.byMonthDay = byMonthDay;
  if (byMonth) normalized.byMonth = byMonth;
  return normalized;
}

function daysInMonth(year: number, month: number): number {
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

function isoWeekday(year: number, month: number, day: number): number {
  const dow = new Date(Date.UTC(year, month - 1, day)).getUTCDay();
  return dow === 0 ? 7 : dow;
}

function weekStartNaiveMs(naiveMs: number, wkst: number): number {
  const date = new Date(naiveMs);
  const iso = isoWeekday(
    date.getUTCFullYear(),
    date.getUTCMonth() + 1,
    date.getUTCDate()
  );
  const diff = (iso - wkst + 7) % 7;
  return naiveMs - diff * RRULE_DAY_DURATION;
}

function matchesOrdinalByDay(
  year: number,
  month: number,
  day: number,
  weekday: number,
  ordinal: number
): boolean {
  if (isoWeekday(year, month, day) !== weekday) return false;
  if (ordinal > 0) {
    const firstWeekday = isoWeekday(year, month, 1);
    const firstOccurrence = 1 + ((weekday - firstWeekday + 7) % 7);
    const occurrence = Math.floor((day - firstOccurrence) / 7) + 1;
    return occurrence === ordinal;
  }
  const dim = daysInMonth(year, month);
  const lastWeekday = isoWeekday(year, month, dim);
  const lastOccurrence = dim - ((lastWeekday - weekday + 7) % 7);
  const occurrence = Math.floor((lastOccurrence - day) / 7) + 1;
  return occurrence === -ordinal;
}

export function computeNextRruleRun(
  rrule: string,
  nowMs: number,
  tz?: string,
  options: NextRRuleOptions = {}
): string | null {
  const parsed = parseRRule(rrule);
  const anchorAt = options.anchorAt ?? nowMs;
  const anchorParts = getZonedDateTimeParts(anchorAt, tz);
  const nowParts = getZonedDateTimeParts(nowMs, tz);
  if (!anchorParts || !nowParts) return null;
  const untilIso = options.until ?? parsed.until;
  const untilMs = untilIso ? Date.parse(untilIso) : undefined;
  if (untilMs !== undefined && !Number.isFinite(untilMs)) return null;

  const anchorNaive = Date.UTC(
    anchorParts.year,
    anchorParts.month - 1,
    anchorParts.day
  );
  const nowNaive = Date.UTC(nowParts.year, nowParts.month - 1, nowParts.day);
  const startNaive = Math.max(anchorNaive, nowNaive);
  const maxDays = options.maxDays ?? MAX_RRULE_SCAN_DAYS;
  const anchorWeekday = isoWeekday(
    anchorParts.year,
    anchorParts.month,
    anchorParts.day
  );

  for (let offset = 0; offset <= maxDays; offset += 1) {
    const naiveMs = startNaive + offset * RRULE_DAY_DURATION;
    const date = new Date(naiveMs);
    const year = date.getUTCFullYear();
    const month = date.getUTCMonth() + 1;
    const day = date.getUTCDate();
    const weekday = isoWeekday(year, month, day);
    const relativeDays = Math.round(
      (naiveMs - anchorNaive) / RRULE_DAY_DURATION
    );
    if (relativeDays < 0) continue;
    if (parsed.byMonth && !parsed.byMonth.includes(month)) continue;

    if (parsed.freq === 'DAILY') {
      if (relativeDays % parsed.interval !== 0) continue;
      if (
        parsed.byDay &&
        !parsed.byDay.some((entry) => entry.weekday === weekday)
      ) {
        continue;
      }
    } else if (parsed.freq === 'WEEKLY') {
      const weekStart = weekStartNaiveMs(naiveMs, parsed.wkst);
      const anchorWeekStart = weekStartNaiveMs(anchorNaive, parsed.wkst);
      const weeks = Math.round(
        (weekStart - anchorWeekStart) / (7 * RRULE_DAY_DURATION)
      );
      if (weeks < 0 || weeks % parsed.interval !== 0) continue;
      const allowedWeekdays = parsed.byDay
        ? parsed.byDay.map((entry) => entry.weekday)
        : [anchorWeekday];
      if (!allowedWeekdays.includes(weekday)) continue;
    } else {
      const months =
        (year - anchorParts.year) * 12 + (month - anchorParts.month);
      if (months < 0 || months % parsed.interval !== 0) continue;
      if (parsed.byMonthDay) {
        const dim = daysInMonth(year, month);
        const monthDayMatches = parsed.byMonthDay.some((value) =>
          value > 0 ? day === value : day === dim + value + 1
        );
        if (!monthDayMatches) continue;
      }
      if (parsed.byDay) {
        const byDayMatches = parsed.byDay.some((entry) =>
          entry.ordinal !== undefined
            ? matchesOrdinalByDay(
                year,
                month,
                day,
                entry.weekday,
                entry.ordinal
              )
            : weekday === entry.weekday
        );
        if (!byDayMatches) continue;
      }
      if (!parsed.byMonthDay && !parsed.byDay && day !== anchorParts.day) {
        continue;
      }
    }

    for (const hour of parsed.byHour) {
      for (const minute of parsed.byMinute) {
        const candidateMs = localDateTimeToUtcMs(
          year,
          month,
          day,
          hour,
          minute,
          tz
        );
        if (candidateMs === undefined) continue; // DST 不存在的本地时间跳过
        if (candidateMs <= nowMs) continue;
        if (untilMs !== undefined && candidateMs > untilMs) return null;
        return new Date(candidateMs).toISOString();
      }
    }
  }
  return null;
}
