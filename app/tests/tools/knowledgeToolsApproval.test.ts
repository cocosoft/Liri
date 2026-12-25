/**
 * 知识工具审批复跑与写入结果回归（P0-03）
 *
 * 约束：
 * - 覆盖审批必须与真实写入路径使用同一文件名规范化；
 * - 已批准后重跑同一调用必须真正执行（不能再次返回 REQUIRES_APPROVAL）；
 * - 写入失败/跳过必须如实计数，不得假报成功。
 */
import { describe, it, expect, beforeEach, afterEach } from 'bun:test';
import {
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  readFileSync,
  existsSync,
  rmSync,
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
import { KnowledgeWriteTool } from '@openliri/knowledge/tools/KnowledgeWriteTool';
import { KnowledgeImportTool } from '@openliri/knowledge/tools/KnowledgeImportTool';

let tempHome: string;
let previousOverride: string | null;

function sessionId(): string {
  return `sess-kb-${process.pid}-${Math.random().toString(36).slice(2, 8)}`;
}

beforeEach(() => {
  previousOverride = getUserDataDirOverride();
  tempHome = mkdtempSync(join(tmpdir(), 'kb-tool-approval-'));
  setUserDataDirOverride(tempHome);
});

afterEach(() => {
  setUserDataDirOverride(previousOverride);
  try {
    rmSync(tempHome, { recursive: true, force: true });
  } catch {
    // Windows：测试临时目录清理失败不阻断
  }
});

describe('knowledge_write 覆盖审批', () => {
  it('空格标题沿用 writer 规范化文件名，已存在时返回 REQUIRES_APPROVAL', async () => {
    const knowledgeDir = join(tempHome, 'knowledge');
    mkdirSync(knowledgeDir, { recursive: true });
    writeFileSync(join(knowledgeDir, 'my_note.md'), 'old content', 'utf-8');

    const tool = new KnowledgeWriteTool();
    const result = await tool.execute(
      { title: 'my note', content: 'new content' },
      {} as never
    );

    expect(result.status).toBe(ToolExecutionStatus.REQUIRES_APPROVAL);
  });

  it('批准后重跑同一调用真正写入并返回成功', async () => {
    const knowledgeDir = join(tempHome, 'knowledge');
    mkdirSync(knowledgeDir, { recursive: true });
    writeFileSync(join(knowledgeDir, 'note.md'), 'old content', 'utf-8');

    const tool = new KnowledgeWriteTool();
    const input = { title: 'note', content: 'updated content' };
    const ctx = { sessionId: sessionId() } as never;

    const first = await tool.execute(input, ctx);
    expect(first.status).toBe(ToolExecutionStatus.REQUIRES_APPROVAL);

    const key = hashCommandForExecution(
      toolCallApprovalKey('knowledge_write', input)
    );
    getApprovedCommandRegistry().approve(
      (ctx as { sessionId: string }).sessionId,
      key
    );

    const second = await tool.execute(input, ctx);
    expect(second.status).toBe(ToolExecutionStatus.SUCCESS);
    expect(readFileSync(join(knowledgeDir, 'note.md'), 'utf-8')).toContain(
      'updated content'
    );
  });
});

describe('knowledge_import 目录审批与结果计数', () => {
  it('目录导入批准后重跑真正导入', async () => {
    const sourceDir = join(tempHome, 'import-src');
    mkdirSync(sourceDir, { recursive: true });
    writeFileSync(
      join(sourceDir, '导入文档.md'),
      '# 导入文档\n正文内容',
      'utf-8'
    );

    const tool = new KnowledgeImportTool();
    const input = { source: sourceDir, format: 'markdown' };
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
    expect(existsSync(join(tempHome, 'knowledge', '导入文档.md'))).toBe(true);
    const auditPath = join(tempHome, 'data', 'knowledge-audit.log');
    expect(existsSync(auditPath)).toBe(true);
    expect(readFileSync(auditPath, 'utf-8')).toContain('导入文档');
  });

  it('JSON 导入写入失败时不虚报 imported', async () => {
    const knowledgeDir = join(tempHome, 'knowledge');
    mkdirSync(join(knowledgeDir, 'blocked.md'), { recursive: true });
    const jsonPath = join(tempHome, 'docs.json');
    writeFileSync(
      jsonPath,
      JSON.stringify([{ title: 'blocked', content: 'x' }]),
      'utf-8'
    );

    const tool = new KnowledgeImportTool();
    const result = await tool.execute(
      { source: jsonPath, format: 'json' },
      {} as never
    );

    expect(result.status).toBe(ToolExecutionStatus.SUCCESS);
    expect(result.data).toMatchObject({
      imported: 0,
      skipped: 1,
      total: 1,
    });
  });

  it('knowledge_write 写入失败返回 FAILURE', async () => {
    const knowledgeDir = join(tempHome, 'knowledge');
    mkdirSync(join(knowledgeDir, 'blocked-write.md'), { recursive: true });
    const tool = new KnowledgeWriteTool();
    const input = { title: 'blocked-write', content: 'x' };
    const ctx = { sessionId: sessionId() } as never;

    const first = await tool.execute(input, ctx);
    expect(first.status).toBe(ToolExecutionStatus.REQUIRES_APPROVAL);
    const key = hashCommandForExecution(
      toolCallApprovalKey('knowledge_write', input)
    );
    getApprovedCommandRegistry().approve(
      (ctx as { sessionId: string }).sessionId,
      key
    );
    const second = await tool.execute(input, ctx);
    expect(second.status).toBe(ToolExecutionStatus.FAILURE);
  });

  it('拒绝授权目录之外的 source，且不写知识库', async () => {
    const outside = mkdtempSync(join(tmpdir(), 'kb-import-outside-'));
    try {
      const outsideJson = join(outside, 'outside.json');
      writeFileSync(
        outsideJson,
        JSON.stringify([{ title: '越权文档', content: 'x' }]),
        'utf-8'
      );

      const tool = new KnowledgeImportTool();
      const result = await tool.execute(
        { source: outsideJson, format: 'json' },
        {} as never
      );

      expect(result.status).toBe(ToolExecutionStatus.FAILURE);
      expect(existsSync(join(tempHome, 'knowledge', '越权文档.md'))).toBe(
        false
      );
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });
});
