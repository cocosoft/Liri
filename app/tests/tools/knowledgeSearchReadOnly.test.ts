/**
 * knowledge_search 只读契约回归（P1-04）
 *
 * 约束：只读检索工具不得保留 autoWrite 写盘路径。
 */
import { describe, it, expect, beforeEach, afterEach } from 'bun:test';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  getUserDataDirOverride,
  setUserDataDirOverride,
} from '@openliri/infra/environment';
import { ToolExecutionStatus } from '@openliri/infra/utils/toolContract/ToolResult';
import { KnowledgeSearchTool } from '@openliri/knowledge/tools/KnowledgeSearchTool';

let tempHome: string;
let previousOverride: string | null;

beforeEach(() => {
  previousOverride = getUserDataDirOverride();
  tempHome = mkdtempSync(join(tmpdir(), 'kb-search-readonly-'));
  setUserDataDirOverride(tempHome);
});

afterEach(() => {
  setUserDataDirOverride(previousOverride);
  try {
    rmSync(tempHome, { recursive: true, force: true });
  } catch {
    // Windows：SQLite 句柄释放滞后时交给系统临时目录清理
  }
});

describe('knowledge_search 只读契约', () => {
  it('传入 autoWrite 也不写知识库，且参数表不暴露 autoWrite', async () => {
    const router = { search: async () => [] };
    const tool = new KnowledgeSearchTool(router as never);

    const result = await tool.execute(
      { query: '不存在的检索词', autoWrite: true },
      {} as never
    );

    expect(result.status).toBe(ToolExecutionStatus.SUCCESS);
    expect(existsSync(join(tempHome, 'knowledge'))).toBe(false);
    expect(tool.params.some((p) => p.name === 'autoWrite')).toBe(false);
  });
});
