/**
 * Issue #117：IndexManager 不应把 raw/ 源文件当作 wiki 页面纳入索引与 AutoRAG。
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  getUserDataDirOverride,
  setUserDataDirOverride,
} from '@openliri/infra/environment';
import { IndexManager } from '@openliri/knowledge/IndexManager';
import { AutoRagService } from '@openliri/knowledge/AutoRagService';
import type { KnowledgeEmbeddingManager } from '@openliri/knowledge/runtime';

let home: string;
let previousOverride: string | null;
let knowledgeRoot: string;

const fakeEmbedding = {
  initialize: async () => {},
  embedOne: async () => [],
} as unknown as KnowledgeEmbeddingManager;

beforeEach(() => {
  previousOverride = getUserDataDirOverride();
  home = mkdtempSync(join(tmpdir(), 'kb-index-raw-'));
  setUserDataDirOverride(home);
  knowledgeRoot = join(home, 'knowledge');
  for (const dir of [
    'wiki',
    'raw',
    join('domains', 'finance', 'raw'),
    join('domains', 'finance', 'wiki'),
  ]) {
    mkdirSync(join(knowledgeRoot, dir), { recursive: true });
  }
  writeFileSync(
    join(knowledgeRoot, 'wiki', 'page.md'),
    '---\ntitle: Wiki Page\nkind: summary\n---\n# Wiki Page\n普通页面'
  );
  writeFileSync(
    join(knowledgeRoot, 'raw', 'source.md'),
    '---\ntitle: Raw Source\n---\nrawOnlyKeyword 原始资料'
  );
  writeFileSync(
    join(knowledgeRoot, 'domains', 'finance', 'raw', 'raw-fin.md'),
    '---\ntitle: Raw Fin\n---\nrawFinOnlyKeyword 域原始资料'
  );
  writeFileSync(
    join(knowledgeRoot, 'domains', 'finance', 'wiki', 'fin.md'),
    '---\ntitle: Fin Wiki\nkind: summary\n---\n# Fin Wiki\n域页面'
  );
});

afterEach(() => {
  setUserDataDirOverride(previousOverride);
  try {
    rmSync(home, { recursive: true, force: true });
  } catch {
    // Windows 临时目录句柄释放滞后时交给系统清理
  }
});

describe('IndexManager 跳过 raw 源文件', () => {
  it('listPages 只列出 wiki 页面，不包含 raw 与 domains/*/raw', async () => {
    const manager = new IndexManager(knowledgeRoot);
    const pages = await manager.listPages();

    expect(pages).toContain('wiki/page.md');
    expect(pages).toContain('domains/finance/wiki/fin.md');
    expect(pages.some((p) => p === 'raw/source.md')).toBe(false);
    expect(pages.some((p) => p.includes('/raw/'))).toBe(false);
  });

  it('updateIndexMd 生成的 index.md 不含 raw 源文件', async () => {
    const manager = new IndexManager(knowledgeRoot);
    await manager.updateIndexMd();

    const indexPath = join(knowledgeRoot, 'index.md');
    expect(existsSync(indexPath)).toBe(true);
    const content = readFileSync(indexPath, 'utf-8');
    expect(content).toContain('Wiki Page');
    expect(content).not.toContain('Raw Source');
    expect(content).not.toContain('Raw Fin');
  });

  it('AutoRagService L2 检索不命中 raw 源文件', async () => {
    const rag = new AutoRagService(knowledgeRoot, fakeEmbedding);
    const results = await rag.searchPages(['rawOnlyKeyword']);

    expect(results.map((r) => r.filename)).not.toContain('raw/source.md');
    expect(results.some((r) => r.filename.includes('raw/'))).toBe(false);
  });
});
