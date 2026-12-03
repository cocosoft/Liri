/**
 * TAOR 适配器 `persistMessages`：声明落盘契约（2026-11-09）
 *
 * 真机 `session_mw915f24d7844a40ce` 暴露三类历史污染，本用例逐条锁定：
 *  1. 同一轮 assistant 被外层与 TAOR 各落一份（同 id 重复声明）⇒ 按 call id 归并判重；
 *  2. 空正文 + `tool_calls` 的声明不落盘 ⇒ 其工具结果在历史里无主，回放被剥离；
 *  3. 内联 `<think>` 作为可见正文落盘 ⇒ 回放时等于示范"只输出思考"。
 */
import { describe, expect, it } from 'bun:test';

import {
  createChatManagerTAORDeps,
  type ChatManagerTAORContext,
} from '@modules/query/ChatManagerTAORAdapter.js';
import type { ChatMessage } from '../../src/ai/models/types.js';

interface Persisted {
  content: string;
  metadata?: Record<string, unknown>;
}

function makeDeps(
  seedToolCallIds?: string[],
  existingMessages?: ChatManagerTAORContext['existingMessages']
) {
  const persisted: Persisted[] = [];
  const ctx = {
    sessionId: 'sess-persist',
    seedToolCallIds,
    existingMessages,
    sendModelRequest: async () => ({ content: '', stop_reason: 'stop' }),
    executeTools: async () => [],
    persistMessage: (
      _sid: string,
      content: string,
      _role: string,
      _toolCallId?: string,
      metadata?: Record<string, unknown>
    ) => {
      persisted.push({ content, metadata });
    },
    toolDefinitions: [],
    toolRegistry: { getTool: () => undefined },
    pendingInteractions: new Map(),
  } as unknown as ChatManagerTAORContext;
  const deps = createChatManagerTAORDeps(ctx);
  return { deps, persisted };
}

const assistantToolCall = (id: string, content = ''): ChatMessage => ({
  role: 'assistant',
  content,
  tool_calls: [
    {
      id,
      type: 'function',
      function: { name: 'file_read', arguments: '{"file_path":"a.txt"}' },
    },
  ],
});

