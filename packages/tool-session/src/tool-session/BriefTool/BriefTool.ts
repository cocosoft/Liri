import { TOOL_NAME_CONSTANTS } from '@openliri/infra/constants/toolNameConstants';
/**
 * BriefTool
 *
 * 生成会话摘要，提取关键信息和决策点
 */

import { BaseTool } from '@openliri/tool-base';
import type { ToolUseContext } from '@openliri/infra/utils/toolContract/ToolUseContext';
import type { ToolResult } from '@openliri/infra/utils/toolContract/ToolResult';
import { ToolParam, ToolTag } from '@openliri/infra/utils/toolContract/Tool';
import type { SessionMessage } from '@openliri/service/session';
import { insightsEngine } from '@openliri/infra/analytics';
import { loadSessionMessages } from '../sessionMessageSource';

import { getLogger } from '@openliri/infra/monitoring';
const logger = getLogger('tools:BriefTool:BriefTool');

/**
 * 把会话消息映射为引擎输入（2026-10-23：提取实现收敛到 `InsightsEngine`）
 *
 * `SessionMessage` 声明 `type`，运行期可能是 `role` ⇒ 两者都认。
 */
function toConversationMessages(messages: SessionMessage[]) {
  return messages.map((message) => {
    const rawRole =
      (message as SessionMessage & { role?: string }).role ??
      message.type ??
      'system';
    const role: 'user' | 'assistant' | 'system' | 'tool' =
      rawRole === 'user' || rawRole === 'assistant' || rawRole === 'tool'
        ? rawRole
        : 'system';
    const createdAt = message.createdAt as Date | string | undefined;
    const date =
      createdAt instanceof Date
        ? createdAt
        : createdAt
          ? new Date(createdAt)
          : undefined;
    const timestamp =
      date && !Number.isNaN(date.getTime()) ? date.getTime() : undefined;
    return { role, content: message.content, timestamp };
  });
}

export interface BriefToolInput {
  sessionId?: string;
  maxLength?: number;
  messageCount?: number;
  summaryType?: 'concise' | 'detailed' | 'actionable';
}

/**
 * U-03（2026-10-20）：`brief` 的模型可见出参结构。
 *
 * 此前该工具只返回 `output`（Markdown 摘要文本），模型拿不到「摘要覆盖了多少条消息」
 * 这类可判定信息 ⇒ 补 `data` 为结构化摘要（**只增字段**，`output` 原样保留）。
 */
const BRIEF_OUTPUT_JSON_SCHEMA: Record<string, unknown> = {
  type: 'object',
  properties: {
    success: { type: 'boolean', description: '摘要是否生成成功' },
    summary: { type: 'string', description: 'Markdown 格式的会话摘要正文' },
    messageCount: {
      type: 'number',
      description: '该会话当前的消息总数（摘要基于最近 messageCount 条生成）',
    },
    summaryType: {
      type: 'string',
      enum: ['concise', 'detailed', 'actionable'],
      description: '摘要类型（入参回显，缺省 concise）',
    },
  },
  required: ['summary', 'messageCount', 'summaryType'],
};

export class BriefTool extends BaseTool<BriefToolInput> {
  name = TOOL_NAME_CONSTANTS.brief;
  description = '生成当前会话的摘要';

  override tags = [ToolTag.READ];

  /** U-03（2026-10-20）：模型可见出参结构（`getInfo()` 快照会带上） */
  override outputJsonSchema = BRIEF_OUTPUT_JSON_SCHEMA;

  params: ToolParam[] = [
    {
      name: 'sessionId',
      type: 'string',
      description: '会话ID',
      required: false,
    },
    {
      name: 'maxLength',
      type: 'number',
      description: '摘要最大长度',
      required: false,
      default: 1000,
    },
    {
      name: 'messageCount',
      type: 'number',
      description: '考虑的消息数量',
      required: false,
      default: 20,
    },
    {
      name: 'summaryType',
      type: 'string',
      description: '摘要类型: concise, detailed, actionable',
      required: false,
      default: 'concise',
    },
  ];

  override async execute(
    input: BriefToolInput,
    context: ToolUseContext
  ): Promise<ToolResult> {
    try {
      const sessionId = input.sessionId || (context as any).sessionId;
      // 2026-10-23：改走 CoreAPI（身份作用域 + 真实消息源）；旧 `chatService` 无写入方，
      // 读的永远是历史目录里的空集合。
      const messages = sessionId ? await loadSessionMessages(sessionId) : [];

      const summary = this.generateSummary(
        messages,
        input.maxLength || 1000,
        input.messageCount || 20,
        input.summaryType || 'concise'
      );

      return {
        success: true,
        // U-03（2026-10-20）：结构化摘要（与 BRIEF_OUTPUT_JSON_SCHEMA 键集一致）
        data: {
          summary,
          messageCount: messages.length,
          summaryType: input.summaryType || 'concise',
        },
        output: summary,
      };
    } catch (error) {
      return {
        failureKind: 'tool_error',
        success: false,
        error: (error as Error).message,
      };
    }
  }

