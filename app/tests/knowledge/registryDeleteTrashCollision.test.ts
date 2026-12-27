/**
 * Issue #1652：KnowledgeBaseRegistry.deleteBase 同毫秒回收站路径唯一。
 */
import { afterEach, beforeEach, describe, expect, it, spyOn } from 'bun:test';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { KnowledgeBaseRegistry } from '@openliri/knowledge/KnowledgeBaseRegistry';

let root: string;
let registry: KnowledgeBaseRegistry;
let nowSpy: ReturnType<typeof spyOn>;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'kb-registry-trash-collision-'));
  registry = new KnowledgeBaseRegistry();
  registry.setKnowledgeRoot(root);
  nowSpy = spyOn(Date, 'now').mockReturnValue(1700000000000);
});

afterEach(() => {
  nowSpy.mockRestore();
  try {
    rmSync(root, { recursive: true, force: true });
  } catch {
    // Windows 临时目录句柄释放滞后时交给系统清理
  }
});

describe('KnowledgeBaseRegistry 回收站路径冲突', () => {
  it('同毫秒重复删除成功且回收站各自保留', async () => {
    await registry.createBase('a', 'A');
    await registry.deleteBase('a');
    await registry.createBase('a', 'A');
    await expect(registry.deleteBase('a')).resolves.toBeUndefined();

    const trashed = readdirSync(join(root, '.trash-bases'));
    expect(trashed).toHaveLength(2);
    const bases = await registry.listBases();
    expect(bases.map((b) => b.name)).not.toContain('a');
  });
});