describe('TAOR persistMessages 的声明落盘契约', () => {
  it('种子轮声明（外层已落盘）按 call id 判重，不再重复落盘', async () => {
    const { deps, persisted } = makeDeps(['call_seed']);
    await deps.persistMessages(
      [assistantToolCall('call_seed', '<think>种子思考</think>')],
      new AbortController().signal
    );
    expect(persisted).toHaveLength(0);
  });

  it('非种子轮：空正文 + tool_calls 也必须落盘（否则工具结果无主）', async () => {
    const { deps, persisted } = makeDeps();
    await deps.persistMessages(
      [assistantToolCall('call_round2', '<think>只想了没说话</think>')],
      new AbortController().signal
    );
    expect(persisted).toHaveLength(1);
    // 内联思考不得作为可见正文落盘
    expect(persisted[0].content).toBe('');
    expect(
      (persisted[0].metadata?.tool_calls as Array<{ id: string }>)[0].id
    ).toBe('call_round2');
  });

  it('纯思考、无声明的回合不落盘（避免空 assistant 消息堆积）', async () => {
    const { deps, persisted } = makeDeps();
    await deps.persistMessages(
      [assistantToolCall('x')].map((m) => ({
        ...m,
        tool_calls: undefined,
        content: '<think>只有思考</think>',
      })),
      new AbortController().signal
    );
    expect(persisted).toHaveLength(0);
  });

  it('清洗内联思考后保留可见正文', async () => {
    const { deps, persisted } = makeDeps();
    await deps.persistMessages(
      [{ role: 'assistant', content: '<think>推理</think>最终答案' }],
      new AbortController().signal
    );
    expect(persisted).toHaveLength(1);
    expect(persisted[0].content).toBe('最终答案');
  });

  /**
   * 2026-12-03 真机 `session_mx750bpp9ba2bf2918`：非流式 TAOR 的 `this.messages` 含整段
   * 上下文；适配器若只按"本轮内已写"判重，重启后的首个非流式轮次会把旧 assistant/tool
   * 全部重新落盘（一次 11 条，历史 166 → 226 行）。
   */
  it('已落盘历史预置指纹 ⇒ 旧 assistant/tool 不再重复落盘', async () => {
    const existingMessages: NonNullable<
      ChatManagerTAORContext['existingMessages']
    > = [
      { role: 'assistant', content: '旧的完整回答' },
      { role: 'assistant', content: '', tool_calls: [{ id: 'call_old' }] },
      // 持久化侧可能改写正文（spill）⇒ 工具结果必须按 tool_call_id 归并
      { role: 'tool', content: '旧结果（已截断）', tool_call_id: 'call_old' },
    ];
    const { deps, persisted } = makeDeps(undefined, existingMessages);

    await deps.persistMessages(
      [
        { role: 'assistant', content: '旧的完整回答' },
        assistantToolCall('call_old'),
        {
          role: 'tool',
          content: '旧结果（全文）',
          tool_call_id: 'call_old',
        } as unknown as ChatMessage,
      ],
      new AbortController().signal
    );

    expect(persisted).toHaveLength(0);
  });

  it('API 消息带 system 前缀 ⇒ 仍能定位历史窗口', async () => {
    const { deps, persisted } = makeDeps(undefined, [
      { role: 'assistant', content: '旧回答' },
      { role: 'tool', content: '旧结果（截断）', tool_call_id: 'call_h' },
    ]);

    await deps.persistMessages(
      [
        { role: 'system', content: 'system prompt' },
        { role: 'assistant', content: '旧回答' },
        {
          role: 'tool',
          content: '旧结果（全文）',
          tool_call_id: 'call_h',
        } as unknown as ChatMessage,
        { role: 'assistant', content: '本轮新回答' },
      ],
      new AbortController().signal
    );

    expect(persisted).toHaveLength(1);
    expect(persisted[0].content).toBe('本轮新回答');
  });

  it('跨轮重复的相同短回复不被误吞（只跳过历史窗口内那一条）', async () => {
    const { deps, persisted } = makeDeps(undefined, [
      { role: 'assistant', content: '好的' },
    ]);

    await deps.persistMessages(
      [
        { role: 'system', content: 'system prompt' },
        { role: 'assistant', content: '好的' }, // 历史（窗口内）
        { role: 'user', content: '再来一次' },
        { role: 'assistant', content: '好的' }, // 本轮新回复
      ],
      new AbortController().signal
    );

    expect(persisted).toHaveLength(1);
    expect(persisted[0].content).toBe('好的');
  });

  it('历史预置只影响旧消息：本轮新正文/新工具结果照常落盘', async () => {
    const { deps, persisted } = makeDeps(undefined, [
      { role: 'assistant', content: '旧的完整回答' },
    ]);

    await deps.persistMessages(
      [
        { role: 'assistant', content: '旧的完整回答' },
        { role: 'assistant', content: '本轮新回答' },
        {
          role: 'tool',
          content: '本轮新结果',
          tool_call_id: 'call_new',
        } as unknown as ChatMessage,
      ],
      new AbortController().signal
    );

    expect(persisted).toHaveLength(2);
    expect(persisted[0].content).toBe('本轮新回答');
    expect(persisted[1].content).toBe('本轮新结果');
  });

  it('TAOR 内部形状 {id,name,arguments} 落盘时归一为 OpenAI 形状', async () => {
    // 2026-11-25 真机 `session_mww15fnr1f4e56775e`：内部形状原样落盘 ⇒ 续跑侧
    // `tc.function.arguments` 抛 TypeError。落盘侧必须统一形状。
    const { deps, persisted } = makeDeps();
    await deps.persistMessages(
      [
        {
          role: 'assistant',
          content: '',
          tool_calls: [
            {
              id: 'call_internal',
              name: 'bash',
              arguments: { command: 'echo hi' },
            },
          ],
        } as unknown as ChatMessage,
      ],
      new AbortController().signal
    );

    expect(persisted).toHaveLength(1);
    const declarations = persisted[0].metadata?.tool_calls as Array<
      Record<string, unknown>
    >;
    expect(declarations).toHaveLength(1);
    expect(declarations[0]['id']).toBe('call_internal');
    expect(declarations[0]['type']).toBe('function');
    expect(declarations[0]['name']).toBeUndefined();
    expect(declarations[0]['function']).toEqual({
      name: 'bash',
      arguments: '{"command":"echo hi"}',
    });
  });
});
