/**
 * 会话内定时任务执行器（Phase 1 / Task 1-1）
 *
 * 与 DSH/Codex 对齐：定时任务不再默认“一次纯模型调用 + 外部通知”，而是把指令投递到
 * 目标会话输入队列，由目标会话的 Agent 在完整工具/技能/工作区内执行。
 *
 * 目标语义：
 * - session：投递到已有会话（不存在则如实失败）；
 * - new_once：使用确定性会话 id（`session_cron_once_<jobId>`），首次创建后复用；
 * - new：每次投递创建新会话。
 *
 * 投递幂等：`idempotencyKey = cron:<jobId>@<scheduledAt>`，与 Trigger/Ticket 同口径。
 * 回执语义：`deliverSessionMessage` 成功表示已入队/已启动，不等于模型执行完成（至少一次）。
 */
import { getLogger } from '@openliri/infra/monitoring';
import { handleError } from '@openliri/infra/error';
import type { CronJob, CronJobResult } from './types';

const logger = getLogger('tasks:cron:sessionRunner');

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
}

function failure(error: string, durationMs: number): CronJobResult {
  return {
    success: false,
    output: '',
    finalResponse: '',
    error,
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
    if (existing) return { sessionId };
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

/** 执行一次“投递到会话”的定时任务（不直接调用模型，由目标会话 Agent 执行） */
export async function runCronSessionJob(
  job: CronJob,
  deps: CronSessionRunnerDeps = {}
): Promise<CronJobResult> {
  const startTime = (deps.now ?? Date.now)();
  try {
    const core =
      deps.core ??
      ((
        await import('@modules/runtime/api/CoreAPIImpl')
      ).getCoreAPI() as unknown as CronSessionDeliveryCore);

    const resolved = await resolveTargetSession(job, core);
    if (!resolved.sessionId) {
      const reason = resolved.error ?? '目标会话不可用';
      logger.warn('Cron 会话目标不可用', {
        jobId: job.id,
        error: reason,
      });
      return failure(reason, (deps.now ?? Date.now)() - startTime);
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
