/**
 * WikiLinter 相对路径 wiki 链接解析回归（issue #2522）。
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WikiLinter, defaultRules } from '@openliri/knowledge/lint/WikiLinter';

let wikiDir: string;

beforeEach(() => {
  wikiDir = mkdtempSync(join(tmpdir(), 'kb-wiki-rel-links-'));
  mkdirSync(join(wikiDir, 'sub'), { recursive: true });
  writeFileSync(join(wikiDir, 'b.md'), '# B', 'utf-8');
  writeFileSync(
    join(wikiDir, 'sub', 'a.md'),
    '# A\n[[../b]] [[./c]] [[missing-rel]]',
    'utf-8'
  );
  writeFileSync(join(wikiDir, 'sub', 'c.md'), '# C', 'utf-8');
});

afterEach(() => {
  try {
    rmSync(wikiDir, { recursive: true, force: true });
  } catch {
    // Windows 临时目录句柄释放滞后交给系统清理
  }
});

describe('WikiLinter 相对链接（issue #2522）', () => {
  it('../ 与 ./ 相对链接不误报，真实不存在仍报错', async () => {
    const rule = defaultRules.find((r) => r.name === 'broken-links')!;
    const report = await new WikiLinter([rule]).run(wikiDir);
    const broken = report.results.filter((r) => r.rule === 'broken-links');

    expect(broken).toHaveLength(1);
    expect(broken[0]?.message).toContain('missing-rel');
    expect(broken.some((r) => r.message.includes('../b'))).toBe(false);
    expect(broken.some((r) => r.message.includes('./c'))).toBe(false);
  });
});
