/**
 * Issue #327：knowledge_export 支持按 base 过滤导出。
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

function entry(relativePath: string, title: string): FileDocEntry {
  return {
    relativePath,
    title,
    content: `${title} body`,
    category: relativePath.includes('/')
      ? relativePath.split('/')[0]!
      : '根目录',
    fileName: relativePath.split('/').pop()!,
    source: join(home, 'knowledge'),
    tags: [],
  };
}

beforeEach(() => {
  previousOverride = getUserDataDirOverride();
  home = mkdtempSync(join(tmpdir(), 'kb-export-base-'));
  setUserDataDirOverride(home);
  mkdirSync(join(home, 'knowledge'), { recursive: true });
  knowledgeDocsProvider.buildIndex = async () => [
    entry('default/a.md', 'A'),
    entry('other/b.md', 'B'),
    entry('root.md', 'Root'),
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

describe('knowledge_export base 过滤', () => {
  it('markdown 指定 base 仅导出该 base 文档', async () => {
    const targetDir = join(home, 'exports', 'md-default');
    const result = await new KnowledgeExportTool().execute(
      { format: 'markdown', targetDir, base: 'default' },
      {} as never
    );
    expect(result.status).toBe(ToolExecutionStatus.SUCCESS);
    expect(result.data).toMatchObject({ exported: 1 });
    const files = readdirSync(targetDir).filter((f) => f.endsWith('.md'));
    expect(files).toEqual(['A.md']);
    expect(readFileSync(join(targetDir, files[0]!), 'utf-8')).toContain(
      'A body'
    );
  });

  it('json 指定 base 仅导出该 base 文档', async () => {
    const targetDir = join(home, 'exports', 'json-default');
    const result = await new KnowledgeExportTool().execute(
      { format: 'json', targetDir, base: 'default' },
      {} as never
    );
    expect(result.status).toBe(ToolExecutionStatus.SUCCESS);
    const arr = JSON.parse(
      readFileSync(join(targetDir, 'knowledge-export.json'), 'utf-8')
    ) as Array<{ title: string }>;
    expect(arr.map((d) => d.title)).toEqual(['A']);
  });

  it('base=根目录 仅导出根目录文档，缺省全部导出', async () => {
    const rootDir = join(home, 'exports', 'md-root');
    const rootRes = await new KnowledgeExportTool().execute(
      { format: 'markdown', targetDir: rootDir, base: '根目录' },
      {} as never
    );
    expect(rootRes.data).toMatchObject({ exported: 1 });
    expect(readdirSync(rootDir).filter((f) => f.endsWith('.md'))).toEqual([
      'Root.md',
    ]);

    const allDir = join(home, 'exports', 'md-all');
    const allRes = await new KnowledgeExportTool().execute(
      { format: 'markdown', targetDir: allDir },
      {} as never
    );
    expect(allRes.data).toMatchObject({ exported: 3 });
  });
});
