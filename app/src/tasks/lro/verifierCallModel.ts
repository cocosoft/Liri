/**
 * #2977：LRO/PDCA 步骤的验证器独立调用通道。
 *
 * 步骤的 `deps.callModel` 固定把消息压成执行器上下文，并注入 EXECUTOR_ROLE 的
 * systemPrompt 与工具集；VerifierAgent 需要「system 为严格审查员 + user 为验证提示词」
 * 且不挂工具的纯 JSON 通道。这里复用同一个 executor 的模型路由/预算能力，但显式传入
 * 验证器角色与空工具集，保留消息契约。
 */
import type { AgentIsolation } from '@modules/agent';
import type { TAORLoopConfig } from '@modules/query';
import { normalizeExecutorResult } from './contracts.js';
import type { ExecutorFn } from './contracts.js';

export type LroVerifierCallModel = NonNullable<TAORLoopConfig['verifierModel']>;

const FALLBACK_VERIFIER_SYSTEM_PROMPT =
  '你是一个严格的代码审查员。只输出 JSON。';

export function createLroVerifierCallModel(input: {
  executor: ExecutorFn;
  isolation: AgentIsolation;
}): LroVerifierCallModel {
  return async function* (messages, signal) {
    if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
    const systemPrompt =
      messages
        .find((message) => message.role.toLowerCase() === 'system')
        ?.content.trim() || FALLBACK_VERIFIER_SYSTEM_PROMPT;
    const userPrompt = messages
      .filter((message) => message.role.toLowerCase() !== 'system')
      .map((message) => `[${message.role}] ${message.content}`)
      .join('\n\n');

    const rawResult = await input.executor({
      systemPrompt,
      userPrompt,
      tools: [],
      taskType: 'chat',
      roleId: 'verifier',
      isolation: input.isolation,
    });
    const result = normalizeExecutorResult(rawResult);
    if (result.content) yield { content: result.content };
  };
}
