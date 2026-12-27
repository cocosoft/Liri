/**
 * Issue #1424：AutoRagService 负数 topK/maxPages 边界收敛。
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AutoRagService } from '@openliri/knowledge/AutoRagService';

let root: string;
let svc: AutoRagService;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'kb-autorag-bounds-'));
  writeFileSync(join(root, 'a.md'), 'alpha content', 'utf-8');
  writeFileSync(join(root, 'b.md'), 'beta content', 'utf-8');
  const fakeEmbedding = {
    initialize: async () => undefined,
    embedOne: async () => [1, 0],
  };
  svc = new AutoRagService(root, fakeEmbedding as never);
});

afterEach(() => {
  try {
    rmSync(root, { recursive: true, force: true });
  } catch {
    // Windows 临时目录句柄释放滞后时交给系统清理
  }
});

describe('AutoRagService 分页/topK 边界', () => {
  it('负数/0 收敛为空；正常分页不回归', async () => {
    expect(await svc.semanticSearch('q', -1)).toHaveLength(0);
    expect(await svc.semanticSearch('q', 0)).toHaveLength(0);
    expect(await svc.semanticSearch('q', 1)).toHaveLength(1);
    expect(await svc.semanticSearch('q', 2)).toHaveLength(2);
    expect(await svc.searchPages(['alpha'], -1)).toHaveLength(0);

    const ret = await svc.retrieve('alpha', {
      keywords: [],
      maxPages: -1,
      allowSemanticFallback: true,
    });
    expect(ret).toHaveLength(0);

    expect(await svc.searchPages(['alpha'], 2)).toHaveLength(1);
    expect(await svc.semanticSearch('q')).toHaveLength(2);
  });
});
