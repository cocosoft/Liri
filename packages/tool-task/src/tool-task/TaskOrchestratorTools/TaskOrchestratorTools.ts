/**
 * TaskOrchestratorTools - LLM 任务编排工具集
 *
 * 通过 TaskOrchestrator 提供 create_task_list / update_task_status / get_task_list
 * 三个 LLM 可调用工具，替代已废弃的 TaskTool 独立存储工具。
 */

import { Tool, ToolParam } from '@openliri/infra/utils/toolContract/Tool';
import {
  ToolResult,
  createToolResult,
  ErrorLevel,
  type ToolFailureKind,
  warnErrorLevelDeprecated,
} from '@openliri/infra/utils/toolContract/ToolResult';

// §7-D5（2026-12-12）：`errorLevel` 已废弃（失败归因唯一事实源 = failureKind）；观察期后迁移
warnErrorLevelDeprecated('tool-task/TaskOrchestratorTools');
import { ToolUseContext } from '@openliri/infra/utils/toolContract/ToolUseContext';
import { taskRegistry, DisplayStatus } from '@openliri/tasks';
import { TaskStatus } from '@openliri/tasks/types';
import { NoteTask } from '@openliri/tasks';
import { getTaskConcurrencyLimits } from '@openliri/infra/constants/taskLimits';
import { pickTaskText } from '@openliri/tool-base/utils/ToolUtils';
import {
  CreateTaskListOutputSchema,
  CreateTaskListOutputJsonSchema,
  GetTaskListOutputSchema,
  GetTaskListOutputJsonSchema,
  UpdateTaskStatusOutputSchema,
  UpdateTaskStatusOutputJsonSchema,
} from './schemas';

const TASK_TOOL_PARAMS: ToolParam[] = [
  {
    name: 'action',
    type: 'string',
    description: '要执行的操作：create_list、update_status、list、delete',
    required: true,
  },
  {
    name: 'tasks',
    type: 'object',
    description:
      'create_list 操作的任务描述数组。每项形如：{ description: string, metadata?: Record<string, unknown> }',
    required: false,
  },
  {
    name: 'task_id',
    type: 'string',
    description: 'update_status 或 delete 操作的任务 ID',
    required: false,
  },
  {
    name: 'status',
    type: 'string',
    description:
      'update_status 的新状态：pending、in_progress、completed、failed、cancelled',
    required: false,
  },
];

/**
 * 单次 create_task_list 调用允许创建的最大任务数。
 * 防止模型批量幻觉一次性输出大量（如 43 个）空参数 tool_call 造成任务爆炸。
 * 1-4（2026-09-03）：值收敛到 tasks/limits.ts（env TASK_MAX_TASKS_PER_CALL 可覆盖）
 */
export const MAX_TASKS_PER_CALL = getTaskConcurrencyLimits().maxTasksPerCall;

/**
 * 任务编排工具的**失败结果**（单一实现，2026-09-29 台账**另案 ④**）。
 *
 * **为什么必须落 `error` 字段**：这是**模型与前端都能看到**的失败原因通道，范式同
 * [`failProjectTool`](../projectToolGuidance.ts)（该文件注释即引用项目约定
 * 「工具失败信息必须落 `error` 字段供前端展示」）。此前这些分支只写 `newMessages`，
 * 而 `newMessages` 在本仓 **`app/src/chat` 内零消费方** ⇒ 模型侧 `error || '{}'` 恒取到
 * **`{}`**，与"成功但空载荷"不可区分 ⇒ 实测模型据此误判并**绕道 `todo_write`**。
 */
function taskToolFail(
  message: string,
  // §8（2026-12-01）：失败出口必须归类（此前全部空 failureKind，历史 3 条）
  failureKind: ToolFailureKind = 'tool_error'
): ToolResult {
  return createToolResult(null, {
    success: false,
    error: message,
    errorLevel: ErrorLevel.RECOVERABLE,
    failureKind,
    newMessages: [{ role: 'system', content: `Error: ${message}` }],
  });
}

