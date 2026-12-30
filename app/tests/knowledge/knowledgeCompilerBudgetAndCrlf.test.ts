/**
 * KnowledgeCompiler maxTokens 校验与 CRLF frontmatter 回归
 * （issue #2535 / #2526）。
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  getUserDataDirOverride,
  setUserDataDirOverride,
} from '@openliri/infra/environment';
import {
  getKnowledgeRuntime,
  registerKnowledgeRuntime,
} from '@openliri/knowledge/runtime';
import { KnowledgeCompiler } from '@openliri/knowledge/KnowledgeCompiler';

const originalRuntime = getKnowledgeRuntime();
let home: string;
let previousOverride: string | null;

beforeEach(() => {
  previousOverride = getUserDataDirOverride();
  home = mkdtempSync(join(tmpdir(), 'kb-compiler-budget-crlf-'));
  setUserDataDirOverride(home);
  registerKnowledgeRuntime({
    ...originalRuntime,
    getMaxOutputTokens: async (model: string) => {
      if (model === 'zero') return 0;
      if (model === 'negative') return -1;
      if (model === 'nan') return Number.NaN;
      if (model === 'huge') return 999999;
      return 4096;
    },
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
  try {
    rmSync(home, { recursive: true, force: true });
  } catch {
    // Windows 句柄释放滞后交给系统临时目录清理
  }
});

describe('KnowledgeCompiler resolveCompileMaxTokens（issue #2535）', () => {
  it('非法 max_output_tokens 回退默认预算，合法值保留并受上限约束', async () => {
    const compiler = new KnowledgeCompiler({} as never);
    const resolve = (
      compiler as unknown as {
        resolveCompileMaxTokens(model?: string): Promise<number>;
      }
    ).resolveCompileMaxTokens.bind(compiler);

    expect(await resolve('zero')).toBe(8192);
    expect(await resolve('negative')).toBe(8192);
    expect(await resolve('nan')).toBe(8192);
    expect(await resolve('valid')).toBe(4096);
    expect(await resolve('huge')).toBe(64000);
  });
});

describe('KnowledgeCompiler CRLF frontmatter（issue #2526）', () => {
  it('CRLF/LF frontmatter 均可提取 id/kind', () => {
    const compiler = new KnowledgeCompiler({} as never);
    const extract = (
      compiler as unknown as {
        extractFrontmatterField(block: string, field: string): string | null;
      }
    ).extractFrontmatterField.bind(compiler);

    const crlf = '---\r\nid: concept-x\r\nkind: concept\r\n---\r\n\r\nbody';
    expect(extract(crlf, 'id')).toBe('concept-x');
    expect(extract(crlf, 'kind')).toBe('concept');
    expect(extract('---\nid: lf-id\nkind: entity\n---\n', 'id')).toBe('lf-id');
    expect(extract('---\nid: lf-id\nkind: entity\n---\n', 'kind')).toBe(
      'entity'
    );
  });

  it('CRLF 输出为概念页生成的路径使用指定 kind/id', async () => {
    const output = [
      '---\r\nid: overview\r\ntitle: 概述\r\nkind: summary\r\n---\r\n\r\n正文',
      '---\r\nid: related-concept\r\ntitle: 关联概念\r\nkind: concept\r\n---\r\n\r\n内容',
    ].join('\n---page-break---\n');
    const ai = {
      generate: async () => ({
        content: output,
        finish_reason: 'stop',
        usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
      }),
    } as never;
    const compiler = new KnowledgeCompiler(ai);
    const mainDir = join(home, 'knowledge');
    const generateManyPages = (
      compiler as unknown as {
        generateManyPages(
          title: string,
          rawContent: string,
          targetPath: string,
          model?: string
        ): Promise<Array<{ filePath: string; content: string }>>;
      }
    ).generateManyPages.bind(compiler);

    const pages = await generateManyPages(
      '标题',
      'raw content',
      join(mainDir, 'summary.md')
    );
    expect(pages).toHaveLength(2);
    expect(
      pages[1]!.filePath.endsWith(join('concept', 'related-concept.md'))
    ).toBe(true);
  });
});
