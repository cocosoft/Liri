/**
 * Issue #942：KnowledgeRouter.search options 参数收敛。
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

let home: string;
let previousOverride: string | null;

beforeEach(() => {
  previousOverride = getUserDataDirOverride();
  home = mkdtempSync(join(tmpdir(), 'kb-router-options-'));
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

describe('KnowledgeRouter search options 收敛', () => {
  it('NaN/负数 maxResults/offset/minScore 收敛，正常分页不变', async () => {
    const entry: FileDocEntry = {
      relativePath: 'wiki/a.md',
      title: '编码文档',
      content: 'coding content',
      category: '测试',
      fileName: 'a.md',
    };
    const router = new KnowledgeRouter(
      new MockDocsProvider([entry]) as unknown as FileDocsProvider
    );
    await router.buildIndex();

    expect(
      (await router.search('coding', { maxResults: Number.NaN })).length
    ).toBe(1);
    expect((await router.search('coding', { maxResults: -1 })).length).toBe(1);
    expect(
      (
        await router.search('coding', {
          maxResults: 10,
          offset: Number.NaN,
        })
      ).length
    ).toBe(1);
    expect(
      (
        await router.search('coding', {
          maxResults: 10,
          minScore: Number.NaN,
        })
      ).length
    ).toBe(1);
    expect(
      (await router.search('coding', { maxResults: 1, offset: 0 })).length
    ).toBe(1);
  });
});
