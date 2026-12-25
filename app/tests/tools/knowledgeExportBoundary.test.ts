/**
 * knowledge_export 效果声明与导出目录边界回归（P0-05）
 */
import { describe, it, expect, beforeEach, afterEach } from 'bun:test';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  getUserDataDirOverride,
  setUserDataDirOverride,
} from '@openliri/infra/environment';
import { ToolExecutionStatus } from '@openliri/infra/utils/toolContract/ToolResult';
import { knowledgeDocsProvider } from '@openliri/docs/FileDocsProvider';
import { KnowledgeExportTool } from '@openliri/knowledge/tools/KnowledgeExportTool';

let tempHome: string;
let previousOverride: string | null;
let outsideDir: string;
const originalBuildIndex = knowledgeDocsProvider.buildIndex.bind(
  knowledgeDocsProvider
);

beforeEach(() => {
  previousOverride = getUserDataDirOverride();
  tempHome = mkdtempSync(join(tmpdir(), 'kb-export-home-'));
  outsideDir = join(tmpdir(), `kb-export-outside-${process.pid}-${Date.now()}`);
  setUserDataDirOverride(tempHome);
  // 导出路径边界用例不依赖真实文档库扫描（避免测试读全量 docs 超时）
  knowledgeDocsProvider.buildIndex = async () => [];
});

afterEach(() => {
  knowledgeDocsProvider.buildIndex = originalBuildIndex;
  setUserDataDirOverride(previousOverride);
  rmSync(tempHome, { recursive: true, force: true });
  rmSync(outsideDir, { recursive: true, force: true });
});

describe('knowledge_export 只读声明与 targetDir 边界', () => {
  it('写盘工具不得声明 isReadOnly=true', () => {
    const tool = new KnowledgeExportTool();
    expect(tool.isReadOnly()).toBe(false);
  });

  it('拒绝导出到授权目录之外，且不创建目标目录', async () => {
    const tool = new KnowledgeExportTool();
    const result = await tool.execute(
      { format: 'markdown', targetDir: outsideDir },
      {} as never
    );

    expect(result.status).toBe(ToolExecutionStatus.FAILURE);
    expect(existsSync(outsideDir)).toBe(false);
  });

  it('允许导出到默认 exports/knowledge 目录', async () => {
    const tool = new KnowledgeExportTool();
    const result = await tool.execute({ format: 'markdown' }, {} as never);

    expect(result.status).toBe(ToolExecutionStatus.SUCCESS);
    expect(existsSync(join(tempHome, 'exports', 'knowledge'))).toBe(true);
    const auditPath = join(tempHome, 'data', 'knowledge-audit.log');
    expect(existsSync(auditPath)).toBe(true);
    expect(readFileSync(auditPath, 'utf-8')).toContain('knowledge-export');
  });
});
