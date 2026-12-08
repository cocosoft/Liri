/**
 * 2026-12-08：裸探索剥离的**防误删**回归。
 *
 * 真机 `session_mwimnz3w19d293532a`：一条 **0 工具调用**的最终回答里，
 * 「工程上的价值在于：有了幂等，你才敢放心地重试…」等 3 句被删除 —— 因为
 * 旧信号把正文常用词 `重试` 当作探索句。本用例钉住：
 *  - 正文常用词（重试 / 这说明 / 看起来 / 找到了）不再触发删除；
 *  - 真实过程旁白仍被剥离；
 *  - Markdown 结构行与"全删保护"不回退。
 */
import { describe, expect, it } from 'bun:test';

import { stripBareExploration } from '../../src/chat/services/bareExplorationStripper';

describe('stripBareExploration — 防误删正文', () => {
  it('正文中的常用词不得触发整句删除', () => {
    const body = [
      '网络超时后客户端不知道请求是否成功，重试就可能造成重复扣款。',
      '工程上的价值在于：有了幂等，你才敢放心地重试、补偿、回放消息。',
      '这说明幂等是重试安全的基础。',
      '看起来简单的规则背后有严格的状态机约束。',
      '我找到了问题的根因：状态机缺少终态校验。',
    ].join('\n\n');

    expect(stripBareExploration(body)).toBe(body);
  });

  it('真实过程旁白仍被剥离', () => {
    const content =
      '让我先看一下文件。读完了，改用 glob 继续定位。\n\n## 结论\n\n实现正确。';
    const out = stripBareExploration(content);

    expect(out).not.toContain('让我先看一下文件');
    expect(out).not.toContain('读完了');
    expect(out).toContain('实现正确');
  });

  it('Markdown 结构行保留（不判探索句）', () => {
    const content = '# 这说明\n\n- 重试是安全的\n\n正文结论。';
    expect(stripBareExploration(content)).toBe(content);
  });

  it('全部命中时保留原文（宁可漏过不可错杀）', () => {
    const content = '我先看一下文件。';
    expect(stripBareExploration(content)).toBe(content);
  });
});
