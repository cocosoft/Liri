/**
 * 编译产物路径安全回归（P0-06）
 *
 * LLM 返回的 kind/id 只能决定知识库根内的安全文件名，不得越出根目录。
 */
import { describe, it, expect, beforeEach, afterEach } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, basename } from 'node:path';
import {
  getUserDataDirOverride,
  isPathWithin,
  setUserDataDirOverride,
} from '@openliri/infra/environment';
import {
  getKnowledgeRuntime,
  registerKnowledgeRuntime,
} from '@openliri/knowledge/runtime';
import { KnowledgeCompiler } from '@openliri/knowledge/KnowledgeCompiler';

let tempHome: string;
let previousOverride: string | null;
const originalRuntime = getKnowledgeRuntime();

beforeEach(() => {
  previousOverride = getUserDataDirOverride();
  tempHome = mkdtempSync(join(tmpdir(), 'kb-compiler-path-'));
  setUserDataDirOverride(tempHome);
  registerKnowledgeRuntime({
    ...originalRuntime,
    createMaxOutputRetryState: (maxTokens) => ({
      currentMaxTokens: maxTokens,
      retryCount: 0,
    }),
    advanceMaxOutputRetry: (_reason, state) => ({
      shouldRetry: false,
      currentMaxTokens: state.currentMaxTokens,
      retryCount: state.retryCount ?? 0,
    }),
    recordLlmRequest: () => {},
  });
});

afterEach(() => {
  registerKnowledgeRuntime(originalRuntime);
  setUserDataDirOverride(previousOverride);
  rmSync(tempHome, { recursive: true, force: true });
});

describe('KnowledgeCompiler 生成页面路径安全', () => {
  it('LLM 返回 kind/id 路径穿越时页面仍落在知识库根内', async () => {
    const output = [
      '---\nid: overview\ntitle: 概述\nkind: summary\ntags: []\nsummary: 概览\n---\n\n正文',
      '---\nid: ../../evil\ntitle: 越界页\nkind: ../../outside\ntags: []\nsummary: 越界\n---\n\n## 内容',
    ].join('\n---page-break---\n');

    const ai = {
      generate: async () => ({ content: output }),
    } as unknown as ConstructorParameters<typeof KnowledgeCompiler>[0];
    const compiler = new KnowledgeCompiler(ai);
    const mainDir = join(tempHome, 'knowledge');
    const targetPath = join(mainDir, 'summary.md');

    const pages = await (
      compiler as unknown as {
        generateManyPages(
          title: string,
          rawContent: string,
          targetPath: string,
          model?: string
        ): Promise<Array<{ filePath: string; content: string }>>;
      }
    ).generateManyPages('标题', 'raw content', targetPath);

    expect(pages).toHaveLength(2);
    for (const page of pages) {
      const resolved = resolve(page.filePath);
      expect(isPathWithin(mainDir, resolved)).toBe(true);
      expect(page.filePath).not.toContain('..');
      expect(basename(page.filePath)).toMatch(/^[a-z0-9-]+\.md$/);
    }
  });
});
