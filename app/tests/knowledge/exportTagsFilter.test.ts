/**
 * Issue #352：knowledge_export 支持按 tags 过滤导出。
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

function entry(
  relativePath: string,
  title: string,
  tags: string[]
): FileDocEntry {
  return {
    relativePath,
    title,
    content: `${title} body`,
    category: relativePath.includes('/')
      ? relativePath.split('/')[0]!
      : '根目录',
    fileName: relativePath.split('/').pop()!,
    source: join(home, 'knowledge'),
    tags,
  };
}

beforeEach(() => {
  previousOverride = getUserDataDirOverride();
  home = mkdtempSync(join(tmpdir(), 'kb-export-tags-'));
  setUserDataDirOverride(home);
  mkdirSync(join(home, 'knowledge'), { recursive: true });
  knowledgeDocsProvider.buildIndex = async () => [
    entry('default/a.md', 'A', ['t1']),
    entry('other/b.md', 'B', ['T2']),
    entry('root.md', 'Root', []),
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

describe('knowledge_export tags 过滤', () => {
  it('Markdown 按 tags 过滤（大小写不敏感）', async () => {
    const targetDir = join(home, 'exports', 'md-t1');
    const result = await new KnowledgeExportTool().execute(
      { format: 'markdown', targetDir, tags: ['t1'] },
      {} as never
    );
    expect(result.status).toBe(ToolExecutionStatus.SUCCESS);
    expect(result.data).toMatchObject({ exported: 1 });
    expect(readdirSync(targetDir).filter((f) => f.endsWith('.md'))).toEqual([
      'A.md',
    ]);
  });

  it('JSON 按 tags 过滤，逗号字符串兼容，缺省全部', async () => {
    const jsonDir1 = join(home, 'exports', 'json-t2');
    const r1 = await new KnowledgeExportTool().execute(
      { format: 'json', targetDir: jsonDir1, tags: ['t2'] },
      {} as never
    );
    expect(r1.data).toMatchObject({ exported: 1 });
    const arr1 = JSON.parse(
      readFileSync(join(jsonDir1, 'knowledge-export.json'), 'utf-8')
    ) as Array<{ title: string }>;
    expect(arr1.map((d) => d.title)).toEqual(['B']);

    const jsonDir2 = join(home, 'exports', 'json-multi');
    const r2 = await new KnowledgeExportTool().execute(
      { format: 'json', targetDir: jsonDir2, tags: 't1,t2' },
      {} as never
    );
    expect(r2.data).toMatchObject({ exported: 2 });
    const arr2 = JSON.parse(
      readFileSync(join(jsonDir2, 'knowledge-export.json'), 'utf-8')
    ) as Array<{ title: string }>;
    expect(arr2.map((d) => d.title).sort()).toEqual(['A', 'B']);

    const jsonDirAll = join(home, 'exports', 'json-all');
    const r3 = await new KnowledgeExportTool().execute(
      { format: 'json', targetDir: jsonDirAll },
      {} as never
    );
    expect(r3.data).toMatchObject({ exported: 3 });
  });
});
