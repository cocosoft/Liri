/**
 * preSend 流式诊断/校准辅助（P2 切片 7 / issue #1382）
 *
 * 自 preSendContextProtection.ts 抽出以守健康度 800 行阈值；原文件 re-export 保持公开 import 路径。
 */
import { getLogger } from '@openliri/infra/monitoring';
import {
  estimateMessagesTokens,
  estimateMessagesTokensCooperative,
} from '@modules/ai';
import {
  parsePromptTokensFromError,
  parseContextOverflowSignal,
  calibrateContextWindow,
} from '@modules/context';

const logger = getLogger('chat:streamFlow');
/**
 * 工具定义预算（2026-12-04，真机 `session_mx750bpp9ba2bf2918` 根因修复）。
 *
 * 旧判定 = `窗口 × 0.6`：估算偏高时会**误删工具定义** ⇒ 模型无工具可用、只回一次正文
 *（该会话实测估算 84,889 / 真实 27,920，窗口 128k ⇒ 误判超预算）。
 *
 * 新判定 = 「消息 + 工具」必须装进 **窗口 − 输出预留** 才保留工具：
 * - 输出预留取 `maxTokens` 与 10% 窗口的较大者（未提供 maxTokens 时仍留 10%）；
 * - 消息已由前面的 `truncateApiMessages` 压到窗口内 ⇒ 此处只在"加工具后确实装不下"时移除；
 * - 小窗口（如 8k）仍需移除 12k 的工具集，语义不变。
 */
export function resolveToolBudget(
  sendCtxLimit: number,
  maxOutputTokens?: number
): number {
  const outputReserve = Math.max(
    maxOutputTokens ?? 0,
    Math.floor(sendCtxLimit * 0.1)
  );
  return Math.max(0, sendCtxLimit - outputReserve);
}

/**
 * 估算工具定义占用的 token（与发送前预算判定同口径）。
 *
 * 2026-10-19（X-06）：诊断日志此前只估算 `apiMessages`，漏掉 tools schema
 * ⇒ 真实 input 含 tools 时出现 191% 的**假偏差**。此处收敛为单一口径。
 */
export function estimateToolsTokens(
  toolDefinitions: readonly unknown[]
): number {
  if (!toolDefinitions || toolDefinitions.length === 0) return 0;
  return estimateMessagesTokens([
    { role: 'system' as const, content: JSON.stringify(toolDefinitions) },
  ]);
}

/**
 * 推理完成诊断：发送前估算 vs 发送后 API 返回真实 usage（inputTokens/prompt_tokens 兼容）。
 * 闭环对比估算是否贴近真实，判断截断/压缩是否真正把输入压到窗口内。
 *
 * 估算口径 = messages + tools（`tools` 缺省 0，兼容旧调用方）。
 */
export async function logInferenceUsage(
  sessionId: string,
  model: string,
  finalResponse: { usage?: Record<string, number> } | null,
  apiMessages: Record<string, unknown>[],
  toolDefinitions: readonly unknown[] = []
): Promise<void> {
  const usageRec = finalResponse?.usage as Record<string, number> | undefined;
  const actualInputTokens =
    usageRec?.inputTokens ?? usageRec?.prompt_tokens ?? 0;
  const actualOutputTokens =
    usageRec?.outputTokens ?? usageRec?.completion_tokens ?? 0;
  // 2026-08-19 根因①修复：post-stream 全量估算改为协作式，避免收尾仍卡事件循环
  const estimatedMessagesTokens =
    await estimateMessagesTokensCooperative(apiMessages);
  const estimatedToolsTokens = estimateToolsTokens(toolDefinitions);
  const estimatedTokens = estimatedMessagesTokens + estimatedToolsTokens;
  logger.info('streamMessage:token — 推理完成（估算 vs 真实）', {
    sessionId,
    model,
    estimatedTokens,
    estimatedMessagesTokens,
    estimatedToolsTokens,
    actualInputTokens,
    actualOutputTokens,
    diff: actualInputTokens - estimatedTokens,
    pctError:
      estimatedTokens > 0
        ? Math.round(
            ((actualInputTokens - estimatedTokens) / estimatedTokens) * 100
          )
        : 0,
  });
}

/**
 * 错误校准（400 context 超限时）：
 *  - 提取真实 n_prompt_tokens 与发送前估算对比（量化估算偏差）
 *  - 提取服务端真实 n_ctx 自动回写 DB（全 provider 通用，一次 400 后永久自校正）
 */
