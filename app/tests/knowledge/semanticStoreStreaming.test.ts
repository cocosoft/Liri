import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  SemanticStore,
  streamIndexEntries,
  type IndexEntry,
} from '@openliri/knowledge/semantic/store';

let dir: string;
let dataPath: string;

function line(path: string, text: string): string {
  return JSON.stringify({
    path,
    startLine: 1,
    endLine: 2,
    text,
    embedding: [0.1, 0.2, 0.3],
    mtimeMs: 10,
  });
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'semantic-stream-'));
  dataPath = join(dir, 'index.jsonl');
  writeFileSync(
    dataPath,
    [
      line('a.md', '中文内容一'),
      'not-json-line',
      line('b.md', 'content-two'),
    ].join('\n') + '\n',
    'utf8'
  );
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe('Phase 36：语义索引流式加载', () => {
  it('streamIndexEntries 逐行解析有效条目、跳过损坏行并上报错误', async () => {
    const entries: IndexEntry[] = [];
    const errors: unknown[] = [];
    await streamIndexEntries(
      dataPath,
      (entry) => entries.push(entry),
      (err) => errors.push(err)
    );
    expect(entries).toHaveLength(2);
    expect(entries[0]?.text).toBe('中文内容一');
    expect(entries[1]?.path).toBe('b.md');
    expect(entries[0]?.embedding).toBeInstanceOf(Float32Array);
    expect(errors).toHaveLength(1);
  });

  it('SemanticStore.load 使用流式解析且保持损坏行跳过语义', async () => {
    const store = new SemanticStore(dir, {
      provider: 'local',
      model: 'nomic-embed-text',
    });
    await store.load();
    expect(store.size).toBe(2);
    expect(store.dimension).toBe(3);
    expect(store.all.map((e) => e.path)).toEqual(['a.md', 'b.md']);
  });
});
