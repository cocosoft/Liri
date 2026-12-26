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
import {
  buildExtractiveSummary,
  commitCompactionToSession,
  type CompactionCommitHost,
} from '../../src/chat/orchestrator/compactionCommit';

interface Msg {
  id: string;
  role: 'user' | 'assistant';
  content: string;
  lastEventSeq?: number;
  tool_calls?: Array<{
    id: string;
    type: 'function';
    function: { name: string; arguments: string };
  }>;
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

// 2026-12-06（真机 `session_mxaxhbevc6e723c708`）：Tier2 折叠没有摘要，
// 旧实现仍写空 `session/summary`（5 条）并上卷空记忆 ⇒ 长期记忆永远为空。
describe('压缩提交：无 LLM 摘要时走抽取式摘要（不写空 summary）', () => {
  it('Tier2（after 无新摘要消息）⇒ 写含目标/进展的抽取式摘要', async () => {
    const session = makeSession(before.map((m) => ({ ...m })));
    const { host, events } = makeHost();
    const afterTier2: Msg[] = [
      { id: 'u2', role: 'user', content: '问题二', lastEventSeq: 3 },
      { id: 'a2', role: 'assistant', content: '回答二', lastEventSeq: 4 },
    ];

    const result = await commitCompactionToSession({
      host,
      session,
      beforeMessages: before,
      afterMessages: afterTier2,
    });

    expect(result.committed).toBe(true);
    expect(events.map((e) => e.type)).toEqual([
      'context/compaction',
      'session/summary',
    ]);
    const compaction = events[0].data as {
      summary: string;
      summaryEmpty?: boolean;
    };
    expect(compaction.summary).toContain('【当前任务目标】');
    expect(compaction.summary).not.toBe('');
    expect(compaction.summaryEmpty).toBeUndefined();
    const summary = events[1].data as { summaryKind?: string };
    expect(summary.summaryKind).toBe('extractive');
  });
});

// 2026-12-06（R9 第二部分）：Tier3 摘要失败/未产出时，用**确定性提取式摘要**兜底，
// 让长期记忆与重启恢复仍有语义（路径/命令为机器可判定事实，不做结论猜测）。
describe('压缩提交：无 LLM 摘要时的确定性提取式摘要', () => {
  const withFacts: Msg[] = [
    { id: 'u1', role: 'user', content: '读一下这份 PDF', lastEventSeq: 1 },
    {
      id: 'a1',
      role: 'assistant',
      content: '',
      lastEventSeq: 2,
      tool_calls: [
        {
          id: 'c1',
          type: 'function',
          function: {
            name: 'file_read',
            arguments: '{"file_path":"E:\\\\docs\\\\design.pdf"}',
          },
        },
        {
          id: 'c2',
          type: 'function',
          function: {
            name: 'bash',
            arguments: '{"command":"python extract.py"}',
          },
        },
      ],
    },
    { id: 'u2', role: 'user', content: '问题二', lastEventSeq: 3 },
    { id: 'a2', role: 'assistant', content: '回答二', lastEventSeq: 4 },
  ];

  it('折叠区含路径/命令 ⇒ 写 session/summary（summaryKind=extractive）并上卷', async () => {
    const session = makeSession(withFacts.map((m) => ({ ...m })));
    const { host, events } = makeHost();
    const afterTier2 = withFacts.filter((m) => m.lastEventSeq! >= 3);

    const result = await commitCompactionToSession({
      host,
      session,
      beforeMessages: withFacts,
      afterMessages: afterTier2,
    });

    expect(result.committed).toBe(true);
    expect(events.map((e) => e.type)).toEqual([
      'context/compaction',
      'session/summary',
    ]);
    const done = events[0].data as {
      summary: string;
      summaryEmpty?: boolean;
    };
    // B20/P1-A：done 事件摘要不再是空串（与 session/summary 同源提取式摘要）
    expect(done.summary).toContain('确定性提取');
    expect(done.summaryEmpty).toBeUndefined();
    const summary = events[1].data as {
      content: string;
      summaryKind?: string;
      keywords?: string[];
      compactedRange?: { startSeq: number; endSeq: number };
    };
    expect(summary.summaryKind).toBe('extractive');
    expect(summary.content).toContain('确定性提取');
    expect(summary.content).toContain('E:\\docs\\design.pdf');
    expect(summary.content).toContain('python extract.py');
    expect(summary.compactedRange).toEqual({ startSeq: 1, endSeq: 2 });
    expect(summary.keywords?.length ?? 0).toBeGreaterThan(0);
  });

  it('折叠区无结构化事实但含用户目标/助手正文 ⇒ 仍写目标+进展摘要（不造假事实）', async () => {
    const plain: Msg[] = [
      {
        id: 'u1',
        role: 'user',
        content: '请检查会话系统痛点',
        lastEventSeq: 1,
      },
      {
        id: 'a1',
        role: 'assistant',
        content: '发现 Supervisor 周期崩溃',
        lastEventSeq: 2,
      },
    ];
    const { host, events } = makeHost();

    await commitCompactionToSession({
      host,
      session: makeSession(plain.map((m) => ({ ...m }))),
      beforeMessages: plain,
      afterMessages: [],
    });

    expect(events.map((e) => e.type)).toEqual([
      'context/compaction',
      'session/summary',
    ]);
    const summary = events[1].data as { summaryKind?: string; content: string };
    expect(summary.summaryKind).toBe('extractive');
    expect(summary.content).toContain('【当前任务目标】');
    expect(summary.content).toContain('请检查会话系统痛点');
    expect(summary.content).toContain('【近期对话进展】');
    expect(summary.content).toContain('发现 Supervisor 周期崩溃');
    expect(summary.content).not.toContain('【结构化事实');
  });
});

describe('buildExtractiveSummary：纯函数口径', () => {
  it('路径/命令按事实块渲染，并带折叠区间', () => {
    const summary = buildExtractiveSummary({
      messages: withFactsMessages(),
      compactedRange: { startSeq: 10, endSeq: 20 },
    });

    expect(summary).toContain('seq 10–20');
    expect(summary).toContain('【结构化事实（压缩时原样保留）】');
    expect(summary).toContain('涉及路径：');
    expect(summary).toContain('E:\\docs\\design.pdf');
  });

  it('无任何可提取文本/事实 ⇒ 空串；有用户文本 ⇒ 保留目标', () => {
    expect(
      buildExtractiveSummary({
        messages: [{ role: 'user', content: '   ' }],
        compactedRange: { startSeq: 1, endSeq: 2 },
      })
    ).toBe('');
    const summary = buildExtractiveSummary({
      messages: [
        { role: 'user', content: '只有文本' },
        { role: 'assistant', content: '' },
      ],
      compactedRange: { startSeq: 1, endSeq: 2 },
    });
    expect(summary).toContain('【当前任务目标】');
    expect(summary).toContain('只有文本');
    expect(summary).not.toContain('【近期对话进展】');
  });
});

function withFactsMessages(): Msg[] {
  return [
    {
      id: 'a1',
      role: 'assistant',
      content: '',
      tool_calls: [
        {
          id: 'c1',
          type: 'function',
          function: {
            name: 'file_read',
            arguments: '{"file_path":"E:\\\\docs\\\\design.pdf"}',
          },
        },
      ],
    },
  ];
}
