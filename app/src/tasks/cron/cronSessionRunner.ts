/**
 * 会话内定时任务执行器（Phase 1 / Task 1-1）
 *
 * 与 DSH/Codex 对齐：定时任务不再默认“一次纯模型调用 + 外部通知”，而是把指令投递到
 * 目标会话输入队列，由目标会话的 Agent 在完整工具/技能/工作区内执行。
 *
 * 目标语义：
 * - session：投递到已有会话（不存在则如实失败）；同一会话的并发到期任务合并成一条批次消息；
 * - new_once：使用确定性会话 id（`session_cron_once_<jobId>`），首次创建后复用；
 * - new：每次投递创建新会话。
 *
 * 投递幂等：`idempotencyKey = cron:<jobId>@<scheduledAt>`（批量：`cron:batch:<hash>`），
 * 与 Trigger/Ticket 同口径。
 * 回执语义：`deliverSessionMessage` 成功表示已入队/已启动，不等于模型执行完成（至少一次）。
 */
import { getLogger } from '@openliri/infra/monitoring';
import { handleError } from '@openliri/infra/error';
import type { CronJob, CronJobResult } from './types';

const logger = getLogger('tasks:cron:sessionRunner');
const DEFAULT_SESSION_COALESCE_WINDOW = 10;

export interface CronSessionDeliveryCore {
  getSession(
    sessionId: string,
    options?: { skipMessageCounts?: boolean }
  ): Promise<
    | { id: string; metadata?: Record<string, unknown>; status?: string }
    | undefined
  >;
  createSession(params?: {
    id?: string;
    title?: string;
    metadata?: Record<string, unknown>;
  }): Promise<{ id: string }>;
  deliverSessionMessage(
    sessionId: string,
    input: {
      content: string;
      source: string;
      inputId: string;
      idempotencyKey?: string;
    }
  ): Promise<{
    ok: boolean;
    delivery: 'queued' | 'started';
    inputId?: string;
    reason?: string;
  }>;
}

export interface CronSessionRunnerDeps {
  core?: CronSessionDeliveryCore;
  now?: () => number;
  /** 同会话合并窗口（毫秒；默认 10ms；测试可注入更小值） */
  coalesceWindowMs?: number;
}

function failure(
  error: string,
  durationMs: number,
  code?: string
): CronJobResult {
  return {
    success: false,
    output: '',
    finalResponse: '',
    error,
    ...(code ? { code } : {}),
    durationMs,
  };
}

function buildScheduledPrompt(job: CronJob, occurrenceKey: string): string {
  return [
    '[SCHEDULED TASK]',
    `task_id_json: ${JSON.stringify(job.id)}`,
    `occurrence: ${occurrenceKey}`,
    `prompt_json: ${JSON.stringify(job.prompt ?? '')}`,
  ].join('\n');
}

function buildBatchScheduledPrompt(
  items: Array<{ job: CronJob; occurrenceKey: string }>
): string {
  return [
    '[SCHEDULED TASKS]',
    `task_count: ${items.length}`,
    `tasks_json: ${JSON.stringify(
      items.map(({ job, occurrenceKey }) => ({
        task_id: job.id,
        occurrence: occurrenceKey,
        prompt: job.prompt ?? '',
      }))
    )}`,
  ].join('\n');
}

/** 稳定短哈希（批量幂等键用；不依赖外部依赖） */
function stableHash(input: string): string {
  let hash = 5381;
  for (let i = 0; i < input.length; i += 1) {
    hash = ((hash << 5) + hash + input.charCodeAt(i)) >>> 0;
  }
  return hash.toString(36);
}

function sessionMetadata(
  job: CronJob,
  target: { workspaceId?: string; workspacePath?: string }
): Record<string, unknown> {
  const workspacePath = target.workspacePath ?? job.workdir;
  return {
    cronJobId: job.id,
    ...(target.workspaceId ? { workspaceId: target.workspaceId } : {}),
    ...(workspacePath ? { workspacePath } : {}),
  };
}

async function resolveTargetSession(
  job: CronJob,
  core: CronSessionDeliveryCore
): Promise<
  | { sessionId: string; error?: undefined }
  | { sessionId?: undefined; error: string; missing: boolean }
