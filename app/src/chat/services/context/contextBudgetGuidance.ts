import { resolveContextWindow } from '@openliri/infra/utils/ContextWindowResolver';
import type { ChatSession } from '@modules/session/types/session';

export interface ContextBudgetGuidance {
  text: string;
  model: string;
  contextWindowTokens: number;
  windowSource: string;
  lastPromptTokens?: number;
  usedRatio?: number;
  compactionCount: number;
  snipCount?: number;
}

/**
 * 2026-12-26（对标 Codex context_window_guidance / DSH telemetry 披露）：
 * 让模型看到自己当前的上下文窗口、上次请求内存占用与压缩次数，
 * 避免「预算收窄/工具裁剪/压缩」只在背后发生、模型只能事后发现。
 * 所有数值来自真实 metadata 或 ContextWindowResolver；未知字段不造值。
 */
export function buildContextBudgetGuidance(
  session: Pick<ChatSession, 'metadata'> & {
    messages?: ReadonlyArray<{ content?: unknown }>;
  }
): ContextBudgetGuidance | null {
  const metadata = (session.metadata ?? {}) as Record<string, unknown>;
  const model =
    typeof metadata.model === 'string' && metadata.model.trim().length > 0
      ? metadata.model.trim()
      : '';
  const windowInfo = resolveContextWindow(model);
  const usage =
    metadata.tokenUsage && typeof metadata.tokenUsage === 'object'
      ? (metadata.tokenUsage as Record<string, unknown>)
      : undefined;
  const numberField = (key: string): number | undefined => {
    const value = usage?.[key];
    return typeof value === 'number' && Number.isFinite(value) && value >= 0
      ? value
      : undefined;
  };
  const lastPromptTokens =
    numberField('lastPromptTokens') ??
    (typeof metadata.lastPromptTokens === 'number' &&
    Number.isFinite(metadata.lastPromptTokens)
      ? metadata.lastPromptTokens
      : undefined);
  const inputTokens = numberField('inputTokens');
  const outputTokens = numberField('outputTokens');
  const cacheRead = numberField('cacheReadTokens');
  const cacheCreation = numberField('cacheCreationTokens');
  const fullCompactionCount = Array.isArray(metadata.trajectoryCompactions)
    ? metadata.trajectoryCompactions.length
    : 0;
  const metaSnipCount =
    typeof metadata.snipCount === 'number' &&
    Number.isFinite(metadata.snipCount) &&
    metadata.snipCount > 0
      ? Math.floor(metadata.snipCount)
      : Array.isArray(metadata.trajectorySnips)
        ? metadata.trajectorySnips.length
        : 0;
  const messageSnipCount = Array.isArray(session.messages)
    ? session.messages.filter(
        (message) =>
          typeof message?.content === 'string' &&
          message.content.includes('<snip-boundary>')
      ).length
    : 0;
  const snipCount = Math.max(metaSnipCount, messageSnipCount);
  const compactionCount = fullCompactionCount + snipCount;
  const usedRatio =
    lastPromptTokens !== undefined && windowInfo.tokens > 0
      ? Math.min(1, lastPromptTokens / windowInfo.tokens)
      : undefined;
  const lines: string[] = ['## 上下文窗口与预算状态'];
  lines.push(
    `- 当前模型上下文窗口：${windowInfo.tokens} tokens（来源：${windowInfo.source}）`
  );
  if (lastPromptTokens !== undefined) {
    lines.push(
      `- 上次请求输入：${lastPromptTokens} tokens` +
        (usedRatio !== undefined
          ? `（约占窗口 ${(usedRatio * 100).toFixed(1)}%）`
          : '')
    );
  } else {
    lines.push('- 上次请求输入：尚未记录');
  }
  if (
    inputTokens !== undefined ||
    outputTokens !== undefined ||
    cacheRead !== undefined ||
    cacheCreation !== undefined
  ) {
    lines.push(
      `- 会话累计用量：输入 ${inputTokens ?? '—'} / 输出 ${outputTokens ?? '—'} / 缓存读 ${cacheRead ?? '—'} / 缓存写 ${cacheCreation ?? '—'}`
    );
  }
  lines.push(`- 已发生上下文压缩：${compactionCount} 次`);
  if (snipCount > 0) {
    lines.push(
      `- 其中 snip 裁剪：${snipCount} 次（中间轮次已裁剪，历史不再完整）`
    );
  }
  lines.push(
    '- 行为要求：接近窗口上限或系统发生压缩/工具裁剪时，优先把关键结论、未决问题与下一步写入当前回复或文件，不要依赖可能被裁剪的历史细节。'
  );
  return {
    text: lines.join('\n'),
    model,
    contextWindowTokens: windowInfo.tokens,
    windowSource: windowInfo.source,
    ...(lastPromptTokens !== undefined ? { lastPromptTokens } : {}),
    ...(usedRatio !== undefined ? { usedRatio } : {}),
    compactionCount,
    ...(snipCount > 0 ? { snipCount } : {}),
  };
}