export class TaskCreateListTool implements Tool {
  name = 'create_task_list';

  /** PR-0：非 `BaseTool`（无 `getRiskClass()`）⇒ 显式声明风险（lint:tool-risk 规则 3） */
  readonly riskClass = 'write' as const;

  description =
    '一次性创建多个任务。' +
    '当用户提供了一组希望作为任务跟踪的条目（例如计划步骤、待办事项）时使用。' +
    '输入：任务对象组成的 JSON 数组，每项包含 description 和可选的 metadata。';

  /**
   * 出参契约（P1-3 A 档；2026-09-29 出参对象化同批接线）。
   * 出口见 `execute()` 成功分支的 `data`（对象）；失败分支 `createToolResult(null, …)` ⇒ 无载荷不校验。
   */
  outputSchema = CreateTaskListOutputSchema;
  /** U-03（2026-10-19）：模型可见出参结构 */
  outputJsonSchema = CreateTaskListOutputJsonSchema;
  params = TASK_TOOL_PARAMS;

  isEnabled(): boolean {
    return true;
  }

  isReadOnly(_input?: Record<string, unknown>): boolean {
    return false;
  }

  isConcurrencySafe(_input?: Record<string, unknown>): boolean {
    return true;
  }

  getInfo() {
    return {
      name: this.name,
      description: this.description,
      params: this.params,
      enabled: true,
      readOnly: false,
      destructive: false,
      concurrencySafe: true,
      // U-03（2026-10-19）：显式效果声明 —— 改本地任务清单 ⇒ 非幂等、副作用限本机
      idempotent: false,
      sideEffect: 'local' as const,
      // U-03（2026-10-19）：模型可见出参结构随快照透出（懒加载工具也能下发）
      outputJsonSchema: this.outputJsonSchema,
      deferred: false,
      alwaysLoad: false,
      interruptBehavior: 'cancel' as const,
    };
  }

  validate(_params: Record<string, unknown>) {
    return { result: true as const };
  }

  async execute(
    input: Record<string, unknown>,
    _context: ToolUseContext
  ): Promise<ToolResult> {
    const rawTasks = input.tasks;
    if (!rawTasks || !Array.isArray(rawTasks) || rawTasks.length === 0) {
      return taskToolFail('tasks array is required and must be non-empty');
    }

    // 入参归一化（2026-09-29，台账**另案 ④**）：模型描述任务的字段名不固定
    // （`description` / `title` / `name` / `task` / `subject` / `desc` / `content`）⇒ 复用
    // 同族兜底链 [`pickTaskText`](../utils/ToolUtils.ts)（与 `TodoWriteTool` **同一实现**），
    // **只丢弃"全部文本字段都为空"的项**（不臆造占位文本 —— CS04）。
    const validTasks = (rawTasks as unknown[])
      .map((t) => ({
        description: pickTaskText(t),
        metadata:
          t && typeof t === 'object'
            ? (t as { metadata?: Record<string, unknown> }).metadata
            : undefined,
      }))
      .filter((t) => t.description.length > 0);
    const skippedCount = rawTasks.length - validTasks.length;

    if (validTasks.length === 0) {
      return taskToolFail(
        'all task descriptions are empty — 每项都缺少可用的文本字段（description/title/name/task/subject/desc）'
      );
    }

    // 单次调用数量限制：防止模型批量幻觉一次性创建过多任务
    if (validTasks.length > MAX_TASKS_PER_CALL) {
      return taskToolFail(
        `too many tasks in one call (${validTasks.length}). Max ${MAX_TASKS_PER_CALL} tasks per call. Please create them in smaller batches.`
      );
    }

    const created: Array<{ id: string; description: string }> = [];
    for (const t of validTasks) {
      const description = t.description.trim();
      const note = taskRegistry.registerNoteTask(description);
      if (t.metadata) {
        note.setMetadata(t.metadata);
      }
      created.push({ id: note.id, description });
    }

    const stats = taskRegistry.getTaskStats();

    // 出参对象化（2026-09-29）：原为多行纯文本，与同族 `task_stop` 形态不一致且无法声明契约。
    return createToolResult(
      {
        created: created.map((c) => ({
          task_id: c.id,
          description: c.description,
        })),
        total: stats.total,
        pending: stats.pending,
        skipped: skippedCount,
      },
      {
        newMessages: [
          {
            role: 'system',
            content: `Created ${created.length} tasks${skippedCount > 0 ? ` (skipped ${skippedCount} empty)` : ''}`,
          },
        ],
      }
    );
  }

