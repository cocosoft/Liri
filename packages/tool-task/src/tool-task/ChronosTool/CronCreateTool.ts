/**
 * Cron创建工具 - 接入新 CronJobStore
 * AI 可通过此工具在聊天中创建定时任务
 */

import { Tool } from '@openliri/infra/utils/toolContract/Tool';
// 2026-11-24（R00-003 下沉）：cron 归属助手在 infra（原 app 层 `tasks/cron/cronOwnership`）
import {
  canAccessCronJob,
  currentCronOwnerKey,
} from '@openliri/infra/utils/cronOwnership';
import { ToolUseContext } from '@openliri/infra/utils/toolContract/ToolUseContext';
import { ToolUtils } from '@openliri/tool-base/utils/ToolUtils';
import { CronCreateOutputJsonSchema } from './schemas';
import {
  AppError,
  ErrorCategory,
  ErrorSeverity,
  handleError,
} from '@openliri/infra/error';

import { getLogger } from '@openliri/infra/monitoring';
const logger = getLogger('tools:ChronosTool:CronCreateTool');

const MAX_JOBS = 50;

// #2474：创建配额检查与 create 串行化，避免并发请求同时通过 MAX_JOBS 检查
let cronCreateLock: Promise<void> = Promise.resolve();
async function acquireCronCreateLock(): Promise<() => void> {
  const previous = cronCreateLock;
  let release!: () => void;
  cronCreateLock = new Promise<void>((resolve) => {
    release = resolve;
  });
  await previous;
  return release;
}

