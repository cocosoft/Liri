/**
 * SemanticIndexUpdater 增量索引安全回归（P1-08）
 */
import { describe, it, expect, beforeEach, afterEach } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SemanticIndexUpdater } from '@openliri/knowledge/SemanticIndexUpdater';
import { JsonlVectorStore } from '@openliri/knowledge/semantic/JsonlVectorStore';
import type { KnowledgeEmbeddingManager } from '@openliri/knowledge/runtime';
import type { VectorEntry } from '@openliri/knowledge/semantic/IVectorStore';

let tempRoot: string;
let indexDir: string;
let store: JsonlVectorStore;

function oldEntry(path: string): VectorEntry {
  return {
    id: `${path}#L1-L1`,
    path,
    startLine: 1,
    endLine: 1,
    text: '旧索引内容',
    embedding: new Float32Array([0.1, 0.2]),
    mtimeMs: 1,
  };
}

function makeUpdater(mgr: KnowledgeEmbeddingManager): SemanticIndexUpdater {
  return new SemanticIndexUpdater(mgr, {
    indexDir,
    knowledgeRoot: tempRoot,
    store,
    windowLines: 2,
    overlap: 0,
  });
}

beforeEach(async () => {
  tempRoot = mkdtempSync(join(tmpdir(), 'kb-sem-updater-root-'));
  indexDir = mkdtempSync(join(tmpdir(), 'kb-sem-updater-index-'));
  store = new JsonlVectorStore(indexDir, {
    provider: 'local',
    model: 'nomic-embed-text',
  });
  await store.initialize();
});

afterEach(() => {
  try {
    rmSync(tempRoot, { recursive: true, force: true });
    rmSync(indexDir, { recursive: true, force: true });
  } catch {
    // Windows：句柄释放滞后时交给系统清理
  }
});

describe('SemanticIndexUpdater 增量更新安全', () => {
  it('文件更新为空时删除旧索引', async () => {
    await store.upsert([oldEntry('doc.md')]);
    const filePath = join(tempRoot, 'doc.md');
    writeFileSync(filePath, '', 'utf-8');

    const manager = {
      embedOne: async () => [0.1, 0.2],
    } as unknown as KnowledgeEmbeddingManager;
    await makeUpdater(manager).appendIndex(filePath);

    expect(await store.getByPath('doc.md')).toEqual([]);
  });

  it('部分分块嵌入失败时保留旧索引、不写残缺新索引', async () => {
    await store.upsert([oldEntry('doc.md')]);
    const filePath = join(tempRoot, 'doc.md');
    writeFileSync(filePath, 'line1\nline2\nline3\nline4', 'utf-8');

    let calls = 0;
    const manager = {
      embedOne: async () => {
        calls++;
        if (calls >= 2) throw new Error('embedding unavailable');
        return [0.3, 0.4];
      },
    } as unknown as KnowledgeEmbeddingManager;
    await makeUpdater(manager).appendIndex(filePath);

    const rows = await store.getByPath('doc.md');
    expect(rows).toHaveLength(1);
    expect(rows[0]!.text).toBe('旧索引内容');
  });

  it('全部成功时替换旧索引', async () => {
    await store.upsert([oldEntry('doc.md')]);
    const filePath = join(tempRoot, 'doc.md');
    writeFileSync(filePath, 'line1\nline2\nline3\nline4', 'utf-8');

    const manager = {
      embedOne: async () => [0.3, 0.4],
    } as unknown as KnowledgeEmbeddingManager;
    await makeUpdater(manager).appendIndex(filePath);

    const rows = await store.getByPath('doc.md');
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.every((r) => r.text !== '旧索引内容')).toBe(true);
  });
});
