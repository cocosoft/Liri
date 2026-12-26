/**
 * cron 族（P1，2026-10-30）：`cron_create` / `cron_list` / `cron_stop` / `cron_delete`
 * → `cron`（`op` 分派）
 *
 * 同一资源（定时任务）的 CRUD ⇒ 合并为一个工具；旧名保留为 alias。
 * 缺省 `op=list`（只读兜底）—— **不**把写分支设为默认（避免缺参调用变成意外副作用）。
 */
import { TOOL_NAME_CONSTANTS } from '@openliri/infra/constants/toolNameConstants';
import { CronCreateTool } from '../ChronosTool/CronCreateTool';
import { CronListTool } from '../ChronosTool/CronListTool';
import { CronStopTool } from '../ChronosTool/CronStopTool';
import { CronDeleteTool } from '../ChronosTool/CronDeleteTool';
import { CronViewTool } from '../ChronosTool/CronViewTool';
import { CronEditTool } from '../ChronosTool/CronEditTool';
import { CronRunTool } from '../ChronosTool/CronRunTool';
// 2026-11-20（U-03 补齐）：族工具按 op 并集下发成员出参结构
import {
  CronCreateOutputJsonSchema,
  CronListOutputJsonSchema,
  CronStopOutputJsonSchema,
  CronDeleteOutputJsonSchema,
  CronViewOutputJsonSchema,
  CronEditOutputJsonSchema,
  CronRunOutputJsonSchema,
} from '../ChronosTool/schemas';
import { FamilyTool } from './familyTool';

