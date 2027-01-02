/**
 * issue #2643：query_logs / model_usage_logs 保留清理调度。
 *
 * 默认保留 30 天（LIRI_ANALYTICS_RETENTION_DAYS 可覆盖），启动后执行一次并每 6 小时清理。
 */
import { getLogger } from '@openliri/infra/monitoring';
import { usageStatsService } from '../ai/models/UsageStatsService';

const logger = getLogger('bootstrap:analyticsRetention');

const DAY_MS = 24 * 60 * 60 * 1000;
const DEFAULT_RETENTION_DAYS = 30;
const RETENTION_INTERVAL_MS = 6 * 60 * 60 * 1000;

export function resolveAnalyticsRetentionDays(
  env: NodeJS.ProcessEnv = process.env
): number {
  const raw = env.LIRI_ANALYTICS_RETENTION_DAYS?.trim();
  if (!raw) return DEFAULT_RETENTION_DAYS;
  const value = Number(raw);
  return Number.isFinite(value) && value > 0
    ? Math.floor(value)
    : DEFAULT_RETENTION_DAYS;
}

export async function runAnalyticsRetentionCleanup(
  nowMs: number = Date.now(),
  retentionDays: number = resolveAnalyticsRetentionDays()
): Promise<{
  queryLogsDeleted: number;
  usageLogsDeleted: number;
  llmCallsDeleted: number;
  skillUsageDeleted: number;
}> {
  const cutoffMs = nowMs - retentionDays * DAY_MS;
  logger.info('分析日志保留清理开始', {
    phase: 'start',
    retentionDays,
    cutoffMs,
  });
  let queryLogsDeleted = 0;
  let usageLogsDeleted = 0;
  let llmCallsDeleted = 0;
  let skillUsageDeleted = 0;
  let failed = false;
  try {
    const { getQueryLogStore } = await import('@modules/query');
    queryLogsDeleted = await getQueryLogStore().pruneAll(cutoffMs);
  } catch (error) {
    failed = true;
    logger.warn('query_logs 清理失败', {
      phase: 'fail',
      store: 'query_logs',
      error: String(error),
      retentionDays,
    });
  }
  try {
    usageLogsDeleted = await usageStatsService.prune(
      Math.floor(cutoffMs / 1000)
    );
  } catch (error) {
    failed = true;
    logger.warn('model_usage_logs 清理失败', {
      phase: 'fail',
      store: 'model_usage_logs',
      error: String(error),
      retentionDays,
    });
  }
  try {
    const { pruneLLMCallRecordsBefore } =
      await import('@openliri/infra/monitoring/llm/getLLMTracker');
    llmCallsDeleted = await pruneLLMCallRecordsBefore(
      new Date(cutoffMs).toISOString()
    );
  } catch (error) {
    failed = true;
    logger.warn('llm_call_records 清理失败', {
      phase: 'fail',
      store: 'llm_call_records',
      error: String(error),
      retentionDays,
    });
  }
  try {
    const { getSkillDB } =
      await import('@modules/skills/persistence/SkillDB.js');
    skillUsageDeleted = await getSkillDB().pruneUsageBefore(cutoffMs);
  } catch (error) {
    failed = true;
    logger.warn('skill_usage_records 清理失败', {
      phase: 'fail',
      store: 'skill_usage_records',
      error: String(error),
      retentionDays,
    });
  }
  if (failed) {
    logger.warn('分析日志保留清理结束（含失败）', {
      phase: 'fail',
      queryLogsDeleted,
      usageLogsDeleted,
      llmCallsDeleted,
      skillUsageDeleted,
      retentionDays,
    });
  } else if (
    queryLogsDeleted === 0 &&
    usageLogsDeleted === 0 &&
    llmCallsDeleted === 0 &&
    skillUsageDeleted === 0
  ) {
    logger.info('分析日志保留清理跳过', {
      phase: 'skip',
      reason: 'no_expired_rows',
      retentionDays,
    });
  } else {
    logger.info('分析日志保留清理完成', {
      phase: 'complete',
      queryLogsDeleted,
      usageLogsDeleted,
      llmCallsDeleted,
      skillUsageDeleted,
      retentionDays,
    });
  }
  return {
    queryLogsDeleted,
    usageLogsDeleted,
    llmCallsDeleted,
    skillUsageDeleted,
  };
}

export function startAnalyticsRetentionSchedule(
  timers: ReturnType<typeof setInterval>[],
  env: NodeJS.ProcessEnv = process.env,
  options: { initialDelayMs?: number } = {}
): ReturnType<typeof setInterval> {
  const retentionDays = resolveAnalyticsRetentionDays(env);
  // #2681：启动后的首次大表清理延后到初始化完成后（默认 15s），避免与 DIContainer/HTTP
  // 就绪竞争；实际删除由 store 内部分批 + setImmediate 让出事件循环。
  const initialDelayMs = Math.max(0, options.initialDelayMs ?? 15_000);
  const initialTimer = setTimeout(() => {
    void runAnalyticsRetentionCleanup(Date.now(), retentionDays);
  }, initialDelayMs);
  if (typeof initialTimer.unref === 'function') initialTimer.unref();
  if (initialDelayMs > 0) {
    timers.push(initialTimer as unknown as ReturnType<typeof setInterval>);
  } else {
    void runAnalyticsRetentionCleanup(Date.now(), retentionDays);
  }
  const timer = setInterval(() => {
    void runAnalyticsRetentionCleanup(Date.now(), retentionDays);
  }, RETENTION_INTERVAL_MS);
  if (typeof timer.unref === 'function') timer.unref();
  timers.push(timer);
  return timer;
}
