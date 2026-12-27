/**
 * Issue #172：knowledge_import 目录导入需递归并识别 .MD/.markdown。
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
  return `sess-import-${process.pid}-${Math.random().toString(36).slice(2, 8)}`;
}

beforeEach(() => {
  previousOverride = getUserDataDirOverride();
  home = mkdtempSync(join(tmpdir(), 'kb-import-recursive-'));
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

describe('KnowledgeImportTool 目录递归导入', () => {
  it('递归导入嵌套 .md/.markdown/.MD 文件并跳过隐藏目录', async () => {
    const source = join(home, 'import-src');
    mkdirSync(join(source, 'sub'), { recursive: true });
    mkdirSync(join(source, 'deep', 'a'), { recursive: true });
    mkdirSync(join(source, '.hidden'), { recursive: true });
    writeFileSync(join(source, 'root.MD'), '# Root\nroot content', 'utf-8');
    writeFileSync(
      join(source, 'sub', 'nested.markdown'),
      '# Nested\nnested content',
      'utf-8'
    );
    writeFileSync(
      join(source, 'deep', 'a', 'b.md'),
      '# Deep B\ndeep content',
      'utf-8'
    );
    writeFileSync(
      join(source, '.hidden', 'ignore.md'),
      '# Hidden\nshould skip',
      'utf-8'
    );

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
    expect(second.data).toMatchObject({ imported: 3, skipped: 0, total: 3 });

    const knowledgeDir = join(home, 'knowledge');
    expect(existsSync(knowledgeDir)).toBe(true);
    const files = readdirSync(knowledgeDir).filter((f) => f.endsWith('.md'));
    expect(files).toHaveLength(3);
  });
});
