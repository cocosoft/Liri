/**
 * Issue #845：knowledge_import 目录扫描应大小写不敏感跳过 node_modules。
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import {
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

beforeEach(() => {
  previousOverride = getUserDataDirOverride();
  home = mkdtempSync(join(tmpdir(), 'kb-import-node-modules-'));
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

describe('导目录跳过 NODE_MODULES', () => {
  it('任意大小写 node_modules 与 raw 均不导入', async () => {
    const source = join(home, 'src');
    mkdirSync(join(source, 'NODE_MODULES'), { recursive: true });
    mkdirSync(join(source, 'node_modules'), { recursive: true });
    mkdirSync(join(source, 'RAW'), { recursive: true });
    writeFileSync(join(source, 'root.md'), '# Root\nroot content', 'utf-8');
    writeFileSync(
      join(source, 'NODE_MODULES', 'ignored.md'),
      '# Ignored\nignore',
      'utf-8'
    );
    writeFileSync(
      join(source, 'node_modules', 'ignored2.md'),
      '# Ignored2\nignore',
      'utf-8'
    );
    writeFileSync(
      join(source, 'RAW', 'ignored3.md'),
      '# Ignored3\nignore',
      'utf-8'
    );

    const tool = new KnowledgeImportTool();
    const input = { source, format: 'markdown' };
    const sessionId = `sess-node-modules-${process.pid}-${Math.random().toString(36).slice(2, 8)}`;
    const ctx = { sessionId } as never;

    const first = await tool.execute(input, ctx);
    expect(first.status).toBe(ToolExecutionStatus.REQUIRES_APPROVAL);
    const key = hashCommandForExecution(
      toolCallApprovalKey('knowledge_import', input)
    );
    getApprovedCommandRegistry().approve(sessionId, key);

    const second = await tool.execute(input, ctx);
    expect(second.status).toBe(ToolExecutionStatus.SUCCESS);
    expect(second.data).toEqual({ imported: 1, skipped: 0, total: 1 });
    const files = readdirSync(join(home, 'knowledge')).filter((f) =>
      f.endsWith('.md')
    );
    expect(files).toHaveLength(1);
  });
});
