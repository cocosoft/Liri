// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * B20 P2-2（2026-12-16）：TAOR 工具轮用量与主链同源记账。
 *
 * 修复前：TAOR `sendModelRequest` 只经 `finishRequest(usage)` 落 metric/timing 用量，
 * 不走 `recordChatResponseUsage` ⇒ 会话 metadata.totalTokens/totalCost 漏计 TAOR 工具轮，
 * 导致 `totalTokens` 与 `metric/timing` 合计口径不一致。
 */
import { describe, expect, it } from 'bun:test';
import { buildTAORContext } from '../../src/chat/manager/taorContext';
import type { TaorContextDeps } from '../../src/chat/manager/taorContext';

describe('B20 P2-2：TAOR sendModelRequest 用量走主链记账入口', () => {
  it('注入 recordChatResponseUsage ⇒ 调用一次（含 usage/requestId/model），延迟条不再重复用量', async () => {
    const events: Array<{ type: string; data?: Record<string, unknown> }> = [];
    const recorded: Array<{
      sessionId: string;
      usage: Record<string, number> | null | undefined;
      requestId?: number;
      model?: string;
    }> = [];
    const deps = {
      getToolInteraction: () => undefined,
      pendingInteractions: new Map(),
      getClientForModel: () => ({
        sendMessage: async () => ({
          content: 'ok',
          model: 'm-real',
          usage: { prompt_tokens: 10, completion_tokens: 5 },
        }),
        getConfiguredModel: () => 'm-configured',
      }),
      executeTool: async () => ({ success: true }),
      createToolResultMessage: () => ({}),
      createAssistantMessage: () => ({}),
      addAndPersistMessage: async () => {},
      appendStreamEvent: async (
        _sid: string,
        event: { type: string; data?: Record<string, unknown> }
      ) => {
        events.push(event);
        return { ok: true, tailSeq: events.length };
      },
      flushPendingPersists: async () => {},
      recordChatResponseUsage: (
        sessionId: string,
        usage: Record<string, number> | null | undefined,
        requestId?: number,
        model?: string
      ) => {
        recorded.push({ sessionId, usage, requestId, model });
      },
    } as unknown as TaorContextDeps;
    const ctx = buildTAORContext('sess-taor', [], undefined, deps);

    const result = await ctx.sendModelRequest(
      [{ role: 'user', content: 'hi' }] as never,
      {}
    );

    expect(result.content).toBe('ok');
    expect(recorded).toHaveLength(1);
    expect(recorded[0]?.sessionId).toBe('sess-taor');
    expect(recorded[0]?.usage).toEqual({
      prompt_tokens: 10,
      completion_tokens: 5,
    });
    expect(recorded[0]?.model).toBe('m-configured');
    expect(typeof recorded[0]?.requestId).toBe('number');

    const timingEvents = events.filter((e) => e.type === 'metric/timing');
    // 延迟条只带 duration（用量已由主链记账入口落一条）
    expect(
      timingEvents.some(
        (e) =>
          typeof e.data?.duration === 'number' &&
          e.data?.inputTokens === undefined &&
          e.data?.outputTokens === undefined
      )
    ).toBe(true);
    expect(
      events.some(
        (e) => e.type === 'request/end' && e.data?.outcome === 'success'
      )
    ).toBe(true);
  });
});
