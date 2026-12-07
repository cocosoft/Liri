/**
 * 2026-12-07（会话 `session_mxd9pwvi7a66313739`）：微压缩必须保护当前工作集。
 *
 * 旧行为：`keepLatest` 默认 1 ⇒ 一旦进入 warn 阶段，除最后一条外的全部工具结果
 * 立即被清空，模型刚读到的内容随即丢失 → 同一文件重读 12 次。
 * 新口径：默认保留最近 8 条；不可压缩工具的结果永不清除。
 */
import { describe, expect, it } from 'bun:test';

import { applyMicroCompaction } from '../../src/context/compaction/MicroCompactionEngine.js';

const CLEARED = '[Old tool result content cleared]';

function buildMessages(toolNames: string[]): unknown[] {
  const assistant = {
    role: 'assistant',
    content: '',
    tool_calls: toolNames.map((name, i) => ({
      id: `c${i}`,
      function: { name },
    })),
  };
  const results = toolNames.map((_, i) => ({
    role: 'tool',
    tool_call_id: `c${i}`,
    content: `content-${i}`,
  }));
  return [assistant, ...results];
}

describe('微压缩：保留最近 N 条工作集', () => {
  it('默认保留最近 8 条；更早的可压缩结果才被清除', () => {
    const names = ['ask_user_question', ...Array(11).fill('file_read')];
    const out = applyMicroCompaction({
      messages: buildMessages(names) as never,
    });
    const contents = (out.messages as Array<{ content?: string }>)
      .slice(1)
      .map((m) => m.content);

    // 第 0 条不可压缩（ask_user_question）⇒ 即使很旧也保留
    expect(contents[0]).toBe('content-0');
    // 第 1~3 条超出最近 8 条窗口 ⇒ 清除
    for (let i = 1; i <= 3; i++) expect(contents[i]).toBe(CLEARED);
    // 最近 8 条（4~11）原样保留
    for (let i = 4; i <= 11; i++) expect(contents[i]).toBe(`content-${i}`);
    expect(out.rewritten).toBe(3);
    expect(out.applied).toBe(true);
  });

  it('keepLatest 可显式覆盖（3 ⇒ 只保留最后 3 条）', () => {
    const names = Array(7).fill('grep');
    const out = applyMicroCompaction({
      messages: buildMessages(names) as never,
      keepLatest: 3,
    });
    const contents = (out.messages as Array<{ content?: string }>)
      .slice(1)
      .map((m) => m.content);
    for (let i = 0; i < 4; i++) expect(contents[i]).toBe(CLEARED);
    for (let i = 4; i < 7; i++) expect(contents[i]).toBe(`content-${i}`);
  });

  it('结果不足 keepLatest ⇒ 不改写（applied=false）', () => {
    const out = applyMicroCompaction({
      messages: buildMessages(['file_read']) as never,
    });
    expect(out.applied).toBe(false);
    expect(out.rewritten).toBe(0);
  });
});
