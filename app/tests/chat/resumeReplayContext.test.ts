/**
 * Issue #2823：审批续跑不得重复执行已完成工具；交给模型的消息须保留已完成结果且不重复声明。
 */
import { describe, expect, it } from 'bun:test';
import {
  appendReplayResultsWithoutDuplicateAssistant,
  normalizeResumeApiMessages,
  reorderToolResultsByDeclaration,
  sessionMessagesToApiMessages,
} from '../../src/chat/manager/resumeMessageOrder';

type M = {
  role?: string;
  content?: unknown;
  tool_call_id?: string;
  tool_calls?: Array<{
    id?: string;
    type?: string;
    function?: { name: string; arguments: string };
  }>;
  metadata?: { toolCallId?: string; tool_calls?: unknown };
};

const call = (id: string, name = 'bash') => ({
  id,
  type: 'function',
  function: { name, arguments: '{}' },
});

describe('#2823 审批续跑上下文', () => {
  it('同一 assistant 声明被重复快照时（messages.jsonl 重复行）只保留一条', () => {
    const rows: M[] = [
      { role: 'user', content: 'hi' },
      {
        role: 'assistant',
        content: 'waiting',
        tool_calls: [call('c1'), call('c2')],
      },
      { role: 'assistant', content: '', tool_calls: [call('c1'), call('c2')] },
      { role: 'tool', tool_call_id: 'c2', content: 'done' },
      { role: 'tool', tool_call_id: 'c1', content: 'awaiting' },
    ];
    const out = normalizeResumeApiMessages(
      sessionMessagesToApiMessages(rows as never),
      new Set(['c1'])
    );
    expect(out.filter((m) => m.role === 'assistant')).toHaveLength(1);
    expect(
      out.filter((m) => m.role === 'tool').map((m) => (m as M).tool_call_id)
    ).toEqual(['c2']);
  });

  it('重放结果合并回已声明 owner：不新增重复 assistant 且 tool 结果按声明顺序排列', () => {
    const base = [
      { role: 'user', content: 'hi' },
      {
        role: 'assistant',
        content: '',
        tool_calls: [call('todo'), call('ps')],
      },
      { role: 'tool', tool_call_id: 'ps', content: 'ps-ok' },
    ];
    // 模拟 deps.buildToolRoundMessages 追加了 assistant(todo) + tool(todo)
    const built = [
      ...base,
      {
        role: 'assistant',
        content: '',
        tool_calls: [call('todo', 'todo_write')],
      },
      { role: 'tool', tool_call_id: 'todo', content: 'todo-ok' },
    ];
    const merged = appendReplayResultsWithoutDuplicateAssistant(base, built, [
      'todo',
    ]);
    expect(merged.filter((m) => m.role === 'assistant')).toHaveLength(1);
    expect(
      merged.filter((m) => m.role === 'tool').map((m) => (m as M).tool_call_id)
    ).toEqual(['todo', 'ps']);
  });

  it('#2823 持久化 tool_result JSON 包裹还原为原始正文，已完成工具结果可读', () => {
    const rows: M[] = [
      { role: 'user', content: 'verify' },
      {
        role: 'assistant',
        content: '',
        metadata: {
          tool_calls: [call('ps', 'powershell'), call('todo', 'todo_write')],
        },
      },
      {
        role: 'tool',
        metadata: { toolCallId: 'ps' },
        content: JSON.stringify([
          {
            type: 'tool_result',
            value: '[OK]\nps-inline-ok\r\n',
            toolCallId: 'ps',
          },
        ]),
      },
      {
        role: 'tool',
        metadata: { toolCallId: 'todo' },
        content: JSON.stringify([
          {
            type: 'tool_result',
            value: '{"status":"awaiting_approval"}',
            toolCallId: 'todo',
          },
        ]),
      },
    ];
    const out = normalizeResumeApiMessages(
      sessionMessagesToApiMessages(rows as never),
      new Set(['todo'])
    );
    const tools = out.filter((m) => m.role === 'tool') as M[];
    expect(tools).toHaveLength(1);
    expect(tools[0].tool_call_id).toBe('ps');
    expect(tools[0].content).toBe('[OK]\nps-inline-ok\r\n');
  });

  it('reorderToolResultsByDeclaration 按 owner 声明顺序重排', () => {
    const out = reorderToolResultsByDeclaration([
      { role: 'assistant', tool_calls: [call('c1'), call('c2'), call('c3')] },
      { role: 'tool', tool_call_id: 'c3', content: '3' },
      { role: 'tool', tool_call_id: 'c1', content: '1' },
      { role: 'tool', tool_call_id: 'c2', content: '2' },
    ]);
    expect(out.map((m) => (m as M).tool_call_id ?? m.role)).toEqual([
      'assistant',
      'c1',
      'c2',
      'c3',
    ]);
  });
});
