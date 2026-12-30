// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * MediaDeleteBatchTool — 批量删除媒体文件（需审批）
 */

import type {
  Tool,
  ToolParam,
  ToolInfo,
} from '@openliri/infra/utils/toolContract/Tool';
import { ToolExecutionStatus } from '@openliri/infra/utils/toolContract/ToolResult';
import type { ToolUseContext } from '@openliri/infra/utils/toolContract/ToolUseContext';
import { resolveSafePath } from './MediaPathGuard';
import { MediaErrorCode } from './MediaErrorCodes';
import type { MediaToolResult } from './MediaToolResult';
import { MEDIA_DELETE_BATCH_OUTPUT_JSON_SCHEMA } from './mediaOutputSchemas';
import { mediaStore } from '@openliri/infra/media/store/MediaStore';
import {
  getActiveTaskId,
  isToolCallApproved,
} from '@openliri/infra/permission';
import { getLogger } from '@openliri/infra/monitoring';
import { handleError } from '@openliri/infra/error';

const logger = getLogger('media:tool:deleteBatch');

export function createMediaDeleteBatchTool(): Tool {
  return {
    name: 'media_deleteBatch',
    description: 'Batch delete managed media files (approval)',
    params: [
      {
        name: 'filePaths',
        type: 'string',
        description: 'JSON array of managed media paths',
        required: true,
      },
    ],
    // B19 P1-D：移除误导性 `file_delete_batch` 别名
    aliases: ['media_delete_batch'],
    searchTips: ['media', 'delete', 'batch'],
    isEnabled: () => true,
    isReadOnly: () => false,
    isDestructive: () => true,
    // F10（2026-11-22）：批量删除不可并发（同一批/交叉批会重叠删除）
    isConcurrencySafe: () => false,
    /** U-03（2026-10-20）：模型可见出参结构 */
    outputJsonSchema: MEDIA_DELETE_BATCH_OUTPUT_JSON_SCHEMA,

    async execute(
      input: Record<string, unknown>,
      context: ToolUseContext
    ): Promise<MediaToolResult> {
      const startTime = Date.now();
      let paths: string[];

      try {
        paths = JSON.parse(input.filePaths as string) as string[];
        if (!Array.isArray(paths) || paths.length === 0) {
          return {
            status: ToolExecutionStatus.FAILURE,
            error: 'filePaths must be a non-empty JSON array of file paths',
            executionTime: Date.now() - startTime,
            output: '',
            errorOutput: '',
            metadata: {},
            executionId: `media_delete_batch_${Date.now()}`,
            toolName: 'media_deleteBatch',
            timestamp: Date.now(),
          };
        }
      } catch {
        return {
          status: ToolExecutionStatus.FAILURE,
          error: 'Invalid JSON for filePaths parameter',
          executionTime: Date.now() - startTime,
          output: '',
          errorOutput: '',
          metadata: {},
          executionId: `media_delete_batch_${Date.now()}`,
          toolName: 'media_deleteBatch',
          timestamp: Date.now(),
        };
      }

      // 路径安全校验（issue #2393：重复路径去重，避免删除计数失真）
      const safePaths: string[] = [];
      const seenPaths = new Set<string>();
      for (const p of paths) {
        const safe = resolveSafePath(p);
        if (!safe.valid) {
          return {
            status: ToolExecutionStatus.FAILURE,
            error: `Path rejected: ${p} — ${safe.error}`,
            executionTime: Date.now() - startTime,
            output: '',
            errorOutput: safe.error!,
            metadata: {
              errorCode: MediaErrorCode.PATH_INSECURE,
              rejectedPath: p,
            },
            executionId: `media_delete_batch_${Date.now()}`,
            toolName: 'media_deleteBatch',
            timestamp: Date.now(),
          };
        }
        if (seenPaths.has(safe.path!)) continue;
        seenPaths.add(safe.path!);
        safePaths.push(safe.path!);
      }

      try {
        // N1 修复（两阶段执行）：先查审批缓存——已批准则真正执行批量删除；
        // 未批准返回 REQUIRES_APPROVAL 提交审批卡（原实现无条件返回，永远不删除）。
        if (
          context.sessionId &&
          isToolCallApproved(
            context.sessionId,
            'media_deleteBatch',
            input,
            undefined,
            // P2（2026-11-04，§3.3）：任务档放行需要匹配当前活跃长程任务
            getActiveTaskId(context.sessionId)
          )
        ) {
          const results = mediaStore.deleteBatch(safePaths);
          const deletedCount = results.filter((r) => r.deleted).length;
          logger.info('media:deleteBatch 已执行删除', {
            count: safePaths.length,
            deletedCount,
          });
          return {
            status: ToolExecutionStatus.SUCCESS,
            // U-03（2026-10-20）：结构化出参（与 MEDIA_DELETE_BATCH_OUTPUT_JSON_SCHEMA 键集一致）
            data: {
              success: true,
              deletedCount,
              total: safePaths.length,
              filePaths: safePaths,
            },
            executionTime: Date.now() - startTime,
            output: `已删除 ${deletedCount}/${safePaths.length} 个文件`,
            errorOutput: '',
            metadata: {
              filePaths: safePaths,
              count: safePaths.length,
              deletedCount,
              action: 'deleted_batch',
            },
            executionId: `media_delete_batch_${Date.now()}`,
            toolName: 'media_deleteBatch',
            timestamp: Date.now(),
            content: `已批量删除 ${deletedCount}/${safePaths.length} 个文件`,
          };
        }

        // ── 统一审批（无论文件数量）──
        return {
          status: ToolExecutionStatus.REQUIRES_APPROVAL,
          requireApproval: true,
          approvalReason: `将删除 ${safePaths.length} 个媒体文件`,
          executionTime: Date.now() - startTime,
          output: `⚠ 将删除 ${safePaths.length} 个文件，需要审批确认。`,
          errorOutput: '',
          metadata: {
            filePaths: safePaths,
            count: safePaths.length,
            action: 'delete_batch_pending_approval',
          },
          executionId: `media_delete_batch_${Date.now()}`,
          toolName: 'media_deleteBatch',
          timestamp: Date.now(),
          content: `批量删除等待审批: ${safePaths.length} 个文件`,
        };
      } catch (err) {
        await handleError(err, {
          module: 'media:tool:deleteBatch',
          action: 'execute',
          context: { count: safePaths.length },
        });
        return {
          status: ToolExecutionStatus.FAILURE,
          error: err instanceof Error ? err.message : String(err),
          executionTime: Date.now() - startTime,
          output: '',
          errorOutput: String(err),
          metadata: { errorCode: MediaErrorCode.PROCESS_FAILED },
          executionId: `media_delete_batch_${Date.now()}`,
          toolName: 'media_deleteBatch',
          timestamp: Date.now(),
        };
      }
    },

    getInfo(): ToolInfo {
      return {
        name: 'media_deleteBatch',
        description: 'Batch delete managed media files (approval)',
        params: [
          {
            name: 'filePaths',
            type: 'string',
            description: 'JSON array of managed media paths',
            required: true,
          },
        ],
        aliases: ['media_delete_batch'],
        searchTips: ['media', 'delete', 'batch'],
        enabled: true,
        readOnly: false,
        destructive: true,
        concurrencySafe: false,
        deferred: false,
        alwaysLoad: false,
        interruptBehavior: 'block',
        outputJsonSchema: MEDIA_DELETE_BATCH_OUTPUT_JSON_SCHEMA,
      };
    },
  };
}
