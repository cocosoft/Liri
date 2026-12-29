/**
 * #1947 / #1971 / #1973 / #1975：向量存储与相似度修复回归。
 */
import { describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import {
  SemanticStore,
  cosineSimilarity,
} from '@openliri/knowledge/semantic/store';
import { JsonlVectorStore } from '@openliri/knowledge/semantic/JsonlVectorStore';

const identity = { provider: 'test', model: 'm', version: 1 } as never;

describe('#1947 SemanticStore.load 维度重置', () => {
  it('加载不同维度索引后 dimension 更新且查询命中；空索引重置为 0', async () => {
    const dir = mkdtempSync(join(tmpdir(), `sem-${randomUUID().slice(0, 6)}-`));
    try {
      const store = new SemanticStore(dir, identity);
      await store.add([
        {
          path: 'a',
          startLine: 1,
          endLine: 1,
          text: 'a',
          embedding: new Float32Array([1, 0]),
          mtimeMs: 1,
        },
      ]);
      expect(store.dimension).toBe(2);
      await store.load();
      const line = JSON.stringify({
        path: 'b',
        startLine: 1,
        endLine: 1,
        text: 'b',
        embedding: [1, 0, 0],
        mtimeMs: 2,
      });
      writeFileSync(join(dir, 'index.jsonl'), line + '\n', 'utf8');
      await store.load();
      expect(store.dimension).toBe(3);
      expect(store.search(new Float32Array([1, 0, 0]), 5, 0)).toHaveLength(1);
      writeFileSync(join(dir, 'index.jsonl'), '', 'utf8');
      await store.load();
      expect(store.dimension).toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('#1971/#1973 JsonlVectorStore upsert/clear', () => {
  it('同 id 重复 upsert 替换为最新且不重复；clear 后重新加载为空', async () => {
    const dir = mkdtempSync(join(tmpdir(), `vec-${randomUUID().slice(0, 6)}-`));
    try {
      const make = async () => {
        const store = new JsonlVectorStore(dir, identity);
        await store.initialize();
        return store;
      };
      const store = await make();
      const entry = (text: string) => ({
        id: 'a#L1-L1',
        path: 'a',
        startLine: 1,
        endLine: 1,
        text,
        embedding: new Float32Array([1, 0]),
        mtimeMs: 1,
      });
      await store.upsert([entry('old')]);
      await store.upsert([entry('new')]);
      expect(await store.count()).toBe(1);
      expect((await store.getById('a#L1-L1'))?.text).toBe('new');
      expect(await store.search(new Float32Array([1, 0]), 5, 0)).toHaveLength(
        1
      );

      await store.clear();
      expect(await store.count()).toBe(0);
      const reopened = await make();
      expect(await reopened.count()).toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('#1975 cosineSimilarity 维度校验', () => {
  it('维度不等/空向量返回 0；同维正常', () => {
    expect(
      cosineSimilarity(new Float32Array([1, 0]), new Float32Array([1]))
    ).toBe(0);
    expect(
      cosineSimilarity(new Float32Array([1, 0]), new Float32Array([1, 0, 0]))
    ).toBe(0);
    expect(cosineSimilarity(new Float32Array([]), new Float32Array([]))).toBe(
      0
    );
    expect(
      cosineSimilarity(new Float32Array([1, 0]), new Float32Array([1, 0]))
    ).toBe(1);
    expect(
      cosineSimilarity(new Float32Array([1, 0]), new Float32Array([0, 1]))
    ).toBe(0);
  });
});
