/**
 * Issue #1499：KnowledgeCompiler.compile options/domain 校验。
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  getUserDataDirOverride,
  setUserDataDirOverride,
} from '@openliri/infra/environment';
import { KnowledgeCompiler } from '@openliri/knowledge/KnowledgeCompiler';

let home: string;
let previousOverride: string | null;

beforeEach(() => {
  previousOverride = getUserDataDirOverride();
  home = mkdtempSync(join(tmpdir(), 'kb-compiler-domain-guard-'));
  setUserDataDirOverride(home);
});

afterEach(() => {
  setUserDataDirOverride(previousOverride);
  try {
    rmSync(home, { recursive: true, force: true });
  } catch {
    // Windows 临时目录句柄释放滞后时交给系统清理
  }
});

describe('KnowledgeCompiler options/domain 校验', () => {
  it('非对象 options/非法域名拒绝；合法域名不回归', async () => {
    const compiler = new KnowledgeCompiler({} as never);
    await expect(compiler.compile(null as never)).rejects.toThrow(
      /invalid compile options/i
    );
    await expect(compiler.compile({ domain: '../escape' })).rejects.toThrow(
      /非法域名/
    );
    await expect(compiler.compile({ domain: 'a/b' })).rejects.toThrow(
      /非法域名/
    );

    const result = await compiler.compile({ domain: 'botany' });
    expect(result.totalFound).toBe(0);
  });
});
