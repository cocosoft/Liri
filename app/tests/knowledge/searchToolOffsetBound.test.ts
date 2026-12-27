/**
 * Issue #297：knowledge_search offset 需要有限上界，避免超大 fetchCount。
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
  home = mkdtempSync(join(tmpdir(), 'kb-search-offset-'));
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

describe('KnowledgeSearchTool offset 上界', () => {
  it('超大 offset 收敛到 5000，fetchCount 不超过 5005', async () => {
    const calls: Array<Record<string, unknown>> = [];
    const router = {
      search: async (_q: string, opts: Record<string, unknown>) => {
        calls.push(opts);
        return [];
      },
    };
    const tool = new KnowledgeSearchTool(router as never);
    await tool.execute(
      { query: 'x', limit: 5, offset: 1_000_000_000 },
      {} as never
    );
    expect(calls[0]?.maxResults).toBe(5005);
    expect(calls[0]?.offset).toBe(0);
  });
});
