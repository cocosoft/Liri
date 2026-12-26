// MIT License
// Copyright (c) 2026 190615273@qq.com
//
// Permission is hereby granted, free of charge, to any person obtaining a copy
// of this software and associated documentation files (the "Software"), to deal
// in the Software without restriction, including without limitation the rights
// to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
// copies of the Software, and to permit persons to whom the Software is
// furnished to do so, subject to the following conditions:
//
// The above copyright notice and this permission notice shall be included in all
// copies or substantial portions of the Software.
//
// THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
// IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
// FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
// AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
// LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
// OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
// SOFTWARE.
/**
 * Chronos后台常驻系统 - 导出模块
 */

export type { TaskStatus as ChronosTaskStatus } from './types';
// T-③05 遗留（2026-10-03）：`CronSchedulerOptions` / `CronScheduler`(=CronSchedulerInterface) /
// `InMemoryScheduler*` 随死文件 `CronScheduler.ts` 一并移除（三者仅被该文件使用）。
export type { ScheduledTask, CronJitterConfig } from './types';
export {
  parseCronExpression,
  computeNextCronRun,
  cronToHuman,
  isValidCronExpression,
  parseSchedule,
  scheduleToCron,
  normalizeSchedule,
  scheduleToDisplayText,
} from './cron';
export type { ScheduleKind, ParsedSchedule, CronFields } from './cron';
export {
  DEFAULT_CRON_JITTER_CONFIG,
  jitteredNextCronRunMs,
  isTaskExpired,
  getJitterConfig,
  setJitterConfig,
} from './cronJitterConfig';
export {
  ChronosRemoteTrigger,
  PushNotificationService,
  getDefaultTriggerConfig,
} from './ChronosRemoteTrigger';
export type {
  RemoteTriggerConfig,
  TriggerResult,
} from './ChronosRemoteTrigger';
export {
  readCronTasksFile,
  writeCronTasksFile,
  hasCronTasksSync,
  addCronTask,
  removeCronTasks,
  markCronTasksFired,
  listAllCronTasks,
  nextCronRunMs,
  findMissedTasks,
  getCronTask,
  updateCronTask,
  setCronSqliteStore,
} from './CronTasks';
// SQLite 持久化存储
export {
  SqliteCronStore,
  createSqliteCronStore,
} from './service/SqliteCronStore';
export type { CronRun } from './service/SqliteCronStore';

// Lost task 检测
export { CronLostTaskDetector } from './recovery/CronLostTaskDetector';
export type { MissedTaskInfo } from './recovery/CronLostTaskDetector';

// 知识库维护
export {
  runKnowledgeMaintenance,
  registerKnowledgeMaintenanceTask,
  unregisterKnowledgeMaintenanceTask,
  DEFAULT_MAINTENANCE_CRON,
  KNOWLEDGE_MAINTENANCE_TASK_ID,
} from './knowledge';
export type { KnowledgeMaintenanceResult } from './knowledge';

/**
 * 检查Chronos系统是否处于活跃状态
 */
export function isChronosActive(): boolean {
  return true;
}

// P2-10: Cron 防注入扫描器导出
export { CronInjectionScanner } from './CronInjectionScanner';
export type { ScanResult } from './CronInjectionScanner';

export * from './autoDream';

export * from './delivery';
