// MIT License
// Copyright (c) 2026 190615273@qq.com
// (SPDX-License-Identifier: MIT)

/**
 * KnowledgeSnapshotsTool — 查看文档的历史版本快照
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

export class KnowledgeSnapshotsTool implements Tool {
  public name: string = 'knowledge_snapshots';
  /** 2026-12-13：只列版本历史 ⇒ 免问 */
  public riskClass = 'read' as const;
  public description: string =
    'List all saved snapshot versions of a knowledge document. Use this to browse version history before restoring.';
  public params: ToolParam[] = [
    {
      name: 'title',
      type: 'string',
      description: 'Title of the document to list snapshots for',
      required: true,
    },
  ];
  public aliases: string[] = ['knowledge_history', 'kb_snapshots'];
  public searchTips: string[] = ['knowledge', 'snapshot', 'history', 'version'];
  public isEnabled: () => boolean = () => true;
  public isReadOnly: () => boolean = () => true;
  public isDestructive: () => boolean = () => false;
  public isConcurrencySafe: () => boolean = () => true;

  /**
   * U-03（2026-10-19）：模型可见出参结构 —— 成功分支 `data` 直接是**快照名数组**
   * （无快照分支不带 `data`），故使用 `type: 'array'`。
   */
  public outputJsonSchema: Record<string, unknown> = {
    type: 'array',
    items: {
      type: 'string',
      description: '快照版本名（可传给 knowledge_restore）',
    },
    description: '该文档的历史快照列表（无快照时为空数组）',
  };

  private writer: KnowledgeBaseWriter;

  constructor() {
    this.writer = new KnowledgeBaseWriter();
  }

  async execute(
    input: Record<string, unknown>,
    _context: ToolUseContext
  ): Promise<ToolResult> {
    const startTime = Date.now();
    const title = ((input.title as string) || '').trim();

    if (!title) {
      return {
        status: ToolExecutionStatus.FAILURE,
        error: 'title is required',
        executionTime: Date.now() - startTime,
        output: '',
        errorOutput: '',
        metadata: {},
        executionId: `knowledge_snapshots_${Date.now()}`,
        toolName: this.name,
        timestamp: Date.now(),
      };
    }

    try {
      const snapshots = await this.writer.listSnapshots(title);

      if (snapshots.length === 0) {
        return {
          status: ToolExecutionStatus.SUCCESS,
          output: 'No snapshots found.',
          executionTime: Date.now() - startTime,
          error: '',
          errorOutput: '',
          metadata: { count: 0 },
          executionId: `knowledge_snapshots_${Date.now()}`,
          toolName: this.name,
          timestamp: Date.now(),
          content: `文档 "${title}" 没有历史版本快照。`,
        };
      }

      return {
        status: ToolExecutionStatus.SUCCESS,
        data: snapshots,
        output: JSON.stringify(snapshots),
        executionTime: Date.now() - startTime,
        error: '',
        errorOutput: '',
        metadata: { count: snapshots.length, title },
        executionId: `knowledge_snapshots_${Date.now()}`,
        toolName: this.name,
        timestamp: Date.now(),
        content: `文档 "${title}" 有 ${snapshots.length} 个历史版本:\n${snapshots.map((s) => `  - ${s}`).join('\n')}`,
      };
    } catch (error) {
      return {
        status: ToolExecutionStatus.FAILURE,
        error: error instanceof Error ? error.message : String(error),
        executionTime: Date.now() - startTime,
        output: '',
        errorOutput: '',
        metadata: {},
        executionId: `knowledge_snapshots_${Date.now()}`,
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
      // U-03（2026-10-19）：显式效果声明 —— 只读列举快照 ⇒ 幂等、无副作用
      idempotent: true,
      sideEffect: 'none',
      deferred: false,
      alwaysLoad: false,
      interruptBehavior: 'block',
      outputJsonSchema: this.outputJsonSchema,
    };
  }
}

export function createKnowledgeSnapshotsTool(): Tool {
  return new KnowledgeSnapshotsTool();
}
