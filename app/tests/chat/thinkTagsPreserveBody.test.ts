/**
 * 2026-12-08：`ensureThinkResponseTags` 不得删除正文前缀。
 *
 * 真机 `session_mwimnz3w19d293532a`：正文以「我先在代码库里实际查一下。」开头、
 * 后接 Markdown 标题；旧实现把标题前的整段包成 `<think>` 并删除，导致
 * 「是的，而且不止是…这比一般的…要深一层。」这类实质正文消失。
 */
import { describe, expect, it } from 'bun:test';

import {
  ensureThinkResponseTags,
  stripThinkResponseTags,
} from '../../src/chat/services/context/thinkTags';

/** 与落盘链路同序：先补标签，再剥标签 */
function normalize(raw: string): string {
  return stripThinkResponseTags(ensureThinkResponseTags(raw));
}

describe('ensureThinkResponseTags — 正文前缀保留', () => {
  it('规划语言前缀 + Markdown 标题：前缀正文不被当作 think 删除', () => {
    const raw =
      '我先在代码库里实际查一下。是的，而且不止是"大量使用"——这比一般的接口加幂等键要深一层。\n\n## 一、量级\n\n正文。';
    const out = normalize(raw);

    expect(out).toContain('是的，而且不止是');
    expect(out).toContain('## 一、量级');
  });

  it('显式 <think> 块仍被删除（真推理不展示）', () => {
    const out = normalize(
      '<think>内部推理</think>\n<response>最终回答</response>'
    );

    expect(out).not.toContain('内部推理');
    expect(out).toBe('最终回答');
  });

  it('无标签正文零改动', () => {
    const raw = '好的，结论如下。\n\n## 结论\n\n实现正确。';
    expect(normalize(raw)).toBe(raw);
  });
});
