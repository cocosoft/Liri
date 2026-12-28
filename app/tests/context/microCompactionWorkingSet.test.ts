/**
 * 2026-12-07（会话 `session_mxd9pwvi7a66313739`）：微压缩必须保护当前工作集。
 *
 * 旧行为：`keepLatest` 默认 1 ⇒ 一旦进入 warn 阶段，除最后一条外的全部工具结果
 * 立即被清空，模型刚读到的内容随即丢失 → 同一文件重读 12 次。
 * 新口径：默认保留最近 8 条；不可压缩工具的结果永不清除。
 *
 * 2026-12-19（会话 `session_mxu061med045fd3b45`）：**小型高信息密度结果（早期探针/错误回执/写确认）
 * 永不清除** —— 否则 26 次低收益微压缩把 206 字的 `docx MISSING...` 探针结果清掉，
 * 模型重造依赖 `python-docx` 的脚本并连续失败。
 */
import { describe, expect, it } from 'bun:test';

import {
  applyMicroCompaction,
  PROTECTED_SMALL_RESULT_CHARS,
  pruneToolResultText,
  TOOL_RESULT_PRUNE_HEAD_CHARS,
  TOOL_RESULT_PRUNE_MARKER,
  TOOL_RESULT_PRUNE_TAIL_CHARS,
  TOOL_RESULT_PRUNE_THRESHOLD_CHARS,
} from '@modules/context-engine/compaction/MicroCompactionEngine';

const CLEARED = TOOL_RESULT_PRUNE_MARKER;
const BIG = 'x'.repeat(TOOL_RESULT_PRUNE_THRESHOLD_CHARS + 100);

function expectPrunedContent(content: string): void {
  expect(content).toContain(TOOL_RESULT_PRUNE_MARKER);
  expect(Array.from(content).length).toBeLessThanOrEqual(
    TOOL_RESULT_PRUNE_THRESHOLD_CHARS
  );
}

function buildMessages(
  toolNames: string[],
  contentFor: (name: string, index: number) => string = (_n, i) => `${BIG}-${i}`
): unknown[] {
  const assistant = {
    role: 'assistant',
    content: '',
    tool_calls: toolNames.map((name, i) => ({
      id: `c${i}`,
      function: { name },
    })),
  };
  const results = toolNames.map((name, i) => ({
    role: 'tool',
    tool_call_id: `c${i}`,
    content: contentFor(name, i),
  }));
  return [assistant, ...results];
}

function contentsOf(out: ReturnType<typeof applyMicroCompaction>): string[] {
  return (out.messages as Array<{ content?: string }>)
    .slice(1)
    .map((m) => m.content ?? '');
}

describe('微压缩：保留最近 N 条工作集', () => {
  it('默认保留最近 8 条；更早的可压缩结果才被清除', () => {
    const names = ['ask_user_question', ...Array(11).fill('file_read')];
    const out = applyMicroCompaction({
      messages: buildMessages(names) as never,
    });
    const contents = contentsOf(out);

    // 第 0 条不可压缩（ask_user_question）⇒ 即使很旧也保留
    expect(contents[0]).toBe(`${BIG}-0`);
    // 第 1~3 条超出最近 8 条窗口 ⇒ 保头尾裁剪
    for (let i = 1; i <= 3; i++) expectPrunedContent(contents[i]);
    // 最近 8 条（4~11）原样保留
    for (let i = 4; i <= 11; i++) expect(contents[i]).toBe(`${BIG}-${i}`);
    expect(out.rewritten).toBe(3);
    expect(out.applied).toBe(true);
    expect(out.protectedCount).toBe(0);
  });

  it('keepLatest 可显式覆盖（3 ⇒ 只保留最后 3 条）', () => {
    const names = Array(7).fill('grep');
    const out = applyMicroCompaction({
      messages: buildMessages(names) as never,
      keepLatest: 3,
    });
    const contents = contentsOf(out);
    for (let i = 0; i < 4; i++) expectPrunedContent(contents[i]);
    for (let i = 4; i < 7; i++) expect(contents[i]).toBe(`${BIG}-${i}`);
  });

  it('结果不足 keepLatest ⇒ 不改写（applied=false）', () => {
    const out = applyMicroCompaction({
      messages: buildMessages(['file_read']) as never,
    });
    expect(out.applied).toBe(false);
    expect(out.rewritten).toBe(0);
    expect(out.protectedCount).toBe(0);
  });
});

