/**
 * KnowledgeLinter 不检查系统 index.md/log.md 回归（issue #2225）。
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
  home = mkdtempSync(join(tmpdir(), 'kb-linter-system-'));
  setUserDataDirOverride(home);
  const root = join(home, 'knowledge');
  mkdirSync(root, { recursive: true });
  writeFileSync(
    join(root, 'a.md'),
    '---\ntitle: A\n---\n\n# A\n正文内容',
    'utf-8'
  );
  writeFileSync(join(root, 'index.md'), '', 'utf-8');
  writeFileSync(join(root, 'log.md'), '', 'utf-8');
});

afterEach(() => {
  setUserDataDirOverride(previousOverride);
  try {
    rmSync(home, { recursive: true, force: true });
  } catch {
    // Windows 句柄释放滞后交给系统清理
  }
});

describe('KnowledgeLinter 系统文件排除（issue #2225）', () => {
  it('index.md/log.md 不计入 totalDocs 且不产生伪问题', async () => {
    const result = await new KnowledgeLinter().lintAll();
    expect(result.totalDocs).toBe(1);
    expect(
      result.issues.some(
        (i) => i.docPath === 'index.md' || i.docPath === 'log.md'
      )
    ).toBe(false);
  });
});
