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
