/**
 * AutoRagService 检索链路回归（P1-10）
 */
import { describe, it, expect, beforeEach, afterEach } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AutoRagService } from '@openliri/knowledge/AutoRagService';
import type { KnowledgeEmbeddingManager } from '@openliri/knowledge/runtime';

let root: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'kb-autorag-'));
});

afterEach(() => {
  try {
    rmSync(root, { recursive: true, force: true });
  } catch {
    // Windows：句柄释放滞后时交给系统清理
  }
});

describe('AutoRagService 检索链路', () => {
  it('L2 检索递归覆盖 kind 子目录页面', async () => {
    mkdirSync(join(root, 'concept'), { recursive: true });
    writeFileSync(
      join(root, 'concept', 'deep.md'),
      '---\ntitle: 深层概念\nkind: concept\n---\n\nsubdirUniqueKeyword',
      'utf-8'
    );
    const service = new AutoRagService(
      root,
      {} as unknown as KnowledgeEmbeddingManager
    );

    const results = await service.searchPages(['subdirUniqueKeyword']);

    expect(results).toHaveLength(1);
    expect(results[0]!.filename).toBe('concept/deep.md');
  });

  it('初始化必须 await，且未变更页面不重复嵌入', async () => {
    writeFileSync(
      join(root, 'page.md'),
      '---\ntitle: 页面\nkind: concept\n---\n\n页面正文内容',
      'utf-8'
    );
    let initialized = false;
    let embedCalls = 0;
    let calledBeforeInit = false;
    const manager = {
      initialize: async () => {
        await new Promise((resolve) => setTimeout(resolve, 0));
        initialized = true;
      },
      embedOne: async () => {
        if (!initialized) calledBeforeInit = true;
        embedCalls++;
        return [0.5, 0.5];
      },
    } as unknown as KnowledgeEmbeddingManager;
    const service = new AutoRagService(root, manager);

    await service.retrieve('query', { keywords: ['nomatch'] });
    await service.retrieve('query', { keywords: ['nomatch'] });

    expect(calledBeforeInit).toBe(false);
    // 两次查询：每次 1 次 query 嵌入 + 页面仅首次嵌入 1 次 = 3
    expect(embedCalls).toBe(3);
  });
});
