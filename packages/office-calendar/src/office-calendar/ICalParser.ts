/**
 * iCal 解析/生成器
 * 基于 ical.js (RFC 5545)
 */

import { getLogger } from '@openliri/infra/monitoring';
import { EventStatus } from './types';
import type { CalendarEvent } from './types';

const logger = getLogger('calendar:tool');

/**
 * ICalParser
 * 当前使用手动解析和生成，后续可升级为 ical.js 完整集成
 */
export class ICalParser {
  /**
   * 解析 .ics 文件内容为 CalendarEvent 列表
   */
  parse(icsContent: string): CalendarEvent[] {
    try {
      const events: CalendarEvent[] = [];
      let currentEvent: Partial<CalendarEvent> = {};
      // G-1 兜底 ID 唯一化（无 UID 时）
      let fallbackSeq = 0;

      for (const line of icsContent.split('\n')) {
        const trimmed = line.trim();
        if (trimmed === 'BEGIN:VEVENT') {
          fallbackSeq++;
          currentEvent = {
            id: `event-${Date.now()}-${fallbackSeq}`,
            status: EventStatus.PENDING,
          };
        } else if (trimmed === 'END:VEVENT') {
          if (currentEvent.summary && currentEvent.start) {
            if (!currentEvent.end) currentEvent.end = currentEvent.start;
            events.push(currentEvent as CalendarEvent);
          }
        } else if (trimmed.startsWith('DTSTART;VALUE=DATE:')) {
          // D-4 全天事件：VALUE=DATE 只含日期，按本地时区解释为 00:00
          currentEvent.start = this.parseDateOnly(trimmed.substring(19));
          currentEvent.allDay = true;
        } else if (trimmed.startsWith('DTSTART:')) {
          currentEvent.start = this.parseICalDate(trimmed.substring(8));
        } else if (trimmed.startsWith('DTEND;VALUE=DATE:')) {
          currentEvent.end = this.parseDateOnly(trimmed.substring(17));
          currentEvent.allDay = true;
        } else if (trimmed.startsWith('DTEND:')) {
          currentEvent.end = this.parseICalDate(trimmed.substring(6));
        } else if (trimmed.startsWith('RRULE:')) {
          currentEvent.recurrence = trimmed.substring(6).trim();
        } else if (trimmed.startsWith('EXDATE')) {
          const rawDate = trimmed.includes(':')
            ? trimmed.substring(trimmed.lastIndexOf(':') + 1)
            : '';
          const exdates = rawDate
            .split(',')
            .map((item) => item.trim())
            .filter(Boolean)
            .map((item) =>
              /^\d{8}$/.test(item)
                ? this.parseDateOnly(item)
                : this.parseICalDate(item)
            );
          if (exdates.length > 0) {
            currentEvent.exdates = [
              ...(currentEvent.exdates ?? []),
              ...exdates,
            ];
          }
        } else if (trimmed.startsWith('SUMMARY:')) {
          currentEvent.summary = this.unescapeText(trimmed.substring(8));
        } else if (trimmed.startsWith('DESCRIPTION:')) {
          currentEvent.description = this.unescapeText(trimmed.substring(12));
        } else if (trimmed.startsWith('LOCATION:')) {
          currentEvent.location = this.unescapeText(trimmed.substring(9));
        } else if (trimmed.startsWith('UID:')) {
          currentEvent.id = trimmed.substring(4);
        } else if (trimmed.startsWith('X-LIRI-STATUS:')) {
          const val = trimmed.substring(14);
          if (Object.values(EventStatus).includes(val as EventStatus)) {
            currentEvent.status = val as EventStatus;
          }
        } else if (trimmed.startsWith('X-LIRI-COMPLETED-AT:')) {
          // D-4 修复：前缀 "X-LIRI-COMPLETED-AT:" 为 20 字符，原 substring(21) 吃掉首字符
          currentEvent.completedAt = this.parseICalDate(trimmed.substring(20));
        } else if (trimmed.startsWith('X-LIRI-PRIORITY:')) {
          const p = parseInt(trimmed.substring(16), 10);
          if (!isNaN(p)) currentEvent.priority = p;
        } else if (trimmed.startsWith('X-LIRI-TAGS:')) {
          currentEvent.tags = this.splitUnescaped(
            trimmed.substring(12),
            ','
          ).map((tag) => this.unescapeText(tag));
        } else if (trimmed.startsWith('X-LIRI-REMINDER-MINUTES:')) {
          const raw = trimmed.substring('X-LIRI-REMINDER-MINUTES:'.length);
          // 空值行表示显式「不提醒」([])；缺失该行才保持 undefined（旧数据默认 [15]）
          currentEvent.reminderMinutes = raw
            .split(',')
            .map((part) => Number(part.trim()))
            .filter((value) => Number.isFinite(value) && value > 0);
        }
      }

      return events;
    } catch (error) {
      logger.warn('iCal 解析失败', { error: String(error) });
      return [];
    }
  }

