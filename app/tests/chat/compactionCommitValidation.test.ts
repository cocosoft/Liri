// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * 压缩提交不变量接入生产提交路径（2026-12-22）
 *
 * 契约：commitCompactionToSession 在写事件/投影前校验提交不变量；
 * 非单调或嵌套历史摘要在事件与投影写入前即被拒绝。
 */

import { describe, expect, test } from 'bun:test';
import type { ChatSession } from '@modules/session/types/session';
import type { LiriEvent } from '@modules/session/types/events';
import {
  commitCompactionToSession,
  type CompactionCommitHost,
} from '../../src/chat/orchestrator/compactionCommit';

interface TestMessage {
  id: string;
  role: 'user' | 'assistant';
  content: string;
  lastEventSeq?: number;
}

function makeMessages(): TestMessage[] {
  return [
    {
      id: 'u1',
      role: 'user',
      content: '请分析会话模块的压缩链路 '.repeat(12),
      lastEventSeq: 1,
    },
    {
      id: 'a1',
      role: 'assistant',
      content: '已完成初步分析 '.repeat(12),
      lastEventSeq: 2,
    },
    {
      id: 'u2',
      role: 'user',
      content: '继续',
      lastEventSeq: 3,
    },
  ];
}

function makeSession(messages: TestMessage[]): ChatSession {
  return {
    id: 'sess-compaction-validation',
    messages: messages.map((m) => ({ ...m })),
    metadata: {},
  } as unknown as ChatSession;
}

function makeHost(): { host: CompactionCommitHost; events: LiriEvent[] } {
  const events: LiriEvent[] = [];
  const host: CompactionCommitHost = {
    appendStreamEvent: async (_sessionId, event) => {
      events.push(event);
      return { ok: true, tailSeq: events.length };
    },
    replaceSessionMessages: async () => {},
    persistSessionMetadata: async () => {},
  };
  return { host, events };
}

describe('commitCompactionToSession 提交不变量', () => {
  test('嵌套历史摘要被拒绝，事件与投影均不写入', async () => {
    const before = makeMessages();
    const after: TestMessage[] = [
      before[2],
      {
        id: 'summary-nested',
        role: 'assistant',
        content:
          '[Previous conversation summary]\n旧摘要\n[Previous conversation summary]\n更旧摘要',
      },
    ];
    const { host, events } = makeHost();

    const result = await commitCompactionToSession({
      host,
      session: makeSession(before),
      beforeMessages: before,
      afterMessages: after,
    });

    expect(result.committed).toBe(false);
    expect(events).toEqual([]);
  });

  test('缺少任务续接状态（无用户目标）被拒绝，事件与投影均不写入', async () => {
    const before: TestMessage[] = [
      {
        id: 'a1',
        role: 'assistant',
        content: '只有助手输出 '.repeat(12),
        lastEventSeq: 1,
      },
      {
        id: 'a2',
        role: 'assistant',
        content: '继续输出 '.repeat(12),
        lastEventSeq: 2,
      },
    ];
    const after: TestMessage[] = [
      before[1],
      {
        id: 'summary-no-task',
        role: 'assistant',
        content: '压缩摘要',
      },
    ];
    const { host, events } = makeHost();

    const result = await commitCompactionToSession({
      host,
      session: makeSession(before),
      beforeMessages: before,
      afterMessages: after,
    });

    expect(result.committed).toBe(false);
    expect(events).toEqual([]);
  });

  test('用户目标为结构化文本块时仍能派生任务续接状态', async () => {
    const before = [
      {
        id: 'u1',
        role: 'user' as const,
        content: [
          { type: 'text', text: '请分析会话模块的压缩链路 '.repeat(12) },
        ],
        lastEventSeq: 1,
      },
      {
        id: 'a1',
        role: 'assistant' as const,
        content: '已完成初步分析 '.repeat(12),
        lastEventSeq: 2,
      },
    ];
    const after = [
      before[1],
      {
        id: 'summary-structured',
        role: 'assistant' as const,
        content: '压缩摘要',
      },
    ];
    const { host, events } = makeHost();

    const result = await commitCompactionToSession({
      host,
      session: makeSession(before as unknown as TestMessage[]),
      beforeMessages: before,
      afterMessages: after,
    });

    expect(result.committed).toBe(true);
    expect(events.length).toBeGreaterThan(0);
  });

  test('压缩后体积未下降被拒绝，事件与投影均不写入', async () => {
    const before = makeMessages().slice(0, 2);
    const after: TestMessage[] = [
      before[0],
      {
        id: 'summary-huge',
        role: 'assistant',
        content: '无法缩减的摘要 '.repeat(300),
      },
    ];
    const { host, events } = makeHost();

    const result = await commitCompactionToSession({
      host,
      session: makeSession(before),
      beforeMessages: before,
      afterMessages: after,
    });

    expect(result.committed).toBe(false);
    expect(events).toEqual([]);
  });
});