describe('微压缩：保护小型高信息密度结果（含早期探针）', () => {
  it('早期探针结果（小内容）永不清除，即使远早于工作集窗口', () => {
    const probe = 'docx MISSING\npptx OK\nfitz MISSING\npypdf OK';
    const names = ['bash', ...Array(10).fill('file_read')];
    const out = applyMicroCompaction({
      messages: buildMessages(names, (_name, i) =>
        i === 0 ? probe : `${BIG}-${i}`
      ) as never,
    });
    const contents = contentsOf(out);

    // 探针在窗口外但属于小结果 ⇒ 保留
    expect(contents[0]).toBe(probe);
    expect(out.protectedCount).toBe(1);
    // 其它大结果仍按工作集窗口正常保头尾裁剪
    expectPrunedContent(contents[1]);
    expectPrunedContent(contents[2]);
    expect(out.rewritten).toBe(2);
    expect(out.applied).toBe(true);
  });

  it('窗口外候选全是小结果 ⇒ applied=false 且 protectedCount>0（不能假装压缩）', () => {
    const names = ['bash', 'bash', ...Array(8).fill('grep')];
    const out = applyMicroCompaction({
      messages: buildMessages(names, (_name, i) =>
        i < 2 ? `probe-${i}` : `${BIG}-${i}`
      ) as never,
    });
    expect(out.applied).toBe(false);
    expect(out.rewritten).toBe(0);
    expect(out.protectedCount).toBe(2);
    expect(contentsOf(out).slice(0, 2)).toEqual(['probe-0', 'probe-1']);
  });

  it('keepSmallChars=0 关闭小结果保护，但未超裁剪阈值的 probe 仍保留（不丢事实）', () => {
    const names = ['bash', ...Array(10).fill('file_read')];
    const out = applyMicroCompaction({
      messages: buildMessages(names, (_name, i) =>
        i === 0 ? 'probe' : `${BIG}-${i}`
      ) as never,
      keepSmallChars: 0,
    });
    expect(contentsOf(out)[0]).toBe('probe');
    expect(out.protectedCount).toBe(1);
  });
});

describe('工具结果保头尾裁剪（DSH compaction-tool-result-pruner 对齐）', () => {
  it('超过阈值裁剪为 head + marker + tail，按 code point 截断 emoji 不拆代理对', () => {
    const content = 'H'.repeat(5000) + 'M'.repeat(2000) + 'T'.repeat(2000);
    const result = pruneToolResultText(content);
    expect(result.pruned).toBe(true);
    expect(result.content).toBe(
      'H'.repeat(TOOL_RESULT_PRUNE_HEAD_CHARS) +
        TOOL_RESULT_PRUNE_MARKER +
        'T'.repeat(TOOL_RESULT_PRUNE_TAIL_CHARS)
    );
    expect(Array.from(result.content).length).toBeLessThanOrEqual(
      TOOL_RESULT_PRUNE_THRESHOLD_CHARS
    );

    const emoji = '😀'.repeat(9000);
    const emojiResult = pruneToolResultText(emoji);
    expect(emojiResult.pruned).toBe(true);
    expect(emojiResult.content).toBe(
      '😀'.repeat(TOOL_RESULT_PRUNE_HEAD_CHARS) +
        TOOL_RESULT_PRUNE_MARKER +
        '😀'.repeat(TOOL_RESULT_PRUNE_TAIL_CHARS)
    );
    // 不应出现被拆开的 UTF-16 代理项
    expect(emojiResult.content.includes('\uFFFD')).toBe(false);
  });

  it('未超阈值不改写；已裁剪结果幂等；非法预算抛错', () => {
    const short = 'y'.repeat(TOOL_RESULT_PRUNE_THRESHOLD_CHARS);
    expect(pruneToolResultText(short)).toEqual({
      content: short,
      pruned: false,
    });
    const first = pruneToolResultText(
      'z'.repeat(TOOL_RESULT_PRUNE_THRESHOLD_CHARS + 500)
    );
    expect(first.pruned).toBe(true);
    const again = pruneToolResultText(first.content);
    expect(again).toEqual({ content: first.content, pruned: false });

    expect(() =>
      pruneToolResultText('x'.repeat(100), {
        thresholdChars: 100,
        headChars: 90,
        tailChars: 20,
      })
    ).toThrow();
    expect(() =>
      pruneToolResultText('x'.repeat(100), {
        headChars: -1,
      })
    ).toThrow();
  });
});