  /**
   * 将 CalendarEvent 列表导出为 .ics 格式
   */
  export(events: CalendarEvent[]): string {
    const lines: string[] = [
      'BEGIN:VCALENDAR',
      'VERSION:2.0',
      'PRODID:-//Liri//Calendar//EN',
    ];

    for (const event of events) {
      lines.push('BEGIN:VEVENT');
      if (event.allDay) {
        lines.push(
          `DTSTART;VALUE=DATE:${this.formatICalDateOnly(event.start)}`
        );
        lines.push(`DTEND;VALUE=DATE:${this.formatICalDateOnly(event.end)}`);
      } else {
        lines.push(`DTSTART:${this.formatICalDate(event.start)}`);
        lines.push(`DTEND:${this.formatICalDate(event.end)}`);
      }
      lines.push(`SUMMARY:${this.escapeText(event.summary)}`);
      if (event.recurrence) {
        lines.push(`RRULE:${event.recurrence.replace(/^RRULE:/i, '').trim()}`);
      }
      if (event.exdates && event.exdates.length > 0) {
        lines.push(
          `EXDATE:${event.exdates.map((item) => this.formatICalDate(item)).join(',')}`
        );
      }
      if (event.description)
        lines.push(`DESCRIPTION:${this.escapeText(event.description)}`);
      if (event.location)
        lines.push(`LOCATION:${this.escapeText(event.location)}`);
      lines.push(`UID:${event.id}`);
      // X-LIRI 自定义属性
      lines.push(`X-LIRI-STATUS:${event.status}`);
      if (event.completedAt)
        lines.push(
          `X-LIRI-COMPLETED-AT:${this.formatICalDate(event.completedAt)}`
        );
      if (event.priority != null)
        lines.push(`X-LIRI-PRIORITY:${event.priority}`);
      if (event.tags && event.tags.length > 0)
        // 逐项转义后用未转义逗号连接，保证含逗号标签与列表分隔符可区分
        lines.push(
          `X-LIRI-TAGS:${event.tags.map((tag) => this.escapeText(tag)).join(',')}`
        );
      if (event.reminderMinutes !== undefined) {
        const validMinutes = event.reminderMinutes.filter(
          (value) => Number.isFinite(value) && value > 0
        );
        lines.push(`X-LIRI-REMINDER-MINUTES:${validMinutes.join(',')}`);
      }
      lines.push('END:VEVENT');
    }

    lines.push('END:VCALENDAR');
    return lines.join('\r\n');
  }

  /**
   * G-18：RFC 5545 文本字段转义（SUMMARY/DESCRIPTION/LOCATION 等）。
   * 未转义时，含换行/冒号的内容会破坏 .ics 结构，重新解析后内容截断或丢失。
   */
  private escapeText(text: string): string {
    return text
      .replace(/\\/g, '\\\\')
      .replace(/;/g, '\\;')
      .replace(/,/g, '\\,')
      .replace(/\r?\n/g, '\\n');
  }