  renderToolUseMessage() {
    return null;
  }
  renderToolUseResultMessage() {
    return null;
  }
  renderErrorResultMessage() {
    return null;
  }
}

// 2026-09-29（台账 D-34）—— 此处原为 3 个**未注册**工具类：`view_tasks`(`ViewTasksTool`)、
// `abort_task`(`AbortTaskTool`)、`view_plan`(`ViewPlanTool`)。三者不在 `getBuiltinToolLoaders()`
// 活清单，且与活工具职责重复：`view_tasks` ↔ `get_task_list`（同职责列表）、`abort_task` ↔ `task_stop`
// （终止任务）、`view_plan` ↔ `get_task_list`（计划进度总览）。经用户裁定，连同 `sessions_history`
// 共「台账 4 项」一并删除。

export class TaskUpdateStatusTool implements Tool {
  name = 'update_task_status';

  /** PR-0：非 `BaseTool`（无 `getRiskClass()`）⇒ 显式声明风险（lint:tool-risk 规则 3） */
  readonly riskClass = 'write' as const;

  description =
    '按 ID 更新任务状态。支持：pending、in_progress、completed、failed、cancelled。';

  /**
   * 出参契约（P1-3 A 档；2026-09-29 出参对象化同批接线）。
   * 出口见 `execute()` 成功分支的 `data`（对象）；失败分支 `createToolResult(null, …)` ⇒ 无载荷不校验。
   */
  outputSchema = UpdateTaskStatusOutputSchema;
  /** U-03（2026-10-19）：模型可见出参结构 */
  outputJsonSchema = UpdateTaskStatusOutputJsonSchema;
  params = TASK_TOOL_PARAMS;

  isEnabled(): boolean {
    return true;
  }

  isReadOnly(_input?: Record<string, unknown>): boolean {
    return false;
  }

  isConcurrencySafe(_input?: Record<string, unknown>): boolean {
    return true;
  }

  getInfo() {
    return {
      name: this.name,
      description: this.description,
      params: this.params,
      enabled: true,
      readOnly: false,
      destructive: false,
      concurrencySafe: true,
      // U-03（2026-10-19）：显式效果声明 —— 改本地任务清单 ⇒ 非幂等、副作用限本机
      idempotent: false,
      sideEffect: 'local' as const,
      // U-03（2026-10-19）：模型可见出参结构随快照透出（懒加载工具也能下发）
      outputJsonSchema: this.outputJsonSchema,
      deferred: false,
      alwaysLoad: false,
      interruptBehavior: 'cancel' as const,
    };
  }

  validate(_params: Record<string, unknown>) {
    return { result: true as const };
  }

  async execute(
    input: Record<string, unknown>,
    _context: ToolUseContext
  ): Promise<ToolResult> {
    const taskId = input.task_id as string | undefined;
    const status = input.status as string | undefined;

    if (!taskId) {
      return taskToolFail('task_id is required');
    }
    if (!status) {
      return taskToolFail('status is required');
    }

    const task = taskRegistry.getTask(taskId);
    if (!task) {
      return taskToolFail(`task ${taskId} not found`, 'not_found');
    }

    const statusMap: Record<string, TaskStatus> = {
      pending: TaskStatus.PENDING,
      in_progress: TaskStatus.RUNNING,
      completed: TaskStatus.COMPLETED,
      failed: TaskStatus.FAILED,
      cancelled: TaskStatus.KILLED,
    };

    const mapped = statusMap[status];
    if (mapped === undefined) {
      return taskToolFail(
        `invalid status "${status}". Valid: pending, in_progress, completed, failed, cancelled`
      );
    }

    if (task instanceof NoteTask) {
      task.setStatusDirect(mapped);
    }

    return createToolResult(
      {
        task_id: taskId,
        status,
        success: true,
        message: `Updated task ${taskId} to ${status}`,
      },
      {
        newMessages: [
          { role: 'system', content: `Updated task ${taskId} to ${status}` },
        ],
      }
    );
  }

