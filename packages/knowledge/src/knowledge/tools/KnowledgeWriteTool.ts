// MIT License
// Copyright (c) 2026 190615273@qq.com
//
// Permission is hereby granted, free of charge, to any person obtaining a copy
// of this software and associated documentation files (the "Software"), to deal
// in the Software without restriction, including without limitation the rights
// to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
// copies of the Software, and to permit persons to whom the Software is
// furnished to do so, subject to the following conditions:
//
// The above copyright notice and this permission notice shall be included in all
// copies or substantial portions of the Software.
//
// THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
// IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
// FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
// AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
// LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
// OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
// SOFTWARE.

/**
 * KnowledgeWriteTool — AI 会话中创建/编辑知识文档
 *
 * 迁移自 memory/tools/KnowledgeWriteTool.ts。
 */

import {
  Tool,
  ToolParam,
  ToolInfo,
} from '@openliri/infra/utils/toolContract/Tool';
import {
  ToolResult,
  ToolExecutionStatus,
} from '@openliri/infra/utils/toolContract/ToolResult';
import { ToolUseContext } from '@openliri/infra/utils/toolContract/ToolUseContext';
import { KnowledgeBaseWriter } from '../KnowledgeBaseWriter';
import { knowledgeDocsProvider } from '@openliri/docs/FileDocsProvider';
import { getLogger } from '@openliri/infra/monitoring';
import { handleError } from '@openliri/infra/error';
import { globalEventBus } from '@openliri/kernel';
import {
  getActiveTaskId,
  isToolCallApproved,
} from '@openliri/infra/permission';
import { writeAuditLog } from '../KnowledgeAuditLogger';
import { existsSync } from 'fs';

const logger = getLogger('knowledge:tools:knowledgeWriteTool');

export class KnowledgeWriteTool implements Tool {
  public name: string = 'knowledge_write';
  /** 2026-12-13：写本地知识库 ⇒ 仍询问（非 BaseTool，必须显式声明） */
  public riskClass = 'write' as const;
  /** U-03（2026-12-13）：出参结构 —— 成功分支 `data` = `KnowledgeBaseWriter.writeEntry()` 结果 */
  public outputJsonSchema: Record<string, unknown> = {
    type: 'object',
    properties: {
      data: {
        type: 'object',
        description: '写入结果（由 KnowledgeBaseWriter.writeEntry 返回）',
      },
      requireApproval: {
        type: 'boolean',
        description: '同名文档已存在时为 true（需审批后覆盖）',
      },
      approvalReason: { type: 'string', description: '需要审批时的理由' },
      error: { type: 'string', description: '失败原因（成功时为空）' },
    },
    required: ['data'],
  };
  public description: string =
    'Create or update a knowledge base document. Use this to persist important information, notes, and learnings as structured knowledge documents.';
  public params: ToolParam[] = [
    {
      name: 'title',
      type: 'string',
      description: 'Document title',
      required: true,
    },
    {
      name: 'content',
      type: 'string',
      description: 'Document content in Markdown format',
      required: true,
    },
    {
      name: 'category',
      type: 'string',
      description: 'Document category (e.g. "技术", "项目", "学习笔记")',
      required: false,
    },
    {
      name: 'tags',
      type: 'string',
      description: 'Comma-separated tags for the document',
      required: false,
    },
  ];
  public aliases: string[] = ['knowledge_create', 'kb_write', 'note_create'];
  public searchTips: string[] = ['knowledge', 'write', 'create', 'save note'];
  public isEnabled: () => boolean = () => true;
  public isReadOnly: () => boolean = () => false;
  public isDestructive: () => boolean = () => false;
  public isConcurrencySafe: () => boolean = () => false;

  private writer: KnowledgeBaseWriter;

  constructor() {
    this.writer = new KnowledgeBaseWriter(undefined, globalEventBus);
  }

