import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  SemanticStore,
  writeIndexEntriesStreaming,
  type IndexEntry,
} from '@openliri/knowledge/semantic/store';

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'semantic-write-'));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function entry(path: string): IndexEntry {
  return {
    path,
    startLine: 1,
    endLine: 2,
    text: `text-${path}`,
    embedding: new Float32Array([0.5, 0.25]),
    mtimeMs: 1,
  };
}

describe('Phase 36：语义索引流式写回', () => {
  it('writeIndexEntriesStreaming 逐条写入 JSONL', async () => {
    const file = join(dir, 'out.jsonl');
    await writeIndexEntriesStreaming(file, [entry('a.md'), entry('b.md')]);
    const lines = readFileSync(file, 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as { path: string; embedding: number[] });
    expect(lines).toHaveLength(2);
    expect(lines[0]?.path).toBe('a.md');
    expect(lines[0]?.embedding).toEqual([0.5, 0.25]);
    expect(lines[1]?.path).toBe('b.md');
  });

  it('replaceAll 原子写回后重新 load 保持条目一致', async () => {
    const store = new SemanticStore(dir, {
      provider: 'local',
      model: 'nomic-embed-text',
    });
    await store.replaceAll([entry('a.md'), entry('b.md')]);
    const reloaded = new SemanticStore(dir, {
      provider: 'local',
      model: 'nomic-embed-text',
    });
    await reloaded.load();
    expect(reloaded.size).toBe(2);
    expect(reloaded.all.map((e) => e.path)).toEqual(['a.md', 'b.md']);
  });
});
