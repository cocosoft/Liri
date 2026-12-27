/**
 * Issue #1673：WikiLinter schema-mismatch 空白必填字段判定缺失。
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WikiLinter, defaultRules } from '@openliri/knowledge/lint/WikiLinter';

let wikiDir: string;

beforeEach(() => {
  wikiDir = mkdtempSync(join(tmpdir(), 'kb-wiki-blank-required-'));
  mkdirSync(join(wikiDir, '.schema'), { recursive: true });
  writeFileSync(
    join(wikiDir, '.schema', 'entities.yaml'),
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
    join(wikiDir, 'page.md'),
    '---\nkind: person\nname:\n---\nbody',
    'utf-8'
  );
  writeFileSync(
    join(wikiDir, 'ok.md'),
    '---\nkind: person\nname: Alice\n---\nbody',
    'utf-8'
  );
  writeFileSync(
    join(wikiDir, 'missing.md'),
    '---\nkind: person\n---\nbody',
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

describe('WikiLinter schema 必填空值', () => {
  it('空白必填字段报缺失；正常/缺 key 不回归', async () => {
    const rule = defaultRules.find((r) => r.name === 'schema-mismatch')!;
    const report = await new WikiLinter([rule]).run(wikiDir);
    const byFile = (file: string) =>
      report.results.filter((r) => r.file === file);

    expect(
      byFile('page.md').some((r) => r.message.includes('缺少必填字段 "name"'))
    ).toBe(true);
    expect(byFile('ok.md')).toEqual([]);
    expect(
      byFile('missing.md').some((r) =>
        r.message.includes('缺少必填字段 "name"')
      )
    ).toBe(true);
  });
});
