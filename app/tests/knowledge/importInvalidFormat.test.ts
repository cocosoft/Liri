/**
 * Issue #461：KnowledgeImportTool 非法 format 不应绕过目录审批门禁或写入文档。
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  getUserDataDirOverride,
  setUserDataDirOverride,
} from '@openliri/infra/environment';
import { ToolExecutionStatus } from '@openliri/infra/utils/toolContract/ToolResult';
import { KnowledgeImportTool } from '@openliri/knowledge/tools/KnowledgeImportTool';

let home: string;
let previousOverride: string | null;

beforeEach(() => {
  previousOverride = getUserDataDirOverride();
  home = mkdtempSync(join(tmpdir(), 'kb-import-format-'));
  setUserDataDirOverride(home);
  const src = join(home, 'src');
  mkdirSync(src, { recursive: true });
  writeFileSync(join(src, 'a.md'), '# A\nbody', 'utf-8');
});

afterEach(() => {
  setUserDataDirOverride(previousOverride);
  try {
    rmSync(home, { recursive: true, force: true });
  } catch {
    // Windows 临时目录句柄释放滞后时交给系统清理
  }
});

describe('KnowledgeImportTool format 校验', () => {
  it('非法 format 直接失败且不写入知识库', async () => {
    const result = await new KnowledgeImportTool().execute(
      { source: join(home, 'src'), format: 'xml' },
      {} as never
    );
    expect(result.status).toBe(ToolExecutionStatus.FAILURE);
    expect(String(result.error)).toContain('format');
    expect(existsSync(join(home, 'knowledge', 'A.md'))).toBe(false);
    expect(existsSync(join(home, 'knowledge', 'a.md'))).toBe(false);
  });
});
