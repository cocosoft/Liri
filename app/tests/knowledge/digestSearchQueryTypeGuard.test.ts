/**
 * Issue #824：KnowledgeDigestService.searchDigest 非字符串 query 不应抛 TypeError。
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
  home = mkdtempSync(join(tmpdir(), 'kb-digest-query-type-'));
  setUserDataDirOverride(home);
  mkdirSync(join(home, 'knowledge'), { recursive: true });
  writeFileSync(
    join(home, 'knowledge', 'a.md'),
    '---\ntitle: Alpha\n---\n\nalpha body',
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

describe('摘要检索 query 类型校验', () => {
  it('非字符串 query 返回空，合法 query 正常', async () => {
    const svc = new KnowledgeDigestService();
    await svc.buildDigest();

    let error: unknown;
    let bad: unknown;
    try {
      bad = await svc.searchDigest(123 as never);
    } catch (err) {
      error = err;
    }
    expect(error).toBeUndefined();
    expect(bad).toEqual([]);
    expect(await svc.searchDigest('   ')).toEqual([]);
    expect(await svc.searchDigest('alpha')).toHaveLength(1);
  });
});
