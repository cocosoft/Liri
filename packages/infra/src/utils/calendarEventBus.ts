/**
 * Calendar/Cron 共享事件总线（T6：从 office 包下沉到 infra，core/tasks 不再依赖 office 实现）。
 */
import { EventBusImpl } from '@openliri/kernel/events/EventBus';
import { getLogger } from '@openliri/kernel/loggerFacade.js';

const logger = getLogger('calendar:eventBus');

export const CalendarEvents = {
  EVENT_CREATED: 'calendar:event:created',
  EVENT_UPDATED: 'calendar:event:updated',
  EVENT_DELETED: 'calendar:event:deleted',
  CRON_STATE_CHANGED: 'calendar:cron:state_changed',
} as const;

export interface CalendarEventCreatedPayload {
  event: {
    id: string;
    summary: string;
    start: string;
    end: string;
    description?: string;
    location?: string;
    status?: string;
    reminderMinutes?: number[];
  };
  sessionId?: string;
  toolCallId?: string;
  snippet?: string;
  reminderMinutes?: number[];
}

export interface CalendarEventUpdatedPayload {
  prevEvent: CalendarEventCreatedPayload['event'];
  newEvent: CalendarEventCreatedPayload['event'];
}

export interface CalendarEventDeletedPayload {
  id: string;
  summary: string;
}

export interface CronStateChangedPayload {
  jobId: string;
  newState: string;
}

let calendarEventBus: EventBusImpl | null = null;

export function getCalendarEventBus(): EventBusImpl {
  if (!calendarEventBus) {
    calendarEventBus = new EventBusImpl();
    logger.info('CalendarEventBus 已创建');
  }
  return calendarEventBus;
}
