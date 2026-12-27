/**
 * Issue #647：Linter 不应把代码块/行内代码中的 [[链接]] 当作断链。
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
  home = mkdtempSync(join(tmpdir(), 'kb-linter-code-links-'));
  setUserDataDirOverride(home);
  const root = join(home, 'knowledge');
  mkdirSync(root, { recursive: true });
  writeFileSync(
    join(root, 'a.md'),
    [
      '# A',
      '',
      '```',
      '[[missing-code]]',
      '```',
      '',
      '`[[inline-missing]]`',
      '',
      'real [[real-missing]]',
    ].join('\n'),
    'utf-8'
  );
  writeFileSync(
    join(root, 'b.md'),
    '---\ntitle: B\n---\n\n# B\nnormal docs',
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

describe('KnowledgeLinter 代码区域 Wiki 链接', () => {
  it('仅报告正文真实断链，忽略代码块/行内代码示例', async () => {
    const result = await new KnowledgeLinter().lintAll();
    const broken = result.issues
      .filter((i) => i.category === 'broken_link')
      .map((i) => i.message);
    expect(broken).toHaveLength(1);
    expect(broken[0]).toContain('real-missing');
  });
});
