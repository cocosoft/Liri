// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * 2026-12-03（真机 `session_mx750bpp9ba2bf2918`）：
 * 压缩折叠的**事件溯源**不得在启动装载 / 投影提交两处丢失。
 *
 * 现场：9 次 `compaction:applied` 但 `context/compaction` 事件 0 条；
 * 压缩后 311 条消息，崩溃恢复后回到 1167 条。根因链：
 *   ① 启动装载丢掉 `lastEventSeq` ⇒ `deriveCompactionFold` 收集不到被折叠 seq；
 *   ② fold 为 null 时旧实现仍提交投影 ⇒ 事件日志无法重建这次历史替换。
 */
import { describe, expect, it } from 'bun:test';
import {
  MessageRole,
  MessageType,
  type UnifiedMessage,
} from '@modules/session/types/UnifiedMessage';
import { deriveMessagesFromEvents } from '@modules/session';
import type { ChatSession } from '@modules/session/types/session';
import { toChatMessageFromStored } from '../../src/chat/manager/bootstrap.js';
import {
  commitProjectionCompaction,
  shouldCommitProjectionCompaction,
} from '../../src/chat/orchestrator/streamMessageHelpers.js';

function storedMessage(
  overrides: Partial<UnifiedMessage> = {}
): UnifiedMessage {
  return {
    id: 'msg-1',
    sessionId: 'sess-1',
    type: MessageType.ASSISTANT,
    role: MessageRole.ASSISTANT,
    content: '正文',
    timestamp: 1_796_302_962_398,
    ...overrides,
  };
}

describe('启动装载：保留事件溯源版本戳', () => {
  it('lastEventSeq 必须原样保留（压缩折叠区间的唯一依据）', () => {
    const chat = toChatMessageFromStored(
      'sess-1',
      storedMessage({ lastEventSeq: 2743 })
    );

    expect(chat.lastEventSeq).toBe(2743);
    expect(chat.sessionId).toBe('sess-1');
    expect(chat.content).toBe('正文');
  });

  it('缺失 lastEventSeq 时保持 undefined（不臆造 0）', () => {
    const chat = toChatMessageFromStored('sess-1', storedMessage());

    expect(chat.lastEventSeq).toBeUndefined();
  });

  it('内容块提取与原实现一致：text 拼接 / tool_result 兜底', () => {
    const text = toChatMessageFromStored(
      'sess-1',
      storedMessage({
        content: [
          { type: 'text', text: 'a' },
          { type: 'text', text: 'b' },
        ] as UnifiedMessage['content'],
      })
    );
    expect(text.content).toBe('ab');

    const tool = toChatMessageFromStored(
      'sess-1',
      storedMessage({
        content: [
          {
            type: 'tool_result',
            tool_use_id: 'call-1',
            content: '工具输出',
          },
        ] as UnifiedMessage['content'],
      })
    );
    expect(tool.content).toBe('工具输出');
  });
});

