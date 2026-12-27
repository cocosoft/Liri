/**
 * Issue #1281：WikiLinter schema-mismatch 按行解析 frontmatter 闭合分隔符。
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WikiLinter, defaultRules } from '@openliri/knowledge/lint/WikiLinter';

let wikiDir: string;

beforeEach(() => {
  wikiDir = mkdtempSync(join(tmpdir(), 'kb-wiki-schema-fm-'));
  const schemaDir = join(wikiDir, '.schema');
  mkdirSync(schemaDir, { recursive: true });
  writeFileSync(
    join(schemaDir, 'entities.yaml'),
    [
      'entities:',
      '  - kind: person',
      '    displayName: 人物',
      '    fields:',
      '      name:',
      '        required: true',
    ].join('\n'),
    'utf-8'
  );
  writeFileSync(
    join(wikiDir, 'good.md'),
    [
      '---',
      'kind: person',
      'description: a---b',
      'name: Alice',
      '---',
      '',
      'body',
    ].join('\n'),
    'utf-8'
  );
  writeFileSync(
    join(wikiDir, 'missing.md'),
    ['---', 'kind: person', 'description: x', '---', '', 'body'].join('\n'),
    'utf-8'
  );
  writeFileSync(
    join(wikiDir, 'unknown.md'),
    ['---', 'kind: unknown', 'name: U', '---', '', 'body'].join('\n'),
    'utf-8'
  );
});

afterEach(() => {
  try {
    rmSync(wikiDir, { recursive: true, force: true });
  } catch {
    // Windows 临时目录句柄释放滞后时交给系统清理
  }
});

describe('WikiLinter schema frontmatter 解析', () => {
  it('字段值含 --- 不截断闭合边界，缺字段/未知 kind 仍报错', async () => {
    const rule = defaultRules.find((r) => r.name === 'schema-mismatch');
    expect(rule).toBeDefined();
    const linter = new WikiLinter([rule!]);
    const report = await linter.run(wikiDir);
    const byFile = (file: string) =>
      report.results.filter(
        (r) => r.rule === 'schema-mismatch' && r.file === file
      );
    expect(byFile('good.md')).toEqual([]);
    expect(byFile('missing.md')).toHaveLength(1);
    expect(byFile('missing.md')[0]?.message).toContain('name');
    expect(byFile('unknown.md')).toHaveLength(1);
    expect(byFile('unknown.md')[0]?.message).toContain('未在');
  });
});
