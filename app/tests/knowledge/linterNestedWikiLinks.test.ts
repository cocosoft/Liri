/**
 * Issue #254：KnowledgeLinter 断链检查支持当前文档目录相对链接。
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
  home = mkdtempSync(join(tmpdir(), 'kb-linter-links-'));
  setUserDataDirOverride(home);
  const root = join(home, 'knowledge');
  mkdirSync(join(root, 'sub'), { recursive: true });
  writeFileSync(
    join(root, 'sub', 'a.md'),
    '---\ntitle: A\n---\n\n# A\n[[b]] and [[missing]]',
    'utf-8'
  );
  writeFileSync(
    join(root, 'sub', 'b.md'),
    '---\ntitle: B\n---\n\n# B',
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

describe('KnowledgeLinter 嵌套相对 Wiki 链接', () => {
  it('同目录相对链接不误报，缺失目标仍报断链', async () => {
    const result = await new KnowledgeLinter().lintAll();
    const broken = result.issues.filter(
      (i) => i.category === 'broken_link' && i.docPath === join('sub', 'a.md')
    );
    expect(broken.some((i) => i.message.includes('[[missing]]'))).toBe(true);
    expect(broken.some((i) => i.message.includes('[[b]]'))).toBe(false);
  });
});
