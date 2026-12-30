/**
 * Cron删除工具 - 接入新 CronJobStore
 */

import { Tool } from '@openliri/infra/utils/toolContract/Tool';
import { ToolUseContext } from '@openliri/infra/utils/toolContract/ToolUseContext';
import { ToolUtils } from '@openliri/tool-base/utils/ToolUtils';
import { CronDeleteOutputSchema, CronDeleteOutputJsonSchema } from './schemas';
import { AppError, ErrorCategory, ErrorSeverity } from '@openliri/infra/error';

import { getLogger } from '@openliri/infra/monitoring';
const logger = getLogger('tools:ChronosTool:CronDeleteTool');

export class CronDeleteTool {
  static create(): Tool {
    return {
      name: 'cron_delete',
      description:
        "Cancel/delete a scheduled cron task by ID. Only modify scheduled tasks at the user's explicit request; prior explicit user authorization for the running scheduled task remains valid.",

      /**
       * 出参契约（P1-3 A 档；2026-09-29 **T6 批次 3 接线**）。
       *
       * 该 schema **早已存在却零消费者**。实测成功出口（`ToolUtils.createSuccessResult`）的
       * `data` 为 `{id, name: existing.name}` —— **含 schema 要求的 `id`**，多出的 `name` 会被
       * zod 默认 **strip**（非 `.strict()`，无害）；失败路径经 `createFailureResult` 返回
       * `{data: undefined, success: false}` ⇒ **双重豁免**，不会误报。
       */
      outputSchema: CronDeleteOutputSchema,
      /** U-03（2026-10-19）：模型可见出参结构（按实际出口 `{id, name}`；zod 只声明了 `id`） */
      outputJsonSchema: CronDeleteOutputJsonSchema,
      params: [
        {
          name: 'id',
          type: 'string',
          description: 'Task ID returned by cron_create or shown in cron_list',
          required: true,
          example: 'cron-1234567890-abc123',
        },
      ],
      aliases: ['cron_cancel', 'unschedule', 'delete_task'],
      searchTips: ['cron', 'delete', 'cancel', 'unschedule', 'remove'],
      isEnabled: () => true,
      /** PR-0：对象字面量实现无 `getRiskClass()` ⇒ 显式声明风险（lint:tool-risk 规则 3） */
      riskClass: 'write',
      isReadOnly: () => false,
      isDestructive: () => true,
      isConcurrencySafe: () => true,
      validateInput: (input: Record<string, unknown>) => {
        if (!input.id || typeof input.id !== 'string') {
          return { result: false, message: 'id is required (string)' };
        }
        return { result: true };
      },
      execute: async (
        input: Record<string, unknown>,
        context: ToolUseContext
      ) => {
        const startTime = Date.now();
        if ((context.subagentDepth ?? 0) > 0) {
          return ToolUtils.createFailureResult(
            'A delegated subagent cannot use scheduled tasks.',
            {
              executionTime: ToolUtils.calculateExecutionTime(startTime),
              toolName: 'cron_delete',
              executionId: ToolUtils.generateExecutionId('cron_delete'),
              timestamp: Date.now(),
            }
          );
        }
        const id = input.id as string;
        try {
          const { CronService } =
            await import('@openliri/tasks/cron/CronService');
          const { resolveDbPath } = await import('@openliri/infra/environment');
          const { canAccessCronJob } =
            await import('@openliri/infra/utils/cronOwnership');
          const service = await CronService.open(resolveDbPath());
          try {
            const existing = await service.get(id);
            if (!existing || !canAccessCronJob(existing)) {
              throw new AppError(
                `No task with id "${id}"`,
                ErrorCategory.EXECUTION,
                ErrorSeverity.HIGH,
                '1000'
              );
            }

            // #2313：并发删除返回 false 时不得报告成功
            const deleted = await service.delete(id);
            if (!deleted) {
              throw new AppError(
                `No task with id "${id}"`,
                ErrorCategory.EXECUTION,
                ErrorSeverity.HIGH,
                '1000'
              );
            }

            const executionTime = ToolUtils.calculateExecutionTime(startTime);
            return ToolUtils.createSuccessResult(
              { id, name: existing.name },
              {
                executionTime,
                output: `Deleted task "${existing.name}" (${id}).`,
                toolName: 'cron_delete',
                executionId: ToolUtils.generateExecutionId('cron_delete'),
                timestamp: Date.now(),
              }
            );
          } finally {
            await service.close();
          }
        } catch (error) {
          const executionTime = ToolUtils.calculateExecutionTime(startTime);
          const msg =
            error instanceof AppError
              ? error.message
              : error instanceof Error
                ? error.message
                : 'Unknown error';
          return ToolUtils.createFailureResult(msg, {
            executionTime,
            errorOutput: error instanceof Error ? error.stack || '' : '',
            toolName: 'cron_delete',
            executionId: ToolUtils.generateExecutionId('cron_delete'),
            timestamp: Date.now(),
          });
        }
      },
      getInfo: function () {
        return {
          name: this.name,
          description: this.description,
          params: this.params,
          aliases: this.aliases,
          searchTips: this.searchTips,
          enabled: true,
          readOnly: false,
          destructive: true,
          concurrencySafe: true,
          // U-03（2026-10-19）：模型可见出参结构进注册快照（懒加载未解包也能下发）
          outputJsonSchema: this.outputJsonSchema,
          deferred: false,
          alwaysLoad: false,
          interruptBehavior: 'block' as const,
        };
      },
    };
  }
}
