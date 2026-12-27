// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * MediaDeleteTool — 删除单个媒体文件（需审批）
 */

import type {
  Tool,
  ToolParam,
  ToolInfo,
} from '@openliri/infra/utils/toolContract/Tool';
import { ToolExecutionStatus } from '@openliri/infra/utils/toolContract/ToolResult';
import type { ToolUseContext } from '@openliri/infra/utils/toolContract/ToolUseContext';
import { resolveSafePath } from './MediaPathGuard';
// B19 P1-D：模块加载即注册发卡前预检（与 BashTool 同模式；同文件注册批量变体）
import './mediaApprovalPreview';
import { MediaErrorCode } from './MediaErrorCodes';
import type { MediaToolResult } from './MediaToolResult';
import { MEDIA_DELETE_OUTPUT_JSON_SCHEMA } from './mediaOutputSchemas';
import { mediaStore } from '@openliri/infra/media/store/MediaStore';
import {
  getActiveTaskId,
  isToolCallApproved,
} from '@openliri/infra/permission';
import { getLogger } from '@openliri/infra/monitoring';
import { handleError } from '@openliri/infra/error';

const logger = getLogger('media:tool:delete');

export function createMediaDeleteTool(): Tool {
  return {
    name: 'media_delete',
    description: 'Delete managed media file (approval)',
    params: [
      {
        name: 'filePath',
        type: 'string',
        description: 'Managed media file path',
        required: true,
      },
    ],
    // B19 P1-D：移除误导性 `file_delete` 别名（media_delete 不是通用工作区删除工具）
    aliases: [],
    searchTips: ['media', 'delete'],
    isEnabled: () => true,
    isReadOnly: () => false,
    isDestructive: () => true,
    // F10（2026-11-22）：删除同资源不可并发（并行删同一媒体 ⇒ 冲突/误报）
    isConcurrencySafe: () => false,
    /** U-03（2026-10-20）：模型可见出参结构 */
    outputJsonSchema: MEDIA_DELETE_OUTPUT_JSON_SCHEMA,

    async execute(
      input: Record<string, unknown>,
      context: ToolUseContext
    ): Promise<MediaToolResult> {
      const startTime = Date.now();
      const filePath = input.filePath as string;

      const safe = resolveSafePath(filePath);
      if (!safe.valid) {
        return {
          status: ToolExecutionStatus.FAILURE,
          error: safe.error,
          executionTime: Date.now() - startTime,
          output: '',
          errorOutput: safe.error!,
          metadata: { errorCode: MediaErrorCode.PATH_INSECURE },
          executionId: `media_delete_${Date.now()}`,
          toolName: 'media_delete',
          timestamp: Date.now(),
        };
      }

      try {
        // N1 修复（两阶段执行）：先查审批缓存——已批准（用户通过审批卡批准后 LLM 重发，
        // 与 _submitToolApproval 同一键 toolCallApprovalKey）则真正执行删除；
        // 未批准返回 REQUIRES_APPROVAL 提交审批卡（原实现无条件返回，永远不删除）。
        if (
          context.sessionId &&
          isToolCallApproved(
            context.sessionId,
            'media_delete',
            input,
            undefined,
            // P2（2026-11-04，§3.3）：任务档放行需要匹配当前活跃长程任务
            getActiveTaskId(context.sessionId)
          )
        ) {
          const deleted = mediaStore.delete(safe.path!);
          if (!deleted) {
            return {
              status: ToolExecutionStatus.FAILURE,
              error: '文件不存在或删除失败',
              executionTime: Date.now() - startTime,
              output: '',
              errorOutput: '',
              metadata: { errorCode: MediaErrorCode.FILE_NOT_FOUND },
              executionId: `media_delete_${Date.now()}`,
              toolName: 'media_delete',
              timestamp: Date.now(),
            };
          }
          logger.info('media:delete 已执行删除', { filePath: safe.path });
          return {
            status: ToolExecutionStatus.SUCCESS,
            // U-03（2026-10-20）：结构化出参（与 MEDIA_DELETE_OUTPUT_JSON_SCHEMA 键集一致）
            data: { success: true, filePath: safe.path! },
            executionTime: Date.now() - startTime,
            output: `已删除文件: ${safe.path}`,
            errorOutput: '',
            metadata: { filePath: safe.path, action: 'deleted' },
            executionId: `media_delete_${Date.now()}`,
            toolName: 'media_delete',
            timestamp: Date.now(),
            content: `文件已删除: ${safe.path}`,
          };
        }

        // ── 审批检查 ──
        return {
          status: ToolExecutionStatus.REQUIRES_APPROVAL,
          requireApproval: true,
          approvalReason: `将删除文件: ${safe.path}`,
          executionTime: Date.now() - startTime,
          output: `⚠ 将删除文件 ${safe.path}，需要审批确认。`,
          errorOutput: '',
          metadata: { filePath: safe.path, action: 'delete_pending_approval' },
          executionId: `media_delete_${Date.now()}`,
          toolName: 'media_delete',
          timestamp: Date.now(),
          content: `文件删除等待审批: ${safe.path}`,
        };
      } catch (err) {
        await handleError(err, {
          module: 'media:tool:delete',
          action: 'execute',
          context: { filePath: safe.path },
        });
        return {
          status: ToolExecutionStatus.FAILURE,
          error: err instanceof Error ? err.message : String(err),
          executionTime: Date.now() - startTime,
          output: '',
          errorOutput: String(err),
          metadata: { errorCode: MediaErrorCode.PROCESS_FAILED },
          executionId: `media_delete_${Date.now()}`,
          toolName: 'media_delete',
          timestamp: Date.now(),
        };
      }
    },

    getInfo(): ToolInfo {
      return {
        name: 'media_delete',
        description: 'Delete managed media file (approval)',
        params: [
          {
            name: 'filePath',
            type: 'string',
            description: 'Managed media file path',
            required: true,
          },
        ],
        aliases: [],
        searchTips: ['media', 'delete'],
        enabled: true,
        readOnly: false,
        destructive: true,
        concurrencySafe: false,
        deferred: false,
        alwaysLoad: false,
        interruptBehavior: 'block',
        outputJsonSchema: MEDIA_DELETE_OUTPUT_JSON_SCHEMA,
      };
    },
  };
}
