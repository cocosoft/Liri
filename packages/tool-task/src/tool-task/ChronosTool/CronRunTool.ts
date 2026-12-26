/**
 * CronRunTool — 立即执行定时任务（Phase 2 / Task 2-1；不移动原计划）
 */
import { Tool } from '@openliri/infra/utils/toolContract/Tool';
import { ToolUseContext } from '@openliri/infra/utils/toolContract/ToolUseContext';
import { ToolUtils } from '@openliri/tool-base/utils/ToolUtils';
import { CronRunOutputJsonSchema } from './schemas';

export class CronRunTool {
  static create(): Tool {
    return {
      name: 'cron_run',
      description:
        "Trigger a scheduled cron task once right now without changing its schedule. Only run scheduled tasks at the user's explicit request; prior explicit user authorization for the running scheduled task remains valid.",
      outputJsonSchema: CronRunOutputJsonSchema,
      params: [
        {
          name: 'id',
          type: 'string',
          description: 'Task ID returned by cron_create or shown in cron_list',
          required: true,
        },
      ],
      aliases: ['run_cron', 'trigger_cron', 'cron_trigger'],
      searchTips: ['cron', 'run', 'trigger', 'execute', 'schedule'],
      isEnabled: () => true,
      riskClass: 'write',
      isReadOnly: () => false,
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
              toolName: 'cron_run',
              executionId: ToolUtils.generateExecutionId('cron_run'),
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
              return ToolUtils.createFailureResult(`No task with id "${id}"`, {
                executionTime: ToolUtils.calculateExecutionTime(startTime),
                toolName: 'cron_run',
                executionId: ToolUtils.generateExecutionId('cron_run'),
                timestamp: Date.now(),
              });
            }
            const result = await service.runNow(id);
            const success = result.success !== false;
            const outputText = success
              ? result.output || `Task ${id} triggered`
              : result.error || 'Task failed';
            return {
              success,
              data: {
                id,
                success,
                output: result.output,
                ...(result.error ? { error: result.error } : {}),
              },
              output: outputText,
              executionTime: ToolUtils.calculateExecutionTime(startTime),
              toolName: 'cron_run',
              executionId: ToolUtils.generateExecutionId('cron_run'),
              timestamp: Date.now(),
              ...(success ? {} : { error: outputText }),
            };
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
              toolName: 'cron_run',
              executionId: ToolUtils.generateExecutionId('cron_run'),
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
          readOnly: false,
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
