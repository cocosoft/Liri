export { CronJobStore } from './CronJobStore';
export {
  CronService,
  openCronService,
  normalizeCronSchedule,
  computeScheduleNextRun,
  CronValidationError,
  CronServiceError,
} from './CronService';
export { CronScheduler } from './CronScheduler';
export { DeliveryQueue } from '@openliri/tasks/cron/DeliveryQueue';
export { CronRunLog } from '@openliri/tasks/cron/CronRunLog';
export { createCronExecutor } from './CronExecutor';
export type { CronExecutorConfig } from './CronExecutor';
export { CronTimer } from '@openliri/tasks/cron/CronTimer';
export {
  isTopOfHourCronExpr,
  resolveStaggerOffsetMs,
  resolveCronStaggerMs,
} from '@openliri/tasks/cron/CronStagger';
export { CronAlertService } from '@openliri/tasks/cron/CronAlertService';
export {
  ensureGlobalCronSchedulerStarted,
  getGlobalCronScheduler,
  isGlobalCronSchedulerStarted,
  stopGlobalCronScheduler,
  wakeGlobalCronScheduler,
} from '@openliri/tasks/cron/GlobalCronScheduler';
export type {
  CronAlertConfig,
  AlertCallback,
} from '@openliri/tasks/cron/CronAlertService';
export type {
  CronRunLogEntry,
  CronRunLogPage,
} from '@openliri/tasks/cron/CronRunLog';
// 2026-10-01 D-161（`R00-001`）：cron 求值工具**整模块搬迁**至 `utils/cron.ts`（infra）
// —— `monitoring`(infra) 亦需 `computeNextCronRunMs`，留在 tasks(app) 会构成 infra -> app
// 倒挂。此处继续转出，保持 `@modules/tasks` 既有出口稳定（app 侧调用方零改动）。
export {
  computeNextCronRun,
  computeNextCronRunMs,
  computePreviousCronRunMs,
  computeMissedRuns,
  isValidCronExpr,
  getCronDescription,
} from '@openliri/infra/utils/cron';
export type {
  DeliveryQueueConfig,
  DeliveryQueueEntry,
  DeliveryPayload,
  DeliveryQueueStats,
} from '@openliri/tasks/cron/DeliveryQueue';
export type {
  JobExecutor,
  DeliveryDispatcher,
  SchedulerCallbacks,
} from './CronScheduler';
export type {
  CronJob,
  CronSchedule,
  CronTarget,
  CronRepeat,
  CronOrigin,
  CronJobState,
  CronRunStatus,
  CronJobResult,
  CronJobFilter,
  CronSchedulerConfig,
  CronSchedulerStatus,
  ICronScheduler,
} from './types';

export {
  CRON_JOB_STATE_TRANSITIONS,
  isTerminalCronState,
  isValidCronTransition,
  validateCronTransition,
} from './types';
