/**
 * LineageStore addLinks 返回新增数与 domain 透传回归（issue #2237 / #2240）。
 */
import { afterEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { LineageStore } from '@openliri/knowledge/lineage/LineageStore';

const dirs: string[] = [];
const stores: LineageStore[] = [];
afterEach(async () => {
  while (stores.length) await stores.pop()!.close();
  for (const dir of dirs.splice(0)) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // 清理失败不影响断言
    }
  }
});

describe('LineageStore addLinks（issue #2237 / #2240）', () => {
  it('重复写入不增加计数，并按 domain 隔离查询', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'kb-lineage-'));
    dirs.push(dir);
    const store = new LineageStore(join(dir, 'knowledge.db'));
    stores.push(store);
    const artifacts = [
      { artifactType: 'record' as const, artifactId: 'r1' },
      { artifactType: 'record' as const, artifactId: 'r1' },
      { artifactType: 'rule' as const, artifactId: 'u1' },
    ];
    expect(await store.addLinks('doc-a', artifacts, 1, 'domain-a')).toBe(2);
    expect(await store.addLinks('doc-a', artifacts, 1, 'domain-a')).toBe(0);
    const links = await store.query({ docPath: 'doc-a', domain: 'domain-a' });
    expect(links).toHaveLength(2);
    expect(
      await store.query({ docPath: 'doc-a', domain: 'knowledge' })
    ).toEqual([]);
  });
});
