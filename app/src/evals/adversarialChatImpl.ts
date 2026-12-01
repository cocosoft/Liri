/**
 * 评测默认对话实现（app 组合根侧）—— 2026-12-01（packages 独立化 P2）
 *
 * **为什么在 app**：`packages/evals` 的默认对话实现需要 `@modules/ai`（app/src）的
 * `syncDBProvidersToRegistry` 与 `aiService.generate`。为让 evals 独立编译，实现体上移到
 * 组合根，经 `registerDefaultAdversarialChat()` 推送注入（端口定义见
 * `packages/evals/src/evals/adversarialProposer.ts`）。
 *
 * 注册点：
 * - 常驻进程：`app/src/entrypoints/spiWiring.ts`
 * - 评测 CLI（独立进程）：`app/scripts/run-evals.ts`
 *
 * 行为与迁移前**逐字一致**（同步 → 生成 → 空内容可见化日志），仅位置变化。
 */

import { getLogger } from '@openliri/infra/monitoring';
import type { AdversarialChat } from '@modules/evals/adversarialProposer';

const logger = getLogger('evals:adversarial-proposer');

/** `@modules/ai` 既有入口的默认对话实现（动态 import，保持惰性） */
export function createAiServiceChatImpl(): AdversarialChat {
  return async ({ model, prompt, timeoutMs, maxTokens }) => {
    const ai = await import('@modules/ai');
    await ai.syncDBProvidersToRegistry();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await ai.aiService.generate(
        [{ role: ai.AIMessageRole.USER, content: prompt }],
        model,
        { signal: controller.signal, max_tokens: maxTokens }
      );
      const content = typeof res.content === 'string' ? res.content : '';
      if (content.length === 0) {
        // 空内容可见化（2026-10-04 e2e 实测）：仅 `chars=0` 无法区分"推理耗尽 token"与"通道异常"。
        const finishReason = res.finish_reason ?? null;
        const truncated =
          finishReason === 'length' || finishReason === 'max_tokens';
        logger.warn('adversarial.proposer.chat_empty_content', {
          model,
          finishReason,
          usage: res.usage ?? null,
          contentType: typeof res.content,
          // D-244①（2026-10-07）：给出**可操作提示** —— "推理耗尽 token 预算"与"通道异常"
          // 的处理方式完全不同，仅凭 `chars=0` 无法判断该去调参还是查通道。
          hint: truncated
            ? `输出被 max_tokens 截断（当前 ${maxTokens}）⇒ 上调 --adversarial-max-tokens 或降低单轮提案数`
            : '非截断导致空内容 ⇒ 检查通道 / 提示词',
        });
      }
      return content;
    } finally {
      clearTimeout(timer);
    }
  };
}
