/**
 * Issue #335：KnowledgeDigestInjector maxCount 边界收敛。
 */
import { afterEach, describe, expect, it, spyOn } from 'bun:test';
import { generateDigestContext } from '@openliri/knowledge/KnowledgeDigestInjector';
import {
  getDefaultDigestService,
  type DocDigest,
} from '@openliri/knowledge/KnowledgeDigestService';

function makeDocs(): DocDigest[] {
  return Array.from({ length: 5 }, (_, i) => ({
    path: `d${i}.md`,
    title: `D${i}`,
    summary: `summary ${i}`,
    tags: [],
    category: '知识库',
    wordCount: 10 + i,
    lastModified: new Date(Date.now() - i * 1000).toISOString(),
    lineCount: 2,
  }));
}

let restore: (() => void) | null = null;

afterEach(() => {
  restore?.();
  restore = null;
});

function countLines(text: string): number {
  return text.split('\n').filter((l) => l.startsWith('- [')).length;
}

describe('KnowledgeDigestInjector maxCount', () => {
  it('Infinity/NaN 回退 3，0/负数返回空，正常数生效', async () => {
    const svc = getDefaultDigestService();
    const spy = spyOn(svc, 'getAllDigests').mockResolvedValue(makeDocs());
    restore = () => spy.mockRestore();

    const inf = await generateDigestContext({ maxCount: Infinity });
    expect(countLines(inf)).toBe(3);
    const nan = await generateDigestContext({ maxCount: Number.NaN });
    expect(countLines(nan)).toBe(3);
    expect(await generateDigestContext({ maxCount: -1 })).toBe('');
    expect(await generateDigestContext({ maxCount: 0 })).toBe('');
    const two = await generateDigestContext({ maxCount: 2 });
    expect(countLines(two)).toBe(2);
  });
});