  /**
   * 反转义 RFC 5545 文本字段（与 escapeText 对称）：
   * `\\`→`\`、`\,`→`,`、`\;`→`;`、`\n`/`\N`→换行；未知转义保留原样。
   */
  private unescapeText(text: string): string {
    let result = '';
    for (let i = 0; i < text.length; i++) {
      const ch = text[i];
      if (ch !== '\\' || i + 1 >= text.length) {
        result += ch;
        continue;
      }
      const next = text[i + 1];
      if (next === 'n' || next === 'N') {
        result += '\n';
        i++;
      } else if (next === '\\' || next === ';' || next === ',') {
        result += next;
        i++;
      } else {
        result += ch;
      }
    }
    return result;
  }

  /** 按未转义分隔符拆分（用于 X-LIRI-TAGS 等转义列表字段） */
  private splitUnescaped(text: string, delimiter: string): string[] {
    const parts: string[] = [];
    let current = '';
    for (let i = 0; i < text.length; i++) {
      const ch = text[i];
      if (ch === '\\' && i + 1 < text.length) {
        current += ch + text[i + 1];
        i++;
        continue;
      }
      if (ch === delimiter) {
        parts.push(current);
        current = '';
        continue;
      }
      current += ch;
    }
    parts.push(current);
    return parts;
  }

  /**
   * 解析 iCal 日期格式 → ISO 8601
   * D-4：浮动时间（无 Z）按本地时区解释，不再强制拼 Z 当 UTC（避免东八区偏移 8 小时）
   */
  private parseICalDate(dateStr: string): string {
    const cleaned = dateStr.replace(/[^0-9TZ]/g, '');
    const year = cleaned.substring(0, 4);
    const month = cleaned.substring(4, 6);
    const day = cleaned.substring(6, 8);
    const hour = cleaned.substring(9, 11) || '00';
    const min = cleaned.substring(11, 13) || '00';
    const sec = cleaned.substring(13, 15) || '00';
    const isUtc = /Z$/i.test(dateStr);
    const iso = `${year}-${month}-${day}T${hour}:${min}:${sec}`;
    return isUtc ? `${iso}Z` : new Date(iso).toISOString();
  }

  /**
   * D-4 解析全天事件日期（DTSTART;VALUE=DATE:YYYYMMDD）
   * 按本地时区 00:00 解释，避免 UTC 截断成前一天
   */
  private parseDateOnly(dateStr: string): string {
    const cleaned = dateStr.replace(/[^0-9]/g, '');
    const year = cleaned.substring(0, 4);
    const month = cleaned.substring(4, 6);
    const day = cleaned.substring(6, 8);
    return new Date(Number(year), Number(month) - 1, Number(day)).toISOString();
  }

  /** 全天事件日期 → VALUE=DATE 的 YYYYMMDD（按本地日期，不做 UTC 偏移） */
  private formatICalDateOnly(isoStr: string): string {
    const date = new Date(isoStr);
    if (Number.isNaN(date.getTime())) {
      return isoStr.replace(/[^0-9]/g, '').slice(0, 8);
    }
    return `${date.getFullYear()}${String(date.getMonth() + 1).padStart(2, '0')}${String(date.getDate()).padStart(2, '0')}`;
  }

  /**
   * ISO 8601 → iCal 日期格式
   */
  private formatICalDate(isoStr: string): string {
    const date = new Date(isoStr);
    if (Number.isNaN(date.getTime())) {
      return isoStr.replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');
    }
    // 统一换算为 UTC 再写 Z 形式；直接删字符会保留非法数字偏移并丢失瞬间语义
    return date
      .toISOString()
      .replace(/[-:]/g, '')
      .replace(/\.\d{3}Z$/, 'Z');
  }
}
