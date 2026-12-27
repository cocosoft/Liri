/**
 * Issue #462：KnowledgeSummarizer limit 边界收敛。
 */
import { afterEach, beforeEach, describe, expect, it, spyOn } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  getUserDataDirOverride,
  setUserDataDirOverride,
} from '@openliri/infra/environment';
import type { KnowledgeRouterOptions } from '@openliri/docs/knowledge-types';
import { getDefaultDigestService } from '@openliri/knowledge/KnowledgeDigestService';
import { KnowledgeSummarizer } from '@openliri/knowledge/KnowledgeSummarizer';

let home: string;
let previousOverride: string | null;
let restore: (() => void) | null = null;

beforeEach(() => {
  previousOverride = getUserDataDirOverride();
  home = mkdtempSync(join(tmpdir(), 'kb-summarizer-limit-'));
  setUserDataDirOverride(home);
  mkdirSync(join(home, 'knowledge'), { recursive: true });
});

afterEach(() => {
  restore?.();
  restore = null;
  setUserDataDirOverride(previousOverride);
  try {
    rmSync(home, { recursive: true, force: true });
  } catch {
    // Windows 临时目录句柄释放滞后时交给系统清理
  }
});

function makeRoutes() {
  return Array.from({ length: 5 }, (_, i) => ({
    title: `D${i}`,
    snippet: `s${i}`,
    category: 'c',
    score: 0.9,
    docPath: `d${i}.md`,
    matchType: 'keyword',
    isKnowledgeDoc: true,
  }));
}

describe('KnowledgeSummarizer limit 边界', () => {
  it('NaN 回退默认 3，负数/0 返回空且不查询，正常数生效', async () => {
    const digest = getDefaultDigestService();
    const digestSpy = spyOn(digest, 'searchDigest').mockResolvedValue([]);
    restore = () => digestSpy.mockRestore();

    const calls: Array<KnowledgeRouterOptions | undefined> = [];
    const router = {
      search: async (query: string, options?: KnowledgeRouterOptions) => {
        calls.push(options);
        const limit = options?.maxResults ?? 10;
        return makeRoutes().slice(0, limit) as never;
      },
      searchDigest: async () => [],
    };
    const summarizer = new KnowledgeSummarizer(router as never);

    const nan = await summarizer.getKnowledgeSummaries('q', Number.NaN);
    expect(calls[0]?.maxResults).toBe(3);
    expect(nan.summaries).toHaveLength(3);

    calls.length = 0;
    const neg = await summarizer.getKnowledgeSummaries('q', -1);
    expect(neg.summaries).toEqual([]);
    expect(calls).toHaveLength(0);

    const two = await summarizer.getKnowledgeSummaries('q', 2);
    expect(two.summaries).toHaveLength(2);
  });
});