export function createCronFamilyTool(): FamilyTool {
  return new FamilyTool({
    name: TOOL_NAME_CONSTANTS.cron,
    description:
      '定时任务统一入口（op 分派）：op="create" 新建任务；op="list" 列出任务；' +
      'op="view" 查看详情；op="edit" 修改任务（可带 expected_updated_at 乐观并发）；' +
      'op="stop" 暂停或恢复（需 action=pause|resume）；op="delete" 删除任务；' +
      'op="run" 立即执行（不移动原计划）。省略 op 时按只读的 list 处理。' +
      " Only create or modify scheduled tasks at the user's explicit request; prior explicit user authorization for the running scheduled task remains valid.",
    discriminator: 'op',
    discriminatorDescription:
      '操作：create（新建）| list（列出）| view（详情）| edit（修改）| stop（暂停/恢复）| delete（删除）| run（立即执行）',
    searchTips: ['cron', 'schedule', 'timer', 'recurring task'],
    defaultKey: 'list',
    params: [
      {
        name: 'name',
        type: 'string',
        description: 'op=create：任务短名',
        required: false,
      },
      {
        name: 'expression',
        type: 'string',
        description:
          'op=create：标准 5 字段 cron 表达式（如 "*/30 * * * *"）；schedule_mode=every/at 时不需要',
        required: false,
      },
      {
        name: 'prompt',
        type: 'string',
        description: 'op=create：每次触发时交给 AI 执行的指令内容',
        required: false,
      },
      {
        name: 'rrule',
        type: 'string',
        description:
          'op=create/edit + schedule_mode=rrule：RFC 5545 RRULE 子集（FREQ=DAILY|WEEKLY|MONTHLY 等）',
        required: false,
      },
      {
        name: 'schedule_mode',
        type: 'string',
        description:
          'op=create/edit：调度方式 cron（默认）| every（按间隔）| at（一次性）| daily | weekly | monthly | rrule',
        required: false,
        enum: ['cron', 'every', 'at', 'daily', 'weekly', 'monthly', 'rrule'],
        default: 'cron',
      },
      {
        name: 'every_value',
        type: 'number',
        description: 'op=create + schedule_mode=every：间隔数值（如 30）',
        required: false,
      },
      {
        name: 'every_unit',
        type: 'string',
        description:
          'op=create + schedule_mode=every：间隔单位 minutes | hours | days',
        required: false,
        enum: ['minutes', 'hours', 'days'],
      },
      {
        name: 'at_hour',
        type: 'string',
        description: 'op=create + schedule_mode=at：小时（0–23）',
        required: false,
      },
      {
        name: 'at_minute',
        type: 'string',
        description: 'op=create + schedule_mode=at：分钟（0–59）',
        required: false,
      },
      {
        name: 'at_date',
        type: 'string',
        description:
          'op=create/edit + schedule_mode=at：日期 YYYY-MM-DD（可选，缺省取最近一次）',
        required: false,
      },
      {
        name: 'at_second',
        type: 'string',
        description: 'op=create/edit + schedule_mode=at：秒（0–59，默认 00）',
        required: false,
      },
      {
        name: 'target',
        type: 'string',
        description:
          'op=create/edit：执行目标 this_session（当前会话）| new_once（首次新建并复用）| new（每次新建）| session（指定会话）',
        required: false,
        enum: ['this_session', 'new_once', 'new', 'session'],
        default: 'this_session',
      },
      {
        name: 'execution_mode',
        type: 'string',
        description:
          'op=create/edit：执行模式 lightweight（显式单次纯模型调用，不与会话/Agent 混用）',
        required: false,
        enum: ['lightweight'],
      },
      {
        name: 'description',
        type: 'string',
        description: 'op=create：任务描述（可选）',
        required: false,
      },
      {
        name: 'silent',
        type: 'boolean',
        description: 'op=create：完成时不通知（默认 false）',
        required: false,
        default: false,
      },
      {
        name: 'id',
        type: 'string',
        description:
          'op=view/edit/stop/delete/run：任务 ID（由 create 返回或 list 列出）',
        required: false,
      },
      {
        name: 'action',
        type: 'string',
        description: 'op=stop：pause（暂停）| resume（恢复）',
        required: false,
        enum: ['pause', 'resume'],
      },
      {
        name: 'status',
        type: 'string',
        description:
          'op=list：过滤 all | enabled | scheduled | paused | running | completed | failed',
        required: false,
      },
      {
        name: 'limit',
        type: 'number',
        description: 'op=list：每页数量 1-100（默认 50）',
        required: false,
      },
      {
        name: 'offset',
        type: 'number',
        description: 'op=list：分页偏移（默认 0）',
        required: false,
      },
      {
        name: 'time',
        type: 'string',
        description: 'op=create/edit + daily/weekly/monthly：时间 HH:MM',
        required: false,
      },
      {
        name: 'weekdays',
        type: 'string',
        description: 'op=create/edit + weekly：ISO 星期 1-7，逗号分隔',
        required: false,
      },
      {
        name: 'day_of_month',
        type: 'number',
        description: 'op=create/edit + monthly：每月日期 1-31',
        required: false,
      },
      {
        name: 'target_session_id',
        type: 'string',
        description: 'op=create/edit + target=session：目标会话 ID',
        required: false,
      },
      {
        name: 'expected_updated_at',
        type: 'number',
        description: 'op=edit：来自 view 的 updatedAt，用于并发冲突检测',
        required: false,
      },
    ],
    members: [
      {
        key: 'create',
        legacyName: TOOL_NAME_CONSTANTS.cron_create,
        legacyAliases: ['cron_add', 'schedule', 'timer'],
        required: ['name', 'prompt'],
        readOnly: false,
        outputJsonSchema: CronCreateOutputJsonSchema,
        create: () => CronCreateTool.create(),
      },
      {
        key: 'list',
        legacyName: TOOL_NAME_CONSTANTS.cron_list,
        legacyAliases: ['cron_jobs', 'list_cron'],
        readOnly: true,
        outputJsonSchema: CronListOutputJsonSchema,
        create: () => CronListTool.create(),
      },
      {
        key: 'view',
        legacyName: TOOL_NAME_CONSTANTS.cron_view,
        legacyAliases: ['cron_get', 'view_cron', 'get_cron'],
        required: ['id'],
        readOnly: true,
        outputJsonSchema: CronViewOutputJsonSchema,
        create: () => CronViewTool.create(),
      },
      {
        key: 'edit',
        legacyName: TOOL_NAME_CONSTANTS.cron_edit,
        legacyAliases: ['cron_update', 'update_cron', 'edit_cron'],
        required: ['id'],
        readOnly: false,
        outputJsonSchema: CronEditOutputJsonSchema,
        create: () => CronEditTool.create(),
      },
      {
        key: 'run',
        legacyName: TOOL_NAME_CONSTANTS.cron_run,
        legacyAliases: ['run_cron', 'trigger_cron', 'cron_trigger'],
        required: ['id'],
        readOnly: false,
        outputJsonSchema: CronRunOutputJsonSchema,
        create: () => CronRunTool.create(),
      },
      {
        key: 'stop',
        legacyName: TOOL_NAME_CONSTANTS.cron_stop,
        // 2026-11-23（P1-b）：`stop_task` 归 `task_stop`（真实任务停止语义）；别名必须全局唯一。
        legacyAliases: ['cron_pause', 'cron_resume', 'pause_task'],
        required: ['id', 'action'],
        readOnly: false,
        outputJsonSchema: CronStopOutputJsonSchema,
        create: () => CronStopTool.create(),
      },
      {
        key: 'delete',
        legacyName: TOOL_NAME_CONSTANTS.cron_delete,
        legacyAliases: ['cron_cancel', 'unschedule', 'delete_task'],
        required: ['id'],
        readOnly: false,
        destructive: true,
        outputJsonSchema: CronDeleteOutputJsonSchema,
        create: () => CronDeleteTool.create(),
      },
    ],
    inferKey: (input) => {
      // 有 expression/prompt ⇒ create（无歧义）；有 action ⇒ stop（无歧义）
      if (
        typeof input['expression'] === 'string' ||
        typeof input['prompt'] === 'string'
      ) {
        return 'create';
      }
      if (typeof input['action'] === 'string') return 'stop';
      return undefined;
    },
  });
}
