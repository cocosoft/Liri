/**
 * KnowledgeDigestInjector enabled 字符串 "false" 守卫回归（issue #2499）。
 */
import { afterEach, describe, expect, it, spyOn } from 'bun:test';
import { generateDigestContext } from '@openliri/knowledge/KnowledgeDigestInjector';
import {
  getDefaultDigestService,
  type DocDigest,
} from '@openliri/knowledge/KnowledgeDigestService';

const docs: DocDigest[] = [
  {
    path: 'a.md',
    title: 'A',
    summary: 'S',
    tags: [],
    category: '知识库',
    wordCount: 10,
    lastModified: new Date().toISOString(),
    lineCount: 2,
  },
];

let restore: (() => void) | null = null;

afterEach(() => {
  restore?.();
  restore = null;
});

describe('KnowledgeDigestInjector enabled 守卫（issue #2499）', () => {
  it('enabled=false 与字符串 "false" 均不生成摘要', async () => {
    const svc = getDefaultDigestService();
    const spy = spyOn(svc, 'getAllDigests').mockResolvedValue(docs);
    restore = () => spy.mockRestore();

    expect(await generateDigestContext({ enabled: false })).toBe('');
    expect(await generateDigestContext({ enabled: 'false' as never })).toBe('');
    expect(await generateDigestContext({})).toContain('## 知识库参考');
    expect(await generateDigestContext({ enabled: true })).toContain(
      '## 知识库参考'
    );
  });
});
