/**
 * Issue #778：导入导出工具非字符串路径入参不应抛未捕获异常。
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
import { KnowledgeImportTool } from '@openliri/knowledge/tools/KnowledgeImportTool';

let home: string;
let previousOverride: string | null;

beforeEach(() => {
  previousOverride = getUserDataDirOverride();
  home = mkdtempSync(join(tmpdir(), 'kb-path-guard-'));
  setUserDataDirOverride(home);
});

afterEach(() => {
  setUserDataDirOverride(previousOverride);
  try {
    rmSync(home, { recursive: true, force: true });
  } catch {
    // Windows 临时目录句柄释放滞后时交给系统清理
  }
});

describe('导入导出路径类型校验', () => {
  it('非字符串 targetDir/source 返回 FAILURE 而非 reject', async () => {
    let exportError: unknown;
    let exportResult:
      | Awaited<ReturnType<KnowledgeExportTool['execute']>>
      | undefined;
    try {
      exportResult = await new KnowledgeExportTool().execute(
        { format: 'markdown', targetDir: 123 },
        {} as never
      );
    } catch (err) {
      exportError = err;
    }
    expect(exportError).toBeUndefined();
    expect(exportResult?.status).toBe(ToolExecutionStatus.FAILURE);
    expect(String(exportResult?.error)).toContain('targetDir');

    let importError: unknown;
    let importResult:
      | Awaited<ReturnType<KnowledgeImportTool['execute']>>
      | undefined;
    try {
      importResult = await new KnowledgeImportTool().execute(
        { format: 'json', source: 123 },
        {} as never
      );
    } catch (err) {
      importError = err;
    }
    expect(importError).toBeUndefined();
    expect(importResult?.status).toBe(ToolExecutionStatus.FAILURE);
    expect(String(importResult?.error).toLowerCase()).toContain('source');
  });
});
