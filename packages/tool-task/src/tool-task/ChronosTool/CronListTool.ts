/**
 * Cron列表工具 - 接入新 CronJobStore
 */

import { Tool } from '@openliri/infra/utils/toolContract/Tool';
import { ToolUseContext } from '@openliri/infra/utils/toolContract/ToolUseContext';
import { ToolUtils } from '@openliri/tool-base/utils/ToolUtils';
import { CronListOutputJsonSchema } from './schemas';

import { getLogger } from '@openliri/infra/monitoring';
const logger = getLogger('tools:ChronosTool:CronListTool');

export class CronListTool {
  static create(): Tool {
    return {
      name: 'cron_list',
      description: 'List all active cron/scheduled tasks',
      /** U-03（2026-10-19）：模型可见出参结构（按实际出口写，zod 契约已删） */
      outputJsonSchema: CronListOutputJsonSchema,
      params: [
        {
          name: 'status',
          type: 'string',
          description:
            'Optional filter: all | active | scheduled | paused | running | completed | failed',
          required: false,
          enum: [
            'all',
            'active',
            'scheduled',
            'paused',
            'running',
            'completed',
            'failed',
          ],
        },
        {
          name: 'limit',
          type: 'number',
          description: 'Maximum jobs to return (1-100, default 50)',
          required: false,
        },
        {
          name: 'offset',
          type: 'number',
          description: 'Pagination offset (>=0, default 0)',
          required: false,
        },
      ],
      aliases: ['cron_jobs', 'list_cron', 'scheduled', 'tasks'],
      searchTips: ['cron', 'list', 'jobs', 'scheduled', 'tasks'],
      isEnabled: () => true,
      /** PR-0：对象字面量实现无 `getRiskClass()` ⇒ 显式声明风险（lint:tool-risk 规则 3） */
      riskClass: 'read',
      isReadOnly: () => true,
      isDestructive: () => false,
      isConcurrencySafe: () => true,
      validateInput: (input: Record<string, unknown>) => {
        if (
          input.status !== undefined &&
          (typeof input.status !== 'string' ||
            ![
              'all',
              'active',
              'scheduled',
              'paused',
              'running',
              'completed',
              'failed',
            ].includes(input.status))
        ) {
          return {
            result: false,
            message:
              'status must be one of: all/active/scheduled/paused/running/completed/failed',
          };
        }
        if (input.limit !== undefined && typeof input.limit !== 'number') {
          return { result: false, message: 'limit must be a number' };
        }
        if (input.offset !== undefined && typeof input.offset !== 'number') {
          return { result: false, message: 'offset must be a number' };
        }
        return { result: true };
      },
      execute: async (input, context) => {
        const startTime = Date.now();
        if (((context as { subagentDepth?: number }).subagentDepth ?? 0) > 0) {
          return ToolUtils.createFailureResult(
            'A delegated subagent cannot use scheduled tasks.',
            {
              executionTime: ToolUtils.calculateExecutionTime(startTime),
              toolName: 'cron_list',
              executionId: ToolUtils.generateExecutionId('cron_list'),
              timestamp: Date.now(),
            }
          );
        }
        try {
          const { CronService } =
            await import('@openliri/tasks/cron/CronService');
          const { resolveDbPath } = await import('@openliri/infra/environment');
          const { canAccessCronJob } =
            await import('@openliri/infra/utils/cronOwnership');
          const service = await CronService.open(resolveDbPath());
          let jobs;
          try {
            jobs = (await service.list()).filter((j) => canAccessCronJob(j));
          } finally {
            await service.close();
          }

          const inputRecord = input as Record<string, unknown>;
          const statusFilter =
            typeof inputRecord.status === 'string'
              ? inputRecord.status.trim().toLowerCase()
              : 'all';
          const offsetRaw = Number(inputRecord.offset);
          const offset =
            Number.isFinite(offsetRaw) && offsetRaw > 0
              ? Math.floor(offsetRaw)
              : 0;
          const limitRaw = Number(inputRecord.limit);
          const limit =
            Number.isFinite(limitRaw) && limitRaw > 0
              ? Math.min(100, Math.floor(limitRaw))
              : 50;
          const filtered = jobs.filter((j) => {
            if (!statusFilter || statusFilter === 'all') return true;
            if (statusFilter === 'active') return j.enabled;
            return j.state === statusFilter;
          });
          const total = filtered.length;
          const list = filtered.slice(offset, offset + limit).map((j) => ({
            id: j.id,
            name: j.name,
            schedule: j.schedule?.display || j.schedule?.expr || '',
            prompt: j.prompt || '',
            enabled: j.enabled,
            state: j.state,
            nextRunAt: j.nextRunAt || undefined,
            lastRunAt: j.lastRunAt || undefined,
            silent: j.silent || false,
            target: j.target,
            updatedAt: j.updatedAt,
          }));

          const executionTime = ToolUtils.calculateExecutionTime(startTime);
          const output =
            list.length === 0
              ? 'No scheduled tasks.'
              : list
                  .map((j) => {
                    const status = j.enabled
                      ? j.state === 'running'
                        ? ' [running]'
                        : ' [active]'
                      : ' [disabled]';
                    const next = j.nextRunAt
                      ? ` | next: ${new Date(j.nextRunAt).toLocaleString()}`
                      : '';
                    const silent = j.silent ? ' (silent)' : '';
                    return `${j.id}: "${j.name}" — ${j.schedule}${status}${next}${silent}\n  ${j.prompt}`;
                  })
                  .join('\n\n');

          return ToolUtils.createSuccessResult(
            { jobs: list, count: list.length, total, limit, offset },
            {
              executionTime,
              output,
              toolName: 'cron_list',
              executionId: ToolUtils.generateExecutionId('cron_list'),
              timestamp: Date.now(),
            }
          );
        } catch (error) {
          const executionTime = ToolUtils.calculateExecutionTime(startTime);
          return ToolUtils.createFailureResult(
            error instanceof Error ? error.message : 'Unknown error',
            {
              executionTime,
              errorOutput: error instanceof Error ? error.stack || '' : '',
              toolName: 'cron_list',
              executionId: ToolUtils.generateExecutionId('cron_list'),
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
