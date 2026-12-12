import { TOOL_NAME_CONSTANTS } from '@openliri/infra/constants';
/**
 * BroadcastTool — 通道广播工具
 * 向一个或多个通道发送消息
 */
import { BaseTool } from '@openliri/tool-base';
import type {
  ToolResult,
  ToolUseContext,
  ToolParam,
} from '@openliri/infra/utils/toolContract';
import { channelRegistry, getDeliveryRouter } from '@modules/channels';
import type { ChannelId } from '@modules/channels';

import { getLogger } from '@openliri/infra/monitoring';
const logger = getLogger('tools:BroadcastTool:BroadcastTool');

export interface BroadcastOperation {
  action: 'send' | 'broadcast' | 'home' | 'thread';
  message: string;
  channel?: string;
  threadId?: string;
}

/**
 * U-03（2026-10-19）：`broadcast` 的**模型可见出参结构**（JSON Schema）。
 *
 * 出口随 action 分两类：
 * - `send` / `home`：`{ channel, sent }`；
 * - `thread`：`{ channel, threadId, sent }`；
 * - `broadcast`：`{ results[], successCount, total }`。
 * ⇒ 不设根级 required，仅按分支给出字段。
 */
const BROADCAST_OUTPUT_JSON_SCHEMA: Record<string, unknown> = {
  type: 'object',
  properties: {
    channel: {
      type: 'string',
      description: '目标通道名（send/home/thread 分支）',
    },
    threadId: { type: 'string', description: '话题 ID（thread 分支）' },
    sent: { type: 'boolean', description: '是否发送成功（单通道分支）' },
    results: {
      type: 'array',
      description: '逐通道发送结果（broadcast 分支）',
      items: {
        type: 'object',
        properties: {
          channel: { type: 'string', description: '通道名' },
          success: { type: 'boolean', description: '该通道是否发送成功' },
        },
        required: ['channel', 'success'],
      },
    },
    successCount: {
      type: 'number',
      description: '广播成功的通道数（broadcast 分支）',
    },
    total: {
      type: 'number',
      description: '参与广播的通道总数（broadcast 分支）',
    },
  },
};

export class BroadcastTool extends BaseTool {
  name = TOOL_NAME_CONSTANTS.broadcast;

  description =
    '向一个或全部通道发送消息。支持单通道发送、向所有已启用通道广播、主页通道消息，以及话题回复。';

  /** U-03（2026-10-19）：模型可见出参结构（按 action 分支） */
  override outputJsonSchema = BROADCAST_OUTPUT_JSON_SCHEMA;

  params: ToolParam[] = [
    {
      name: 'action',
      type: 'string',
      enum: ['send', 'broadcast', 'home', 'thread'],
      description:
        'send：发送到一个通道 | broadcast：发送到所有已启用通道 | home：发送到主页通道 | thread：在话题中回复',
      required: true,
    },
    {
      name: 'message',
      type: 'string',
      description: '要发送的消息内容',
      required: true,
    },
    {
      name: 'channel',
      type: 'string',
      description: '目标通道名称（send/home/thread 时必填）',
      required: false,
    },
    {
      name: 'threadId',
      type: 'string',
      description: '话题回复的话题 ID（action=thread 时必填）',
      required: false,
    },
  ];

  async execute(
    input: BroadcastOperation,
    _context: ToolUseContext
  ): Promise<ToolResult> {
    try {
      const { action, message, channel, threadId } = input;

      if (!message || typeof message !== 'string') {
        return {
          failureKind: 'tool_error',
          success: false,
          output: 'message is required and must be a string',
        };
      }

      switch (action) {
        case 'send': {
          if (!channel) {
            return {
              failureKind: 'tool_error',
              success: false,
              output: 'channel is required for send action',
            };
          }
          const ch = channelRegistry.get(channel);
          if (!ch) {
            return {
              failureKind: 'tool_error',
              success: false,
              output: `Channel '${channel}' not found`,
            };
          }
          const ok = (
            await getDeliveryRouter().deliverToOrigin(
              channel as ChannelId,
              '',
              { format: 'text', content: message }
            )
          ).success;
          return {
            success: ok,
            data: { channel, sent: ok },
            output: `Message sent to channel '${channel}': ${ok ? 'success' : 'failed'}`,
          };
        }

        case 'broadcast': {
          // 2026-12-09：统一走 DeliveryRouter（降级 / per-channel 锁 / OTel / 投递指标）
          const batch = await getDeliveryRouter().broadcast({
            format: 'text',
            content: message,
          });
          const results = batch.results.map((r) => ({
            channel: r.channelId,
            success: r.success,
          }));
          const successCount = results.filter((r) => r.success).length;
          return {
            success: successCount > 0,
            data: { results, successCount, total: results.length },
            output: `Broadcast to ${results.length} channels: ${successCount} succeeded, ${results.length - successCount} failed`,
          };
        }

        case 'home': {
          if (!channel) {
            return {
              failureKind: 'tool_error',
              success: false,
              output: 'channel is required for home action',
            };
          }
          const ok = (
            await getDeliveryRouter().deliverToHome(channel as ChannelId, {
              format: 'text',
              content: message,
            })
          ).success;
          return {
            success: ok,
            data: { channel, sent: ok },
            output: `Message sent to home channel of '${channel}': ${ok ? 'success' : 'failed'}`,
          };
        }

        case 'thread': {
          if (!channel) {
            return {
              failureKind: 'tool_error',
              success: false,
              output: 'channel is required for thread action',
            };
          }
          if (!threadId) {
            return {
              failureKind: 'tool_error',
              success: false,
              output: 'threadId is required for thread action',
            };
          }
          const ok = (
            await getDeliveryRouter().deliverToThread(
              channel as ChannelId,
              threadId,
              { format: 'text', content: message }
            )
          ).success;
          return {
            success: ok,
            data: { channel, threadId, sent: ok },
            output: `Thread reply sent to '${channel}' thread ${threadId}: ${ok ? 'success' : 'failed'}`,
          };
        }

        default:
          return {
            failureKind: 'tool_error',
            success: false,
            output: `Unknown action: ${action}`,
          };
      }
    } catch (error) {
      return {
        failureKind: 'tool_error',
        success: false,
        error: `Broadcast operation failed: ${error instanceof Error ? error.message : String(error)}`,
      };
    }
  }
}

export function createBroadcastTool(): BroadcastTool {
  return new BroadcastTool();
}
