/**
 * 会话洞察提取质量回归（issue #2726）
 * 真实长会话中的 Markdown 表格 / 引用 / 代码块 / 源码行 / tool 输出不得混入洞察条目。
 */
import { describe, expect, it } from 'bun:test';
import { insightsEngine } from '@openliri/infra/analytics';

describe('insights extraction quality (#2726)', () => {
  it('filters table/quote/code/tool noise and keeps real facts/decisions/questions', () => {
    const result = insightsEngine.extract([
      { role: 'user', content: '是否需要继续？请给结论。' },
      {
        role: 'assistant',
        content: [
          '结论：旧接口需要保留一个版本。',
          '决定：采用方案 B 进行迁移。',
          '| # | 缺陷 | 证据 |',
          '| --- | --- | --- |',
          '| 影响 |',
          '> repeat 达标任务运行中暂停结束保持 paused [5001',
          '```ts',
          'const restartAlwaysOnForNewLimits = () => { return 1; };',
          '```',
          'alwaysOnSupport.ts:332: void restartAlwaysOnForNewLimits().catch((error: unknown) => {',
          '（共 11 条，按影响排序）',
          '决定：继续 / /goal / 先收尾”，可上一轮我已经把结论和待办都交付完了。**建议**：...',
          '结论：位到行——整套下来不需要“猜”，结论都有出处',
          '决定：位到行——整套下来不需要“猜”，结论都有出处',
        ].join('\n'),
      },
      {
        role: 'tool',
        content: '结论：工具输出不应进入洞察。决定：错误决定。是否需要继续？',
      },
    ]);

    const all = [
      ...result.keyFacts,
      ...result.decisions,
      ...result.pendingQuestions,
    ];
    expect(all.join('\n')).not.toContain('| # | 缺陷 | 证据 |');
    expect(all.join('\n')).not.toContain('repeat 达标');
    expect(all.join('\n')).not.toContain('alwaysOnSupport.ts:332');
    expect(all.join('\n')).not.toContain('const restartAlwaysOn');
    expect(all.join('\n')).not.toContain('工具输出不应进入洞察');
    expect(all.join('\n')).not.toContain('错误决定');
    expect(all.join('\n')).not.toContain('继续 / /goal');
    expect(all.join('\n')).not.toContain('位到行');
    expect(all.join('\n')).not.toContain('吗？');

    expect(result.keyFacts.join('\n')).toContain('旧接口需要保留一个版本');
    expect(result.decisions.join('\n')).toContain('采用方案 B 进行迁移');
    expect(result.pendingQuestions.join('\n')).toContain('是否需要继续');
    expect(result.summary).not.toContain('句省略');
    expect(result.summary).not.toContain('alwaysOnSupport.ts:332');
    expect(result.summary).not.toContain('| # |');
  });

  it('long conversation summary is bounded and does not use raw sentence-omission marker', () => {
    const content = Array.from(
      { length: 200 },
      (_, i) => `这是第 ${i + 1} 条正常会话结论，用于验证摘要不会硬截断成省略计数。`,
    ).join('\n');
    const result = insightsEngine.extract([
      { role: 'assistant', content },
    ]);
    expect(result.summary.length).toBeLessThanOrEqual(500);
    expect(result.summary).not.toContain('句省略');
  });
});
