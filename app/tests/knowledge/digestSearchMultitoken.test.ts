/**
 * Issue #227：KnowledgeDigestService 多关键词摘要检索。
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  getUserDataDirOverride,
  setUserDataDirOverride,
} from '@openliri/infra/environment';
import { KnowledgeDigestService } from '@openliri/knowledge/KnowledgeDigestService';

let home: string;
let previousOverride: string | null;

beforeEach(() => {
  previousOverride = getUserDataDirOverride();
  home = mkdtempSync(join(tmpdir(), 'kb-digest-multi-'));
  setUserDataDirOverride(home);
  mkdirSync(join(home, 'knowledge'), { recursive: true });
  writeFileSync(
    join(home, 'knowledge', 'alpha.md'),
    '---\ntitle: Alpha Guide\n---\n\nbeta details here',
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

describe('KnowledgeDigestService 多关键词检索', () => {
  it('标题含 alpha、摘要含 beta 时搜索 alpha beta 命中', async () => {
    const service = new KnowledgeDigestService();
    const results = await service.searchDigest('alpha beta');
    expect(results.map((r) => r.path)).toContain('alpha.md');

    expect(await service.searchDigest('   ')).toEqual([]);
    const single = await service.searchDigest('alpha');
    expect(single.map((r) => r.path)).toContain('alpha.md');
  });
});
