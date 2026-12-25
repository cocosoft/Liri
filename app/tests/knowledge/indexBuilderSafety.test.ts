/**
 * IndexBuilder 增量/全量构建安全回归（P1-09）
 */
import { describe, it, expect, beforeEach, afterEach } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync, utimesSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  getKnowledgeRuntime,
  registerKnowledgeRuntime,
} from '@openliri/knowledge/runtime';
import { IndexBuilder } from '@openliri/knowledge/semantic/builder';
import { SemanticStore } from '@openliri/knowledge/semantic/store';

let tempRoot: string;
let indexDir: string;
const originalRuntime = getKnowledgeRuntime();
let embedOne: (text: string) => Promise<number[]>;

beforeEach(() => {
  tempRoot = mkdtempSync(join(tmpdir(), 'kb-builder-root-'));
  indexDir = mkdtempSync(join(tmpdir(), 'kb-builder-index-'));
  embedOne = async () => [0.1, 0.2];
  registerKnowledgeRuntime({
    ...originalRuntime,
    getEmbeddingManager: () =>
      ({
        initialize: async () => {},
        embedOne: (text: string) => embedOne(text),
      }) as unknown as ReturnType<typeof originalRuntime.getEmbeddingManager>,
  });
});

afterEach(() => {
  registerKnowledgeRuntime(originalRuntime);
  try {
    rmSync(tempRoot, { recursive: true, force: true });
    rmSync(indexDir, { recursive: true, force: true });
  } catch {
    // Windows：句柄释放滞后时交给系统清理
  }
});

async function loadStore(): Promise<SemanticStore> {
  const store = new SemanticStore(indexDir, {
    provider: 'local',
    model: 'nomic-embed-text',
  });
  await store.load();
  return store;
}

describe('IndexBuilder 构建安全', () => {
  it('增量构建替换修改文件的旧分块，不残留旧内容', async () => {
    const file = join(tempRoot, 'doc.md');
    writeFileSync(file, 'oldtoken line1\noldtoken line2', 'utf-8');
    const builder = new IndexBuilder();

    const first = await builder.build({
      rootDir: tempRoot,
      indexDir,
      incremental: true,
      chunkOptions: { windowLines: 1, overlap: 0 },
    });
    expect(first.ok).toBe(true);

    writeFileSync(file, 'newtoken line1\nnewtoken line2', 'utf-8');
    const future = new Date(Date.now() + 5000);
    utimesSync(file, future, future);

    const second = await builder.build({
      rootDir: tempRoot,
      indexDir,
      incremental: true,
      chunkOptions: { windowLines: 1, overlap: 0 },
    });
    expect(second.ok).toBe(true);

    const rows = (await loadStore()).all.filter((e) => e.path === 'doc.md');
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.some((r) => r.text.includes('oldtoken'))).toBe(false);
    expect(rows.every((r) => r.text.includes('newtoken'))).toBe(true);
  });

  it('全量构建少量分块全部嵌入失败时返回失败并保留旧索引', async () => {
    const file = join(tempRoot, 'doc.md');
    writeFileSync(file, 'oldcontent', 'utf-8');
    const builder = new IndexBuilder();

    const first = await builder.build({
      rootDir: tempRoot,
      indexDir,
      incremental: false,
      chunkOptions: { windowLines: 100, overlap: 0 },
    });
    expect(first.ok).toBe(true);
    expect((await loadStore()).all.length).toBeGreaterThan(0);

    embedOne = async () => {
      throw new Error('embedding unavailable');
    };
    const second = await builder.build({
      rootDir: tempRoot,
      indexDir,
      incremental: false,
      chunkOptions: { windowLines: 100, overlap: 0 },
    });

    expect(second.ok).toBe(false);
    expect((await loadStore()).all.length).toBeGreaterThan(0);
  });
});
