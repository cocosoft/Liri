/**
 * Issue #212：Markdown 导出同名标题文档不得互相覆盖。
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  getUserDataDirOverride,
  setUserDataDirOverride,
} from '@openliri/infra/environment';
import { ToolExecutionStatus } from '@openliri/infra/utils/toolContract/ToolResult';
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
  home = mkdtempSync(join(tmpdir(), 'kb-export-dup-'));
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

describe('knowledge_export 同名标题', () => {
  it('两条不同路径同 title 文档导出为两个文件且内容都在', async () => {
    const entries: FileDocEntry[] = [
      {
        relativePath: 'default/dup.md',
        title: 'Dup',
        content: 'content A',
        category: 'default',
        fileName: 'dup.md',
        source: join(home, 'knowledge', 'default', 'dup.md'),
      },
      {
        relativePath: 'other/dup.md',
        title: 'Dup',
        content: 'content B',
        category: 'other',
        fileName: 'dup.md',
        source: join(home, 'knowledge', 'other', 'dup.md'),
      },
    ];
    knowledgeDocsProvider.buildIndex = async () => entries;
    const targetDir = join(home, 'exports', 'knowledge');
    const result = await new KnowledgeExportTool().execute(
      { format: 'markdown', targetDir },
      {} as never
    );

    expect(result.status).toBe(ToolExecutionStatus.SUCCESS);
    expect(result.data).toMatchObject({ exported: 2 });
    const files = readdirSync(targetDir).filter((f) => f.endsWith('.md'));
    expect(files).toHaveLength(2);
    const contents = files.map((f) =>
      readFileSync(join(targetDir, f), 'utf-8')
    );
    expect(contents.some((c) => c.includes('content A'))).toBe(true);
    expect(contents.some((c) => c.includes('content B'))).toBe(true);
  });
});
