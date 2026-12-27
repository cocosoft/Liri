/**
 * Issue #1300：KnowledgeLinter 断链检测限制目标在知识库根内。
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
  home = mkdtempSync(join(tmpdir(), 'kb-linter-traversal-'));
  setUserDataDirOverride(home);
  const knowledge = join(home, 'knowledge');
  mkdirSync(join(knowledge, 'sub'), { recursive: true });
  writeFileSync(join(home, 'outside.md'), '# Outside\noutside body', 'utf-8');
  writeFileSync(join(knowledge, 'a.md'), '# A\n[[../outside]]\nbody', 'utf-8');
  writeFileSync(join(knowledge, 'b.md'), '# B\n[[b2]]\nbody', 'utf-8');
  writeFileSync(join(knowledge, 'b2.md'), '# B2\nbody', 'utf-8');
  writeFileSync(join(knowledge, 'sub', 'c.md'), '# C\n[[safe]]\nbody', 'utf-8');
  writeFileSync(join(knowledge, 'sub', 'safe.md'), '# Safe\nbody', 'utf-8');
});

afterEach(() => {
  setUserDataDirOverride(previousOverride);
  try {
    rmSync(home, { recursive: true, force: true });
  } catch {
    // Windows 临时目录句柄释放滞后时交给系统清理
  }
});

describe('KnowledgeLinter 断链路径穿越防护', () => {
  it('../ 越界目标判为断链；库内相对与根相对链接不误报', async () => {
    const linter = new KnowledgeLinter();
    const result = await linter.lintAll();
    const broken = result.issues.filter((i) => i.category === 'broken_link');
    expect(broken).toHaveLength(1);
    expect(broken[0]?.docPath.replace(/\\/g, '/')).toBe('a.md');
    expect(broken[0]?.message).toContain('../outside');
  });
});
