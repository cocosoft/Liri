/**
 * Issue #193：KnowledgeLinter 不应扫描 raw/隐藏/回收站/快照目录。
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  getUserDataDirOverride,
  setUserDataDirOverride,
} from '@openliri/infra/environment';
import { KnowledgeLinter } from '@openliri/knowledge/KnowledgeLinter';

let home: string;
let previousOverride: string | null;

beforeEach(() => {
  previousOverride = getUserDataDirOverride();
  home = mkdtempSync(join(tmpdir(), 'kb-linter-scope-'));
  setUserDataDirOverride(home);
  const root = join(home, 'knowledge');
  for (const dir of [
    'real',
    'raw',
    '.knowledge-trash',
    '.knowledge-snapshots/a',
    '.hidden',
    'domains/finance/wiki',
  ]) {
    mkdirSync(join(root, dir), { recursive: true });
  }
  writeFileSync(
    join(root, 'real', 'a.md'),
    '---\ntitle: Real Doc\n---\n\n# Real\n正文',
    'utf-8'
  );
  // 缺 title/正文为空，若被扫描会产生 structure issue
  writeFileSync(join(root, 'raw', 'source.md'), 'no title', 'utf-8');
  writeFileSync(join(root, '.knowledge-trash', 'old.md'), 'no title', 'utf-8');
  writeFileSync(
    join(root, '.knowledge-snapshots', 'a', 'snapshot_x.md'),
    'no title',
    'utf-8'
  );
  writeFileSync(join(root, '.hidden', 'x.md'), 'no title', 'utf-8');
  writeFileSync(
    join(root, 'domains', 'finance', 'wiki', 'fin.md'),
    '---\ntitle: Fin Doc\n---\n\n# Fin\n域正文',
    'utf-8'
  );
});

afterEach(() => {
  setUserDataDirOverride(previousOverride);
  try {
    rmSync(home, { recursive: true, force: true });
  } catch {
    // Windows 临时目录句柄释放滞后时交给系统清理
  }
});

describe('KnowledgeLinter 扫描范围', () => {
  it('只统计真实知识文档，跳过 raw/隐藏/回收站/快照', async () => {
    const result = await new KnowledgeLinter().lintAll();

    expect(result.totalDocs).toBe(2);
    expect(
      result.issues.some(
        (i) =>
          i.docPath.startsWith('raw') ||
          i.docPath.includes('.knowledge-') ||
          i.docPath.includes('.hidden')
      )
    ).toBe(false);
  });
});