export async function applyErrorCalibration(
  genErr: unknown,
  apiMessages: Record<string, unknown>[],
  sessionId: string,
  model?: string
): Promise<void> {
  const errMsg = genErr instanceof Error ? genErr.message : String(genErr);
  const actualPromptTokens = parsePromptTokensFromError(errMsg);
  if (actualPromptTokens !== null) {
    const estimated = estimateMessagesTokens(apiMessages);
    logger.warn('streamMessage:token — 上下文溢出校准（真实 vs 估算）', {
      sessionId,
      actualPromptTokens,
      estimatedTokens: estimated,
      diff: actualPromptTokens - estimated,
      pctError:
        estimated > 0
          ? Math.round(((actualPromptTokens - estimated) / estimated) * 100)
          : 0,
    });
  }
  const ctxLimit = parseContextOverflowSignal(errMsg);
  if (ctxLimit !== null && ctxLimit > 0 && model) {
    await calibrateContextWindow(model, ctxLimit);
  }
}

/**
 * 推理结束诊断：打印最终 raw response，确认是否存在 tool_calls
 * （排查"模型只输出 thinking 不调用工具"：contentLength=0 + toolCallCount=0 即为 think-only）
 */
export function logFinalRawResponse(
  sessionId: string,
  finalResponse: unknown
): void {
  // 防御：finalResponse 可能为 undefined（模型空响应/迭代结果缺失时 result.value 为 undefined），
  // as 断言不改变运行时值，直接访问 rawResp.tool_calls 会崩溃（undefined is not an object）
  const rawResp =
    finalResponse != null && typeof finalResponse === 'object'
      ? (finalResponse as Record<string, unknown>)
      : null;
  if (!rawResp) {
    logger.warn('streamMessage:推理结束 raw response 为空', { sessionId });
    return;
  }
  const toolCallsArr = Array.isArray(rawResp.tool_calls)
    ? (rawResp.tool_calls as Array<{ name?: string; id?: string }>)
    : [];
  logger.info('streamMessage:推理结束 raw response', {
    sessionId,
    hasToolCalls: toolCallsArr.length > 0,
    toolCallCount: toolCallsArr.length,
    toolCallNames: toolCallsArr.map((tc) => tc.name),
    toolCallsRaw: rawResp.tool_calls ?? null,
    finishReason:
      rawResp.finishReason ??
      rawResp.finish_reason ??
      rawResp.stop_reason ??
      null,
    contentLength:
      typeof rawResp.content === 'string'
        ? rawResp.content.length
        : Array.isArray(rawResp.content)
          ? rawResp.content.length
          : 0,
    contentPreview:
      typeof rawResp.content === 'string'
        ? rawResp.content.slice(0, 300)
        : null,
    stopReason: rawResp.stop_reason ?? null,
  });
}

/**
 * 流式循环统计（streamMessageFlow 跨重试轮次统计，避免在主文件内散落计数变量）
 */
export interface StreamLoopStats {
  llmStart: number;
  chunks: number;
  thinking: number;
  firstLatency: number | null;
}

export function createStreamLoopStats(): StreamLoopStats {
  return { llmStart: 0, chunks: 0, thinking: 0, firstLatency: null };
}

/** 每轮 LLM 调用前重置统计 */
export function beginStreamLoop(stats: StreamLoopStats): void {
  stats.llmStart = Date.now();
  stats.chunks = 0;
  stats.thinking = 0;
  stats.firstLatency = null;
}

/** 每个 chunk 计数 + 首 chunk 延迟记录 */
export function countStreamChunk(
  stats: StreamLoopStats,
  isThinking: boolean
): void {
  if (stats.firstLatency === null) {
    stats.firstLatency = Date.now() - stats.llmStart;
  }
  if (isThinking) stats.thinking++;
  else stats.chunks++;
}

/** 流式循环结束统计日志 */
export function logStreamLoopDone(
  stats: StreamLoopStats,
  sessionId: string,
  finishReason: string,
  toolCallCount: number,
  extra?: {
    model?: string;
    retryCount?: number;
    accumulatedContentLength?: number;
  }
): void {
  logger.info('streamMessage:流式循环完成', {
    sessionId,
    model: extra?.model ?? 'unknown',
    retryCount: extra?.retryCount ?? 0,
    textChunkCount: stats.chunks,
    thinkingChunkCount: stats.thinking,
    firstChunkLatencyMs: stats.firstLatency ?? -1,
    totalLlmMs: Date.now() - stats.llmStart,
    accumulatedContentLength: extra?.accumulatedContentLength ?? 0,
    finishReason,
    toolCallCount,
  });
}
