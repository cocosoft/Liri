// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * ContextCompactTool —— 模型主动的受控上下文压缩入口（P0-2，2026-12-28 / issue #1817）
 *
 * 语义：**只登记**一次「请求压缩」；真正执行在工具批次收口后、下一轮 `reason` 前
 * （`agentPreReasoning` 的 `beforeReasoning` 收口点，复用既有事件化压缩管线
 * `CompactionOrchestrator + commitCompactionToSession`）。本工具不直接改消息数组、
 * 不改历史文件（与 Freehand 的「模型编辑 transcript」刻意区分）。
 *
 * 阶段结论/需要长期保留的事实：工具描述提示模型先写入文件或既有
 * `knowledge_save` / 笔记 / `todo_write`，再把结构化交接摘要交给本工具（不新建存储）。
 */
import { BaseTool } from '@openliri/tool-base';
import { TOOL_NAME_CONSTANTS } from '@openliri/infra/constants/toolNameConstants';
import type { ToolParam } from '@openliri/infra/utils/toolContract/Tool';
import type { ToolUseContext } from '@openliri/infra/utils/toolContract/ToolUseContext';
import type { ToolResult } from '@openliri/infra/utils/toolContract/ToolResult';
import { isModelCompactionEnabled } from '@openliri/infra/config/modelCompactionSetting';
import {
  MODEL_COMPACTION_FOCUS_MAX_CHARS,
  MODEL_COMPACTION_SUMMARY_MAX_CHARS,
  registerModelCompactionRequest,
} from '@modules/compaction/modelCompactionRequest';

const failure = (message: string): ToolResult => ({
  success: false,
  failureKind: 'tool_error',
  error: message,
});

export class ContextCompactTool extends BaseTool<Record<string, unknown>> {
  name = TOOL_NAME_CONSTANTS.context_compact;

  override description =
    '请求压缩当前会话的较早历史并交出一份结构化交接摘要（在下一轮推理前生效）。' +
    '仅当上下文占用较高或需要整理历史时使用。需长期保留的事实先写入文件或 knowledge_save/笔记/todo_write，' +
    '再把阶段结论交给本工具的 summary（建议包含：目标/约束/已完成/进行中/阻塞/关键决策/下一步/关键上下文）。' +
    '不传 summary 则由系统生成摘要。';

  override searchHint = 'Compact context with a handoff summary';

  override outputJsonSchema = {
    type: 'object',
    properties: {
      success: { type: 'boolean', description: '是否成功登记压缩请求' },
      data: {
        type: 'object',
        description: '登记结果（status 固定为 registered）',
        properties: {
          status: { type: 'string' },
          summaryProvided: { type: 'boolean' },
          focusProvided: { type: 'boolean' },
        },
      },
      output: { type: 'string', description: '给模型的可读回执' },
      error: { type: 'string', description: '失败原因（失败分支）' },
    },
    required: ['success'],
  };

  override maxResultSizeChars = 2000;

  params: ToolParam[] = [
    {
      name: 'summary',
      type: 'string',
      description:
        '可选的结构化交接摘要（建议包含：Goal / Constraints / Progress / Done / In Progress / Blocked / Key Decisions / Next Steps / Critical Context）。' +
        `长度上限 ${MODEL_COMPACTION_SUMMARY_MAX_CHARS} 字符；省略则由系统生成摘要。`,
      required: false,
      default: '',
    },
    {
      name: 'focus',
      type: 'string',
      description: `可选的关注点提示（仅在使用系统摘要时追加到摘要指令；长度上限 ${MODEL_COMPACTION_FOCUS_MAX_CHARS} 字符）`,
      required: false,
      default: '',
    },
  ];

  override isReadOnly(): boolean {
    return false;
  }

  override isConcurrencySafe(): boolean {
    return false;
  }

  override async execute(
    input: Record<string, unknown>,
    context: ToolUseContext
  ): Promise<ToolResult> {
    if (!isModelCompactionEnabled()) {
      return failure(
        '模型主动压缩未启用（settings.modelCompaction 为关闭状态）'
      );
    }
    const sessionId =
      typeof context.sessionId === 'string' && context.sessionId.trim()
        ? context.sessionId.trim()
        : '';
    if (!sessionId) {
      return failure('缺少会话上下文（sessionId），无法登记上下文压缩请求');
    }
    const summaryRaw =
      typeof input.summary === 'string' ? input.summary.trim() : '';
    const focusRaw = typeof input.focus === 'string' ? input.focus.trim() : '';
    if (summaryRaw.length > MODEL_COMPACTION_SUMMARY_MAX_CHARS) {
      return failure(
        `summary 超过长度上限（${summaryRaw.length} > ${MODEL_COMPACTION_SUMMARY_MAX_CHARS} 字符），未登记压缩请求`
      );
    }
    if (focusRaw.length > MODEL_COMPACTION_FOCUS_MAX_CHARS) {
      return failure(
        `focus 超过长度上限（${focusRaw.length} > ${MODEL_COMPACTION_FOCUS_MAX_CHARS} 字符），未登记压缩请求`
      );
    }
    registerModelCompactionRequest(sessionId, {
      ...(summaryRaw ? { summary: summaryRaw } : {}),
      ...(focusRaw ? { focus: focusRaw } : {}),
    });
    const summaryProvided = summaryRaw.length > 0;
    const output = summaryProvided
      ? '已登记上下文压缩请求（使用你提供的交接摘要）；将在本轮工具批次结束后、下一轮推理前执行。'
      : '已登记上下文压缩请求（未提供摘要，将由系统生成摘要）；将在本轮工具批次结束后、下一轮推理前执行。';
    return {
      success: true,
      data: {
        status: 'registered',
        summaryProvided,
        focusProvided: focusRaw.length > 0,
      },
      output,
    };
  }
}
