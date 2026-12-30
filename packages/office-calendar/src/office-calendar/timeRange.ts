import { CalendarError } from './CalendarError';

/**
 * 校验日程时间范围：开始/结束必须是合法日期且结束不早于开始。
 * 非法时抛 CalendarError（INVALID_TIME / INVALID_RANGE）。
 */
export function assertValidEventTimes(start: string, end: string): void {
  const startMs = new Date(start).getTime();
  const endMs = new Date(end).getTime();
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs)) {
    throw new CalendarError('INVALID_TIME', '日程时间格式无效');
  }
  if (endMs < startMs) {
    throw new CalendarError('INVALID_RANGE', '结束时间不能早于开始时间');
  }
}
