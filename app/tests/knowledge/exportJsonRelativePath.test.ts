/**
 * Issue #463：knowledge_export JSON 导出包含 relativePath。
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
import { KnowledgeExportTool } from '@openliri/knowledge/tools/KnowledgeExportTool';
import { knowledgeDocsProvider } from '@openliri/docs/FileDocsProvider';

let home: string;
let previousOverride: string | null;
const originalBuildIndex = knowledgeDocsProvider.buildIndex.bind(
  knowledgeDocsProvider
);

beforeEach(() => {
  previousOverride = getUserDataDirOverride();
  home = mkdtempSync(join(tmpdir(), 'kb-export-relpath-'));
  setUserDataDirOverride(home);
  mkdirSync(join(home, 'knowledge'), { recursive: true });
  knowledgeDocsProvider.buildIndex = async () => [
    {
      relativePath: 'default/a.md',
      title: 'A',
      content: '---\ntitle: A\ntags: ["t1"]\n---\nbody',
      category: 'default',
      fileName: 'a.md',
      source: join(home, 'knowledge', 'default', 'a.md'),
      tags: ['t1'],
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

describe('knowledge_export JSON relativePath', () => {
  it('JSON 导出记录包含原始 relativePath', async () => {
    const targetDir = join(home, 'exports', 'json');
    const result = await new KnowledgeExportTool().execute(
      { format: 'json', targetDir },
      {} as never
    );
    expect(result.status).toBe(ToolExecutionStatus.SUCCESS);
    const arr = JSON.parse(
      readFileSync(join(targetDir, 'knowledge-export.json'), 'utf-8')
    ) as Array<{
      relativePath?: string;
      title: string;
      tags?: string[];
    }>;
    expect(arr[0]?.relativePath).toBe('default/a.md');
    expect(arr[0]?.title).toBe('A');
    expect(arr[0]?.tags).toEqual(['t1']);
  });
});
