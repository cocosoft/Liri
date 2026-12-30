/**
 * Cron暂停/恢复工具 — P1-8 Agent 自调度能力补齐
 *
 * 对标优化方案 §二 P1-8：Agent 可通过此工具暂停或恢复定时任务。
 * 调用 CronJobStore.pauseJob() / resumeJob()，含状态流转守卫。
 */
import { Tool } from '@openliri/infra/utils/toolContract/Tool';
import { ToolUseContext } from '@openliri/infra/utils/toolContract/ToolUseContext';
import { ToolUtils } from '@openliri/tool-base/utils/ToolUtils';
import { CronStopOutputJsonSchema } from './schemas';
import { AppError, ErrorCategory, ErrorSeverity } from '@openliri/infra/error';

import { getLogger } from '@openliri/infra/monitoring';
const logger = getLogger('tools:ChronosTool:CronStopTool');

export class CronStopTool {
  static create(): Tool {
    return {
      name: 'cron_stop',
      description:
        "Pause or resume a scheduled cron task by ID. Paused tasks will not fire until resumed. Only modify scheduled tasks at the user's explicit request; prior explicit user authorization for the running scheduled task remains valid.",
      /** U-03（2026-10-19）：模型可见出参结构 */
      outputJsonSchema: CronStopOutputJsonSchema,
      params: [
        {
          name: 'id',
          type: 'string',
          description: 'Task ID returned by cron_create or shown in cron_list',
          required: true,
          example: 'cron-1234567890-abc123',
        },
        {
          name: 'action',
          type: 'string',
          description:
            '"pause" to temporarily stop the task, "resume" to restart a paused task',
          required: true,
          example: 'pause',
        },
      ],
      aliases: ['cron_pause', 'cron_resume', 'stop_task', 'pause_task'],
      searchTips: ['cron', 'pause', 'resume', 'stop', 'toggle'],
      isEnabled: () => true,
      /** PR-0：对象字面量实现无 `getRiskClass()` ⇒ 显式声明风险（lint:tool-risk 规则 3） */
      riskClass: 'write',
      isReadOnly: () => false,
      isDestructive: () => false,
      isConcurrencySafe: () => true,
      validateInput: (input: Record<string, unknown>) => {
        if (!input.id || typeof input.id !== 'string') {
          return { result: false, message: 'id is required (string)' };
        }
        // #2312：与 execute 相同归一化（trim + 小写）
        const action =
          typeof input.action === 'string'
            ? input.action.trim().toLowerCase()
            : '';
        if (action !== 'pause' && action !== 'resume') {
          return {
            result: false,
            message: 'action must be "pause" or "resume"',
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
          return ToolUtils.createFailureResult(
            'A delegated subagent cannot use scheduled tasks.',
            {
              executionTime: ToolUtils.calculateExecutionTime(startTime),
              toolName: 'cron_stop',
              executionId: ToolUtils.generateExecutionId('cron_stop'),
              timestamp: Date.now(),
            }
          );
        }
        const id = input.id as string;
        const action = (input.action as string)?.trim().toLowerCase();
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

            if (action === 'pause') {
              if (existing.state === 'paused') {
                return ToolUtils.createSuccessResult(
                  { id, name: existing.name, state: 'paused' },
                  {
                    executionTime: ToolUtils.calculateExecutionTime(startTime),
                    output: `Task "${existing.name}" is already paused.`,
                    toolName: 'cron_stop',
                    executionId: ToolUtils.generateExecutionId('cron_stop'),
                    timestamp: Date.now(),
                  }
                );
              }
              // #2313：并发删除导致 pause 返回 undefined 时不得报告成功
              const paused = await service.pause(
                id,
                'Agent requested pause via cron_stop tool'
              );
              if (!paused) {
                throw new AppError(
                  `No task with id "${id}"`,
                  ErrorCategory.EXECUTION,
                  ErrorSeverity.HIGH,
                  '1000'
                );
              }

              return ToolUtils.createSuccessResult(
                { id, name: existing.name, state: 'paused' },
                {
                  executionTime: ToolUtils.calculateExecutionTime(startTime),
                  output: `Paused task "${existing.name}" (${id}). It will not fire until resumed.`,
                  toolName: 'cron_stop',
                  executionId: ToolUtils.generateExecutionId('cron_stop'),
                  timestamp: Date.now(),
                }
              );
            } else {
              if (existing.state !== 'paused') {
                return ToolUtils.createSuccessResult(
                  { id, name: existing.name, state: existing.state },
                  {
                    executionTime: ToolUtils.calculateExecutionTime(startTime),
                    output: `Task "${existing.name}" is not paused (current state: ${existing.state}).`,
                    toolName: 'cron_stop',
                    executionId: ToolUtils.generateExecutionId('cron_stop'),
                    timestamp: Date.now(),
                  }
                );
              }

              const resumed = await service.resume(id);
              if (!resumed) {
                throw new AppError(
                  `No task with id "${id}"`,
                  ErrorCategory.EXECUTION,
                  ErrorSeverity.HIGH,
                  '1000'
                );
              }
              const nextRunAt = resumed.nextRunAt ?? '';
              return ToolUtils.createSuccessResult(
                { id, name: existing.name, state: 'scheduled', nextRunAt },
                {
                  executionTime: ToolUtils.calculateExecutionTime(startTime),
                  output: `Resumed task "${existing.name}" (${id}). Next run: ${nextRunAt ? new Date(nextRunAt).toLocaleString() : 'pending recalculation'}.`,
                  toolName: 'cron_stop',
                  executionId: ToolUtils.generateExecutionId('cron_stop'),
                  timestamp: Date.now(),
                }
              );
            }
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
            toolName: 'cron_stop',
            executionId: ToolUtils.generateExecutionId('cron_stop'),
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
          destructive: false,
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