describe('派生读路径：压缩区间对投影同样生效', () => {
  const event = (seq: number, type: string, data: Record<string, unknown>) => ({
    type,
    schemaVersion: 1,
    seq,
    time: seq,
    sessionId: 'sess-1',
    data,
  });

  it('区间内投影不复活；同 id 摘要投影不重复', () => {
    const events = [
      event(1, 'user/message', { content: 'u1', messageId: 'u1', callSeq: 1 }),
      event(2, 'assistant/text', {
        content: 'a1',
        messageId: 'a1',
        callSeq: 2,
      }),
      event(10, 'user/message', {
        content: 'u2',
        messageId: 'u2',
        callSeq: 10,
      }),
      event(11, 'assistant/text', {
        content: 'a2',
        messageId: 'a2',
        callSeq: 11,
      }),
    ];
    const projections = [
      { id: 'u1', role: 'user', content: 'u1', timestamp: 1, lastEventSeq: 1 },
      {
        id: 'a1',
        role: 'assistant',
        content: 'a1',
        timestamp: 2,
        lastEventSeq: 2,
      },
      {
        id: 'u2',
        role: 'user',
        content: 'u2',
        timestamp: 10,
        lastEventSeq: 10,
      },
      {
        id: 'a2',
        role: 'assistant',
        content: 'a2',
        timestamp: 11,
        lastEventSeq: 11,
      },
      // 压缩摘要已写回投影（无 lastEventSeq），与事件合成 summary 同 id
      { id: 'summary-1', role: 'user', content: '摘要', timestamp: 12 },
    ];

    const derived = deriveMessagesFromEvents(
      events as never,
      projections as never,
      {
        compactionRanges: [
          {
            startSeq: 1,
            endSeq: 5,
            summary: '摘要',
            summaryMessageId: 'summary-1',
          },
        ],
      }
    );
    const ids = derived.map((m) => m.id);

    expect(ids.filter((id) => id === 'summary-1')).toHaveLength(1);
    expect(ids).not.toContain('u1');
    expect(ids).not.toContain('a1');
    expect(ids).toContain('u2');
    expect(ids).toContain('a2');
  });

  // 2026-12-06：摘要消息是喂给模型的内部历史，前端据此折叠为「历史摘要」
  it('合成的压缩摘要消息带结构化标记（metadata.compactionSummary）', () => {
    const events = [
      event(1, 'user/message', { content: 'u1', messageId: 'u1', callSeq: 1 }),
      event(2, 'assistant/text', {
        content: 'a1',
        messageId: 'a1',
        callSeq: 2,
      }),
    ];
    const derived = deriveMessagesFromEvents(events as never, [], {
      compactionRanges: [
        {
          startSeq: 1,
          endSeq: 2,
          summary: '摘要正文',
          summaryMessageId: 'summary-marked',
        },
      ],
    });
    const summary = derived.find((m) => m.id === 'summary-marked');
    expect(summary?.metadata?.compactionSummary).toBe(true);
  });

  it('空摘要区间不合成空消息；旧 Tier3 空事件摘要保留投影真实内容', () => {
    const events = [
      event(1, 'user/message', { content: 'u1', messageId: 'u1', callSeq: 1 }),
      event(2, 'assistant/text', {
        content: 'a1',
        messageId: 'a1',
        callSeq: 2,
      }),
      event(10, 'user/message', {
        content: 'u2',
        messageId: 'u2',
        callSeq: 10,
      }),
    ];
    const projections = [
      {
        id: 'u2',
        role: 'user',
        content: 'u2',
        timestamp: 10,
        lastEventSeq: 10,
      },
      // 旧 Tier3：事件 summary 为空，但投影里有真实摘要正文
      {
        id: 'summary-legacy',
        role: 'user',
        content: '真实旧摘要',
        timestamp: 11,
      },
    ];

    const derived = deriveMessagesFromEvents(
      events as never,
      projections as never,
      {
        compactionRanges: [
          // Tier2：无摘要、无摘要消息 id
          { startSeq: 1, endSeq: 5, summary: '' },
          // 旧 Tier3：有摘要消息 id，但事件摘要为空
          {
            startSeq: 6,
            endSeq: 9,
            summary: '',
            summaryMessageId: 'summary-legacy',
          },
        ],
      }
    );
    const ids = derived.map((m) => m.id);

    expect(ids.some((id) => id.startsWith('compacted_'))).toBe(false);
    const legacy = derived.find((m) => m.id === 'summary-legacy');
    expect(legacy).toBeDefined();
    expect(legacy?.content).toBe('真实旧摘要');
  });
});

