/**
 * Issue #1503：KnowledgeRouter.tryLoadFromCache 缓存条目形状校验。
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import {
  getUserDataDirOverride,
  resolveDataSubDir,
  setUserDataDirOverride,
} from '@openliri/infra/environment';
import { KnowledgeRouter } from '@openliri/knowledge/KnowledgeRouter';
import type { FileDocsProvider } from '@openliri/docs/FileDocsProvider';
import type { FileDocEntry } from '@openliri/docs/FileDocsProvider';

const entry: FileDocEntry = {
  relativePath: 'wiki/a.md',
  title: 'Alpha',
  content: 'alpha searchable content',
  category: '测试',
  fileName: 'a.md',
  tags: ['t1'],
};

class MockDocsProvider {
  async buildIndex(): Promise<FileDocEntry[]> {
    return [entry];
  }
  async scanStats(): Promise<
    Array<{ relativePath: string; mtimeMs: number; size: number }>
  > {
    return [{ relativePath: 'wiki/a.md', mtimeMs: 1, size: 1 }];
  }
  async loadDoc(): Promise<FileDocEntry | null> {
    return entry;
  }
  async search(): Promise<FileDocEntry[]> {
    return [entry];
  }
  async getDocsByCategory(): Promise<FileDocEntry[]> {
    return [entry];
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
  home = mkdtempSync(join(tmpdir(), 'kb-router-cache-shape-'));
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

function writeCache(tags: unknown): void {
  const cachePath = join(
    resolveDataSubDir(''),
    'knowledge',
    'cache',
    'inverted-index.json'
  );
  mkdirSync(dirname(cachePath), { recursive: true });
  writeFileSync(
    cachePath,
    JSON.stringify({
      version: 4,
      totalDocs: 1,
      docs: [
        {
          docPath: 'wiki/a.md',
          title: 'Alpha',
          category: '测试',
          isKnowledgeDoc: true,
          contentPreview: 'alpha searchable content',
          tokens: ['alpha', 'searchable', 'content'],
          tags,
          mtimeMs: 1,
          size: 1,
        },
      ],
    }),
    'utf-8'
  );
}

describe('KnowledgeRouter 缓存条目形状校验', () => {
  it('坏 tags 缓存被拒绝并重建；合法缓存恢复不回归', async () => {
    writeCache('bad');
    const router = new KnowledgeRouter(
      new MockDocsProvider() as unknown as FileDocsProvider
    );
    const res = await router.search('alpha', {
      maxResults: 5,
      tags: ['t1'],
    });
    expect(res).toHaveLength(1);

    writeCache(['t1']);
    const router2 = new KnowledgeRouter(
      new MockDocsProvider() as unknown as FileDocsProvider
    );
    const res2 = await router2.search('alpha', { maxResults: 5 });
    expect(res2.length).toBeGreaterThan(0);
  });
});
