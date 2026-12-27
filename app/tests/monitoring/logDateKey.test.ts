import { describe, expect, it } from 'bun:test';
import {
  formatApplicationDateKey,
  resolveConfiguredTimeZone,
} from '@openliri/infra/config';
import { formatDateKey } from '@openliri/infra/utils/common';

describe('日志日期 key（应用时区）', () => {
  it('同一时刻按指定时区生成不同日期 key（跨 UTC 日界）', () => {
    const instant = new Date('2026-12-26T18:00:00.000Z');
    expect(formatDateKey(instant, 'Asia/Shanghai')).toBe('2026-12-27');
    expect(formatDateKey(instant, 'UTC')).toBe('2026-12-26');
  });

  it('非法/缺省时区回退运行环境本地日期且不抛错', () => {
    const localDay = new Date(2026, 11, 27, 1, 2, 3);
    expect(formatDateKey(localDay, 'Invalid/Zone')).toBe('2026-12-27');
    expect(formatDateKey(localDay, undefined)).toBe('2026-12-27');
  });

  it('formatApplicationDateKey 与应用时区解析结果一致', () => {
    const instant = new Date('2026-12-26T18:00:00.000Z');
    const tz = resolveConfiguredTimeZone();
    expect(typeof tz).toBe('string');
    expect(formatApplicationDateKey(instant)).toBe(formatDateKey(instant, tz));
  });
});
