import { describe, it, expect } from 'bun:test';
import { ProjectContextService } from '@modules/project/ProjectContextService';

describe('ProjectContextService.parseLines — Markdown 代码围栏', () => {
  it('忽略 ``` 代码围栏内的列表、纯文本与标题行', () => {
    const entries = ProjectContextService.parseLines([
      '## A',
      '### [goal] g',
      '```ts',
      '- not a rule',
      'plain code line',
      '## fake-domain',
      '### [scope] fake-scope',
      '```',
      '- real constraint',
    ]);

    expect(entries).toEqual([
      { type: 'goal', content: 'g', domain: 'A', line: 2 },
      {
        type: 'constraint',
        content: 'real constraint',
        domain: 'A',
        line: 9,
      },
    ]);
  });

  it('~~~ 围栏同样跳过代码块内列表/纯文本/标题行', () => {
    const entries = ProjectContextService.parseLines([
      '## A',
      '### [goal] g',
      '~~~ts',
      '- not a rule',
      'plain code line',
      '## fake-domain',
      '### [scope] fake-scope',
      '~~~',
      '- real constraint',
    ]);

    expect(entries).toEqual([
      { type: 'goal', content: 'g', domain: 'A', line: 2 },
      {
        type: 'constraint',
        content: 'real constraint',
        domain: 'A',
        line: 9,
      },
    ]);
  });

  it('未闭合代码围栏后的内容也按代码块忽略', () => {
    const entries = ProjectContextService.parseLines([
      '### [goal] visible',
      '```',
      'ignored text',
      '- ignored bullet',
    ]);

    expect(entries).toEqual([
      { type: 'goal', content: 'visible', domain: undefined, line: 1 },
    ]);
  });
});

describe('ProjectContextService.serializeToLines — domain round-trip', () => {
  it('无 domain 条目序列化后不被归入前一个 ## 域', () => {
    const entries = [
      { type: 'goal' as const, content: 'g', domain: 'A', line: 1 },
      { type: 'constraint' as const, content: 'c', domain: undefined, line: 2 },
    ];
    const lines = ProjectContextService.serializeToLines(entries);
    const parsed = ProjectContextService.parseLines(lines);

    expect(parsed.find((e) => e.content === 'c')?.domain).toBeUndefined();
    expect(parsed.find((e) => e.content === 'g')?.domain).toBe('A');
  });

  it('内容/域名中的换行归一化为单行，不拆分类型', () => {
    const lines = ProjectContextService.serializeToLines([
      {
        type: 'goal' as const,
        content: '第一行\r\n第二行\n第三行',
        domain: 'A\nB',
        line: 1,
      },
    ]);
    const parsed = ProjectContextService.parseLines(lines);

    expect(parsed).toHaveLength(1);
    expect(parsed[0]).toMatchObject({
      type: 'goal',
      content: '第一行 第二行 第三行',
      domain: 'A B',
    });
  });

  it('保留多个域及域内类型排序', () => {
    const lines = ProjectContextService.serializeToLines([
      { type: 'scope' as const, content: 's', domain: 'A', line: 1 },
      { type: 'goal' as const, content: 'g', domain: 'A', line: 2 },
      { type: 'knowledge' as const, content: 'k', domain: 'B', line: 3 },
    ]);
    const parsed = ProjectContextService.parseLines(lines);

    expect(parsed.map((e) => [e.domain, e.type, e.content])).toEqual([
      ['A', 'goal', 'g'],
      ['A', 'scope', 's'],
      ['B', 'knowledge', 'k'],
    ]);
  });
});
