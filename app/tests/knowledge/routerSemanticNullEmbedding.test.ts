/**
 * Issue #1695：KnowledgeRouter.semanticSearch embedOne 返回 null 守卫。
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

let home: string;
let previousOverride: string | null;

beforeEach(() => {
  previousOverride = getUserDataDirOverride();
  home = mkdtempSync(join(tmpdir(), 'kb-router-null-embedding-'));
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

function makeRouter(embedOne: () => Promise<unknown>): KnowledgeRouter {
  const embedding = {
    initialize: async () => undefined,
    embedOne,
  } as never;
  const vectorStore = {
    count: async () => 1,
    search: async () => [],
  } as never;
  return new KnowledgeRouter(
    [],
    embedding,
    [],
    undefined,
    undefined,
    undefined,
    undefined,
    vectorStore
  );
}

describe('KnowledgeRouter 嵌入空值守卫', () => {
  it('embedOne 返回 null 安全返回 []; 正常嵌入不回归', async () => {
    const nullRouter = makeRouter(async () => null);
    const internals = nullRouter as unknown as {
      semanticSearch(query: string, maxResults: number): Promise<unknown[]>;
    };
    await expect(internals.semanticSearch('q', 5)).resolves.toEqual([]);

    const normalRouter = makeRouter(async () => [1, 0]);
    const normal = normalRouter as unknown as {
      semanticSearch(query: string, maxResults: number): Promise<unknown[]>;
    };
    await expect(normal.semanticSearch('q', 5)).resolves.toEqual([]);
  });
});
