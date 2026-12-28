/**
 * Issue #118：sources 桶与 knowledge_search 原文块补充结果必须遵守 domain/base 过滤。
 */
import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
} from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  getUserDataDirOverride,
  setUserDataDirOverride,
} from '@openliri/infra/environment';
import type { Principal } from '@openliri/kernel/identity/principal';
import { runWithPrincipal } from '@openliri/kernel/identity/requestScope.js';
import {
  getSourceChunkStore,
  resetSourceChunkStoreScopedForTest,
} from '@openliri/knowledge/source/SourceChunkStore';
import { UnifiedSearchService } from '@openliri/knowledge/search/UnifiedSearchService';
import { KnowledgeSearchTool } from '@openliri/knowledge/tools/KnowledgeSearchTool';
import type { IKnowledgeSearch } from '@openliri/docs/knowledge-types';
import type { ToolUseContext } from '@openliri/infra/utils/toolContract/ToolUseContext';

const dataDir = mkdtempSync(join(tmpdir(), 'kb-source-scope-'));
const previousDataDir = process.env.LIRI_DATA_DIR;
let home: string;
let previousOverride: string | null;
let knowledgeRoot: string;

interface InsertChunk {
  rawPath: string;
  text: string;
}

async function seedChunks(
  principal: Principal,
  chunks: InsertChunk[]
): Promise<void> {
  await runWithPrincipal(principal, async () => {
    const store = getSourceChunkStore();
    for (let i = 0; i < chunks.length; i += 1) {
      const chunk = chunks[i]!;
      await store.replaceForRaw(chunk.rawPath, [
        {
          rawPath: chunk.rawPath,
          seq: i,
          page: i + 1,
          text: chunk.text,
        },
      ]);
    }
  });
}

function makePrincipal(): Principal {
  return {
    tenantId: `bucket-${process.pid}-${Math.random().toString(36).slice(2, 8)}`,
    userId: 'alice',
    roles: ['user'],
  };
}

const fakeRouter: IKnowledgeSearch = {
  search: async () => [],
};

beforeEach(() => {
  previousOverride = getUserDataDirOverride();
  home = mkdtempSync(join(tmpdir(), 'kb-source-scope-home-'));
  setUserDataDirOverride(home);
  knowledgeRoot = join(home, 'knowledge');
  mkdirSync(join(knowledgeRoot, 'domains', 'coding', 'raw'), {
    recursive: true,
  });
  mkdirSync(join(knowledgeRoot, 'domains', 'botany', 'raw'), {
    recursive: true,
  });
  mkdirSync(join(knowledgeRoot, 'default', 'raw'), { recursive: true });
  mkdirSync(join(knowledgeRoot, 'other', 'raw'), { recursive: true });
  process.env.LIRI_DATA_DIR = dataDir;
});

afterEach(() => {
  setUserDataDirOverride(previousOverride);
  try {
    rmSync(home, { recursive: true, force: true });
  } catch {
    // Windows 临时目录句柄释放滞后时交给系统清理
  }
});

afterAll(() => {
  resetSourceChunkStoreScopedForTest();
  if (previousDataDir === undefined) delete process.env.LIRI_DATA_DIR;
  else process.env.LIRI_DATA_DIR = previousDataDir;
  try {
    rmSync(dataDir, { recursive: true, force: true });
  } catch {
    // Windows 临时目录句柄释放滞后时交给系统清理
  }
});

describe('原文块 sources 桶域/库过滤', () => {
  it('searchBucketed domain 过滤只返回当前域原文块', async () => {
    const principal = makePrincipal();
    const codingRaw = join(knowledgeRoot, 'domains', 'coding', 'raw', 'a.pdf');
    const botanyRaw = join(knowledgeRoot, 'domains', 'botany', 'raw', 'b.pdf');
    await seedChunks(principal, [
      { rawPath: codingRaw, text: 'needle coding content' },
      { rawPath: botanyRaw, text: 'needle botany content' },
    ]);

    const service = new UnifiedSearchService(fakeRouter as never);
    const result = await runWithPrincipal(principal, () =>
      service.searchBucketed('needle', {
        domain: 'coding',
        sourceLimit: 5,
      })
    );

    expect(result.sources.length).toBe(1);
    expect(
      result.sources.every((s) => s.rawPath?.startsWith('domains/coding/'))
    ).toBe(true);
  });

  it('searchBucketed base 过滤只返回当前库原文块', async () => {
    const principal = makePrincipal();
    const defaultRaw = join(knowledgeRoot, 'default', 'raw', 'a.pdf');
    const otherRaw = join(knowledgeRoot, 'other', 'raw', 'b.pdf');
    await seedChunks(principal, [
      { rawPath: defaultRaw, text: 'needle default content' },
      { rawPath: otherRaw, text: 'needle other content' },
    ]);

    const service = new UnifiedSearchService(fakeRouter as never);
    const result = await runWithPrincipal(principal, () =>
      service.searchBucketed('needle', {
        base: 'default',
        sourceLimit: 5,
      })
    );

    expect(result.sources.length).toBe(1);
    expect(result.sources.every((s) => s.rawPath?.startsWith('default/'))).toBe(
      true
    );
  });

  it('knowledge_search 带 domain 时原文块补充结果不跨域', async () => {
    const principal = makePrincipal();
    const codingRaw = join(knowledgeRoot, 'domains', 'coding', 'raw', 'a.pdf');
    const botanyRaw = join(knowledgeRoot, 'domains', 'botany', 'raw', 'b.pdf');
    await seedChunks(principal, [
      { rawPath: codingRaw, text: 'needle coding content' },
      { rawPath: botanyRaw, text: 'needle botany content' },
    ]);

    const tool = new KnowledgeSearchTool(fakeRouter);
    const result = await runWithPrincipal(principal, () =>
      tool.execute(
        { query: 'needle', domain: 'coding', limit: 5 },
        {} as ToolUseContext
      )
    );

    expect(result.status).toBe('success');
    const data = (result.data ?? []) as Array<{ docPath: string }>;
    expect(data.length).toBe(1);
    expect(data.every((r) => r.docPath.startsWith('domains/coding/'))).toBe(
      true
    );
  });
});
