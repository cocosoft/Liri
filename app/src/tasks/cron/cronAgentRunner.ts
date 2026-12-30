/**
 * Cron 作业的 Agent 执行路径（P2-1，2026-12-03）
 *
 * 配置 `CronJob.agentId` 时，作业改由 `AgentTool` 执行：角色提示词 / 工具面 / 模型来自
 * agent 目录（`BUILTIN_AGENTS` / `agent_roles`），运行计入 `agent_runs`。
 * 未配置时保持纯模型路径（由 `CronExecutor` 显式标注 `mode=pure-model`）。
 *
 * 纪律：
 * - **不静默回退**：配置了 `agentId` 但 Agent 工具不可用 ⇒ 如实失败（不偷偷改回纯模型）；
 * - 无 Agent / 脚本直投等旧模式已移除，本模块仅处理显式 `agentId` 执行；
 * - 超时用 AbortController + race 双保险（防止子代理永不返回）。
 */
import { getLogger } from '@openliri/infra/monitoring';
import { resolveProjectRoot } from '@openliri/infra/environment';
import type { CronJob, CronJobResult } from './types';

const logger = getLogger('tasks:cron:agentRunner');

export interface CronAgentRunOptions {
  timeoutMs: number;
}

/** 经 AgentTool 执行一次 cron 作业；失败如实返回（不抛给调度器） */
export async function runCronAgentJob(
  job: CronJob,
  opts: CronAgentRunOptions
): Promise<CronJobResult> {
  const startTime = Date.now();
  const agentId = job.agentId;
  if (!agentId) {
    return {
      success: false,
      output: '',
      finalResponse: '',
      error: '未配置 agentId',
      durationMs: 0,
    };
  }

  const controller = new AbortController();
  let rejectTimeout: ((error: Error) => void) | null = null;
  const timeoutPromise = new Promise<never>((_, reject) => {
    rejectTimeout = reject;
  });
  const timer = setTimeout(() => {
    controller.abort();
    rejectTimeout?.(new Error(`Agent 作业执行超时 (${opts.timeoutMs}ms)`));
  }, opts.timeoutMs);

  logger.info('Cron 作业改走 Agent', { jobId: job.id, agentId });
  try {
    // #2294：动态导入/上下文创建纳入 try 与 timeout 约束
    const loadedModules = await Promise.race([
      Promise.all([
        import('../../tools/index.js'),
        import('../lro/taskMessaging.js'),
      ]),
      timeoutPromise,
    ]);
    const [{ resolveAgentToolInstance }, { createToolContext }] = loadedModules;
    const agentTool = resolveAgentToolInstance();
    if (!agentTool) {
      logger.error('Cron 作业已配置 agentId，但 Agent 工具不可用', {
        jobId: job.id,
        agentId,
      });
      return {
        success: false,
        output: '',
        finalResponse: '',
        error: 'Agent 工具不可用（已配置 agentId，未回退纯模型）',
        durationMs: Date.now() - startTime,
      };
    }
    const context = createToolContext({
      abortController: controller,
      sessionId: job.sessionKey ?? null,
      workspace: job.workdir || resolveProjectRoot(),
    });
    const result = await Promise.race([
      agentTool.execute(
        {
          description: job.name,
          prompt: job.prompt || `执行定时任务：${job.name}`,
          subagent_type: agentId,
          ...(job.model ? { model: job.model } : {}),
        },
        context
      ),
      timeoutPromise,
    ]);

    const content =
      typeof result.content === 'string'
        ? result.content
        : typeof result.output === 'string'
          ? result.output
          : '';
    const success = result.success !== false;
    const durationMs = Date.now() - startTime;
    if (success) {
      logger.info('Cron Agent 作业完成', {
        jobId: job.id,
        agentId,
        durationMs,
        outputLength: content.length,
      });
    } else {
      logger.warn('Cron Agent 作业失败', {
        jobId: job.id,
        agentId,
        durationMs,
        error: result.error ?? null,
      });
    }

    return {
      success,
      output: content,
      finalResponse: content,
      durationMs,
      ...(job.model ? { model: job.model } : {}),
      ...(success ? {} : { error: result.error ?? 'Agent 执行失败' }),
    };
  } catch (err) {
    const errorMsg = err instanceof Error ? err.message : String(err);
    logger.warn('Cron Agent 作业异常', {
      jobId: job.id,
      agentId,
      error: errorMsg,
    });
    return {
      success: false,
      output: '',
      finalResponse: '',
      error: errorMsg,
      durationMs: Date.now() - startTime,
    };
  } finally {
    clearTimeout(timer);
  }
}
