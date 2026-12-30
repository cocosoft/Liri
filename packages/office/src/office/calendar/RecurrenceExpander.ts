/**
 * 重复日程展开（issue #635）
 * 支持 RRULE 的 FREQ=DAILY/WEEKLY/MONTHLY/YEARLY、INTERVAL、COUNT、UNTIL、BYDAY、
 * 以及 EXDATE 排除与全天事件；仅展开查询范围 [rangeStart, rangeEnd) 内与范围有交集的实例。
 */
import type { CalendarEvent } from './types';

const MAX_OCCURRENCES = 500;
const DAY_MS = 24 * 60 * 60 * 1000;

interface ParsedRRule {
  freq: 'DAILY' | 'WEEKLY' | 'MONTHLY' | 'YEARLY';
  interval: number;
  count?: number;
  until?: number;
  byday?: number[];
}

const BYDAY_MAP: Record<string, number> = {
  SU: 0,
  MO: 1,
  TU: 2,
  WE: 3,
  TH: 4,
  FR: 5,
  SA: 6,
};

function parseRRule(raw: string): ParsedRRule | null {
  const text = raw.trim().replace(/^RRULE:/i, '');
  if (!text) return null;
  const parts = new Map<string, string>();
  for (const segment of text.split(';')) {
    const [key, value] = segment.split('=');
    if (key && value) parts.set(key.toUpperCase(), value.toUpperCase());
  }
  const freq = parts.get('FREQ');
  if (
    freq !== 'DAILY' &&
    freq !== 'WEEKLY' &&
    freq !== 'MONTHLY' &&
    freq !== 'YEARLY'
  ) {
    return null;
  }
  const intervalRaw = Number(parts.get('INTERVAL') ?? '1');
  const interval =
    Number.isInteger(intervalRaw) && intervalRaw > 0 ? intervalRaw : 1;
  const countRaw = parts.get('COUNT');
  const countNum = countRaw ? Number(countRaw) : NaN;
  const count =
    Number.isInteger(countNum) && countNum > 0 ? countNum : undefined;
  const untilRaw = parts.get('UNTIL');
  let until: number | undefined;
  if (untilRaw) {
    const cleaned = untilRaw.replace(/[^0-9TZ]/g, '');
    if (cleaned.length >= 8) {
      const year = Number(cleaned.slice(0, 4));
      const month = Number(cleaned.slice(4, 6)) - 1;
      const day = Number(cleaned.slice(6, 8));
      const hour = Number(cleaned.slice(9, 11) || '23');
      const minute = Number(cleaned.slice(11, 13) || '59');
      const second = Number(cleaned.slice(13, 15) || '59');
      const utc = /Z$/i.test(untilRaw);
      const ms = utc
        ? Date.UTC(year, month, day, hour, minute, second)
        : new Date(year, month, day, hour, minute, second).getTime();
      if (Number.isFinite(ms)) until = ms;
    } else {
      const parsed = new Date(untilRaw).getTime();
      if (Number.isFinite(parsed)) until = parsed;
    }
  }
  const byday = parts
    .get('BYDAY')
    ?.split(',')
    .map((item) => BYDAY_MAP[item.replace(/^[+-]?\d+/, '')])
    .filter((day): day is number => day !== undefined);
  return { freq, interval, count, until, byday };
}

function addFrequency(
  anchor: Date,
  freq: ParsedRRule['freq'],
  step: number
): Date {
  const next = new Date(anchor.getTime());
  if (freq === 'DAILY') next.setDate(next.getDate() + step);
  else if (freq === 'WEEKLY') next.setDate(next.getDate() + step * 7);
  else if (freq === 'MONTHLY') next.setMonth(next.getMonth() + step);
  else next.setFullYear(next.getFullYear() + step);
  return next;
}

function dateKey(date: Date): string {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  return `${y}${m}${d}`;
}

function isExcluded(event: CalendarEvent, occurrence: Date): boolean {
  if (!event.exdates || event.exdates.length === 0) return false;
  const targetDate = dateKey(occurrence);
  const targetIso = occurrence.toISOString();
  return event.exdates.some((ex) => {
    if (ex === targetIso) return true;
    const parsed = new Date(ex);
    if (!Number.isNaN(parsed.getTime())) {
      if (parsed.toISOString() === targetIso) return true;
      // 全天 EXDATE（仅日期）按本地日期匹配
      if (/^\d{8}$/.test(ex)) return ex === targetDate;
      if (/^\d{4}-\d{2}-\d{2}/.test(ex) && !/[T ]/.test(ex)) {
        return dateKey(parsed) === targetDate;
      }
    }
    return ex.replace(/[^0-9]/g, '').slice(0, 8) === targetDate;
  });
}

