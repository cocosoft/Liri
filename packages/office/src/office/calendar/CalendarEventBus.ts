/**
 * CalendarEventBus — 兼容出口（T6：运行时实现下沉 `@openliri/infra/utils/calendarEventBus`）。
 * 本文件保留日历领域强类型载荷（EventStatus）供 office 内部消费者使用。
 */
import type { EventStatus } from './types';

export {
  CalendarEvents,
  getCalendarEventBus,
} from '@openliri/infra/utils/calendarEventBus';

export interface CalendarEventCreatedPayload {
  event: {
    id: string;
    summary: string;
    start: string;
    end: string;
    description?: string;
    location?: string;
    status?: EventStatus;
    reminderMinutes?: number[];
  };
  sessionId?: string;
  toolCallId?: string;
  snippet?: string;
  reminderMinutes?: number[];
}

export interface CalendarEventUpdatedPayload {
  prevEvent: {
    id: string;
    summary: string;
    start: string;
    end: string;
    description?: string;
    location?: string;
    status?: EventStatus;
    reminderMinutes?: number[];
  };
  newEvent: {
    id: string;
    summary: string;
    start: string;
    end: string;
    description?: string;
    location?: string;
    status?: EventStatus;
    reminderMinutes?: number[];
  };
}

export interface CalendarEventDeletedPayload {
  id: string;
  summary: string;
}

export interface CronStateChangedPayload {
  jobId: string;
  newState: string;
}