export class CronCreateTool {
  static create(): Tool {
    return {
      name: 'cron_create',
      description:
        "Create a recurring or one-shot scheduled cron task. The task will execute at the specified schedule using the AI engine. Only create or modify scheduled tasks at the user's explicit request; prior explicit user authorization for the running scheduled task remains valid.",
      /** U-03（2026-10-19）：模型可见出参结构（zod 出口契约已于 2026-09-29 删除，按实际出口写） */
      outputJsonSchema: CronCreateOutputJsonSchema,
      params: [
        {
          name: 'name',
          type: 'string',
          description: 'A short name for this cron task',
          required: true,
          example: 'Heartbeat Check',
        },
        {
          name: 'expression',
          type: 'string',
          description:
            'Standard 5-field cron expression (required for cron mode): "min hour day month weekday". Examples: "*/30 * * * *" (every 30min), "0 8 * * *" (daily 8am), "0 9 * * 1" (Mon 9am)',
          required: false,
          example: '*/30 * * * *',
        },
        {
          name: 'rrule',
          type: 'string',
          description:
            'RFC 5545 RRULE subset for schedule_mode="rrule": FREQ=DAILY|WEEKLY|MONTHLY;INTERVAL=1-1000;COUNT=1-1000 or UNTIL (mutually exclusive);BYDAY,BYMONTHDAY(monthly only),BYMONTH,BYHOUR,BYMINUTE,WKST',
          required: false,
          example: 'FREQ=WEEKLY;BYDAY=MO,WE,FR;BYHOUR=9;BYMINUTE=0',
        },
        {
          name: 'prompt',
          type: 'string',
          description:
            'The instruction content to execute at each fire time. This is sent to the AI engine for execution.',
          required: true,
          example: 'Check the system health status and report any issues.',
        },
        {
          name: 'schedule_mode',
          type: 'string',
          description:
            'Schedule mode: "cron" for cron expression, "every" for interval mode (use every_value/every_unit), "at" for fixed time (use at_hour/at_minute), "rrule" for RFC 5545 RRULE subset (use rrule)',
          required: false,
          default: 'cron',
        },
        {
          name: 'every_value',
          type: 'number',
          description:
            'For interval mode: how many units between runs (e.g. 30)',
          required: false,
        },
        {
          name: 'every_unit',
          type: 'string',
          description: 'For interval mode: "minutes", "hours", or "days"',
          required: false,
        },
        {
          name: 'at_hour',
          type: 'string',
          description: 'For at-time mode: hour of day (0-23)',
          required: false,
        },
        {
          name: 'at_minute',
          type: 'string',
          description: 'For at-time mode: minute (0-59)',
          required: false,
        },
        {
          name: 'at_date',
          type: 'string',
          description:
            'For at-time mode: optional date YYYY-MM-DD (defaults to next occurrence)',
          required: false,
        },
        {
          name: 'at_second',
          type: 'string',
          description: 'For at-time mode: second (0-59, default 00)',
          required: false,
        },
        {
          name: 'target',
          type: 'string',
          description:
            'Where to run: "this_session" (default in a conversation), "new_once" (create one conversation on first run and reuse), "new" (new conversation every run)',
          required: false,
          enum: ['this_session', 'new_once', 'new'],
          default: 'this_session',
        },
        {
          name: 'execution_mode',
          type: 'string',
          description:
            'Optional explicit execution mode: "lightweight" for a single pure-model call',
          required: false,
        },
        {
          name: 'description',
          type: 'string',
          description: 'Optional description for this task',
          required: false,
        },
        {
          name: 'silent',
          type: 'boolean',
          description: 'If true, skip notification on task completion',
          required: false,
          default: false,
        },
      ],
      aliases: ['schedule', 'cron_add', 'create_task', 'timer'],
      searchTips: [
        'cron',
        'schedule',
        'recurring',
        'reminder',
        'timer',
        'task',
      ],
      isEnabled: () => true,
      /** PR-0：对象字面量实现无 `getRiskClass()` ⇒ 显式声明风险（lint:tool-risk 规则 3） */
      riskClass: 'write',
      isReadOnly: () => false,
      isDestructive: () => false,
      isConcurrencySafe: () => true,
      validateInput: (input: Record<string, unknown>) => {
        const name = (input.name as string)?.trim();
        if (!name) {
          return { result: false, message: 'name is required' };
        }
        const prompt = (input.prompt as string)?.trim();
        if (!prompt) {
          return { result: false, message: 'prompt is required' };
        }
        const mode = input.schedule_mode as string | undefined;
        if (mode === 'rrule') {
          const rrule =
            (input.rrule as string)?.trim() ||
            (input.expression as string)?.trim();
          if (!rrule) {
            return {
              result: false,
              message: 'rrule is required for rrule mode',
            };
          }
        } else if (mode !== 'every' && mode !== 'at') {
          const expr = (input.expression as string)?.trim();
          if (!expr) {
            return {
              result: false,
              message: 'expression is required for cron mode',
            };
          }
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
              toolName: 'cron_create',
              executionId: ToolUtils.generateExecutionId('cron_create'),
              timestamp: Date.now(),
            }
          );
        }
        const name = (input.name as string).trim();
        const prompt = (input.prompt as string).trim();
        const scheduleMode = (input.schedule_mode as string) || 'cron';
        const silent = (input.silent as boolean) ?? false;

        // P2-10: Cron 防注入扫描 — 创建时即拦截恶意 prompt
        try {
          const { CronInjectionScanner } =
            await import('@openliri/infra/chronos/CronInjectionScanner');
          const scanner = new CronInjectionScanner();
          const scanResult = scanner.scan(prompt, 'strict');
          if (!scanResult.safe) {
            return ToolUtils.createFailureResult(
              `Cron prompt rejected: ${scanResult.threats.join('; ')}`,
              { executionTime: Date.now() - startTime }
            );
          }
          if (scanResult.advisories && scanResult.advisories.length > 0) {
            logger.warn('cron_create: advisory prompts allowed (structured) ', {
              advisories: scanResult.advisories
                .map((t) => `${t.name}: ${t.match}`)
                .join('; '),
            });
          }
        } catch (scanErr) {
          handleError(scanErr, {
            module: 'tools:chronos',
            action: 'scanCronPrompt',
          });
          return ToolUtils.createFailureResult(
            'Cron prompt security scan failed',
            { executionTime: Date.now() - startTime }
          );
        }

        try {
          const { CronService } =
            await import('@openliri/tasks/cron/CronService');
          const { resolveDbPath } = await import('@openliri/infra/environment');
          const service = await CronService.open(resolveDbPath());
          const releaseCreateLock = await acquireCronCreateLock();
          try {
            // 检查任务数限制（多租户 P3：按**归属**计数 —— 本地身份仍看全量，零变更）
            const ownerKey = currentCronOwnerKey();
            const allJobs = (await service.list()).filter((j) =>
              canAccessCronJob(j)
            );
            if (allJobs.length >= MAX_JOBS) {
              throw new AppError(
                `Too many cron jobs (max ${MAX_JOBS}). Delete some first.`,
                ErrorCategory.EXECUTION,
                ErrorSeverity.HIGH,
                '1000'
              );
            }

            const targetInput =
              typeof input.target === 'string' && input.target.trim()
                ? input.target.trim()
                : 'this_session';
            let target:
              | { kind: 'session'; sessionId: string }
              | { kind: 'new_once' }
              | { kind: 'new' };
            if (targetInput === 'this_session') {
              if (!context.sessionId) {
                throw new Error('target=this_session requires a sessionId');
              }
              target = { kind: 'session', sessionId: context.sessionId };
            } else if (targetInput === 'new_once' || targetInput === 'new') {
              target = { kind: targetInput };
            } else {
              throw new Error(`无效 target: ${targetInput}`);
            }

            const job = await service.create({
              name,
              prompt,
              target,
              executionMode: input.execution_mode as string | undefined,
              scheduleMode,
              expression:
                scheduleMode === 'every' || scheduleMode === 'at'
                  ? undefined
                  : (input.expression as string | undefined),
              rrule: input.rrule as string | undefined,
              everyValue: input.every_value as number | undefined,
              everyUnit: input.every_unit as string | undefined,
              atHour:
                scheduleMode === 'at'
                  ? ((input.at_hour as string | undefined) ?? '14')
                  : undefined,
              atMinute:
                scheduleMode === 'at'
                  ? ((input.at_minute as string | undefined) ?? '00')
                  : undefined,
              atDate:
                scheduleMode === 'at'
                  ? (input.at_date as string | undefined)
                  : undefined,
              atSecond:
                scheduleMode === 'at'
                  ? (input.at_second as string | undefined)
                  : undefined,
              enabled: true,
              silent,
              deliver: 'origin',
              // sessionKey 供 dispatchDelivery 通过 ChannelSessionManager 反查渠道信息
              sessionKey: context.sessionId || undefined,
              // origin: platform 信息（来自 ToolUseContext.options.querySource）
              origin: context.options?.querySource
                ? ({
                    platform: context.options.querySource,
                  } as never)
                : undefined,
              // 多租户 P3：归属落在发起这次工具调用的请求身份（本地身份 ⇒ undefined）
              ownerKey,
            });

            const humanSchedule = job.scheduleDisplay || job.schedule.display;
            const executionTime = ToolUtils.calculateExecutionTime(startTime);

            return ToolUtils.createSuccessResult(
              {
                id: job.id,
                name: job.name,
                humanSchedule,
                nextRunAt: job.nextRunAt,
                updatedAt: job.updatedAt,
                target: job.target,
                schedule: job.schedule,
              },
              {
                executionTime,
                output: `Created task "${job.name}" (${humanSchedule}). Next run: ${job.nextRunAt ? new Date(job.nextRunAt).toLocaleString() : 'unknown'}`,
                toolName: 'cron_create',
                executionId: ToolUtils.generateExecutionId('cron_create'),
                timestamp: Date.now(),
              }
            );
          } finally {
            try {
              await service.close();
            } finally {
              releaseCreateLock();
            }
          }
        } catch (error) {
          const executionTime = ToolUtils.calculateExecutionTime(startTime);
          return ToolUtils.createFailureResult(
            error instanceof Error ? error.message : 'Unknown error',
            {
              executionTime,
              errorOutput: error instanceof Error ? error.stack || '' : '',
              toolName: 'cron_create',
              executionId: ToolUtils.generateExecutionId('cron_create'),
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
