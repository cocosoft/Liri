/**
 * Issue #267：带 frontmatter 的 H1 文档不得误报缺少标题。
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
  home = mkdtempSync(join(tmpdir(), 'kb-linter-h1-'));
  setUserDataDirOverride(home);
  const root = join(home, 'knowledge');
  mkdirSync(root, { recursive: true });
  writeFileSync(
    join(root, 'with-h1.md'),
    '---\nsource: upload\n---\n\n# Real Title\n正文',
    'utf-8'
  );
  writeFileSync(
    join(root, 'no-title.md'),
    '---\nsource: upload\n---\n\n没有标题的正文',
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

describe('KnowledgeLinter frontmatter + H1 标题', () => {
  it('frontmatter 无 title 但 body 有 H1 不误报，无 H1 仍报错', async () => {
    const result = await new KnowledgeLinter().lintAll();
    const missing = result.issues.filter(
      (i) => i.category === 'structure' && i.message.includes('缺少标题')
    );
    expect(missing.some((i) => i.docPath === 'with-h1.md')).toBe(false);
    expect(missing.some((i) => i.docPath === 'no-title.md')).toBe(true);
  });
});
