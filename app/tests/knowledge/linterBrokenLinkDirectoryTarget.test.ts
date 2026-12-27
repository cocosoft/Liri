/**
 * Issue #780：Wiki 断链检查不应把同名目录当作有效链接目标。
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
  home = mkdtempSync(join(tmpdir(), 'kb-linter-dir-link-'));
  setUserDataDirOverride(home);
  const root = join(home, 'knowledge');
  mkdirSync(join(root, 'target.md'), { recursive: true });
  writeFileSync(join(root, 'a.md'), '# A\n[[target]]', 'utf-8');
  writeFileSync(join(root, 'real.md'), '# Real', 'utf-8');
  writeFileSync(join(root, 'b.md'), '# B\n[[real]]', 'utf-8');
});

afterEach(() => {
  setUserDataDirOverride(previousOverride);
  try {
    rmSync(home, { recursive: true, force: true });
  } catch {
    // Windows 临时目录句柄释放滞后时交给系统清理
  }
});

describe('Linter 断链检查目录目标', () => {
  it('同名目录不算有效文件，普通文件链接正常', async () => {
    const result = await new KnowledgeLinter().lintAll();
    const broken = result.issues.filter((i) => i.category === 'broken_link');
    expect(broken).toHaveLength(1);
    expect(broken[0]?.docPath).toBe('a.md');
    expect(broken[0]?.message).toContain('target');
  });
});
