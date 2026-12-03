/**
 * 2026-12-04：手动「压缩会话」入口回归锁。
 *
 * 背景：旧实现经 `ContextCompactor → CompactServiceImpl` 只生成内存 artifact，
 * 却返回成功并广播 `session:compacted`（静默空操作）。
 * 现改接现代管线：`compactionOrchestrator.compactSessionInBackground`
 * + `commitCompactionToSession`（事件 → 投影 → metadata）。
 */
import { describe, expect, it } from 'bun:test';
import type { ChatSession } from '@modules/session/types/session';
import type { LiriEvent } from '@modules/session/types/events';
import {
  runManualCompaction,
  type ManualCompactionDeps,
} from '../../src/chat/services/manualCompaction';
import type { CompactionCommitHost } from '../../src/chat/orchestrator/compactionCommit';

interface Msg {
  id: string;
  role: 'user' | 'assistant';
  content: string;
  lastEventSeq?: number;
}

function makeSession(messages: Msg[]): ChatSession {
  return {
    id: 's1',
    metadata: { model: 'model-x' },
    messages,
  } as unknown as ChatSession;
}

function makeHost() {
  const events: LiriEvent[] = [];
  const replaced: Array<readonly unknown[]> = [];
  let persisted = 0;
  const host: CompactionCommitHost = {
    appendStreamEvent: async (_sid, event) => {
      events.push(event);
      return { ok: true, tailSeq: 10 + events.length };
    },
    replaceSessionMessages: async (_sid, messages) => {
      replaced.push(messages);
    },
    persistSessionMetadata: async () => {
      persisted += 1;
    },
  };
  return {
    host,
    events,
    replaced,
    persistedCount: () => persisted,
  };
}

/** 压缩前 4 条（有事件戳）→ 压缩后 = 新摘要 + 最后 2 条 */
const before: Msg[] = [
  { id: 'u1', role: 'user', content: '问题一', lastEventSeq: 1 },
  { id: 'a1', role: 'assistant', content: '回答一', lastEventSeq: 2 },
  { id: 'u2', role: 'user', content: '问题二', lastEventSeq: 3 },
  { id: 'a2', role: 'assistant', content: '回答二', lastEventSeq: 4 },
];
const after: Msg[] = [
  { id: 'summary-1', role: 'user', content: '前两轮的摘要' },
  { id: 'u2', role: 'user', content: '问题二', lastEventSeq: 3 },
  { id: 'a2', role: 'assistant', content: '回答二', lastEventSeq: 4 },
];

describe('runManualCompaction', () => {
  it('applied ⇒ 写 context/compaction + session/summary、写投影、写 metadata、替换内存', async () => {
    const session = makeSession(before.map((m) => ({ ...m })));
    const { host, events, replaced, persistedCount } = makeHost();
    const compactor = {
      compactSessionInBackground: async (
        _get: () => unknown[],
        set: (messages: unknown[]) => void,
        _ctx: { model: string; sessionId?: string },
        options?: {
          commit?: (
            b: unknown[],
            a: unknown[],
            envelope?: unknown
          ) => Promise<boolean>;
        }
      ) => {
        const committed = await options?.commit?.(
          before.map((m) => ({ ...m })),
          after.map((m) => ({ ...m })),
          undefined
        );
        if (!committed) return false;
        set(after.map((m) => ({ ...m })));
        return true;
      },
    };
    const deps: ManualCompactionDeps = {
      sessions: new Map([[session.id, session]]),
      commitHost: host,
      compactor: compactor as never,
    };

    const result = await runManualCompaction(deps, 's1');

    expect(result).toEqual({ applied: true });
    expect(events.map((e) => e.type)).toEqual([
      'context/compaction',
      'session/summary',
    ]);
    const compaction = events[0].data as {
      phase: string;
      compactedRange: { startSeq: number; endSeq: number };
      summary: string;
      summaryMessageId?: string;
    };
    expect(compaction.phase).toBe('done');
    expect(compaction.compactedRange).toEqual({ startSeq: 1, endSeq: 2 });
    expect(compaction.summary).toBe('前两轮的摘要');
    expect(compaction.summaryMessageId).toBe('summary-1');
    expect(replaced).toHaveLength(1);
    expect(replaced[0]).toHaveLength(after.length);
    expect(session.messages).toHaveLength(after.length);
    expect(persistedCount()).toBe(1);
  });

  it('未应用（阈值/并发/提交失败）⇒ 不改内存、不写投影、不写 metadata', async () => {
    const session = makeSession(before.map((m) => ({ ...m })));
    const { host, events, replaced, persistedCount } = makeHost();
    const deps: ManualCompactionDeps = {
      sessions: new Map([[session.id, session]]),
      commitHost: host,
      compactor: {
        compactSessionInBackground: async () => false,
      } as never,
    };

    const result = await runManualCompaction(deps, 's1');

    expect(result).toEqual({ applied: false, reason: 'no_effect' });
    expect(events).toHaveLength(0);
    expect(replaced).toHaveLength(0);
    expect(persistedCount()).toBe(0);
    expect(session.messages).toHaveLength(before.length);
  });

  it('会话未装载 ⇒ 如实返回 session_not_loaded（不调用编排器）', async () => {
    const { host, events } = makeHost();
    const deps: ManualCompactionDeps = {
      sessions: new Map(),
      commitHost: host,
      compactor: {
        compactSessionInBackground: async () => {
          throw new Error('不应被调用');
        },
      } as never,
    };

    const result = await runManualCompaction(deps, 'missing');

    expect(result).toEqual({
      applied: false,
      reason: 'session_not_loaded',
    });
    expect(events).toHaveLength(0);
  });
});
