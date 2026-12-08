/**
 * calendar 模块入口（app 装配面）
 *
 * 实现已迁至 `@openliri/office/calendar`；本文件保留 `CalendarModule` 生命周期。
 */

export { CalendarModule } from './CalendarModule';
export type {
  CalendarEvent,
  CalendarAddArgs,
} from '@openliri/office/calendar/types';
export { EventStatus } from '@openliri/office/calendar/types';
