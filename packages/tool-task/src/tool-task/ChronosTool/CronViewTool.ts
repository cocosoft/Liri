/**
 * CronViewTool — 查看单个定时任务详情（Phase 2 / Task 2-1）
 */
import { Tool } from '@openliri/infra/utils/toolContract/Tool';
import { ToolUseContext } from '@openliri/infra/utils/toolContract/ToolUseContext';
import { ToolUtils } from '@openliri/tool-base/utils/ToolUtils';
import { CronViewOutputJsonSchema } from './schemas';

export class CronViewTool {
  static create(): Tool {
    return {
      name: 'cron_view',
      description:
        'View a scheduled cron task by ID (schedule, target, state, next/last run, updatedAt).',
      outputJsonSchema: CronViewOutputJsonSchema,
      params: [
        {
          name: 'id',
          type: 'string',
          description: 'Task ID returned by cron_create or shown in cron_list',
          required: true,
          example: 'cron-1234567890-abc123',
        },
      ],
      aliases: ['cron_get', 'view_cron', 'get_cron'],
      searchTips: ['cron', 'view', 'get', 'detail', 'schedule'],
      isEnabled: () => true,
      riskClass: 'read',
      isReadOnly: () => true,
      isDestructive: () => false,
      isConcurrencySafe: () => true,
      validateInput: (input: Record<string, unknown>) => {
        if (!input.id || typeof input.id !== 'string') {
          return { result: false, message: 'id is required (string)' };
        }
        return { result: true };
      },
      checkPermissions: async () => ({ behavior: 'allow' as const }),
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
              toolName: 'cron_view',
              executionId: ToolUtils.generateExecutionId('cron_view'),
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
            const job = await service.get(id);
            if (!job || !canAccessCronJob(job)) {
              return ToolUtils.createFailureResult(`No task with id "${id}"`, {
                executionTime: ToolUtils.calculateExecutionTime(startTime),
                toolName: 'cron_view',
                executionId: ToolUtils.generateExecutionId('cron_view'),
                timestamp: Date.now(),
              });
            }
            return ToolUtils.createSuccessResult(
              {
                id: job.id,
                name: job.name,
                state: job.state,
                enabled: job.enabled,
                silent: job.silent ?? false,
                prompt: job.prompt ?? '',
                schedule: job.schedule,
                target: job.target,
                nextRunAt: job.nextRunAt,
                lastRunAt: job.lastRunAt,
                lastStatus: job.lastStatus,
                lastError: job.lastError,
                updatedAt: job.updatedAt,
              },
              {
                executionTime: ToolUtils.calculateExecutionTime(startTime),
                output: `Task "${job.name}" (${job.id}) — ${job.state}; schedule ${job.schedule.display}`,
                toolName: 'cron_view',
                executionId: ToolUtils.generateExecutionId('cron_view'),
                timestamp: Date.now(),
              }
            );
          } finally {
            await service.close();
          }
        } catch (error) {
          // @ignore-catch — 已通过 createFailureResult 如实返回错误，不重复上报
          return ToolUtils.createFailureResult(
            error instanceof Error ? error.message : 'Unknown error',
            {
              executionTime: ToolUtils.calculateExecutionTime(startTime),
              errorOutput: error instanceof Error ? error.stack || '' : '',
              toolName: 'cron_view',
              executionId: ToolUtils.generateExecutionId('cron_view'),
              timestamp: Date.now(),
            }
          );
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
          readOnly: true,
          destructive: false,
          concurrencySafe: true,
          outputJsonSchema: this.outputJsonSchema,
          deferred: false,
          alwaysLoad: false,
          interruptBehavior: 'block' as const,
        };
      },
    };
  }
}
