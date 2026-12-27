/**
 * Issue #537：摘要注入评分对非法/未来时间戳与非法 wordCount 的边界收敛。
 */
import { afterEach, describe, expect, it, spyOn } from 'bun:test';
import { generateDigestContext } from '@openliri/knowledge/KnowledgeDigestInjector';
import {
  getDefaultDigestService,
  type DocDigest,
} from '@openliri/knowledge/KnowledgeDigestService';

function doc(
  title: string,
  lastModified: string,
  wordCount: number
): DocDigest {
  return {
    path: `${title}.md`,
    title,
    summary: `${title} summary`,
    tags: [],
    category: '知识库',
    wordCount,
    lastModified,
    lineCount: 2,
  };
}

let restore: (() => void) | null = null;
afterEach(() => {
  restore?.();
  restore = null;
});

describe('KnowledgeDigestInjector 评分边界', () => {
  it('未来时间按最新、非法时间最低；非法/负 wordCount 排后', async () => {
    const now = Date.now();
    const svc = getDefaultDigestService();
    const spy = spyOn(svc, 'getAllDigests').mockResolvedValue([
      doc('Future', new Date(now + 30 * 86400_000).toISOString(), 10),
      doc('Old', new Date(now - 30 * 86400_000).toISOString(), 10),
      doc('Bad', 'not-a-date', 10),
    ]);
    restore = () => spy.mockRestore();

    const freshness = await generateDigestContext({
      strategy: 'freshness',
      maxCount: 3,
    });
    const lines = freshness.split('\n').slice(1);
    expect(lines[0]).toContain('[Future]');
    expect(lines[1]).toContain('[Old]');
    expect(lines[2]).toContain('[Bad]');

    spy.mockResolvedValue([
      doc('High', new Date(now).toISOString(), 10),
      doc('Neg', new Date(now).toISOString(), -5),
      doc('NaN', new Date(now).toISOString(), Number.NaN),
    ]);
    const importance = await generateDigestContext({
      strategy: 'importance',
      maxCount: 3,
    });
    const impLines = importance.split('\n').slice(1);
    expect(impLines[0]).toContain('[High]');
    expect(impLines.findIndex((l) => l.includes('[Neg]'))).toBeGreaterThan(0);
    expect(impLines.findIndex((l) => l.includes('[NaN]'))).toBeGreaterThan(0);
  });
});