describe('A-4：投影压缩提交判据', () => {
  const base = {
    eventSourceCompact: true,
    eventWritten: false,
    removedMessageCount: 0,
  };

  it('事件已写 ⇒ 可提交', () => {
    expect(
      shouldCommitProjectionCompaction({
        ...base,
        eventWritten: true,
        removedMessageCount: 10,
      })
    ).toBe(true);
  });

  it('未移除消息但无事件（仅内容截断）⇒ 不得提交（投影不得脱离事件改写）', () => {
    expect(shouldCommitProjectionCompaction(base)).toBe(false);
  });

  it('移除了消息但事件未写 ⇒ 不得提交（事件权威）', () => {
    expect(
      shouldCommitProjectionCompaction({
        ...base,
        removedMessageCount: 10,
      })
    ).toBe(false);
  });

  it('显式回滚开关（EVENT_SOURCE_COMPACT=false）⇒ 仍允许纯投影压缩', () => {
    expect(
      shouldCommitProjectionCompaction({
        eventSourceCompact: false,
        eventWritten: false,
        removedMessageCount: 10,
      })
    ).toBe(true);
  });
});

describe('A-4：压缩结果写回（拒绝时不得静默丢历史）', () => {
  const makeLogger = () => {
    const warns: Array<{ message: string; meta: Record<string, unknown> }> = [];
    return {
      warns,
      logger: {
        warn: (message: string, meta: Record<string, unknown>) => {
          warns.push({ message, meta });
        },
      },
    };
  };

  it('事件已写 ⇒ 写回会话、持久化投影并返回 true', async () => {
    const session = {
      id: 'sess-1',
      messages: [1, 2, 3] as unknown[],
    } as unknown as ChatSession;
    const { logger } = makeLogger();
    const persisted: Array<unknown[]> = [];

    const ok = await commitProjectionCompaction(logger, session, {
      after: [3],
      eventSourceCompact: true,
      eventWritten: true,
      persistSessionMessages: async (_sid, messages) => {
        persisted.push([...messages]);
      },
    });

    expect(ok).toBe(true);
    expect(session.messages).toEqual([3]);
    expect(persisted).toEqual([[3]]);
  });

  it('移除了消息但事件未写 ⇒ 不写回 + 告警（事件权威）', async () => {
    const session = {
      id: 'sess-1',
      messages: [1, 2, 3] as unknown[],
    } as unknown as ChatSession;
    const { warns, logger } = makeLogger();

    const ok = await commitProjectionCompaction(logger, session, {
      after: [3],
      eventSourceCompact: true,
      eventWritten: false,
    });

    expect(ok).toBe(false);
    expect(session.messages).toEqual([1, 2, 3]);
    expect(warns).toHaveLength(1);
    expect(warns[0].message).toContain('skip_commit_without_event');
    expect(warns[0].meta.removedMessageCount).toBe(2);
  });

  it('未移除消息但无事件（仅内容截断）⇒ 不写回 + 告警', async () => {
    const session = {
      id: 'sess-1',
      messages: [{ id: 'm1', content: '原文' }] as unknown[],
    } as unknown as ChatSession;
    const { warns, logger } = makeLogger();

    const ok = await commitProjectionCompaction(logger, session, {
      // 同长度、内容已被截断 —— 无折叠事件 ⇒ 拒绝写回
      after: [{ id: 'm1', content: '截断' }],
      eventSourceCompact: true,
      eventWritten: false,
    });

    expect(ok).toBe(false);
    expect(session.messages).toEqual([{ id: 'm1', content: '原文' }]);
    expect(
      warns.some((w) => w.message.includes('skip_commit_without_event'))
    ).toBe(true);
  });

  it('投影持久化失败 ⇒ 内存仍提交，但如实告警（重启可能回全量）', async () => {
    const session = {
      id: 'sess-1',
      messages: [1, 2, 3] as unknown[],
    } as unknown as ChatSession;
    const { warns, logger } = makeLogger();

    const ok = await commitProjectionCompaction(logger, session, {
      after: [3],
      eventSourceCompact: true,
      eventWritten: true,
      persistSessionMessages: async () => {
        throw new Error('disk full');
      },
    });

    expect(ok).toBe(true);
    expect(session.messages).toEqual([3]);
    expect(
      warns.some((w) => w.message.includes('persist_projection_failed'))
    ).toBe(true);
  });
});
