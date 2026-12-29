/** #2038/#2035：向量条目自定义 id 与父子章节分块回归。 */
import { describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { JsonlVectorStore } from '@openliri/knowledge/semantic/JsonlVectorStore';
import { parentChildChunk } from '@openliri/knowledge/semantic/chunkStrategies';

describe('知识库第 6 轮修复', () => {
  it('#2038 自定义 id 持久化并可 getById，缺省 id 兼容', async () => {
    const dir = mkdtempSync(join(tmpdir(), `id-${randomUUID().slice(0, 6)}-`));
    try {
      const store = new JsonlVectorStore(dir, {
        provider: 'test',
        model: 'm',
      });
      await store.initialize();
      await store.upsert([
        {
          id: 'custom-id',
          path: 'doc.md',
          startLine: 1,
          endLine: 1,
          text: 'x',
          embedding: new Float32Array([1, 0]),
          mtimeMs: 1,
        },
        {
          id: 'doc.md#L2-L2',
          path: 'doc.md',
          startLine: 2,
          endLine: 2,
          text: 'y',
          embedding: new Float32Array([1, 0]),
          mtimeMs: 1,
        },
      ]);
      const all = await store.getAllEntries();
      expect(all.map((e) => e.id)).toContain('custom-id');
      expect((await store.getById('custom-id'))?.text).toBe('x');
      expect((await store.getById('doc.md#L2-L2'))?.text).toBe('y');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('#2035 多标题文档生成多个父块并正确挂载子块', () => {
    const chunks = parentChildChunk(
      '# 第一章\nalpha\n# 第二章\nbeta\ngamma',
      'f.md'
    );
    const parents = chunks.filter((c) => c.text.startsWith('[摘要]'));
    expect(parents).toHaveLength(2);
    const byParent = new Map<string, string[]>();
    for (const c of chunks) {
      if (!c.text.startsWith('[摘要]') && c.parentChunkId) {
        const list = byParent.get(c.parentChunkId) ?? [];
        list.push(c.contextHeader ?? '');
        byParent.set(c.parentChunkId, list);
      }
    }
    expect(byParent.size).toBe(2);
  });
});
