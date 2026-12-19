// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * B19 P1-D（2026-12-15）：`media_delete` 路径域与审批提示/预检对齐。
 *
 * 现场：模型用 `media_delete` 删工作区文件 → 审批卡宣称「本会话可访问根：<工作区>」→
 * 用户批准 → 执行期 `MediaPathGuard` 拒绝（只允许 ~/.pyapp/{media,output,attachments}）。
 */
import { describe, expect, it } from 'bun:test';
import { join } from 'node:path';
import {
  createMediaDeleteBatchTool,
  createMediaDeleteTool,
  getManagedMediaAllowedDirs,
} from '@openliri/tool-media';
import { getApprovalPreview } from '@openliri/tool-runtime/approvalPreviewRegistry';
import {
  resolveManagedMediaAllowedDirs,
  resolveOutputDir,
  resolveTempDir,
} from '@openliri/infra/environment';
import { ToolExecutionService } from '../../src/chat/services/ToolExecutionService';

describe('B19 P1-D：media_delete 发卡前预检（与执行期同源）', () => {
  it('模块加载即注册 media_delete / media_deleteBatch 预检', () => {
    createMediaDeleteTool();
    createMediaDeleteBatchTool();
    expect(getApprovalPreview('media_delete')).toBeDefined();
    expect(getApprovalPreview('media_deleteBatch')).toBeDefined();
  });

  it('越界（工作区）路径 ⇒ 预检硬拦截并列出真实允许目录', () => {
    createMediaDeleteTool();
    const preview = getApprovalPreview('media_delete')!;
    const workspaceFile = join(process.cwd(), 'output', '_analyze.py');
    const block = preview({ filePath: workspaceFile });
    expect(block).not.toBeNull();
    expect(block?.failureKind).toBe('safety_blocked');
    expect(block?.message).toContain('允许目录');
  });

  it('受管目录内路径 ⇒ 预检放行（可正常发卡）', () => {
    createMediaDeleteTool();
    const preview = getApprovalPreview('media_delete')!;
    const managedFile = join(getManagedMediaAllowedDirs()[0]!, 'demo.mp4');
    expect(preview({ filePath: managedFile })).toBeNull();
  });

  it('批量删除：任一路径越界 ⇒ 硬拦截；全部在受管目录内 ⇒ 放行', () => {
    createMediaDeleteBatchTool();
    const preview = getApprovalPreview('media_deleteBatch')!;
    const good = join(getManagedMediaAllowedDirs()[0]!, 'a.mp4');
    const bad = join(process.cwd(), 'output', '_analyze.py');
    const query = getApprovalPreview('media_deleteBatch')!;

    expect(preview({ filePaths: JSON.stringify([good]) })).toBeNull();
    const blocked = query({ filePaths: JSON.stringify([good, bad]) });
    expect(blocked).not.toBeNull();
    expect(blocked?.failureKind).toBe('safety_blocked');
  });
});

describe('B19 P1-D：审批提示按工具路径域派生', () => {
  function hintFor(toolName: string): string {
    const service = new ToolExecutionService({
      getSessionWorkspaceRoots: () => [],
      getSessionWorkspacePath: () => 'E:\\work\\project',
      chatSessions: new Map(),
    } as never);
    const priv = service as unknown as {
      _workspaceRootsHint: (
        sessionId: string | undefined,
        args: Record<string, unknown> | undefined,
        toolName?: string
      ) => string;
    };
    return priv._workspaceRootsHint(
      's-1',
      { filePath: 'output/a.py' },
      toolName
    );
  }

  it('media_delete 返回受管媒体目录，不出现「本会话可访问根」', () => {
    const hint = hintFor('media_delete');
    expect(hint).toContain('仅允许受管目录');
    for (const dir of resolveManagedMediaAllowedDirs()) {
      expect(hint).toContain(dir);
    }
    expect(hint).not.toContain('本会话可访问根');
  });

  it('工作区工具仍返回「本会话可访问根」', () => {
    expect(hintFor('file_write')).toContain(
      '本会话可访问根：E:\\work\\project'
    );
  });

  it('裸会话（无显式工作区）⇒ 提示与 auto-local 边界同源：执行 cwd + 受管 output', () => {
    const service = new ToolExecutionService({
      getSessionWorkspaceRoots: () => [],
      getSessionWorkspacePath: () => null,
      chatSessions: new Map(),
    } as never);
    const priv = service as unknown as {
      _workspaceRootsHint: (
        sessionId: string | undefined,
        args: Record<string, unknown> | undefined,
        toolName?: string,
        executionCwd?: string
      ) => string;
    };
    const hint = priv._workspaceRootsHint(
      's-bare',
      { filePath: 'attachments/a.py' },
      'file_write',
      'E:\\bare-cwd'
    );
    expect(hint).toContain('E:\\bare-cwd');
    expect(hint).toContain(resolveOutputDir());
    expect(hint).toContain(resolveTempDir());
  });
});

describe('B19 P1-D：工具发现语义收窄（不再冒充通用删除工具）', () => {
  it('media_delete 移除 file_delete 别名并明确仅受管目录', () => {
    const tool = createMediaDeleteTool();
    expect(tool.aliases ?? []).not.toContain('file_delete');
    expect(tool.description).toContain('managed media');
    expect(tool.searchTips ?? []).not.toContain('remove');
  });

  it('media_deleteBatch 移除 file_delete_batch 别名并明确仅受管目录', () => {
    const tool = createMediaDeleteBatchTool();
    expect(tool.aliases ?? []).not.toContain('file_delete_batch');
    expect(tool.description).toContain('managed media');
    expect(tool.searchTips ?? []).not.toContain('remove');
  });
});
