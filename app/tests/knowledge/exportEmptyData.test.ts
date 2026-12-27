/**
 * Issue #363：knowledge_export 空知识库成功分支需包含 data 字段。
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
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
  home = mkdtempSync(join(tmpdir(), 'kb-export-empty-'));
  setUserDataDirOverride(home);
  knowledgeDocsProvider.buildIndex = async () => [];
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

describe('knowledge_export 空知识库 data', () => {
  it('空结果成功分支 data 包含 exported/targetDir/format', async () => {
    const targetDir = join(home, 'exports', 'empty');
    const result = await new KnowledgeExportTool().execute(
      { format: 'markdown', targetDir },
      {} as never
    );
    expect(result.status).toBe(ToolExecutionStatus.SUCCESS);
    expect(result.data).toEqual({
      exported: 0,
      targetDir,
      format: 'markdown',
    });
    expect(result.metadata).toMatchObject({ exported: 0 });
  });
});
