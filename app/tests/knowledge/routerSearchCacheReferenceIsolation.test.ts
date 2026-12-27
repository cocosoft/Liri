/**
 * Issue #1486：KnowledgeRouter.search 缓存与返回值引用隔离。
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  getUserDataDirOverride,
  setUserDataDirOverride,
} from '@openliri/infra/environment';
import { KnowledgeRouter } from '@openliri/knowledge/KnowledgeRouter';
import type { FileDocsProvider } from '@openliri/docs/FileDocsProvider';
import type { FileDocEntry } from '@openliri/docs/FileDocsProvider';

class MockDocsProvider {
  constructor(private entries: FileDocEntry[]) {}
  async buildIndex(): Promise<FileDocEntry[]> {
    return this.entries;
  }
  async loadDoc(docPath: string): Promise<FileDocEntry | null> {
    return this.entries.find((e) => e.relativePath === docPath) ?? null;
  }
  async search(): Promise<FileDocEntry[]> {
    return this.entries;
  }
  async getDocsByCategory(): Promise<FileDocEntry[]> {
    return this.entries;
  }
  getDocsRoots(): string[] {
    return ['/mock/knowledge'];
  }
  async clearCache(): Promise<void> {}
}

let home: string;
let previousOverride: string | null;

beforeEach(() => {
  previousOverride = getUserDataDirOverride();
  home = mkdtempSync(join(tmpdir(), 'kb-router-cache-refs-'));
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

describe('KnowledgeRouter 搜索缓存引用隔离', () => {
  it('修改返回值不污染缓存；正常搜索结果不回归', async () => {
    const entry: FileDocEntry = {
      relativePath: 'wiki/a.md',
      title: 'Alpha',
      content: 'alpha searchable content',
      category: '测试',
      fileName: 'a.md',
      tags: ['t1'],
    };
    const router = new KnowledgeRouter(
      new MockDocsProvider([entry]) as unknown as FileDocsProvider
    );
    await router.buildIndex();

    const r1 = await router.search('alpha', { maxResults: 5 });
    expect(r1.length).toBe(1);
    r1.push({ ...r1[0]!, title: 'FAKE' });
    r1[0]!.title = 'HACK';
    if (r1[0]!.tags) r1[0]!.tags.push('HACK');

    const r2 = await router.search('alpha', { maxResults: 5 });
    expect(r2.length).toBe(1);
    expect(r2[0]?.title).not.toBe('HACK');
    expect(r2[0]?.tags ?? []).not.toContain('HACK');
  });
});
