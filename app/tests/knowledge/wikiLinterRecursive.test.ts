/**
 * WikiLinter 递归扫描与 schema 定位回归（P1-13）
 */
import { describe, it, expect, beforeEach, afterEach } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WikiLinter } from '@openliri/knowledge/lint/WikiLinter';

let root: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'kb-wiki-linter-'));
});

afterEach(() => {
  try {
    rmSync(root, { recursive: true, force: true });
  } catch {
    // Windows：清理失败交给系统临时目录
  }
});

describe('WikiLinter 递归与 schema 定位', () => {
  it('递归检查 kind 子目录页面（missing-frontmatter）', async () => {
    mkdirSync(join(root, 'concept'), { recursive: true });
    writeFileSync(
      join(root, 'concept', 'nested.md'),
      '# 无 frontmatter',
      'utf-8'
    );

    const report = await new WikiLinter().run(root);

    expect(
      report.results.some(
        (r) => r.rule === 'missing-frontmatter' && r.file.includes('nested.md')
      )
    ).toBe(true);
  });

  it('从传入根目录的 .schema 读取实体定义并检查子目录页面', async () => {
    mkdirSync(join(root, 'concept'), { recursive: true });
    mkdirSync(join(root, '.schema'), { recursive: true });
    writeFileSync(
      join(root, '.schema', 'entities.yaml'),
      [
        'entities:',
        '  - kind: concept',
        '    displayName: 概念',
        '    fields:',
        '      summary:',
        '        type: string',
        '        required: true',
      ].join('\n'),
      'utf-8'
    );
    writeFileSync(
      join(root, 'concept', 'page.md'),
      '---\ntitle: 页面\nkind: concept\n---\n\n正文',
      'utf-8'
    );

    const report = await new WikiLinter().run(root);

    expect(
      report.results.some(
        (r) => r.rule === 'schema-mismatch' && r.file.includes('page.md')
      )
    ).toBe(true);
  });
});
