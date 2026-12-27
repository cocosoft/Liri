/**
 * Issue #213：导出/导入保留 tags 与 source 元数据。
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
import { ToolExecutionStatus } from '@openliri/infra/utils/toolContract/ToolResult';
import { KnowledgeExportTool } from '@openliri/knowledge/tools/KnowledgeExportTool';
import { KnowledgeImportTool } from '@openliri/knowledge/tools/KnowledgeImportTool';
import { knowledgeDocsProvider } from '@openliri/docs/FileDocsProvider';
import type { FileDocEntry } from '@openliri/docs/FileDocsProvider';

let home: string;
let previousOverride: string | null;
const originalBuildIndex = knowledgeDocsProvider.buildIndex.bind(
  knowledgeDocsProvider
);

beforeEach(() => {
  previousOverride = getUserDataDirOverride();
  home = mkdtempSync(join(tmpdir(), 'kb-export-meta-'));
  setUserDataDirOverride(home);
  mkdirSync(join(home, 'knowledge'), { recursive: true });
  const entry: FileDocEntry = {
    relativePath: 'default/meta.md',
    title: 'Meta',
    content:
      '---\ntitle: Meta\ncategory: C\ntags: ["t1", "t2"]\nsource: "upload"\n---\n\nbody',
    category: 'C',
    fileName: 'meta.md',
    source: join(home, 'knowledge'),
    tags: ['t1', 't2'],
  };
  knowledgeDocsProvider.buildIndex = async () => [entry];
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

describe('knowledge_export/import 元数据保留', () => {
  it('Markdown/JSON 导出包含 tags 与 source', async () => {
    const tool = new KnowledgeExportTool();
    const mdDir = join(home, 'exports', 'md');
    const mdRes = await tool.execute(
      { format: 'markdown', targetDir: mdDir },
      {} as never
    );
    expect(mdRes.status).toBe(ToolExecutionStatus.SUCCESS);
    const mdFile = readdirSync(mdDir).find((f) => f.endsWith('.md'));
    expect(mdFile).toBeDefined();
    const fm = parseKnowledgeFrontmatter(
      readFileSync(join(mdDir, mdFile!), 'utf-8')
    ).frontmatter;
    expect(fm.tags).toBe('t1, t2');
    expect(fm.source).toBe('upload');

    const jsonDir = join(home, 'exports', 'json');
    const jsonRes = await tool.execute(
      { format: 'json', targetDir: jsonDir },
      {} as never
    );
    expect(jsonRes.status).toBe(ToolExecutionStatus.SUCCESS);
    const arr = JSON.parse(
      readFileSync(join(jsonDir, 'knowledge-export.json'), 'utf-8')
    ) as Array<{ tags?: string[]; source?: string }>;
    expect(arr[0]?.tags).toEqual(['t1', 't2']);
    expect(arr[0]?.source).toBe('upload');
  });

  it('JSON 导入保留 source 与 tags', async () => {
    const sourceFile = join(home, 'import.json');
    writeFileSync(
      sourceFile,
      JSON.stringify([
        {
          title: 'Imported',
          content: 'body',
          category: 'C',
          tags: ['it1'],
          source: 'upload',
        },
      ]),
      'utf-8'
    );
    const result = await new KnowledgeImportTool().execute(
      { source: sourceFile, format: 'json' },
      {} as never
    );
    expect(result.status).toBe(ToolExecutionStatus.SUCCESS);
    const docPath = join(home, 'knowledge', 'Imported.md');
    const fm = parseKnowledgeFrontmatter(
      readFileSync(docPath, 'utf-8')
    ).frontmatter;
    expect(fm.source).toBe('upload');
    expect(fm.tags).toBe('it1');
  });
});
