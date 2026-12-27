/**
 * Issue #1273：KnowledgeDigestService.loadDigest 返回值与内部缓存隔离。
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
  home = mkdtempSync(join(tmpdir(), 'kb-digest-load-refs-'));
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

describe('摘要加载返回值引用隔离', () => {
  it('修改 loadDigest 返回值不污染内部缓存', async () => {
    const svc = new KnowledgeDigestService();
    const loaded = await svc.loadDigest();
    expect(loaded.docs).toHaveLength(1);
    loaded.docs.push({ ...loaded.docs[0]!, path: 'fake.md', title: 'FAKE' });
    loaded.docs[0]!.title = 'HACK';
    loaded.docs[0]!.tags.push('HACK');

    const all = await svc.getAllDigests();
    expect(all).toHaveLength(1);
    expect(all[0]?.title).toBe('A');
    expect(all[0]?.tags).toEqual(['t1']);
    const searched = await svc.searchDigest('alpha');
    expect(searched[0]?.title).toBe('A');
    expect(searched[0]?.tags).toEqual(['t1']);
    const loadedAgain = await svc.loadDigest();
    expect(loadedAgain.docs).toHaveLength(1);
    expect(loadedAgain.docs[0]?.title).toBe('A');

    loadedAgain.docs[0]!.title = 'HACK2';
    loadedAgain.docs[0]!.tags.push('HACK2');
    const allAfter = await svc.getAllDigests();
    expect(allAfter[0]?.title).toBe('A');
    expect(allAfter[0]?.tags).toEqual(['t1']);
  });
});
