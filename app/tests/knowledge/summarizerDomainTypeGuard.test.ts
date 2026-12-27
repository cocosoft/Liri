/**
 * Issue #891：KnowledgeSummarizer 非字符串 domain 视为未设置，不抛 TypeError。
 */
import { afterEach, describe, expect, it, spyOn } from 'bun:test';
import type {
  IKnowledgeSearch,
  KnowledgeRouterOptions,
} from '@modules/docs/knowledge-types';
import { KnowledgeSummarizer } from '@openliri/knowledge/KnowledgeSummarizer';
import { getDefaultDigestService } from '@openliri/knowledge/KnowledgeDigestService';

let digestSpy: ReturnType<typeof spyOn> | undefined;

afterEach(() => {
  digestSpy?.mockRestore();
  digestSpy = undefined;
});

describe('摘要器 domain 类型校验', () => {
  it('数字 domain 视为未设置；字符串仍 trim；空白视为未设置', async () => {
    const searchCalls: Array<KnowledgeRouterOptions | undefined> = [];
    const digestDomains: Array<string | undefined> = [];
    digestSpy = spyOn(
      getDefaultDigestService(),
      'searchDigest'
    ).mockImplementation(async (_query: string, domain?: string) => {
      digestDomains.push(domain);
      return [];
    });
    const router = {
      search: async (_query: string, options?: KnowledgeRouterOptions) => {
        searchCalls.push(options);
        return [
          {
            title: 'T',
            snippet: 's',
            category: 'c',
            score: 0.9,
            docPath: 'a.md',
            matchType: 'keyword',
            isKnowledgeDoc: true,
          },
        ];
      },
    } as unknown as IKnowledgeSearch;
    const summarizer = new KnowledgeSummarizer(router);

    const bad = await summarizer.getKnowledgeSummaries('q', 3, 123 as never);
    expect(bad.summaries).toHaveLength(1);
    expect(searchCalls[0]?.domain).toBeUndefined();
    expect(digestDomains[0]).toBeUndefined();

    await summarizer.getKnowledgeSummaries('q', 3, ' botany ');
    expect(searchCalls[1]?.domain).toBe('botany');
    expect(digestDomains[1]).toBe('botany');

    await summarizer.getKnowledgeSummaries('q', 3, '   ');
    expect(searchCalls[2]?.domain).toBeUndefined();
    expect(digestDomains[2]).toBeUndefined();
  });
});