> {
  const target = job.target ?? { kind: 'new_once' as const };
  if (target.kind === 'session') {
    const existing = await core.getSession(target.sessionId, {
      skipMessageCounts: true,
    });
    if (!existing) {
      return { error: `目标会话不存在: ${target.sessionId}`, missing: true };
    }
    if (existing.status === 'archived') {
      return { error: `目标会话已归档: ${target.sessionId}`, missing: false };
    }
    return { sessionId: target.sessionId };
  }
  if (target.kind === 'new_once') {
    const sessionId = `session_cron_once_${job.id}`;
    const existing = await core.getSession(sessionId, {
      skipMessageCounts: true,
    });
    if (existing) {
      // issue #2196：new_once 复用的已归档会话同样必须拒绝
      if (existing.status === 'archived') {
        return { error: `目标会话已归档: ${sessionId}`, missing: false };
      }
      return { sessionId };
    }
    const created = await core.createSession({
      id: sessionId,
      title: job.name,
      metadata: sessionMetadata(job, target),
    });
    return { sessionId: created.id };
  }
  const created = await core.createSession({
    title: job.name,
    metadata: sessionMetadata(job, target),
  });
  return { sessionId: created.id };
}

async function resolveCore(
  deps: CronSessionRunnerDeps
): Promise<CronSessionDeliveryCore> {
  if (deps.core) return deps.core;
  return (
    await import('@modules/runtime/api/CoreAPIImpl')
  ).getCoreAPI() as unknown as CronSessionDeliveryCore;
}

interface PendingSessionItem {
  job: CronJob;
  deps: CronSessionRunnerDeps;
  enqueuedAt: number;
  resolve: (result: CronJobResult) => void;
}

interface PendingSessionBatch {
  items: Map<string, PendingSessionItem>;
  timer: ReturnType<typeof setTimeout> | null;
}

const pendingSessionBatches = new Map<string, PendingSessionBatch>();

function enqueueSessionJob(
  job: CronJob,
  sessionId: string,
  deps: CronSessionRunnerDeps
): Promise<CronJobResult> {
  return new Promise((resolve) => {
    const now = (deps.now ?? Date.now)();
    const existing = pendingSessionBatches.get(sessionId);
    if (existing) {
      const previous = existing.items.get(job.id);
      if (previous) {
        previous.resolve(
          failure(
            '作业已在等待批量投递',
            (deps.now ?? Date.now)() - previous.enqueuedAt
          )
        );
      }
      existing.items.set(job.id, { job, deps, enqueuedAt: now, resolve });
      return;
    }
    const windowMs = Math.max(
      0,
      deps.coalesceWindowMs ?? DEFAULT_SESSION_COALESCE_WINDOW
    );
    const batch: PendingSessionBatch = {
      items: new Map([[job.id, { job, deps, enqueuedAt: now, resolve }]]),
      timer: null,
    };
    pendingSessionBatches.set(sessionId, batch);
    batch.timer = setTimeout(() => {
      void flushSessionBatch(sessionId);
    }, windowMs);
  });
}

