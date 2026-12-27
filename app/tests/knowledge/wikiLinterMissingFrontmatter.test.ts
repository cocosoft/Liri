/**
 * Issue #1247：WikiLinter missing-frontmatter 严格校验首行与闭合分隔符。
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WikiLinter, defaultRules } from '@openliri/knowledge/lint/WikiLinter';

let wikiDir: string;

beforeEach(() => {
  wikiDir = mkdtempSync(join(tmpdir(), 'kb-wiki-frontmatter-'));
  writeFileSync(
    join(wikiDir, 'bad-unclosed.md'),
    '---\ntitle: Broken\nbody',
    'utf-8'
  );
  writeFileSync(join(wikiDir, 'bad-open.md'), '# No FM\nbody', 'utf-8');
  writeFileSync(
    join(wikiDir, 'bad-delim.md'),
    '---foo\ntitle: X\n---\nbody',
    'utf-8'
  );
  writeFileSync(
    join(wikiDir, 'good.md'),
    '---\ntitle: Good\n---\nbody',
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

describe('WikiLinter missing-frontmatter 严格校验', () => {
  it('未闭合/非标准首行均漏报修复，正常 frontmatter 不误报', async () => {
    const rule = defaultRules.find((r) => r.name === 'missing-frontmatter');
    expect(rule).toBeDefined();
    const linter = new WikiLinter([rule!]);
    const report = await linter.run(wikiDir);
    const byFile = (file: string) =>
      report.results.filter(
        (r) => r.rule === 'missing-frontmatter' && r.file === file
      );
    expect(byFile('bad-unclosed.md')).toHaveLength(1);
    expect(byFile('bad-unclosed.md')[0]?.message).toContain('未正确闭合');
    expect(byFile('bad-open.md')).toHaveLength(1);
    expect(byFile('bad-delim.md')).toHaveLength(1);
    expect(byFile('bad-delim.md')[0]?.message).toContain('缺少 frontmatter');
    expect(byFile('good.md')).toHaveLength(0);
  });
});
