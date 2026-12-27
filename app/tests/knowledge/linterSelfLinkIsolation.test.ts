/**
 * Issue #334：KnowledgeLinter 孤立文档检测不得把自引用算作入链。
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
  home = mkdtempSync(join(tmpdir(), 'kb-linter-selflink-'));
  setUserDataDirOverride(home);
  const root = join(home, 'knowledge');
  mkdirSync(root, { recursive: true });
  writeFileSync(
    join(root, 'a.md'),
    '---\ntitle: A\n---\n\n# A\n自引用 [[a]]',
    'utf-8'
  );
  writeFileSync(
    join(root, 'b.md'),
    '---\ntitle: B\n---\n\n# B\n无链接',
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

describe('KnowledgeLinter 自引用孤立检测', () => {
  it('仅自引用的文档仍报孤立，无链接文档也报孤立', async () => {
    const result = await new KnowledgeLinter().lintAll();
    const isolated = result.issues
      .filter((i) => i.category === 'isolation')
      .map((i) => i.docPath)
      .sort();
    expect(isolated).toEqual(['a.md', 'b.md']);
  });
});
