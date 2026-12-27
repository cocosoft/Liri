/**
 * Issue #170：KnowledgeBaseWriter 与 knowledge_export 的 frontmatter 需要安全转义。
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  getUserDataDirOverride,
  setUserDataDirOverride,
} from '@openliri/infra/environment';
import { parseKnowledgeFrontmatter } from '@openliri/knowledge/frontmatter';
import { KnowledgeBaseWriter } from '@openliri/knowledge/KnowledgeBaseWriter';
import { KnowledgeExportTool } from '@openliri/knowledge/tools/KnowledgeExportTool';
import { knowledgeDocsProvider } from '@openliri/docs/FileDocsProvider';
import type { FileDocEntry } from '@openliri/docs/FileDocsProvider';

let home: string;
let previousOverride: string | null;
const originalBuildIndex = knowledgeDocsProvider.buildIndex.bind(
  knowledgeDocsProvider
);

beforeEach(() => {
  previousOverride = getUserDataDirOverride();
  home = mkdtempSync(join(tmpdir(), 'kb-writer-export-escape-'));
  setUserDataDirOverride(home);
  mkdirSync(join(home, 'knowledge'), { recursive: true });
});

afterEach(() => {
  knowledgeDocsProvider.buildIndex = originalBuildIndex;
  setUserDataDirOverride(previousOverride);
  try {
    rmSync(home, { recursive: true, force: true });
  } catch {
    // Windows 临时目录句柄释放滞后时交给系统清理
  }
});

describe('Writer 与导出 frontmatter 转义', () => {
  it('KnowledgeBaseWriter 写入特殊字符元数据后可被正确解析', async () => {
    const writer = new KnowledgeBaseWriter();
    const title = 'T"x';
    const category = 'cat"y\ninjected: true';
    const result = await writer.writeEntry({
      title,
      content: 'body',
      category,
      tags: ['a"b', 'c\\d'],
      source: 'test',
    });

    expect(result.success).toBe(true);
    const doc = readFileSync(writer.resolveEntryPath(title), 'utf-8');
    const fm = parseKnowledgeFrontmatter(doc).frontmatter;
    expect(fm.title).toBe(title);
    expect(fm.category).toBe(category);
    expect(fm.tags).toBe('a"b, c\\d');
    expect(fm.injected).toBeUndefined();
  });

  it('knowledge_export 导出的 Markdown frontmatter 可被正确解析', async () => {
    const entry: FileDocEntry = {
      relativePath: 'doc.md',
      title: 'Doc"x',
      content: 'body',
      category: 'cat"y\ninjected: true',
      fileName: 'doc.md',
      source: join(home, 'knowledge'),
    };
    knowledgeDocsProvider.buildIndex = async () => [entry];
    const targetDir = join(home, 'exports', 'knowledge');
    const tool = new KnowledgeExportTool();
    const result = await tool.execute(
      { format: 'markdown', targetDir },
      {} as never
    );

    expect(result.status).toBe('success');
    const files = readdirSync(targetDir).filter((f) => f.endsWith('.md'));
    expect(files).toHaveLength(1);
    const doc = readFileSync(join(targetDir, files[0]!), 'utf-8');
    const fm = parseKnowledgeFrontmatter(doc).frontmatter;
    expect(fm.title).toBe('Doc"x');
    expect(fm.category).toBe('cat"y\ninjected: true');
    expect(fm.injected).toBeUndefined();
  });
});
