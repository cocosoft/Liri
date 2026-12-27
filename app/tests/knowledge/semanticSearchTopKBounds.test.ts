/**
 * Issue #1415：SemanticStore.search topK 负数/0/NaN 边界收敛。
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SemanticStore } from '@openliri/knowledge/semantic/store';

let dir: string;
let store: SemanticStore;

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'kb-semantic-topk-'));
  store = new SemanticStore(dir, { provider: 'p', model: 'm' });
  const entries = [0, 1, 2].map((i) => ({
    path: `doc${i}.md`,
    startLine: 1,
    endLine: 1,
    text: `text ${i}`,
    embedding: new Float32Array([1, 0]),
    mtimeMs: 1,
  }));
  await store.add(entries);
});

afterEach(() => {
  try {
    rmSync(dir, { recursive: true, force: true });
  } catch {
    // Windows 临时目录句柄释放滞后时交给系统清理
  }
});

describe('SemanticStore.search topK 边界', () => {
  it('负数/0 返回空；NaN 回退默认；正常 topK 不回归', () => {
    const q = new Float32Array([1, 0]);
    expect(store.search(q, -1)).toHaveLength(0);
    expect(store.search(q, 0)).toHaveLength(0);
    expect(store.search(q, 2)).toHaveLength(2);
    expect(store.search(q)).toHaveLength(3);
    expect(store.search(q, Number.NaN)).toHaveLength(3);
  });
});
