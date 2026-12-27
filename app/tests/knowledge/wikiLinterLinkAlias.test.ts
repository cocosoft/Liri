/**
 * Issue #1241：WikiLinter broken-links 解析 [[目标|别名]]/[[目标#锚点]]。
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WikiLinter, defaultRules } from '@openliri/knowledge/lint/WikiLinter';

let wikiDir: string;

beforeEach(() => {
  wikiDir = mkdtempSync(join(tmpdir(), 'kb-wiki-link-alias-'));
  writeFileSync(join(wikiDir, 'index.md'), '# Index\n[[a]]', 'utf-8');
  writeFileSync(
    join(wikiDir, 'a.md'),
    '# A\n[[b|显示名]] [[b#section]] [[b#section|别名]]',
    'utf-8'
  );
  writeFileSync(join(wikiDir, 'b.md'), '# B', 'utf-8');
});

afterEach(() => {
  try {
    rmSync(wikiDir, { recursive: true, force: true });
  } catch {
    // Windows 临时目录句柄释放滞后时交给系统清理
  }
});

describe('WikiLinter 断链别名/锚点解析', () => {
  it('别名与锚点不误报；真实断链仍报告', async () => {
    const brokenRule = defaultRules.find((r) => r.name === 'broken-links');
    expect(brokenRule).toBeDefined();
    const linter = new WikiLinter([brokenRule!]);

    const clean = await linter.run(wikiDir);
    const cleanBroken = clean.results.filter((r) => r.rule === 'broken-links');
    expect(cleanBroken).toEqual([]);

    writeFileSync(join(wikiDir, 'c.md'), '# C\n[[missing]]', 'utf-8');
    const report = await linter.run(wikiDir);
    const broken = report.results.filter((r) => r.rule === 'broken-links');
    expect(broken).toHaveLength(1);
    expect(broken[0]?.message).toContain('missing');
  });
});
