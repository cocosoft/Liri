/**
 * Issue #911：generateDigestContext 传入 null config 不应抛 TypeError。
 */
import { afterEach, describe, expect, it, spyOn } from 'bun:test';
import { generateDigestContext } from '@openliri/knowledge/KnowledgeDigestInjector';
import {
  getDefaultDigestService,
  type DocDigest,
} from '@openliri/knowledge/KnowledgeDigestService';

function makeDocs(): DocDigest[] {
  return Array.from({ length: 2 }, (_, i) => ({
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

let spy: ReturnType<typeof spyOn> | undefined;

afterEach(() => {
  spy?.mockRestore();
  spy = undefined;
});

describe('摘要注入 null config', () => {
  it('null config 回退默认，enabled/maxCount 不回归', async () => {
    spy = spyOn(getDefaultDigestService(), 'getAllDigests').mockResolvedValue(
      makeDocs()
    );
    const text = await generateDigestContext(null as never);
    expect(text).toContain('## 知识库参考');
    expect(text.split('\n').filter((l) => l.startsWith('- ['))).toHaveLength(2);
    expect(await generateDigestContext({ enabled: false })).toBe('');
    expect(
      (await generateDigestContext({ maxCount: 1 }))
        .split('\n')
        .filter((l) => l.startsWith('- ['))
    ).toHaveLength(1);
  });
});
