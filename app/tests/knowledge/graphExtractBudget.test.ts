/**
 * Issue #101：图谱提取预算耗尽应批次级中止，并把未完成页面排队到后续编译重试。
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  getUserDataDirOverride,
  setUserDataDirOverride,
} from '@openliri/infra/environment';
import {
  orchestrateAutoGraphExtract,
  loadPendingGraphPages,
  getGraphExtractPendingPath,
  type CompileGraphContext,
} from '@openliri/knowledge/compileGraphOrchestrator';
import { KnowledgeLLMBudget } from '@openliri/knowledge/KnowledgeLLMBudget';
import {
  KnowledgeLlmBudgetExceededError,
  callKnowledgeLlm,
} from '@openliri/knowledge/llmCall';
import type { AIService } from '@openliri/infra/utils/aiContract';

let home: string;
let previousOverride: string | null;

function makePages(count: number): string[] {
  const pages: string[] = [];
  for (let i = 0; i < count; i += 1) {
    const page = join(home, `page-${i}.md`);
    writeFileSync(page, `# page ${i}\ncontent ${i}`);
    pages.push(page);
  }
  return pages;
}

function makeCtx(
  extract: (
    content: string,
    domain: string
  ) => Promise<{ entities: unknown[]; edges: unknown[] } | null>,
  hasEdges = true
): CompileGraphContext {
  return {
    graphExtractor: {
      hasDomainEdges: async () => hasEdges,
      extract,
    },
    currentDomain: 'knowledge',
    lineage: undefined,
    compileVersion: 1,
    collectExistingPages: async () => [],
    isRunning: () => false,
    setRunning: () => {},
  } as unknown as CompileGraphContext;
}

beforeEach(() => {
  previousOverride = getUserDataDirOverride();
  home = mkdtempSync(join(tmpdir(), 'kb-graph-budget-'));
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

describe('llmCall 预算耗尽错误类型', () => {
  it('预算耗尽抛出 KnowledgeLlmBudgetExceededError 且不调用 AI', async () => {
    const budget = new KnowledgeLLMBudget(100, 5, join(home, 'budget.json'));
    budget.consume(6, 'test');
    let called = 0;
    const ai = {
      generate: async () => {
        called += 1;
        return { content: 'x' };
      },
    } as unknown as AIService;

    await expect(
      callKnowledgeLlm(
        ai,
        [{ role: 'user' as never, content: 'hi', timestamp: 0 }],
        'm',
        {},
        'test',
        budget
      )
    ).rejects.toBeInstanceOf(KnowledgeLlmBudgetExceededError);
    expect(called).toBe(0);
  });
});

describe('图谱自动提取：预算耗尽批次中止与待重试', () => {
  it('预算耗尽时整批只尝试一次，未完成页面写入待重试', async () => {
    const pages = makePages(3);
    let calls = 0;
    const ctx = makeCtx(async () => {
      calls += 1;
      throw new KnowledgeLlmBudgetExceededError();
    });

    await orchestrateAutoGraphExtract(
      [],
      {
        totalFound: 1,
        pagesCreated: 3,
        compiledFiles: pages,
      },
      ctx
    );

    expect(calls).toBe(1);
    const pending = await loadPendingGraphPages('knowledge');
    expect(pending.sort()).toEqual([...pages].sort());
    expect(getGraphExtractPendingPath()).toContain(home);
  });

  it('下一轮无新页面时仍会提取待重试页，成功后清空待重试', async () => {
    const pages = makePages(3);
    const firstCtx = makeCtx(async () => {
      throw new KnowledgeLlmBudgetExceededError();
    });
    await orchestrateAutoGraphExtract(
      [],
      {
        totalFound: 1,
        pagesCreated: 3,
        compiledFiles: pages,
      },
      firstCtx
    );
    expect((await loadPendingGraphPages('knowledge')).length).toBe(3);

    const retried: string[] = [];
    const secondCtx = makeCtx(async (content) => {
      retried.push(content);
      return { entities: [], edges: [] };
    });
    await orchestrateAutoGraphExtract(
      [],
      {
        totalFound: 1,
        pagesCreated: 0,
        compiledFiles: [],
      },
      secondCtx
    );

    expect(retried.length).toBe(3);
    expect(await loadPendingGraphPages('knowledge')).toEqual([]);
  });

  it('超过单批 50 页上限的溢出页进入待重试，下一轮继续处理', async () => {
    const pages = makePages(52);
    let firstBatch = 0;
    const firstCtx = makeCtx(async () => {
      firstBatch += 1;
      return { entities: [], edges: [] };
    });
    await orchestrateAutoGraphExtract(
      [],
      {
        totalFound: 1,
        pagesCreated: 52,
        compiledFiles: pages,
      },
      firstCtx
    );

    expect(firstBatch).toBe(50);
    const overflow = await loadPendingGraphPages('knowledge');
    expect(overflow.sort()).toEqual([...pages].slice(50).sort());

    let secondBatch = 0;
    const secondCtx = makeCtx(async () => {
      secondBatch += 1;
      return { entities: [], edges: [] };
    });
    await orchestrateAutoGraphExtract(
      [],
      {
        totalFound: 1,
        pagesCreated: 0,
        compiledFiles: [],
      },
      secondCtx
    );

    expect(secondBatch).toBe(2);
    expect(await loadPendingGraphPages('knowledge')).toEqual([]);
  });
});