  renderToolUseMessage() {
    return null;
  }
  renderToolUseResultMessage() {
    return null;
  }
  renderErrorResultMessage() {
    return null;
  }
}

export class TaskGetListTool implements Tool {
  name = 'get_task_list';

  /** PR-0：非 `BaseTool`（无 `getRiskClass()`）⇒ 显式声明风险（lint:tool-risk 规则 3） */
  readonly riskClass = 'read' as const;

  description =
    '获取当前所有任务的列表，包含其 ID、描述和状态。' +
    '用于向用户展示其任务列表，或查找任务 ID 以便更新。';

  /**
   * 出参契约（P1-3 A 档；2026-09-29 出参对象化同批接线）。
   * 出口见 `execute()` 的 `data`（对象，含空列表分支）；无失败分支载荷。
   */
  outputSchema = GetTaskListOutputSchema;
  /** U-03（2026-10-19）：模型可见出参结构 */
  outputJsonSchema = GetTaskListOutputJsonSchema;
  params = TASK_TOOL_PARAMS;

  isEnabled(): boolean {
    return true;
  }

  isReadOnly(_input?: Record<string, unknown>): boolean {
    return true;
  }

  isConcurrencySafe(_input?: Record<string, unknown>): boolean {
    return true;
  }

  getInfo() {
    return {
      name: this.name,
      description: this.description,
      params: this.params,
      enabled: true,
      readOnly: true,
      destructive: false,
      concurrencySafe: true,
      // U-03（2026-10-19）：显式效果声明 —— 只读查询任务清单 ⇒ 幂等、无副作用
      idempotent: true,
      sideEffect: 'none' as const,
      // U-03（2026-10-19）：模型可见出参结构随快照透出（懒加载工具也能下发）
      outputJsonSchema: this.outputJsonSchema,
      deferred: false,
      alwaysLoad: false,
      interruptBehavior: 'cancel' as const,
    };
  }

  validate(_params: Record<string, unknown>) {
    return { result: true as const };
  }

  async execute(
    _input: Record<string, unknown>,
    _context: ToolUseContext
  ): Promise<ToolResult> {
    const tasks = taskRegistry.getAllTaskInfos();
    const stats = taskRegistry.getTaskStats();

    if (tasks.length === 0) {
      // 空列表同属"成功但为空" ⇒ 与成功分支**同形态**（否则出参契约校验会记为不合规）
      return createToolResult(
        {
          count: 0,
          stats: {
            pending: stats.pending,
            in_progress: stats.running,
            completed: stats.completed,
            failed: stats.failed,
            cancelled: stats.cancelled,
          },
          tasks: [],
        },
        { newMessages: [{ role: 'system', content: 'No tasks found' }] }
      );
    }

    // 出参对象化（2026-09-29）：原为对齐表格文本，与同族 `task_stop` 形态不一致且无法声明契约。
    return createToolResult(
      {
        count: tasks.length,
        stats: {
          pending: stats.pending,
          in_progress: stats.running,
          completed: stats.completed,
          failed: stats.failed,
          cancelled: stats.cancelled,
        },
        tasks: tasks.map((task) => ({
          task_id: task.id,
          description: task.description,
          status: task.displayStatus,
        })),
      },
      {
        newMessages: [
          { role: 'system', content: `Listed ${tasks.length} tasks` },
        ],
      }
    );
  }

  renderToolUseMessage() {
    return null;
  }
  renderToolUseResultMessage() {
    return null;
  }
  renderErrorResultMessage() {
    return null;
  }
}
