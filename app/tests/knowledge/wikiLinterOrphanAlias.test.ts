/**
 * Issue #1262：WikiLinter orphan-files 识别 index 的别名/锚点引用。
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WikiLinter, defaultRules } from '@openliri/knowledge/lint/WikiLinter';

let wikiDir: string;

beforeEach(() => {
  wikiDir = mkdtempSync(join(tmpdir(), 'kb-wiki-orphan-alias-'));
  writeFileSync(
    join(wikiDir, 'index.md'),
    '# Index\n[[a|别名]] [[a#section]]',
    'utf-8'
  );
  writeFileSync(join(wikiDir, 'a.md'), '# A', 'utf-8');
  writeFileSync(join(wikiDir, 'b.md'), '# B', 'utf-8');
});

afterEach(() => {
  try {
    rmSync(wikiDir, { recursive: true, force: true });
  } catch {
    // Windows 临时目录句柄释放滞后时交给系统清理
  }
});

describe('WikiLinter orphan-files 别名/锚点引用', () => {
  it('被别名/锚点引用的页面不报孤儿，未引用页面仍报告', async () => {
    const rule = defaultRules.find((r) => r.name === 'orphan-files');
    expect(rule).toBeDefined();
    const linter = new WikiLinter([rule!]);

    const report = await linter.run(wikiDir);
    const orphans = report.results
      .filter((r) => r.rule === 'orphan-files')
      .map((r) => r.file);
    expect(orphans).toEqual(['b.md']);

    writeFileSync(
      join(wikiDir, 'index.md'),
      '# Index\n[[a|别名]] [[a#section]] [[b]]',
      'utf-8'
    );
    const report2 = await linter.run(wikiDir);
    expect(
      report2.results.filter((r) => r.rule === 'orphan-files')
    ).toHaveLength(0);
  });
});
