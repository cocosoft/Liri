/**
 * Issue #1583：WikiLinter.checkOrphanFiles 剥离代码块，避免示例链接遮蔽孤儿页。
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WikiLinter, defaultRules } from '@openliri/knowledge/lint/WikiLinter';

let wikiDir: string;

beforeEach(() => {
  wikiDir = mkdtempSync(join(tmpdir(), 'kb-wiki-orphan-code-'));
  writeFileSync(
    join(wikiDir, 'index.md'),
    ['# Index', '```md', '[[b]]', '```', '`[[c]]`', '[[d]]'].join('\n'),
    'utf-8'
  );
  for (const name of ['b', 'c', 'd']) {
    writeFileSync(
      join(wikiDir, `${name}.md`),
      `---\ntitle: ${name}\n---\nbody`,
      'utf-8'
    );
  }
});

afterEach(() => {
  try {
    rmSync(wikiDir, { recursive: true, force: true });
  } catch {
    // Windows 临时目录句柄释放滞后时交给系统清理
  }
});

describe('WikiLinter 孤儿检查代码块', () => {
  it('代码块/行内代码中的链接不算引用；真实引用不回归', async () => {
    const rule = defaultRules.find((r) => r.name === 'orphan-files')!;
    const report = await new WikiLinter([rule]).run(wikiDir);
    const orphans = report.results.map((r) => r.file).sort();
    expect(orphans).toEqual(['b.md', 'c.md']);
  });
});
