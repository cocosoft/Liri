/**
 * Issue #226：knowledge_search 参数边界收敛（limit/offset/minScore）。
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  getUserDataDirOverride,
  setUserDataDirOverride,
} from '@openliri/infra/environment';
import { KnowledgeSearchTool } from '@openliri/knowledge/tools/KnowledgeSearchTool';

let home: string;
let previousOverride: string | null;

beforeEach(() => {
  previousOverride = getUserDataDirOverride();
  home = mkdtempSync(join(tmpdir(), 'kb-search-params-'));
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

describe('KnowledgeSearchTool 参数边界', () => {
  it('超大 limit / NaN minScore / 负 offset 被收敛后传给 router', async () => {
    const calls: Array<Record<string, unknown>> = [];
    const router = {
      search: async (_q: string, opts: Record<string, unknown>) => {
        calls.push(opts);
        return [];
      },
    };
    const tool = new KnowledgeSearchTool(router as never);
    await tool.execute(
      {
        query: 'x',
        limit: 1_000_000_000,
        minScore: Number.NaN,
        offset: -5,
      },
      {} as never
    );
    expect(calls[0]?.maxResults).toBe(50);
    expect(calls[0]?.minScore).toBe(0.1);
    expect(calls[0]?.offset).toBe(0);
  });

  it('非数字 limit/offset 回退默认值', async () => {
    const calls: Array<Record<string, unknown>> = [];
    const router = {
      search: async (_q: string, opts: Record<string, unknown>) => {
        calls.push(opts);
        return [];
      },
    };
    const tool = new KnowledgeSearchTool(router as never);
    await tool.execute(
      { query: 'x', limit: 'abc', offset: 'bad' },
      {} as never
    );
    expect(calls[0]?.maxResults).toBe(5);
    expect(calls[0]?.offset).toBe(0);
  });
});
