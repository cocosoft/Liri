/**
 * Issue #538：knowledge_export Markdown 导出 frontmatter 补充 relativePath。
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  getUserDataDirOverride,
  setUserDataDirOverride,
} from '@openliri/infra/environment';
import { ToolExecutionStatus } from '@openliri/infra/utils/toolContract/ToolResult';
import { parseKnowledgeFrontmatter } from '@openliri/knowledge/frontmatter';
import { KnowledgeExportTool } from '@openliri/knowledge/tools/KnowledgeExportTool';
import { knowledgeDocsProvider } from '@openliri/docs/FileDocsProvider';

let home: string;
let previousOverride: string | null;
const originalBuildIndex = knowledgeDocsProvider.buildIndex.bind(
  knowledgeDocsProvider
);

beforeEach(() => {
  previousOverride = getUserDataDirOverride();
  home = mkdtempSync(join(tmpdir(), 'kb-export-md-relpath-'));
  setUserDataDirOverride(home);
  mkdirSync(join(home, 'knowledge'), { recursive: true });
  knowledgeDocsProvider.buildIndex = async () => [
    {
      relativePath: 'default/a.md',
      title: 'A',
      content: '---\ntitle: A\nsource: "manual"\n---\n\nbody',
      category: 'default',
      fileName: 'a.md',
      source: join(home, 'knowledge', 'default', 'a.md'),
      tags: [],
    },
  ];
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

describe('knowledge_export Markdown relativePath', () => {
  it('Markdown frontmatter 包含 relativePath', async () => {
    const targetDir = join(home, 'exports', 'md');
    const result = await new KnowledgeExportTool().execute(
      { format: 'markdown', targetDir },
      {} as never
    );
    expect(result.status).toBe(ToolExecutionStatus.SUCCESS);
    const fm = parseKnowledgeFrontmatter(
      readFileSync(join(targetDir, 'A.md'), 'utf-8')
    ).frontmatter;
    expect(fm.relativePath).toBe('default/a.md');
    expect(fm.title).toBe('A');
    expect(fm.source).toBe('manual');
  });
});
