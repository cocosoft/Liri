/**
 * 知识库 LLM 统一调用入口：预算检查 + token 记账 + 超时 AbortSignal。
 */
import { getRuntimeConfig } from '@openliri/infra/config';
import { AppError, ErrorCategory, ErrorSeverity } from '@openliri/infra/error';
import type { AIMessage, AIService } from '@openliri/infra/utils/aiContract';
import { KNOWLEDGE_LLM_CALL_TIMEOUT_MS } from './defaults';
import {
  getKnowledgeLLMBudget,
  KnowledgeLLMBudget,
} from './KnowledgeLLMBudget';

/** 知识库 LLM 预算耗尽（批次级错误：调用方应快速中止当前批次） */
export class KnowledgeLlmBudgetExceededError extends AppError {
  constructor(message = '知识库 LLM 预算已耗尽，已跳过本次调用') {
    super(
      message,
      ErrorCategory.RESOURCE,
      ErrorSeverity.MEDIUM,
      'KNOWLEDGE_LLM_BUDGET_EXCEEDED'
    );
    this.name = 'KnowledgeLlmBudgetExceededError';
  }
}

export function isKnowledgeLlmBudgetExceededError(
  error: unknown
): error is KnowledgeLlmBudgetExceededError {
  return error instanceof KnowledgeLlmBudgetExceededError;
}

/** 解析单次 LLM 调用超时（env 可覆盖） */
export function resolveKnowledgeLlmTimeoutMs(): number {
  const raw = getRuntimeConfig<string>('knowledge.llmTimeoutMs');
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
    throw new KnowledgeLlmBudgetExceededError();
  }

  const signal =
    options?.signal ?? AbortSignal.timeout(resolveKnowledgeLlmTimeoutMs());
  const response = await aiService.generate(messages, model, {
    ...options,
    signal,
  });

  const usage = response.usage as unknown as
    | Record<string, unknown>
    | undefined;
  const toTokenCount = (v: unknown): number => {
    const n =
      typeof v === 'number'
        ? v
        : typeof v === 'string' && v.trim() !== ''
          ? Number(v)
          : NaN;
    return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
  };
  const totalTokens = toTokenCount(usage?.total_tokens);
  const tokens = usage
    ? totalTokens > 0
      ? totalTokens
      : toTokenCount(usage.prompt_tokens) +
        toTokenCount(usage.completion_tokens)
    : 0;
  budget.consume(tokens, source);
  return response;
}
