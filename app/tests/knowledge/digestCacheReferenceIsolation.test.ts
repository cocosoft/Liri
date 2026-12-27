/**
 * Issue #1223：KnowledgeDigestService 查询结果不得暴露内部缓存引用。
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
  home = mkdtempSync(join(tmpdir(), 'kb-digest-refs-'));
  setUserDataDirOverride(home);
  const knowledgeDir = join(home, 'knowledge');
  mkdirSync(knowledgeDir, { recursive: true });
  writeFileSync(
    join(knowledgeDir, 'a.md'),
    '---\ntitle: A\ntags: [t1]\n---\n\nalpha content',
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

describe('摘要缓存引用隔离', () => {
  it('修改查询结果不污染内部缓存或后续查询', async () => {
    const svc = new KnowledgeDigestService();
    await svc.buildDigest();

    const all = await svc.getAllDigests();
    expect(all).toHaveLength(1);
    all.push({
      ...all[0]!,
      path: 'fake.md',
      title: 'FAKE',
    });
    all[0]!.title = 'HACK';
    all[0]!.tags.push('HACK');

    const allAgain = await svc.getAllDigests();
    expect(allAgain).toHaveLength(1);
    expect(allAgain[0]?.title).toBe('A');
    expect(allAgain[0]?.tags).toEqual(['t1']);

    const searched = await svc.searchDigest('alpha');
    expect(searched).toHaveLength(1);
    searched[0]!.title = 'HACK2';
    searched[0]!.tags.push('t2');
    const searchedAgain = await svc.searchDigest('alpha');
    expect(searchedAgain[0]?.title).toBe('A');
    expect(searchedAgain[0]?.tags).toEqual(['t1']);

    const tagged = await svc.getDocsByTag('t1');
    expect(tagged).toHaveLength(1);
    tagged[0]!.tags.push('HACK3');
    const taggedAgain = await svc.getDocsByTag('t1');
    expect(taggedAgain).toHaveLength(1);
    expect(taggedAgain[0]?.tags).toEqual(['t1']);
  });
});
