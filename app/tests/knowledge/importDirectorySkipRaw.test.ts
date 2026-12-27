/**
 * Issue #283：目录导入需跳过内部 raw 目录。
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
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
import {
  getApprovedCommandRegistry,
  hashCommandForExecution,
  toolCallApprovalKey,
} from '@openliri/infra/permission/ApprovedCommandRegistry';
import { KnowledgeImportTool } from '@openliri/knowledge/tools/KnowledgeImportTool';

let home: string;
let previousOverride: string | null;

function sessionId(): string {
  return `sess-import-raw-${process.pid}-${Math.random().toString(36).slice(2, 8)}`;
}

beforeEach(() => {
  previousOverride = getUserDataDirOverride();
  home = mkdtempSync(join(tmpdir(), 'kb-import-skip-raw-'));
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

describe('KnowledgeImportTool 跳过 raw 目录', () => {
  it('仅导入 good.md，不导入 raw/raw.md', async () => {
    const source = join(home, 'import-src');
    mkdirSync(join(source, 'raw'), { recursive: true });
    writeFileSync(join(source, 'good.md'), '# Good\ngood body', 'utf-8');
    writeFileSync(join(source, 'raw', 'raw.md'), '# Raw\nraw body', 'utf-8');

    const tool = new KnowledgeImportTool();
    const input = { source, format: 'markdown' };
    const ctx = { sessionId: sessionId() } as never;
    const first = await tool.execute(input, ctx);
    expect(first.status).toBe(ToolExecutionStatus.REQUIRES_APPROVAL);

    const key = hashCommandForExecution(
      toolCallApprovalKey('knowledge_import', input)
    );
    getApprovedCommandRegistry().approve(
      (ctx as { sessionId: string }).sessionId,
      key
    );
    const second = await tool.execute(input, ctx);
    expect(second.status).toBe(ToolExecutionStatus.SUCCESS);
    expect(second.data).toMatchObject({ imported: 1, skipped: 0, total: 1 });

    const knowledgeDir = join(home, 'knowledge');
    expect(existsSync(knowledgeDir)).toBe(true);
    const files = readdirSync(knowledgeDir).filter((f) => f.endsWith('.md'));
    expect(files).toEqual(['Good.md']);
  });
});
