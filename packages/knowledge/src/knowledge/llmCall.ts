/**
 * 知识库 LLM 统一调用入口：预算检查 + token 记账 + 超时 AbortSignal。
 */
import { configManager } from '@openliri/infra/config';
import type {
  AIMessage,
  AIService,
} from '@openliri/infra/utils/aiContract';
import { KNOWLEDGE_LLM_CALL_TIMEOUT_MS } from './defaults';
import {
  getKnowledgeLLMBudget,
  KnowledgeLLMBudget,
} from './KnowledgeLLMBudget';

/** 解析单次 LLM 调用超时（env 可覆盖） */
export function resolveKnowledgeLlmTimeoutMs(): number {
  const raw = configManager.env('KNOWLEDGE_LLM_TIMEOUT_MS');
  const parsed = raw ? Number(raw) : NaN;
  return Number.isFinite(parsed) && parsed > 0
    ? parsed
    : KNOWLEDGE_LLM_CALL_TIMEOUT_MS;
}

/**
 * 调用知识库 LLM：预算耗尽直接拒绝；透传 AbortSignal；按 usage 记账并落盘。
 */
export async function callKnowledgeLlm(
  aiService: AIService,
  messages: AIMessage[],
  model?: string,
  options?: Parameters<AIService['generate']>[2],
  source = 'knowledge',
  budget: KnowledgeLLMBudget = getKnowledgeLLMBudget()
): Promise<Awaited<ReturnType<AIService['generate']>>> {
  if (!budget.hasRemaining()) {
    throw new Error('知识库 LLM 预算已耗尽，已跳过本次调用');
  }

  const signal =
    options?.signal ?? AbortSignal.timeout(resolveKnowledgeLlmTimeoutMs());
  const response = await aiService.generate(messages, model, {
    ...options,
    signal,
  });

  const usage = response.usage;
  const tokens = usage
    ? typeof usage.total_tokens === 'number' && usage.total_tokens > 0
      ? usage.total_tokens
      : (usage.prompt_tokens ?? 0) + (usage.completion_tokens ?? 0)
    : 0;
  budget.consume(tokens, source);
  return response;
}
