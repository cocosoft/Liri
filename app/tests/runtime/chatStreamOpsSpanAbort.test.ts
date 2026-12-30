/**
 * #2685：`coreapi.chatStream` outer span 在消费方提前 return()（SSE 断开/会话切换 abort）
 * 时必须结束，不得残留在 OTelTracing.activeSpans。
 */
import { describe, expect, it } from 'bun:test';
import { getOTelTracing } from '@openliri/infra/monitoring/otel/OTelTracing';
import { ChatStreamOps } from '@modules/runtime/api/chatStreamOps';

function makeOps(): ChatStreamOps {
  const noopRuntime = {
    computeUnifiedDiff: () => ({ diff: '', additions: 0, deletions: 0 }),
    onToolCompleted: () => {},
    offToolCompleted: () => {},
  };
  return new ChatStreamOps({
    getChatManager: () => ({}) as never,
    getSessionTitling: () =>
      ({
        shouldAutoTitle: () => false,
        sanitizePlaceholderTitle: (s: string) => s,
        setPreliminaryTitle: async () => {},
        autoGenerateTitle: () => {},
      }) as never,
    getLlmChatOps: () =>
      ({
        ensureLLMClientInitialized: async () => {},
        resolveSmartModel: async () => ({
          model: 'test-model',
          tier: 'simple',
        }),
      }) as never,
    setModelName: () => {},
    getChatStreamRuntime: async () => noopRuntime as never,
  });
}

describe('#2685 coreapi.chatStream span 生命周期', () => {
  it('消费首个 chunk 后调用 iterator.return() ⇒ span 被结束（不泄漏）', async () => {
    const tracing = getOTelTracing();
    const before = tracing.getActiveSpanCount();
    const ops = makeOps();
    const stream = ops.chatStream({
      sessionId: 's-span-test',
      content: 'hello',
      messageId: 'm-span-test',
    } as never);

    const first = await stream.next();
    expect(first.done).toBe(false);
    expect(tracing.getActiveSpanCount()).toBeGreaterThan(before);

    await stream.return(undefined as never);
    expect(tracing.getActiveSpanCount()).toBe(before);
  });
});
