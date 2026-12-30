/**
 * Cron 作业 AI 执行器
 * 将 CronJob 的 prompt 发送给 AI 模型并返回结果
 */

import type { CronJob, CronJobResult } from './types';
import type { AIProvider, ChatOptions } from '@modules/ai';
import type { ChatMessage } from '@modules/ai';
import { trackUsage } from '@modules/ai';
import { getLogger } from '@openliri/infra/monitoring';
import { handleError } from '@openliri/infra/error';
import { resolveModelRoute, RouteKey } from '@modules/ai';

const logger = getLogger('tasks:cronExecutor');

export interface CronExecutorConfig {
  /** 模型（默认从环境变量读取） */
  model?: string;
  /** 系统提示词（追加在用户 prompt 之前） */
  systemPrompt?: string;
  /** 最大 token 数 */
  maxTokens?: number;
  /** 超时时间 (ms) */
  timeoutMs?: number;
  /**
   * P2-1（2026-12-03）：Agent 执行路径。缺省动态加载 `cronAgentRunner`；
   * 测试可注入假实现（不必启动真实 AgentTool/子代理引擎）。
   */
  runAgent?: (
    job: CronJob,
    opts: { timeoutMs: number }
  ) => Promise<CronJobResult>;
  /** Phase 1 / Task 1-1：目标会话执行（缺省动态加载 cronSessionRunner） */
  runSession?: (job: CronJob) => Promise<CronJobResult>;
}

const DEFAULT_CONFIG: CronExecutorConfig = {
  systemPrompt:
    '你是一个定时任务执行助手。请根据用户的指令执行任务，给出简洁、可操作的结果。',
  maxTokens: 4096,
  timeoutMs: 120_000,
};

/**
 * 创建一个真正的 AI 执行器
 * @param provider AI provider 实例（来自 providerRegistry）
 * @param config 执行器配置
 */
export function createCronExecutor(
  provider: AIProvider,
  config?: CronExecutorConfig
): (job: CronJob) => Promise<CronJobResult> {
  if (!provider) {
    logger.error('[CronExecutor] 无法创建执行器：provider 为空');
    throw new Error('CronExecutor: provider 不能为 null/undefined');
  }

  const cfg = { ...DEFAULT_CONFIG, ...config };

  return async (job: CronJob): Promise<CronJobResult> => {
    const startTime = Date.now();

    // Phase 1 / Task 1-1：显式 lightweight ⇒ 单次纯模型调用（优先级高于 target/agentId）。
    const useLightweight = job.executionMode === 'lightweight';

    // 配置执行目标 ⇒ 投递到目标会话，由完整 Agent 执行（工具/技能/工作区）。
    if (!useLightweight && job.target) {
      logger.info('[CronExecutor] 执行模式：session-target', {
        jobId: job.id,
        target: job.target.kind,
      });
      const runSession =
        cfg.runSession ??
        (async (targetJob: CronJob) =>
          (await import('./cronSessionRunner')).runCronSessionJob(targetJob));
      return runSession(job);
    }

    // P2-1（2026-12-03）：配置 agentId ⇒ 经 AgentTool 执行（角色提示词/工具面/模型来自目录）；
    // 未配置 ⇒ 纯模型路径（显式标注 mode，便于日志与排查）。
    if (!useLightweight && job.agentId) {
      logger.info('[CronExecutor] 执行模式：agent', {
        jobId: job.id,
        agentId: job.agentId,
      });
      const runAgent =
        cfg.runAgent ?? (await import('./cronAgentRunner')).runCronAgentJob;
      return runAgent(job, { timeoutMs: cfg.timeoutMs! });
    }
    if (!useLightweight) {
      logger.warn('[CronExecutor] 缺少执行模式，拒绝静默回退纯模型', {
        jobId: job.id,
      });
      return {
        success: false,
        output: '',
        finalResponse: '',
        error:
          '未配置执行模式：请设置 target、agentId 或 executionMode=lightweight',
        code: 'cron/execution-mode-missing',
        durationMs: Date.now() - startTime,
      };
    }
    logger.info('[CronExecutor] 执行模式：lightweight（显式纯模型）', {
      jobId: job.id,
    });

    // #2295：模型路由解析/provider.chat 前置操作纳入异常处理，失败返回结构化结果
    let model = '';
    let chatPromise: ReturnType<AIProvider['chat']>;
    const cronTrackStart = Date.now();
    const chatAbort = new AbortController();
    try {
      // 动态读取模型配置（通过 ModelRouter 统一路由）
      model =
        job.model ||
        cfg.model ||
        (await resolveModelRoute(RouteKey.SCHEDULED)) ||
        '';

      const messages: ChatMessage[] = [
        { role: 'system', content: cfg.systemPrompt! },
        { role: 'user', content: job.prompt || `执行定时任务：${job.name}` },
      ];

      logger.info('[CronExecutor] 开始执行作业', {
        jobId: job.id,
        name: job.name,
        model,
        promptLength: job.prompt?.length ?? 0,
      });

      // 创建带超时的执行
      chatPromise = provider.chat(messages, {
        model,
        maxTokens: cfg.maxTokens!,
        temperature: 0.3, // 定时任务用较低温度提高一致性
        signal: chatAbort.signal,
      } as ChatOptions);
    } catch (err) {
      const errorMsg = err instanceof Error ? err.message : String(err);
      await handleError(err, {
        module: 'tasks:cron:executor',
        action: '轻量任务前置准备失败',
      });
      return {
        success: false,
        output: '',
        finalResponse: '',
        error: errorMsg,
        durationMs: Date.now() - startTime,
      };
    }

    let timeoutId: ReturnType<typeof setTimeout> | undefined;
    const timeoutPromise = new Promise<never>((_, reject) => {
      timeoutId = setTimeout(() => {
        // issue #2194：超时通过 AbortSignal 取消底层 provider 请求
        chatAbort.abort();
        reject(new Error(`作业执行超时 (${cfg.timeoutMs}ms)`));
      }, cfg.timeoutMs);
    });

    try {
      const response = await Promise.race([chatPromise, timeoutPromise]);

      // 追踪 token/成本使用量（返回值 = 本次实际计费，用于 Ticket 的 budgetUsedUsd）
      const costUsd = await trackUsage(response, {
        model,
        providerId: provider.id,
        latencyMs: Date.now() - cronTrackStart,
      });

      const durationMs = Date.now() - startTime;
      const content =
        typeof response.content === 'string'
          ? response.content
          : JSON.stringify(response.content);

      logger.info('[CronExecutor] 作业执行成功', {
        jobId: job.id,
        durationMs,
        responseLength: content.length,
        usage: response.usage,
      });

      // 提取 usage 信息
      const usage = response.usage as any;
      const inputTokens = usage?.prompt_tokens ?? 0;
      const outputTokens = usage?.completion_tokens ?? 0;

      return {
        success: true,
        output: content,
        finalResponse: content,
        durationMs,
        model,
        provider: provider.id,
        inputTokens,
        outputTokens,
        costUsd,
      };
    } catch (err) {
      const durationMs = Date.now() - startTime;
      const errorMsg = err instanceof Error ? err.message : String(err);

      handleError(err, {
        module: 'tasks:cron:executor',
        action: '作业执行失败',
      });

      return {
        success: false,
        output: '',
        finalResponse: '',
        error: errorMsg,
        durationMs,
      };
    } finally {
      // 2026-12-09（P2-1）：正常完成也要清理超时定时器，避免 timer 泄漏
      if (timeoutId) clearTimeout(timeoutId);
    }
  };
}
