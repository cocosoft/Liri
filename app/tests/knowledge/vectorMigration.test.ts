/**
 * 向量存储迁移与 setMeta 回归（P2-05/P2-06）
 */
import { describe, it, expect, beforeEach, afterEach } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { JsonlVectorStore } from '@openliri/knowledge/semantic/JsonlVectorStore';
import { migrate } from '@openliri/knowledge/MigrationService';
import type { VectorEntry } from '@openliri/knowledge/semantic/IVectorStore';

let dirA: string;
let dirB: string;
const identity = { provider: 'local', model: 'nomic-embed-text' };

function entry(path: string): VectorEntry {
  return {
    id: `${path}#L1-L1`,
    path,
    startLine: 1,
    endLine: 1,
    text: path,
    embedding: new Float32Array([0.1, 0.2]),
    mtimeMs: 1,
  };
}

beforeEach(() => {
  dirA = mkdtempSync(join(tmpdir(), 'kb-mig-a-'));
  dirB = mkdtempSync(join(tmpdir(), 'kb-mig-b-'));
});

afterEach(() => {
  try {
    rmSync(dirA, { recursive: true, force: true });
    rmSync(dirB, { recursive: true, force: true });
  } catch {
    // Windows：清理失败交给系统临时目录
  }
});

describe('JsonlVectorStore / MigrationService', () => {
  it('setMeta 不得清空已有向量条目', async () => {
    const store = new JsonlVectorStore(dirA, identity);
    await store.initialize();
    await store.upsert([entry('keep.md')]);

    await store.setMeta({
      provider: 'local',
      model: 'nomic-embed-text',
      version: 1,
      dim: 2,
      updatedAt: new Date().toISOString(),
    });

    expect(await store.getByPath('keep.md')).toHaveLength(1);
  });

  it('migrate 能从 JsonlVectorStore 真实迁移条目', async () => {
    const from = new JsonlVectorStore(dirA, identity);
    await from.initialize();
    await from.upsert([entry('doc.md')]);
    const to = new JsonlVectorStore(dirB, identity);
    await to.initialize();

    const report = await migrate(from, to);

    expect(report.success).toBe(true);
    expect(report.migratedCount).toBe(1);
    expect(await to.getByPath('doc.md')).toHaveLength(1);
  });
});
