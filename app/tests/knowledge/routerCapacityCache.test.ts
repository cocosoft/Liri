/**
 * Issue #124：索引超过 MAX_DOCS 时优先保留知识库文档，且缓存按截断前总数校验。
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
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

class CapacityProvider {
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
    return [join(home, 'knowledge')];
  }

  async clearCache(): Promise<void> {}

  async scanStats(): Promise<
    Array<{ relativePath: string; mtimeMs: number; size: number }>
  > {
    return this.entries.map((e) => ({
      relativePath: e.relativePath,
      mtimeMs: 1000,
      size: e.content.length,
    }));
  }
}

function makeProvider(): CapacityProvider {
  const entries: FileDocEntry[] = [];
  for (let i = 0; i < 2; i += 1) {
    entries.push({
      relativePath: `docs/builtin-${i}.md`,
      title: `Builtin ${i}`,
      content: 'x',
      category: '内置',
      fileName: `builtin-${i}.md`,
      source: join(home, 'outside'),
    });
  }
  for (let i = 0; i < 5001; i += 1) {
    entries.push({
      relativePath: `wiki/user-${i}.md`,
      title: `User ${i}`,
      content: 'x',
      category: '用户',
      fileName: `user-${i}.md`,
      source: join(home, 'knowledge'),
    });
  }
  return new CapacityProvider(entries);
}

beforeEach(() => {
  previousOverride = getUserDataDirOverride();
  home = mkdtempSync(join(tmpdir(), 'kb-router-capacity-'));
  setUserDataDirOverride(home);
  mkdirSync(join(home, 'knowledge', 'wiki'), { recursive: true });
});

afterEach(() => {
  setUserDataDirOverride(previousOverride);
  try {
    rmSync(home, { recursive: true, force: true });
  } catch {
    // Windows 临时目录句柄释放滞后时交给系统清理
  }
});

describe('KnowledgeRouter MAX_DOCS 截断与缓存', () => {
  it('超限时优先保留知识库文档，不保留内置文档', async () => {
    const router = new KnowledgeRouter(
      makeProvider() as unknown as FileDocsProvider
    );
    await router.buildIndex();

    expect(router.findByTitle('Builtin 0')).toBeUndefined();
    expect(router.findByTitle('User 0')).toBeDefined();
    expect(router.findByTitle('User 4999')).toBeDefined();
    expect(router.findByTitle('User 5000')).toBeUndefined();
  });

  it('超过 MAX_DOCS 后索引缓存仍可命中', async () => {
    const cold = new KnowledgeRouter(
      makeProvider() as unknown as FileDocsProvider
    );
    await cold.buildIndex();

    const warm = new KnowledgeRouter(
      makeProvider() as unknown as FileDocsProvider
    );
    expect(await warm.tryLoadFromCache()).toBe(true);
    expect(warm.findByTitle('User 0')).toBeDefined();
    expect(warm.findByTitle('User 4999')).toBeDefined();
    expect(warm.findByTitle('Builtin 0')).toBeUndefined();
  });
});
