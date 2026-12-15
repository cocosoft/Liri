// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * `@openliri/office` 公共出口 —— 办公业务包（doc / mail / calendar）。
 *
 * 仅供 app 层装配消费；包内不触碰全局单例，外部能力经 `ports.ts` 注入。
 */

export * from './email/EmailTool';
export * from './email/EmailSender';
export * from './email/EmailReader';
export * from './email/EmailConfigService';

export * from './calendar/CalendarTool';
export * from './calendar/ICalParser';
export * from './calendar/CalendarEventBus';
export * from './calendar/AIScheduleIndex';
export * from './calendar/CalendarMerger';
export * from './calendar/ScheduleHook';
export * from './calendar/types';
export * from './calendar/api/calendarApiService';

export * from './mail/tools/MailSendTool';
export * from './mail/channel/MailChannelHandler';
export * from './mail/types';
export * from './mail/api/mailApiService';

export * from './doc/index';
export * from './doc/api/docApiService';
export * from './ports';
