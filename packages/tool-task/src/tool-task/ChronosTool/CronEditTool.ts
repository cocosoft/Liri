/**
 * CronEditTool — 编辑定时任务（Phase 2 / Task 2-1，支持 expectedUpdatedAt 乐观并发）
 */
import { Tool } from '@openliri/infra/utils/toolContract/Tool';
import { ToolUseContext } from '@openliri/infra/utils/toolContract/ToolUseContext';
import { ToolUtils } from '@openliri/tool-base/utils/ToolUtils';
import { CronEditOutputJsonSchema } from './schemas';

function failure(message: string, startTime: number, error?: unknown) {
  return ToolUtils.createFailureResult(message, {
    executionTime: ToolUtils.calculateExecutionTime(startTime),
    errorOutput: error instanceof Error ? error.stack || '' : '',
    toolName: 'cron_edit',
    executionId: ToolUtils.generateExecutionId('cron_edit'),
    timestamp: Date.now(),
  });
}

export class CronEditTool {
  static create(): Tool {
    return {
      name: 'cron_edit',
      description:
        "Edit an existing scheduled cron task's name, instruction, schedule, target or flags by ID. Pass expected_updated_at from cron_view to avoid overwriting concurrent edits. Only modify scheduled tasks at the user's explicit request; prior explicit user authorization for the running scheduled task remains valid.",
      outputJsonSchema: CronEditOutputJsonSchema,
      params: [
        {
          name: 'id',
          type: 'string',
          description: 'Task ID returned by cron_create or shown in cron_list',
          required: true,
        },
        {
          name: 'name',
          type: 'string',
          description: 'New task name',
          required: false,
        },
        {
          name: 'prompt',
          type: 'string',
          description: 'New instruction content',
          required: false,
        },
        {
          name: 'expression',
          type: 'string',
          description: 'New 5-field cron expression (schedule_mode=cron)',
          required: false,
        },
        {
          name: 'rrule',
          type: 'string',
          description: 'New RFC 5545 RRULE subset (schedule_mode=rrule)',
          required: false,
        },
        {
          name: 'schedule_mode',
          type: 'string',
          description: 'cron | every | at | daily | weekly | monthly',
          required: false,
        },
        {
          name: 'every_value',
          type: 'number',
          description: 'Interval value for every mode',
          required: false,
        },
        {
          name: 'every_unit',
          type: 'string',
          description: 'minutes | hours | days',
          required: false,
        },
        {
          name: 'at_hour',
          type: 'string',
          description: 'Hour 0-23 for at mode',
          required: false,
        },
        {
          name: 'at_minute',
          type: 'string',
          description: 'Minute 0-59 for at mode',
          required: false,
        },
        {
          name: 'at_date',
          type: 'string',
          description: 'Optional date YYYY-MM-DD for at mode',
          required: false,
        },
        {
          name: 'at_second',
          type: 'string',
          description: 'Second 0-59 for at mode',
          required: false,
        },
        {
          name: 'time',
          type: 'string',
          description: 'HH:MM for guided modes',
          required: false,
        },
        {
          name: 'weekdays',
          type: 'string',
          description: 'Comma-separated ISO weekdays 1-7 for weekly mode',
          required: false,
        },
        {
          name: 'day_of_month',
          type: 'number',
          description: 'Day of month 1-31',
          required: false,
        },
        {
          name: 'target',
          type: 'string',
          description: 'this_session | new_once | new | session',
          required: false,
        },
        {
          name: 'execution_mode',
          type: 'string',
          description:
            'Optional explicit execution mode: "lightweight" (empty clears)',
          required: false,
        },
        {
          name: 'target_session_id',
          type: 'string',
          description: 'Target session ID when target=session',
          required: false,
        },
        {
          name: 'target_session',
          type: 'string',
          description: 'Alias of target_session_id',
          required: false,
        },
        {
          name: 'silent',
          type: 'boolean',
          description: 'Skip completion notification',
          required: false,
        },
        {
          name: 'expected_updated_at',
          type: 'number',
          description: 'updatedAt from cron_view for optimistic concurrency',
          required: false,
        },
      ],
      aliases: ['cron_update', 'update_cron', 'edit_cron'],
      searchTips: ['cron', 'edit', 'update', 'modify', 'schedule'],
      isEnabled: () => true,
      riskClass: 'write',
      isReadOnly: () => false,
      isDestructive: () => false,
      isConcurrencySafe: () => true,
      validateInput: (input: Record<string, unknown>) => {
        if (!input.id || typeof input.id !== 'string') {
          return { result: false, message: 'id is required (string)' };
        }
        const editableKeys = [
          'name',
          'prompt',
          'description',
          'expression',
          'schedule_mode',
          'rrule',
          'every_value',
          'every_unit',
          'at_hour',
          'at_minute',
          'at_date',
          'at_second',
          'time',
          'weekdays',
          'day_of_month',
          'target',
          'execution_mode',
          'silent',
        ];
        if (!editableKeys.some((key) => input[key] !== undefined)) {
          return {
            result: false,
            message: 'at least one editable field is required',
          };
        }
        // issue #2292：target 枚举校验
        if (
          input.target !== undefined &&
          input.target !== 'this_session' &&
          input.target !== 'session' &&
          input.target !== 'new_once' &&
          input.target !== 'new'
        ) {
          return {
            result: false,
            message:
              'target must be one of: this_session | session | new_once | new',
          };
        }
        return { result: true };
      },
      execute: async (
        input: Record<string, unknown>,
        context: ToolUseContext
      ) => {
        const startTime = Date.now();
        if ((context.subagentDepth ?? 0) > 0) {
          return failure(
            'A delegated subagent cannot use scheduled tasks.',
            startTime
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
              return failure(`No task with id "${id}"`, startTime);
            }

            const patch: Record<string, unknown> = {};
            const str = (value: unknown): string | undefined =>
              typeof value === 'string' ? value : undefined;
            if (str(input.name) !== undefined) patch.name = str(input.name);
            if (str(input.prompt) !== undefined)
              patch.prompt = str(input.prompt);
            if (
              str(input.prompt) === undefined &&
              str(input.description) !== undefined
            ) {
              patch.prompt = str(input.description);
            }
            if (str(input.expression) !== undefined) {
              patch.expression = str(input.expression);
            }
            if (str(input.rrule) !== undefined) {
              patch.rrule = str(input.rrule);
            }
            if (str(input.schedule_mode) !== undefined) {
              patch.scheduleMode = str(input.schedule_mode);
            }
            if (input.every_value !== undefined) {
              patch.everyValue = input.every_value as number;
            }
            if (str(input.every_unit) !== undefined) {
              patch.everyUnit = str(input.every_unit);
            }
            if (input.at_hour !== undefined) patch.atHour = input.at_hour;
            if (input.at_minute !== undefined) patch.atMinute = input.at_minute;
            if (str(input.at_date) !== undefined) {
              patch.atDate = str(input.at_date);
            }
            if (str(input.at_second) !== undefined) {
              patch.atSecond = str(input.at_second);
            }
            if (str(input.execution_mode) !== undefined) {
              patch.executionMode = str(input.execution_mode);
            }
            if (str(input.time) !== undefined) patch.time = str(input.time);
            if (input.weekdays !== undefined) {
              patch.weekdays =
                typeof input.weekdays === 'string'
                  ? input.weekdays
                      .split(',')
                      .map((s) => Number(s.trim()))
                      .filter((n) => Number.isInteger(n))
                  : input.weekdays;
            }
            if (input.day_of_month !== undefined) {
              patch.dayOfMonth = Number(input.day_of_month);
            }
            if (input.silent !== undefined)
              patch.silent = Boolean(input.silent);
            if (input.expected_updated_at !== undefined) {
              patch.expectedUpdatedAt = input.expected_updated_at;
            }
            if (str(input.target) !== undefined) {
              const rawTarget = str(input.target)!;
              if (rawTarget === 'this_session') {
                if (!context.sessionId) {
                  return failure(
                    'target=this_session requires a sessionId',
                    startTime
                  );
                }
                patch.target = {
                  kind: 'session',
                  sessionId: context.sessionId,
                };
              } else if (rawTarget === 'session') {
                const sessionId =
                  str(input.target_session_id) ??
                  str(input.target_session) ??
                  context.sessionId;
                if (!sessionId) {
                  return failure(
                    'target=session requires target_session_id',
                    startTime
                  );
                }
                patch.target = { kind: 'session', sessionId };
              } else if (rawTarget === 'new_once' || rawTarget === 'new') {
                patch.target = { kind: rawTarget };
              } else {
                return failure(
                  `Invalid target "${rawTarget}". Allowed values: this_session | session | new_once | new`,
                  startTime
                );
              }
            }

            const updated = await service.update(id, patch as never);
            if (!updated) return failure(`No task with id "${id}"`, startTime);
            return ToolUtils.createSuccessResult(
              {
                id: updated.id,
                name: updated.name,
                state: updated.state,
                schedule: updated.schedule,
                target: updated.target,
                nextRunAt: updated.nextRunAt,
                updatedAt: updated.updatedAt,
              },
              {
                executionTime: ToolUtils.calculateExecutionTime(startTime),
                output: `Updated task "${updated.name}" (${updated.id}).`,
                toolName: 'cron_edit',
                executionId: ToolUtils.generateExecutionId('cron_edit'),
                timestamp: Date.now(),
              }
            );
          } finally {
            await service.close();
          }
        } catch (error) {
          // @ignore-catch — 已通过 failure() 如实返回错误，不重复上报
          return failure(
            error instanceof Error ? error.message : 'Unknown error',
            startTime,
            error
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