/** 展开单个重复事件；非重复事件原样返回（不复制） */
export function expandRecurringEvent(
  event: CalendarEvent,
  rangeStartMs: number,
  rangeEndMs: number
): CalendarEvent[] {
  if (!event.recurrence) {
    return [event];
  }
  const rule = parseRRule(event.recurrence);
  if (!rule) return [event];
  const anchor = new Date(event.start);
  if (Number.isNaN(anchor.getTime())) return [event];
  const endDate = new Date(event.end || event.start);
  const rawDuration = Number.isNaN(endDate.getTime())
    ? 0
    : endDate.getTime() - anchor.getTime();
  const duration = rawDuration > 0 ? rawDuration : event.allDay ? DAY_MS : 0;
  const results: CalendarEvent[] = [];
  let sequence = 0;
  let emitted = 0;

  const pushOccurrence = (startDate: Date): boolean => {
    const startMs = startDate.getTime();
    if (rule.until !== undefined && startMs > rule.until) return false;
    sequence++;
    if (rule.count !== undefined && sequence > rule.count) return false;
    if (isExcluded(event, startDate)) return true;
    const occEndMs =
      duration > 0
        ? startMs + duration
        : event.allDay
          ? startMs + DAY_MS
          : startMs;
    if (startMs < rangeEndMs && occEndMs > rangeStartMs) {
      const suffix = event.allDay
        ? `${dateKey(startDate)}`
        : `${startDate.getTime()}`;
      results.push({
        ...event,
        id: `${event.id}_${suffix}`,
        seriesId: event.id,
        start: new Date(startMs).toISOString(),
        end: new Date(occEndMs).toISOString(),
      });
      emitted++;
    }
    return true;
  };

  if (rule.freq === 'WEEKLY' && rule.byday && rule.byday.length > 0) {
    // 从 anchor 所在周的周日开始生成，按 BYDAY 过滤并按周间隔步进
    const weekStart = new Date(anchor.getTime());
    weekStart.setHours(0, 0, 0, 0);
    weekStart.setDate(weekStart.getDate() - weekStart.getDay());
    for (let week = 0; emitted < MAX_OCCURRENCES; week++) {
      const weekBase = new Date(weekStart.getTime());
      weekBase.setDate(weekBase.getDate() + week * rule.interval * 7);
      if (weekBase.getTime() > rangeEndMs) break;
      let produced = false;
      for (const day of rule.byday) {
        const candidate = new Date(weekBase.getTime());
        candidate.setDate(candidate.getDate() + day);
        candidate.setHours(
          anchor.getHours(),
          anchor.getMinutes(),
          anchor.getSeconds(),
          anchor.getMilliseconds()
        );
        if (candidate.getTime() < anchor.getTime()) continue;
        if (candidate.getTime() >= rangeEndMs) {
          produced = true;
          break;
        }
        produced = true;
        if (!pushOccurrence(candidate)) return results;
        if (emitted >= MAX_OCCURRENCES) break;
      }
      if (!produced && weekBase.getTime() > anchor.getTime()) break;
      // 防止 BYDAY 与 anchor 不匹配导致无限循环
      if (week > 100000) break;
    }
    return results;
  }

  for (let step = 0; emitted < MAX_OCCURRENCES; step++) {
    const candidate = addFrequency(anchor, rule.freq, step * rule.interval);
    const candidateMs = candidate.getTime();
    if (candidateMs >= rangeEndMs) break;
    if (rule.until !== undefined && candidateMs > rule.until) break;
    if (!pushOccurrence(candidate)) break;
    if (rule.count !== undefined && sequence >= rule.count) break;
    // 长时间跨度保护
    if (step > 200000) break;
  }
  return results;
}

/** 批量展开事件列表 */
export function expandRecurringEvents(
  events: readonly CalendarEvent[],
  rangeStartMs: number,
  rangeEndMs: number
): CalendarEvent[] {
  const expanded: CalendarEvent[] = [];
  for (const event of events) {
    expanded.push(...expandRecurringEvent(event, rangeStartMs, rangeEndMs));
  }
  return expanded;
}
