// MIT License
// Copyright (c) 2026 190615273@qq.com
// (SPDX-License-Identifier: MIT)

/**
 * KnowledgeRestoreTool — 从快照恢复文档
 *
 * 恢复前也会自动创建当前版本的快照，确保操作可回滚。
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
import { globalEventBus } from '@openliri/kernel';
import { getLogger } from '@openliri/infra/monitoring';
import { writeAuditLog } from '../KnowledgeAuditLogger';
const logger = getLogger('knowledge:tools:knowledgeRestoreTool');

export class KnowledgeRestoreTool implements Tool {
  public name: string = 'knowledge_restore';
  /** 2026-12-13：覆盖文档内容 ⇒ 仍询问 */
  public riskClass = 'write' as const;
  /** U-03（2026-12-13）：出参结构 —— `data` = `{ title, snapshot }` */
  public outputJsonSchema: Record<string, unknown> = {
    type: 'object',
    properties: {
      data: {
        type: 'object',
        properties: {
          title: { type: 'string', description: '被恢复的文档标题' },
          snapshot: { type: 'string', description: '所用的快照文件名' },
        },
        required: ['title', 'snapshot'],
      },
      error: { type: 'string', description: '失败原因（成功时为空）' },
    },
    required: ['data'],
  };
  public description: string =
    'Restore a knowledge document to a previous version from its snapshot history. Use knowledge_snapshots first to see available versions.';
  public params: ToolParam[] = [
    {
      name: 'title',
      type: 'string',
      description: 'Title of the document to restore',
      required: true,
    },
    {
      name: 'snapshot',
      type: 'string',
      description:
        'Snapshot filename to restore (e.g. "snapshot_2026-07-12T05-30-00-000Z.md"). Get this from knowledge_snapshots.',
      required: true,
    },
    {
      name: 'confirm',
      type: 'boolean',
      description: 'Must be set to true to confirm restoration.',
      required: true,
    },
  ];
  public aliases: string[] = ['knowledge_revert', 'kb_restore'];
  public searchTips: string[] = [
    'knowledge',
    'restore',
    'revert',
    'rollback',
    'version',
  ];
  public isEnabled: () => boolean = () => true;
  public isReadOnly: () => boolean = () => false;
  public isDestructive: () => boolean = () => true;
  public isConcurrencySafe: () => boolean = () => false;

  private writer: KnowledgeBaseWriter;

  constructor() {
    this.writer = new KnowledgeBaseWriter(undefined, globalEventBus);
  }

  async execute(
    input: Record<string, unknown>,
    _context: ToolUseContext
  ): Promise<ToolResult> {
    const startTime = Date.now();
    const title = ((input.title as string) || '').trim();
    const snapshot = ((input.snapshot as string) || '').trim();
    const confirm = input.confirm === true;

    if (!title || !snapshot) {
      return {
        status: ToolExecutionStatus.FAILURE,
        error: 'title and snapshot are required',
        executionTime: Date.now() - startTime,
        output: '',
        errorOutput: '',
        metadata: {},
        executionId: `knowledge_restore_${Date.now()}`,
        toolName: this.name,
        timestamp: Date.now(),
      };
    }

    if (!confirm) {
      return {
        status: ToolExecutionStatus.FAILURE,
        error:
          'Restoration requires explicit confirmation. Set confirm=true to proceed.',
        executionTime: Date.now() - startTime,
        output: '',
        errorOutput: '',
        metadata: {},
        executionId: `knowledge_restore_${Date.now()}`,
        toolName: this.name,
        timestamp: Date.now(),
      };
    }

    try {
      const content = await this.writer.restoreSnapshot(title, snapshot);
      const success = content !== null;

      if (!success) {
        return {
          status: ToolExecutionStatus.FAILURE,
          error: `Snapshot "${snapshot}" not found for document "${title}".`,
          executionTime: Date.now() - startTime,
          output: '',
          errorOutput: '',
          metadata: {},
          executionId: `knowledge_restore_${Date.now()}`,
          toolName: this.name,
          timestamp: Date.now(),
        };
      }

      logger.info('知识文档已从快照恢复', { title, snapshot });
      await writeAuditLog({
        timestamp: Date.now(),
        action: 'update',
        target: {
          title,
          filePath: this.writer.resolveEntryPath(title),
        },
        result: 'success',
        reason: `restore snapshot: ${snapshot}`,
      });

      return {
        status: ToolExecutionStatus.SUCCESS,
        data: { title, snapshot },
        output: `Document "${title}" restored from snapshot successfully.`,
        executionTime: Date.now() - startTime,
        error: '',
        errorOutput: '',
        metadata: { title, snapshot },
        executionId: `knowledge_restore_${Date.now()}`,
        toolName: this.name,
        timestamp: Date.now(),
        content: `文档 "${title}" 已从快照 ${snapshot} 恢复成功。`,
      };
    } catch (error) {
      return {
        status: ToolExecutionStatus.FAILURE,
        error: error instanceof Error ? error.message : String(error),
        executionTime: Date.now() - startTime,
        output: '',
        errorOutput: error instanceof Error ? error.stack || '' : String(error),
        metadata: {},
        executionId: `knowledge_restore_${Date.now()}`,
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
      // U-03（2026-10-19）：显式效果声明 —— 回滚本地知识库快照 ⇒ 非幂等、副作用限本机
      idempotent: false,
      sideEffect: 'local',
      deferred: false,
      alwaysLoad: false,
      interruptBehavior: 'block',
    };
  }
}

export function createKnowledgeRestoreTool(): Tool {
  return new KnowledgeRestoreTool();
}
