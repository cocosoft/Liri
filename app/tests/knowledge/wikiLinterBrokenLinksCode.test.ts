/**
 * Issue #1263：WikiLinter broken-links 忽略代码块/行内代码中的示例链接。
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WikiLinter, defaultRules } from '@openliri/knowledge/lint/WikiLinter';

let wikiDir: string;

beforeEach(() => {
  wikiDir = mkdtempSync(join(tmpdir(), 'kb-wiki-broken-code-'));
  writeFileSync(join(wikiDir, 'b.md'), '# B', 'utf-8');
  writeFileSync(
    join(wikiDir, 'a.md'),
    [
      '# A',
      '```md',
      '[[missing-fenced]]',
      '```',
      '行内 `[[missing-inline]]` 示例',
      '真实断链 [[real-missing]]',
      '合法引用 [[b|别名]]',
    ].join('\n'),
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

describe('WikiLinter broken-links 代码块处理', () => {
  it('代码块/行内代码链接不误报，真实断链仍报告', async () => {
    const rule = defaultRules.find((r) => r.name === 'broken-links');
    expect(rule).toBeDefined();
    const linter = new WikiLinter([rule!]);
    const report = await linter.run(wikiDir);
    const broken = report.results.filter((r) => r.rule === 'broken-links');
    expect(broken).toHaveLength(1);
    expect(broken[0]?.message).toContain('real-missing');
    expect(broken[0]?.message).not.toContain('missing-fenced');
    expect(broken[0]?.message).not.toContain('missing-inline');
  });
});
