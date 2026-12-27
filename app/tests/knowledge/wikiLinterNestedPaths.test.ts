/**
 * Issue #1430：WikiLinter 嵌套路径页面引用不被误报。
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WikiLinter, defaultRules } from '@openliri/knowledge/lint/WikiLinter';

let wikiDir: string;

beforeEach(() => {
  wikiDir = mkdtempSync(join(tmpdir(), 'kb-wiki-nested-'));
  mkdirSync(join(wikiDir, 'sub'), { recursive: true });
  writeFileSync(
    join(wikiDir, 'index.md'),
    '# Index\n[[sub/a|别名]] [[b]]',
    'utf-8'
  );
  writeFileSync(join(wikiDir, 'sub', 'a.md'), '# A', 'utf-8');
  writeFileSync(join(wikiDir, 'b.md'), '# B\n[[sub/a]]', 'utf-8');
  writeFileSync(join(wikiDir, 'orphan.md'), '# Orphan', 'utf-8');
});

afterEach(() => {
  try {
    rmSync(wikiDir, { recursive: true, force: true });
  } catch {
    // Windows 临时目录句柄释放滞后时交给系统清理
  }
});

describe('WikiLinter 嵌套路径引用', () => {
  it('[[sub/a]] 不误报断链/孤儿；真实缺失仍报断链', async () => {
    const brokenRule = defaultRules.find((r) => r.name === 'broken-links')!;
    const orphanRule = defaultRules.find((r) => r.name === 'orphan-files')!;
    const linter = new WikiLinter([brokenRule, orphanRule]);

    const report = await linter.run(wikiDir);
    const broken = report.results.filter((r) => r.rule === 'broken-links');
    expect(broken).toEqual([]);

    const orphans = report.results
      .filter((r) => r.rule === 'orphan-files')
      .map((r) => r.file);
    expect(orphans).toEqual(['orphan.md']);

    writeFileSync(
      join(wikiDir, 'b.md'),
      '# B\n[[sub/a]]\n[[missing]]',
      'utf-8'
    );
    const report2 = await linter.run(wikiDir);
    const broken2 = report2.results.filter((r) => r.rule === 'broken-links');
    expect(broken2).toHaveLength(1);
    expect(broken2[0]?.message).toContain('missing');
  });
});
