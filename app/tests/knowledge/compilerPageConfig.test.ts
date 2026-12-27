/**
 * Issue #318：compiler.minPagesPerFile/maxPagesPerFile 配置应写入编译提示词。
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  getUserDataDirOverride,
  setUserDataDirOverride,
} from '@openliri/infra/environment';
import { KnowledgeCompiler } from '@openliri/knowledge/KnowledgeCompiler';

let home: string;
let previousOverride: string | null;

beforeEach(() => {
  previousOverride = getUserDataDirOverride();
  home = mkdtempSync(join(tmpdir(), 'kb-compiler-pages-'));
  setUserDataDirOverride(home);
  mkdirSync(join(home, 'config'), { recursive: true });
  writeFileSync(
    join(home, 'config', 'knowledge.json'),
    JSON.stringify({ compiler: { minPagesPerFile: 3, maxPagesPerFile: 5 } }),
    'utf-8'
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

describe('KnowledgeCompiler 页数配置', () => {
  it('提示词使用配置的 min/max，移除配置回退默认 2/8', async () => {
    const prompts: string[] = [];
    const ai = {
      generate: async (messages: Array<{ content: string }>) => {
        prompts.push(messages[0]?.content ?? '');
        return {
          content: '---\ntitle: T\nkind: summary\n---\nbody',
          finish_reason: 'stop',
          usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
        };
      },
    };
    const compiler = new KnowledgeCompiler(ai as never);
    const generateManyPages = (
      compiler as unknown as {
        generateManyPages: (
          title: string,
          rawContent: string,
          targetPath: string,
          model?: string
        ) => Promise<Array<{ filePath: string; content: string }>>;
      }
    ).generateManyPages.bind(compiler);

    await generateManyPages('T', 'body', join(home, 'knowledge', 'T.md'));
    expect(prompts[0]).toContain('至少 3 页，最多 5 页');

    unlinkSync(join(home, 'config', 'knowledge.json'));
    await generateManyPages('T', 'body', join(home, 'knowledge', 'T.md'));
    expect(prompts[1]).toContain('至少 2 页，最多 8 页');
  });
});
