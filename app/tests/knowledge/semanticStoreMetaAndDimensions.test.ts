/**
 * 语义索引元数据校验、空索引元数据清理与维度一致性回归
 * （issue #2554 / #2553 / #2552）。
 */
import { afterEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import {
  SemanticStore,
  readIndexMeta,
  type IndexEntry,
} from '@openliri/knowledge/semantic/store';

const dirs: string[] = [];
const identity = { provider: 'test', model: 'm' };

function makeDir(): string {
  const dir = mkdtempSync(
    join(tmpdir(), `sem-meta-${randomUUID().slice(0, 6)}-`)
  );
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function entry(path: string, embedding: number[]): IndexEntry {
  return {
    path,
    startLine: 1,
    endLine: 1,
    text: path,
    embedding: new Float32Array(embedding),
    mtimeMs: 1,
  };
}

describe('readIndexMeta 严格字段校验（issue #2554）', () => {
  it('畸形字段类型/版本不符/缺失返回 null，合法 meta 正常解析', async () => {
    const dir = makeDir();
    mkdirSync(dir, { recursive: true });
    const metaPath = join(dir, 'index.meta.json');

    const invalidMetas: unknown[] = [
      { version: 'x', dim: 'bad', provider: {}, model: [], updatedAt: 123 },
      { version: 1, dim: 'bad', provider: 'p', model: 'm', updatedAt: '' },
      { version: 1, dim: 2, provider: {}, model: 'm', updatedAt: '' },
      { version: 1, dim: 2, provider: 'p', model: [], updatedAt: '' },
      { version: 1, dim: 2, provider: 'p', model: 'm', updatedAt: 123 },
      { version: 1, dim: 0, provider: 'p', model: 'm', updatedAt: '' },
      { version: 1, dim: -1, provider: 'p', model: 'm', updatedAt: '' },
      { version: 99, dim: 2, provider: 'p', model: 'm', updatedAt: '' },
      { dim: 2, provider: 'p', model: 'm' },
    ];
    for (const invalid of invalidMetas) {
      writeFileSync(metaPath, JSON.stringify(invalid), 'utf8');
      expect(await readIndexMeta(dir)).toBeNull();
    }

    writeFileSync(
      metaPath,
      JSON.stringify({
        provider: 'p',
        model: 'm',
        version: 1,
        dim: 2,
        updatedAt: '2026-01-01T00:00:00.000Z',
      }),
      'utf8'
    );
    expect(await readIndexMeta(dir)).toEqual({
      provider: 'p',
      model: 'm',
      version: 1,
      dim: 2,
      updatedAt: '2026-01-01T00:00:00.000Z',
    });
  });
});

describe('replaceAll([]) 清理陈旧元数据（issue #2553）', () => {
  it('清空索引后不再报告旧的 dim', async () => {
    const dir = makeDir();
    const store = new SemanticStore(dir, identity);
    await store.add([entry('a.md', [1, 0])]);
    expect((await readIndexMeta(dir))?.dim).toBe(2);

    await store.replaceAll([]);
    expect(store.size).toBe(0);
    expect(store.dimension).toBe(0);
    const meta = await readIndexMeta(dir);
    expect(meta === null || meta.dim === 0).toBe(true);
  });
});

describe('向量维度一致性（issue #2552）', () => {
  it('add 混合维度整批拒绝且不部分写入', async () => {
    const dir = makeDir();
    const store = new SemanticStore(dir, identity);

    await expect(
      store.add([entry('a.md', [1, 0]), entry('b.md', [1, 0, 0])])
    ).rejects.toThrow();
    expect(store.size).toBe(0);
    expect(store.dimension).toBe(0);

    await store.add([entry('a.md', [1, 0])]);
    await expect(store.add([entry('b.md', [1, 0, 0])])).rejects.toThrow();
    expect(store.size).toBe(1);
    expect(store.search(new Float32Array([1, 0]), 10, 0)).toHaveLength(1);
  });

  it('add 拒绝空向量', async () => {
    const dir = makeDir();
    const store = new SemanticStore(dir, identity);
    await expect(store.add([entry('a.md', [])])).rejects.toThrow();
    expect(store.size).toBe(0);
  });

  it('replaceAll 混合维度拒绝且保持原索引不变', async () => {
    const dir = makeDir();
    const store = new SemanticStore(dir, identity);
    await store.add([entry('a.md', [1, 0])]);

    await expect(
      store.replaceAll([entry('b.md', [1, 0, 0]), entry('c.md', [0, 1])])
    ).rejects.toThrow();
    expect(store.size).toBe(1);
    expect(store.dimension).toBe(2);

    const reloaded = new SemanticStore(dir, identity);
    await reloaded.load();
    expect(reloaded.size).toBe(1);
    expect(reloaded.all[0]?.path).toBe('a.md');
  });

  it('load 跳过与当前维度不一致的条目', async () => {
    const dir = makeDir();
    const line = (p: string, embedding: number[]) =>
      JSON.stringify({
        path: p,
        startLine: 1,
        endLine: 1,
        text: p,
        embedding,
        mtimeMs: 1,
      });
    writeFileSync(
      join(dir, 'index.jsonl'),
      [line('a.md', [1, 0]), line('b.md', [1, 0, 0])].join('\n') + '\n',
      'utf8'
    );

    const store = new SemanticStore(dir, identity);
    await store.load();
    expect(store.dimension).toBe(2);
    expect(store.all.map((e) => e.path)).toEqual(['a.md']);
  });
});
