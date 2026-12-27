/**
 * Issue #1643：AutoRagService 元数据仅来自 frontmatter。
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AutoRagService } from '@openliri/knowledge/AutoRagService';

let root: string;
let svc: AutoRagService;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'kb-autorag-meta-'));
  writeFileSync(
    join(root, 'a.md'),
    'needle content\ntitle: Fake\nkind: evil',
    'utf-8'
  );
  writeFileSync(
    join(root, 'b.md'),
    '---\ntitle: Real\nkind: note\n---\nneedle2',
    'utf-8'
  );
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

describe('AutoRag 正文元数据不污染', () => {
  it('正文 title/kind 行不影响结果；正常 frontmatter 不回归', async () => {
    const a = await svc.searchPages(['needle'], 3);
    const hitA = a.find((r) => r.filename === 'a.md');
    expect(hitA?.title).toBe('a');
    expect(hitA?.kind).toBe('其他');

    const b = await svc.searchPages(['needle2'], 3);
    const hitB = b.find((r) => r.filename === 'b.md');
    expect(hitB?.title).toBe('Real');
    expect(hitB?.kind).toBe('note');
  });
});