async function flushSessionBatch(sessionId: string): Promise<void> {
  const batch = pendingSessionBatches.get(sessionId);
  if (!batch) return;
  pendingSessionBatches.delete(sessionId);
  if (batch.timer) clearTimeout(batch.timer);
  const items = Array.from(batch.items.values());
  const first = items[0];
  if (!first) return;
  const nowFn = first.deps.now ?? Date.now;
  const flushNow = nowFn();
  try {
    const core = await resolveCore(first.deps);
    const resolved = await resolveTargetSession(
      { ...first.job, target: { kind: 'session', sessionId } },
      core
    );
    if (!resolved.sessionId) {
      const reason = resolved.error ?? '目标会话不可用';
      logger.warn('Cron 会话目标不可用', {
        jobId: first.job.id,
        error: reason,
      });
      for (const item of items) {
        item.resolve(
          failure(
            reason,
            nowFn() - item.enqueuedAt,
            'missing' in resolved && resolved.missing
              ? 'cron/not-found'
              : 'cron/target-archived'
          )
        );
      }
      return;
    }

    const occurrences = items.map((item) => {
      const at = item.job.nextRunAt ?? new Date(nowFn()).toISOString();
      return { item, at, key: `${item.job.id}@${at}` };
    });

    if (occurrences.length === 1) {
      const single = occurrences[0]!;
      const parsed = Date.parse(single.at);
      const delivered = await core.deliverSessionMessage(resolved.sessionId, {
        content: buildScheduledPrompt(single.item.job, single.key),
        source: 'schedule',
        inputId: `cron_${single.item.job.id}_${Number.isFinite(parsed) ? parsed : flushNow}`,
        idempotencyKey: `cron:${single.key}`,
      });
      if (!delivered.ok) {
        single.item.resolve(
          failure(
            `会话投递失败: ${delivered.reason ?? 'delivery_failed'}`,
            nowFn() - single.item.enqueuedAt
          )
        );
        return;
      }
      const output = `已投递到会话 ${resolved.sessionId}（${delivered.delivery}）`;
      single.item.resolve({
        success: true,
        output,
        finalResponse: output,
        durationMs: nowFn() - single.item.enqueuedAt,
      });
      return;
    }

    const hash = stableHash(occurrences.map((o) => o.key).join('|'));
    const delivered = await core.deliverSessionMessage(resolved.sessionId, {
      content: buildBatchScheduledPrompt(
        occurrences.map((o) => ({ job: o.item.job, occurrenceKey: o.key }))
      ),
      source: 'schedule',
      inputId: `cron_batch_${hash}`,
      idempotencyKey: `cron:batch:${hash}`,
    });
    if (!delivered.ok) {
      const error = `会话投递失败: ${delivered.reason ?? 'delivery_failed'}`;
      for (const o of occurrences) {
        o.item.resolve(failure(error, nowFn() - o.item.enqueuedAt));
      }
      return;
    }
    const output = `已合并投递到会话 ${resolved.sessionId}（${delivered.delivery}，共 ${occurrences.length} 个任务）`;
    for (const o of occurrences) {
      o.item.resolve({
        success: true,
        output,
        finalResponse: output,
        durationMs: nowFn() - o.item.enqueuedAt,
      });
    }
  } catch (err) {
    await handleError(err, {
      module: 'tasks:cron:sessionRunner',
      action: 'flushSessionBatch',
      context: { sessionId },
    });
    const reason = err instanceof Error ? err.message : String(err);
    for (const item of items) {
      item.resolve(failure(reason, nowFn() - item.enqueuedAt));
    }
  }
}

/** 执行一次“投递到会话”的定时任务（不直接调用模型，由目标会话 Agent 执行） */
export async function runCronSessionJob(
  job: CronJob,
  deps: CronSessionRunnerDeps = {}
): Promise<CronJobResult> {
  const target = job.target ?? { kind: 'new_once' as const };
  if (target.kind === 'session') {
    return enqueueSessionJob(job, target.sessionId, deps);
  }
  const startTime = (deps.now ?? Date.now)();
  try {
    const core = await resolveCore(deps);

    const resolved = await resolveTargetSession(job, core);
    if (!resolved.sessionId) {
      const reason = resolved.error ?? '目标会话不可用';
      logger.warn('Cron 会话目标不可用', {
        jobId: job.id,
        error: reason,
      });
      return failure(
        reason,
        (deps.now ?? Date.now)() - startTime,
        'missing' in resolved && resolved.missing
          ? 'cron/not-found'
          : 'cron/target-archived'
      );
    }

    const occurrenceAt = job.nextRunAt ?? new Date(startTime).toISOString();
    const occurrenceKey = `${job.id}@${occurrenceAt}`;
    const parsedOccurrence = Date.parse(occurrenceAt);
    const inputId = `cron_${job.id}_${Number.isFinite(parsedOccurrence) ? parsedOccurrence : startTime}`;
    const delivered = await core.deliverSessionMessage(resolved.sessionId, {
      content: buildScheduledPrompt(job, occurrenceKey),
      source: 'schedule',
      inputId,
      idempotencyKey: `cron:${occurrenceKey}`,
    });
    if (!delivered.ok) {
      return failure(
        `会话投递失败: ${delivered.reason ?? 'delivery_failed'}`,
        (deps.now ?? Date.now)() - startTime
      );
    }

    const durationMs = (deps.now ?? Date.now)() - startTime;
    const output = `已投递到会话 ${resolved.sessionId}（${delivered.delivery}）`;
    return {
      success: true,
      output,
      finalResponse: output,
      durationMs,
    };
  } catch (err) {
    await handleError(err, {
      module: 'tasks:cron:sessionRunner',
      action: 'runCronSessionJob',
      context: { jobId: job.id },
    });
    return failure(
      err instanceof Error ? err.message : String(err),
      (deps.now ?? Date.now)() - startTime
    );
  }
}
