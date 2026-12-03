// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * 2026-12-03：**后台压缩必须提交（事件 + 投影）后才写回**。
 *
 * 修复前：`compactSessionInBackground` 只调用 `setMessages`（内存）⇒ 重启回全量、
 * Tier3 摘要不可从事件重建。本文件钉住两条边界：
 *  ① commit 成功 ⇒ 写回；
 *  ② commit 失败/拒绝 ⇒ **不写回**（A-4）。
 */
import { describe, expect, it } from 'bun:test';
import type { ChatMessage } from '@modules/ai';
import { CompactionOrchestrator } from '../../src/context/compaction/CompactionOrchestrator';
import { commitCompactionToSession } from '../../src/chat/orchestrator/compactionCommit';
import type { ChatSession } from '@modules/session/types/session';

function makeMessages(): ChatMessage[] {
  const list: ChatMessage[] = [];
  for (let i = 0; i < 10; i++) {
    list.push({ role: 'user', content: `用户第 ${i} 轮` } as ChatMessage);
    list.push({ role: 'assistant', content: `助手第 ${i} 轮` } as ChatMessage);
  }
  list.push({ role: 'user', content: '最后一条用户消息' } as ChatMessage);
  return list;
}

function makeOrchestrator(): CompactionOrchestrator {
  // 固定 trigger 的 tracker（避免测试依赖真实窗口/估算）
  const tracker = {
    checkBeforeRequest: async () => ({
      decision: 'trigger',
      rawInputTokens: 200_000,
      uncalibratedTotal: 204_096,
      calibratedTotal: 204_096,
      estimateLowerBound: false,
      maxTokens: 200_000,
      ratio: 1,
    }),
    recordCompaction: () => {
      /* noop */
    },
  };
  return new CompactionOrchestrator({ tracker: tracker as never });
}

describe('后台压缩提交（A-4）', () => {
  it('commit 成功 ⇒ 调用 setMessages 写回，并传入压缩前后消息', async () => {
    const orch = makeOrchestrator();
    let current = makeMessages();
    let seenBefore = 0;
    let seenAfter = 0;

    const ok = await orch.compactSessionInBackground(
      () => current,
      (messages) => {
        current = messages;
      },
      { model: 'deepseek-v4-flash', sessionId: 'sess-bg-commit' },
      {
        commit: async (before, after) => {
          seenBefore = before.length;
          seenAfter = after.length;
          return true;
        },
      }
    );

    expect(ok).toBe(true);
    expect(seenBefore).toBeGreaterThan(seenAfter);
    expect(current.length).toBe(seenAfter);
  });

  it('Tier3 摘要带 id ⇒ context/compaction 事件携带非空 summary 且投影已写盘', async () => {
    const tracker = {
      checkBeforeRequest: async () => ({
        decision: 'trigger',
        rawInputTokens: 200_000,
        uncalibratedTotal: 204_096,
        calibratedTotal: 204_096,
        estimateLowerBound: false,
        maxTokens: 200_000,
        ratio: 1,
      }),
      recordCompaction: () => {
        /* noop */
      },
    };
    const aiService = {
      generate: async () => ({ content: '旧对话摘要：用户在做压缩验证。' }),
    };
    const orch = new CompactionOrchestrator({
      tracker: tracker as never,
      aiService: aiService as never,
    });

    const messages: ChatMessage[] = [];
    for (let i = 0; i < 10; i++) {
      messages.push({
        role: 'user',
        content: `第 ${i} 轮问题 `.repeat(30),
        lastEventSeq: i * 2 + 1,
      } as ChatMessage);
      messages.push({
        role: 'assistant',
        content: `第 ${i} 轮回答 `.repeat(30),
        lastEventSeq: i * 2 + 2,
      } as ChatMessage);
    }

    const events: Array<{
      type: string;
      data?: { summary?: string };
    }> = [];
    const persisted: { value: readonly unknown[] | null } = { value: null };
    let metaPersisted = false;
    const host = {
      persistSessionMetadata: async () => {
        metaPersisted = true;
      },
      appendStreamEvent: async (_sid: string, ev: unknown) => {
        events.push(ev as { type: string; data?: { summary?: string } });
        return { ok: true, tailSeq: events.length };
      },
      replaceSessionMessages: async (
        _sid: string,
        msgs: readonly unknown[]
      ) => {
        persisted.value = [...msgs];
      },
    };
    const session = {
      id: 'sess-bg-tier3',
      messages,
      metadata: {} as Record<string, unknown>,
    } as unknown as ChatSession;
    let current = messages;

    const ok = await orch.compactSessionInBackground(
      () => current,
      (m) => {
        current = m;
      },
      { model: 'deepseek-v4-flash', sessionId: 'sess-bg-tier3' },
      {
        commit: async (before, after, envelope) =>
          (
            await commitCompactionToSession({
              host,
              session,
              beforeMessages: before,
              afterMessages: after,
              summaryEnvelope: envelope,
            })
          ).committed,
      }
    );

    expect(ok).toBe(true);
    const compactionEvent = events.find((e) => e.type === 'context/compaction');
    expect(compactionEvent).toBeDefined();
    expect(String(compactionEvent?.data?.summary)).toContain('旧对话摘要');
    expect(persisted.value).not.toBeNull();
    const persistedLength =
      persisted.value === null ? -1 : persisted.value.length;
    expect(persistedLength).toBe(current.length);
    // 后台压缩在 finalize 之后运行 ⇒ metadata 必须在此刻落盘（区间缓存不前移）
    expect(metaPersisted).toBe(true);
  });

  it('commit 返回 false ⇒ 放弃写回（内存保持原样）', async () => {
    const orch = makeOrchestrator();
    const original = makeMessages();
    let current = original;

    const ok = await orch.compactSessionInBackground(
      () => current,
      (messages) => {
        current = messages;
      },
      { model: 'deepseek-v4-flash', sessionId: 'sess-bg-reject' },
      { commit: async () => false }
    );

    expect(ok).toBe(false);
    expect(current).toBe(original);
  });
});
