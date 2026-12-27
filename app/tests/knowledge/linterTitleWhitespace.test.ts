/**
 * Issue #1589：KnowledgeLinter 结构检查仅接受非空字符串标题。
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
  home = mkdtempSync(join(tmpdir(), 'kb-linter-title-'));
  setUserDataDirOverride(home);
  const knowledgeDir = join(home, 'knowledge');
  mkdirSync(knowledgeDir, { recursive: true });
  writeFileSync(
    join(knowledgeDir, 'a.md'),
    '---\ntitle: "   "\n---\nbody',
    'utf-8'
  );
  writeFileSync(
    join(knowledgeDir, 'b.md'),
    '---\ntitle: T\n---\nbody',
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

describe('KnowledgeLinter 标题有效性', () => {
  it('空白 title 漏报修复；正常标题不回归', async () => {
    const result = await new KnowledgeLinter().lintAll();
    const missing = (docPath: string) =>
      result.issues.some(
        (i) =>
          i.category === 'structure' &&
          i.docPath === docPath &&
          i.message.includes('缺少标题')
      );
    expect(missing('a.md')).toBe(true);
    expect(missing('b.md')).toBe(false);
  });
});