  private generateSummary(
    messages: SessionMessage[],
    maxLength: number,
    messageCount: number,
    summaryType: 'concise' | 'detailed' | 'actionable'
  ): string {
    // 获取最近的消息
    const recentMessages = messages.slice(-messageCount);

    if (recentMessages.length === 0) {
      return '## 会话摘要\n\n当前会话暂无消息。';
    }

    // 2026-10-23：提取实现统一收敛到 `InsightsEngine`（原 BriefTool 私有正则已上收）
    const extracted = insightsEngine.extract(
      toConversationMessages(recentMessages)
    );
    const keyPoints = extracted.keyFacts;
    const decisions = extracted.decisions;
    const actionItems = extracted.actionItems;

    // 根据摘要类型生成不同格式的摘要
    let summary = '';
    const header = `## 会话摘要\n\n`;
    const remainingLength = maxLength - header.length;

    switch (summaryType) {
      case 'detailed':
        summary = this.generateDetailedSummary(
          recentMessages,
          keyPoints,
          decisions,
          actionItems,
          remainingLength
        );
        break;
      case 'actionable':
        summary = this.generateActionableSummary(
          keyPoints,
          decisions,
          actionItems,
          remainingLength
        );
        break;
      case 'concise':
      default:
        summary = this.generateConciseSummary(
          recentMessages,
          keyPoints,
          remainingLength
        );
        break;
    }

    return header + summary;
  }

  private generateConciseSummary(
    messages: SessionMessage[],
    keyPoints: string[],
    maxLength: number
  ): string {
    let summary = '';

    summary += `**会话消息数:** ${messages.length}\n\n`;

    if (keyPoints.length > 0) {
      summary += `**关键要点:**\n`;
      for (const point of keyPoints.slice(0, 5)) {
        summary += `- ${point}\n`;
      }
      summary += '\n';
    }

    const lastMessages = messages.slice(-3);
    summary += `**最近消息:**\n`;
    for (const msg of lastMessages) {
      const preview =
        msg.content.substring(0, 50) + (msg.content.length > 50 ? '...' : '');
      const roleName =
        msg.type === 'user'
          ? '用户'
          : msg.type === 'assistant'
            ? '助手'
            : msg.type;
      summary += `${roleName}: ${preview}\n`;
    }

    return summary.substring(0, maxLength);
  }

  private generateDetailedSummary(
    messages: SessionMessage[],
    keyPoints: string[],
    decisions: string[],
    actionItems: string[],
    maxLength: number
  ): string {
    let summary = '';

    summary += `**会话概览:**\n`;
    summary += `- 消息总数: ${messages.length}\n`;
    summary += `- 第一条消息时间: ${messages[0]?.createdAt ? new Date(messages[0].createdAt).toLocaleString() : '未知'}\n`;
    summary += `- 最后消息时间: ${messages[messages.length - 1]?.createdAt ? new Date(messages[messages.length - 1].createdAt).toLocaleString() : '未知'}\n\n`;

    if (keyPoints.length > 0) {
      summary += `**关键要点:**\n`;
      for (const point of keyPoints.slice(0, 8)) {
        summary += `- ${point}\n`;
      }
      summary += '\n';
    }

    if (decisions.length > 0) {
      summary += `**决策记录:**\n`;
      for (const decision of decisions.slice(0, 5)) {
        summary += `- ${decision}\n`;
      }
      summary += '\n';
    }

    if (actionItems.length > 0) {
      summary += `**待办事项:**\n`;
      for (const item of actionItems.slice(0, 5)) {
        summary += `- ${item}\n`;
      }
      summary += '\n';
    }

    return summary.substring(0, maxLength);
  }

  private generateActionableSummary(
    keyPoints: string[],
    decisions: string[],
    actionItems: string[],
    maxLength: number
  ): string {
    let summary = '';

    if (decisions.length > 0) {
      summary += `**关键决策点:**\n`;
      for (const decision of decisions.slice(0, 5)) {
        summary += `- ${decision}\n`;
      }
      summary += '\n';
    } else {
      summary += `**关键决策点:**\n- 暂无明确决策\n\n`;
    }

    if (actionItems.length > 0) {
      summary += `**后续行动:**\n`;
      for (const item of actionItems.slice(0, 5)) {
        summary += `- ${item}\n`;
      }
      summary += '\n';
    } else {
      summary += `**后续行动:**\n- 暂无明确行动项\n\n`;
    }

    if (keyPoints.length > 0) {
      summary += `**背景信息:**\n`;
      for (const point of keyPoints.slice(0, 3)) {
        summary += `- ${point}\n`;
      }
    }

    return summary.substring(0, maxLength);
  }

  override isEnabled(): boolean {
    return true;
  }
}
