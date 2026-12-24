// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * 2026-12-24：正文被吞导致「回复突然中断」回归测试
 *
 * 真机 `trace_2026-12-23.jsonl` / `req_f8ec85610941`：
 * 模型在正文里解释协议时写了 `` `<think>` ``（反引号内联代码），其中没有配对的
 * `</think>`。旧实现把这条**举例文本**当成真的未闭合 think 块：
 *   - 流式层 `StreamingThinkScrubber` 进入 scrub 模式，后续 520 字被吞，
 *     `flush()` 在 scrub 模式返回空 → 尾部永久丢失（2092 字只剩 1572 字）；
 *   - 内容层 `stripThinkResponseTags` 的「未闭合 think 删到文末」规则同样命中。
 * 用户看到的就是「回复说到一半就断了」。
 *
 * 修复口径：Markdown 代码上下文（围栏代码块 / 行内代码）里的标签是举例文本，
 * 两处都不做协议处理，原样输出。
 */

import { describe, expect, test } from 'bun:test';
import { StreamingThinkScrubber } from '@openliri/service/streaming/scrubbers/StreamingThinkScrubber';

import { stripThinkResponseTags } from '../../src/chat/services/context/thinkTags';

function scrubStream(chunks: string[]): string {
  const s = new StreamingThinkScrubber();
  let out = '';
  for (const c of chunks) {
    out += s.scrub({ content: c, isComplete: false }).content;
  }
  out += s.flush();
  return out;
}

/** 按固定长度切片模拟 SSE 逐 delta 流 */
function scrubChunked(text: string, size: number): string {
  const chunks: string[] = [];
  for (let i = 0; i < text.length; i += size)
    chunks.push(text.slice(i, i + size));
  return scrubStream(chunks);
}

const BODY =
  '**6. 规则写了却在执行中没有生效**\n\n' +
  '系统提示里有「思考过程分离（强制标签格式）」，要求必须用 `<think>` / `<response>` 包裹。' +
  '事实是，这一会话的前几轮我都是直接输出正文，既没有加标签，也没有被纠正过。\n\n' +
  '## 如果只能改一条\n\n' +
  '**把 `recall_memory` 放回默认披露白名单。**';

describe('StreamingThinkScrubber — 代码上下文内的标签是举例文本', () => {
  test('行内代码 `<think>` 不触发 scrub，尾部正文不丢', () => {
    const out = scrubChunked(BODY, 7);

    expect(out).toBe(BODY);
    expect(out).toContain('如果只能改一条');
    expect(out).toContain('放回默认披露白名单');
  });

  test('单 chunk 整段输入同样不丢字', () => {
    expect(scrubStream([BODY])).toBe(BODY);
  });

  test('围栏代码块内的标签示例原样保留', () => {
    const raw =
      '格式长这样：\n\n```\n<think>内部推理</think>\n<response>回答</response>\n```\n\n以上就是全部。';
    expect(scrubChunked(raw, 5)).toBe(raw);
  });

  test('真 think 块（非代码上下文）仍被擦除，不回退', () => {
    const raw = '<think>内部推理草稿</think>最终回答';
    expect(scrubStream([raw])).toBe('最终回答');
  });

  test('代码片段结束后的真 think 块仍被擦除', () => {
    const raw = '标签写作 `<think>`。\n<think>真推理</think>正文。';
    expect(scrubStream([raw])).toBe('标签写作 `<think>`。\n正文。');
  });

  test('未闭合反引号不跨行失效（一行残留反引号不影响后续真 think 块）', () => {
    const raw = '这里有个孤立反引号 ` 没闭合\n<think>真推理</think>正文。';
    const out = scrubStream([raw]);
    expect(out).not.toContain('真推理');
    expect(out).toContain('正文。');
  });
});

describe('stripThinkResponseTags — 代码上下文内的标签是举例文本', () => {
  test('行内代码 `<think>` 不再删除其后全部正文', () => {
    const out = stripThinkResponseTags(BODY);

    expect(out).toContain('如果只能改一条');
    expect(out).toContain('`<think>`');
    expect(out.length).toBe(BODY.trim().length);
  });

  test('围栏代码块内的标签示例保留', () => {
    const raw = '```\n<think>示例</think>\n```\n\n结尾正文。';
    const out = stripThinkResponseTags(raw);
    expect(out).toContain('<think>示例</think>');
    expect(out).toContain('结尾正文。');
  });

  test('真 think 块（非代码上下文）仍被删除，不回退', () => {
    const out = stripThinkResponseTags('<think>内部推理</think>最终回答');
    expect(out).toBe('最终回答');
  });
});