  async execute(
    input: Record<string, unknown>,
    context: ToolUseContext
  ): Promise<ToolResult> {
    const startTime = Date.now();
    const title = input.title as string;
    const content = input.content as string;

    if (!title || typeof title !== 'string' || title.trim().length === 0) {
      return {
        status: ToolExecutionStatus.FAILURE,
        error: 'title is required and must be a non-empty string',
        executionTime: Date.now() - startTime,
        output: '',
        errorOutput: '',
        metadata: {},
        executionId: `knowledge_write_${Date.now()}`,
        toolName: this.name,
        timestamp: Date.now(),
      };
    }

    if (
      !content ||
      typeof content !== 'string' ||
      content.trim().length === 0
    ) {
      return {
        status: ToolExecutionStatus.FAILURE,
        error: 'content is required and must be a non-empty string',
        executionTime: Date.now() - startTime,
        output: '',
        errorOutput: '',
        metadata: {},
        executionId: `knowledge_write_${Date.now()}`,
        toolName: this.name,
        timestamp: Date.now(),
      };
    }

    try {
      const category = (input.category as string) || '知识库';
      const tagsRaw = (input.tags as string) || '';
      const tags = tagsRaw
        .split(',')
        .map((t) => t.trim())
        .filter((t) => t.length > 0);

      // ── 审批检查：检测是否覆盖已有文档 ──
      // 路径必须与 Writer 真实写入路径同源（空格→下划线、截断 100 字符等），
      // 否则覆盖确认可被绕过。
      const targetPath = this.writer.resolveEntryPath(title.trim());
      const isOverwrite = existsSync(targetPath);
      const approved = context.sessionId
        ? isToolCallApproved(
            context.sessionId,
            this.name,
            input,
            undefined,
            getActiveTaskId(context.sessionId)
          )
        : false;

      if (isOverwrite && !approved) {
        const executionTime = Date.now() - startTime;
        return {
          status: ToolExecutionStatus.REQUIRES_APPROVAL,
          requireApproval: true,
          approvalReason: `将覆盖已有知识文档「${title.trim()}」`,
          executionTime,
          output: `⚠ 文档「${title.trim()}」已存在，需要审批确认后才能覆盖。`,
          errorOutput: '',
          metadata: {
            title: title.trim(),
            action: 'update_pending_approval',
            targetPath,
            category,
          },
          executionId: `knowledge_write_${Date.now()}`,
          toolName: this.name,
          timestamp: Date.now(),
          content: `知识文档「${title.trim()}」已存在，等待审批确认覆盖。`,
        };
      }

      const result = await this.writer.writeEntry({
        title: title.trim(),
        content: content.trim(),
        category,
        tags,
        source: 'ai-write',
      });

      knowledgeDocsProvider.clearCache();

      if (!result.success) {
        logger.warn('知识文档写入失败', {
          title,
          action: result.action,
          error: result.error,
        });
        await writeAuditLog({
          timestamp: Date.now(),
          action: result.action === 'created' ? 'create' : 'update',
          target: { title: title.trim(), filePath: result.filePath },
          result: 'failure',
          reason: result.error,
        });
        return {
          status: ToolExecutionStatus.FAILURE,
          error: result.error ?? '知识库写入失败',
          executionTime: Date.now() - startTime,
          output: JSON.stringify(result),
          errorOutput: result.error ?? '',
          metadata: {
            title: title.trim(),
            action: result.action,
            filePath: result.filePath,
            category,
          },
          executionId: `knowledge_write_${Date.now()}`,
          toolName: this.name,
          timestamp: Date.now(),
        };
      }

      logger.info('知识文档写入完成', {
        title,
        action: result.action,
        path: result.filePath,
      });

      // 记录审计日志
      await writeAuditLog({
        timestamp: Date.now(),
        action: result.action === 'created' ? 'create' : 'update',
        target: { title: title.trim(), filePath: result.filePath },
        result: 'success',
      });

      const actionLabel =
        result.action === 'created'
          ? '创建'
          : result.action === 'updated'
            ? '更新'
            : '跳过';

      return {
        status: ToolExecutionStatus.SUCCESS,
        // B2-c（2026-09-30）：载荷字段 result → data；原为简写 `result,`，此处必须显式 `data: result,`
        //（本作用域无名为 `data` 的变量，写成 `data,` 会编译失败）
        data: result,
        executionTime: Date.now() - startTime,
        output: JSON.stringify(result),
        errorOutput: '',
        metadata: {
          title: title.trim(),
          action: result.action,
          filePath: result.filePath,
          category,
        },
        executionId: `knowledge_write_${Date.now()}`,
        toolName: this.name,
        timestamp: Date.now(),
        content: `${actionLabel}知识文档成功：${title.trim()}`,
      };
    } catch (error) {
      await handleError(error, {
        module: 'knowledge:tool',
        action: 'write',
        context: { title },
      });
      return {
        status: ToolExecutionStatus.FAILURE,
        error: error instanceof Error ? error.message : String(error),
        executionTime: Date.now() - startTime,
        output: '',
        errorOutput: error instanceof Error ? error.stack || '' : String(error),
        metadata: {},
        executionId: `knowledge_write_${Date.now()}`,
        toolName: this.name,
        timestamp: Date.now(),
      };
    }
  }

  getInfo(): ToolInfo {
    return {
      name: this.name,
      description: this.description,
      params: this.params,
      aliases: this.aliases,
      searchTips: this.searchTips,
      enabled: this.isEnabled(),
      readOnly: this.isReadOnly(),
      destructive: this.isDestructive(),
      concurrencySafe: this.isConcurrencySafe(),
      // U-03（2026-10-19）：显式效果声明 —— 写本地知识库 ⇒ 非幂等、副作用限本机
      idempotent: false,
      sideEffect: 'local',
      deferred: false,
      alwaysLoad: false,
      interruptBehavior: 'block',
    };
  }
}

export function createKnowledgeWriteTool(): Tool {
  return new KnowledgeWriteTool();
}
