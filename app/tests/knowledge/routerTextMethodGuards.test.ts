/**
 * Issue #1520：KnowledgeRouter findByTitle/removeFromIndex 入参守卫。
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

const entry: FileDocEntry = {
  relativePath: 'wiki/a.md',
  title: 'Alpha',
  content: 'alpha content',
  category: '测试',
  fileName: 'a.md',
};

class MockDocsProvider {
  async buildIndex(): Promise<FileDocEntry[]> {
    return [entry];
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
  home = mkdtempSync(join(tmpdir(), 'kb-router-text-guards-'));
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

describe('KnowledgeRouter 文本方法入参守卫', () => {
  it('非字符串 title/filePath 安全返回；正常查找/移除不回归', async () => {
    const router = new KnowledgeRouter(
      new MockDocsProvider() as unknown as FileDocsProvider
    );
    await router.buildIndex();

    expect(router.findByTitle(123 as never)).toBeUndefined();
    expect(router.findByTitle('alpha')).toBeDefined();

    router.removeFromIndex(null as never);
    expect(router.findByTitle('alpha')).toBeDefined();

    router.removeFromIndex('wiki/a.md');
    expect(router.findByTitle('alpha')).toBeUndefined();
  });
});
