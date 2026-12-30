import { TOOL_NAME_CONSTANTS } from '@openliri/infra/constants/toolNameConstants';
/**
 * TodoWriteTool - 待办事项管理工具
 *
 * 提供任务清单管理功能
 */

import { BaseTool } from '@openliri/tool-base';
import {
  ToolResult,
  createToolResult,
} from '@openliri/infra/utils/toolContract/ToolResult';

// C1（2026-10-09）：todo id 熵源改用 crypto
import { randomIdSuffix } from '@openliri/infra/utils/common';
import { ToolUseContext } from '@openliri/infra/utils/toolContract/ToolUseContext';
import {
  ToolParam,
  ToolCallProgress,
} from '@openliri/infra/utils/toolContract/Tool';
import { pickTaskText } from '@openliri/tool-base/utils/ToolUtils';
import { feature } from '@openliri/kernel';
import { VERIFICATION_AGENT_TYPE } from '@openliri/infra/constants/agentTypes';
import { Database } from '@openliri/infra/external';
import { resolveDbPath, ensureDir } from '@openliri/infra/environment';
import { dirname } from 'path';
import { getLogger } from '@openliri/infra/monitoring';
import { SimpleMutex } from '@openliri/kernel';
import { handleError } from '@openliri/infra/error';
import { randomUUID } from 'crypto';
import { z } from 'zod';

const logger = getLogger('tools:todoWrite');

/**
 * Todo 项状态
 */
type TodoStatus = 'pending' | 'in_progress' | 'completed';

/**
 * Todo 项
 * 对标 CC TodoItemSchema: content（祈使句）+ activeForm（现在进行时）
 */
interface Todo {
  id: string;
  content: string;
  status: TodoStatus;
  activeForm?: string;
  metadata?: Record<string, unknown>;
  createdAt: Date;
  updatedAt: Date;
}

const TODO_TABLE_SCHEMA = `
CREATE TABLE IF NOT EXISTS todowrite_todos (
  id TEXT NOT NULL,
  session_id TEXT NOT NULL,
  content TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'pending',
  active_form TEXT,
  depends_on TEXT,
  metadata TEXT,
  sort_order INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (id, session_id)
);
CREATE INDEX IF NOT EXISTS idx_todowrite_todos_session ON todowrite_todos(session_id);
`;

/** SQLite 持久化的 Todo 结构 */
interface TodoRow {
  id: string;
  session_id: string;
  content: string;
  status: string;
  active_form?: string;
  depends_on?: string;
  metadata?: string;
  sort_order: number;
  created_at: number;
  updated_at: number;
}

/**
 * Todo 管理器（带 SQLite 持久化）
 */
class TodoManager {
  private todos: Map<string, Todo[]> = new Map();
  /** 任务计划稳定标识（session_id → planId，2026-08-26：供前端查重区分多计划） */
  private planIds: Map<string, string> = new Map();
  /** 任务计划标题（session_id → title，write 时模型传 title/name 则更新） */
  private planTitles: Map<string, string> = new Map();
  private db: Database;
  private initialized = false;
  private dbMutex = new SimpleMutex();

  constructor(dbPath: string = resolveDbPath()) {
    ensureDir(dirname(dbPath));
    this.db = new Database(dbPath);
    this.ensureTable();
    this.loadFromDb();
  }

  /** 确保表存在 */
  private ensureTable(): void {
    try {
      this.db.exec(TODO_TABLE_SCHEMA);
    } catch (e) {
      handleError(e, { module: 'tools:todoWrite', action: '建表失败' });
    }
  }

  /** 从 SQLite 恢复内存数据 */
  private loadFromDb(): void {
    try {
      this.db.all(
        'SELECT * FROM todowrite_todos ORDER BY session_id, sort_order',
        [],
        (err: Error | null, rows: TodoRow[]) => {
          if (err) {
            logger.error('TodoManager: 恢复失败', { error: String(err) });
            this.initialized = true;
            return;
          }
          for (const row of rows) {
            const todos = this.todos.get(row.session_id) || [];
            todos.push({
              id: row.id,
              content: row.content,
              status: row.status as TodoStatus,
              activeForm: row.active_form || undefined,
              metadata: row.metadata ? JSON.parse(row.metadata) : undefined,
              createdAt: new Date(row.created_at),
              updatedAt: new Date(row.updated_at),
            });
            this.todos.set(row.session_id, todos);
          }
          this.initialized = true;
          logger.info('TodoManager: 恢复完成', {
            sessionCount: this.todos.size,
          });
        }
      );
    } catch (e) {
      handleError(e, {
        module: 'tools:todoWrite',
        action: '从数据库恢复Todo失败',
      });
      this.initialized = true;
    }
  }

  /** 写入单条 todo 到 SQLite */
  private async saveTodoToDb(
    sessionId: string,
    todo: Todo,
    sortOrder: number
  ): Promise<void> {
    await this.dbMutex.run(async () => {
      return new Promise<void>((resolve, reject) => {
        this.db.run(
          `INSERT OR REPLACE INTO todowrite_todos (id, session_id, content, status, active_form, metadata, sort_order, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [
            todo.id,
            sessionId,
            todo.content,
            todo.status,
            todo.activeForm || null,
            todo.metadata ? JSON.stringify(todo.metadata) : null,
            sortOrder,
            todo.createdAt.getTime(),
            todo.updatedAt.getTime(),
          ],
          (err: Error | null) => {
            if (err) {
              logger.error('TodoManager: 写入失败', {
                todoId: todo.id,
                error: String(err),
              });
              resolve();
            } else {
              resolve();
            }
          }
        );
      });
    });
  }

  /** 全部写入到 SQLite（覆盖） */
  private async saveAllToDb(sessionId: string, todos: Todo[]): Promise<void> {
    await this.dbMutex.run(async () => {
      return new Promise<void>((resolve) => {
        this.db.run(
          'DELETE FROM todowrite_todos WHERE session_id = ?',
          [sessionId],
          (err: Error | null) => {
            if (err) {
              logger.error('TodoManager: 清除失败', { error: String(err) });
              resolve();
              return;
            }

            if (todos.length === 0) {
              resolve();
              return;
            }

            let completed = 0;
            for (let i = 0; i < todos.length; i++) {
              const todo = todos[i];
              this.db.run(
                `INSERT OR REPLACE INTO todowrite_todos (id, session_id, content, status, active_form, metadata, sort_order, created_at, updated_at)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
                [
                  todo.id,
                  sessionId,
                  todo.content,
                  todo.status,
                  todo.activeForm || null,
                  todo.metadata ? JSON.stringify(todo.metadata) : null,
                  i,
                  todo.createdAt.getTime(),
                  todo.updatedAt.getTime(),
                ],
                (err2: Error | null) => {
                  if (err2)
                    logger.error('TodoManager: 写入失败', {
                      todoId: todo.id,
                      error: String(err2),
                    });
                  completed++;
                  if (completed >= todos.length) {
                    resolve();
                  }
                }
              );
            }
          }
        );
      });
    });
  }

  /** 删除单条 */
  private deleteFromDb(sessionId: string, todoId: string): void {
    this.dbMutex.run(async () => {
      return new Promise<void>((resolve) => {
        this.db.run(
          'DELETE FROM todowrite_todos WHERE id = ? AND session_id = ?',
          [todoId, sessionId],
          () => resolve()
        );
      });
    });
  }

  /**
   * 获取指定会话的 todos
   */
  getTodos(sessionId: string): Todo[] {
    return this.todos.get(sessionId) || [];
  }

  /**
   * 设置指定会话的 todos
   */
  setTodos(sessionId: string, todos: Todo[]): void {
    this.todos.set(sessionId, todos);
    void this.saveAllToDb(sessionId, todos);
  }

  /**
   * 获取/创建会话级 planId（2026-08-26：任务计划稳定标识，供前端查重区分多计划）
   */
  getPlanId(sessionId: string): string {
    if (!this.planIds.has(sessionId)) {
      this.planIds.set(sessionId, randomUUID());
    }
    return this.planIds.get(sessionId)!;
  }

  /**
   * 更新会话级标题（2026-08-26：write 时模型传 title/name 则更新，否则沿用）
   */
  updatePlanTitle(sessionId: string, title?: unknown, name?: unknown): string {
    const next =
      (typeof title === 'string' && title.trim() ? title : '') ||
      (typeof name === 'string' && name.trim() ? name : '') ||
      this.planTitles.get(sessionId) ||
      '任务计划';
    this.planTitles.set(sessionId, next);
    return next;
  }

  /**
   * 获取会话级标题（无则默认）
   */
  getPlanTitle(sessionId: string): string {
    return this.planTitles.get(sessionId) || '任务计划';
  }

  /**
   * 添加 todo
   */
  addTodo(sessionId: string, content: string, activeForm?: string): Todo {
    const todos = this.getTodos(sessionId);
    const todo: Todo = {
      id: `todo_${Date.now()}_${randomIdSuffix(9)}`,
      content,
      status: 'pending',
      activeForm: activeForm || undefined,
      createdAt: new Date(),
      updatedAt: new Date(),
    };

    todos.push(todo);
    this.setTodos(sessionId, todos);

    return todo;
  }

  /**
   * 更新 todo
   */
  updateTodo(
    sessionId: string,
    todoId: string,
    updates: Partial<Todo>
  ): Todo | null {
    const todos = this.getTodos(sessionId);
    const index = todos.findIndex((t) => t.id === todoId);

    if (index === -1) return null;

    todos[index] = {
      ...todos[index],
      ...updates,
      updatedAt: new Date(),
    };

    this.setTodos(sessionId, todos);
    return todos[index];
  }

  /**
   * 删除 todo
   */
  deleteTodo(sessionId: string, todoId: string): boolean {
    const todos = this.getTodos(sessionId);
    const filtered = todos.filter((t) => t.id !== todoId);

    if (filtered.length === todos.length) return false;

    this.setTodos(sessionId, filtered);
    return true;
  }

  /**
   * 清除已完成的 todos
   */
  clearCompleted(sessionId: string): number {
    const todos = this.getTodos(sessionId);
    const completed = todos.filter((t) => t.status === 'completed');
    const active = todos.filter((t) => t.status !== 'completed');

    this.setTodos(sessionId, active);
    return completed.length;
  }

  /**
   * 列出所有会话的 todos
   */
  listAll(): Array<{ sessionId: string; todos: Todo[] }> {
    return Array.from(this.todos.entries())
      .map(([sessionId, todos]) => ({ sessionId, todos }))
      .filter((item) => item.todos.length > 0);
  }

  /** 关闭数据库连接 */
  close(): void {
    try {
      this.db.close();
    } catch (e) {
      handleError(e, {
        module: 'tools:todoWrite',
        action: '关闭数据库连接失败',
      });
    }
  }
}

// 全局 Todo 管理器（现在带 SQLite 持久化）
// 惰性初始化：本模块可能在 core 求值完成前被加载（tools barrel 链路），
// 顶层直接 new TodoManager() 会触发 resolveDbPath 的 TDZ（循环导入）。
let _todoManager: TodoManager | undefined;
function getTodoManager(): TodoManager {
  _todoManager ??= new TodoManager();
  return _todoManager;
}
// 惰性代理：方法调用时绑定 this 到实际实例（与 LogConfig.ts 的 logConfigManager 一致）
const todoManager = new Proxy({} as TodoManager, {
  get(_, prop: keyof TodoManager) {
    const instance = getTodoManager();
    const value = instance[prop];
    if (typeof value === 'function') {
      return value.bind(instance);
    }
    return value;
  },
});

/**
 * TodoWriteTool实现
 */
export class TodoWriteTool extends BaseTool<Record<string, unknown>> {
  /** 工具名称 */
  name = TOOL_NAME_CONSTANTS.todo_write;

  /** 条件必填（2026-11-23，按 action）：write ⇒ todos（否则写入空列表） */
  override requiredAnyOfByOp = { write: [['todos']] } as const;

  /**
   * 出参契约（P1-3 A 档，2026-09-28）。
   *
   * 实测出口：**成功分支恒为字符串** —— `list` 拼装 `Todo List (…)`（L736-738）、
   * `add`（L772）/ `update`（L816）拼装模板串、无待办时返回 `'No todos found…'`（L716）。
   * 错误分支传 `null`（L674 / L869），但**错误分支不参与校验**（`ToolExecutor.validateToolOutput`
   * 仅在 `result.success !== false` 时调用）⇒ 故契约按成功分支声明为**字符串**。
   * **刻意不断言非空**（空列表提示语亦为合法结果）。
   */
  outputSchema = z.string();

  /**
   * U-03（2026-11-23）：模型可见出参结构 —— 与 `outputSchema` 同口径。
   * 成功分支恒为文本回执（列表渲染 / 操作结果）；失败分支传 `null`（**无载荷不校验**，
   * 沿用 P1-3 A 档约定）。
   */
  override outputJsonSchema = {
    type: 'string',
    description:
      '待办列表渲染文本或操作回执（失败分支无 data，错误经 error/metadata 返回）',
  };

  /** 工具描述 */
  override description =
    // 2026-11-26（长程真机 session_mwxit4yo1ed382dd8a）：模型逐条 update，10 步任务因此多付
    // 10 次模型往返（占该轮 25 次工具调用的 44%）。write 本就支持"整份清单覆盖"且**保留各项 id**
    // ⇒ 批量推进只需一条调用。注：总长度与旧文案**等长**（112 字符），不触碰 AC-16 披露预算棘轮。
    '管理待办事项列表。批量推进多项状态用 action=write 一次提交整份清单（保留原 id），别逐条 update。' +
    '收尾：最终答复前把已完成项置 completed、未做项说明原因，禁止带 in_progress 结束。';

  /** 最大结果大小 */
  override maxResultSizeChars = 10000;

  /** 工具参数 */
  params: ToolParam[] = [
    {
      name: 'action',
      type: 'string',
      description:
        '要执行的操作：list、add、update、delete、clear_completed、write',
      required: true,
      default: 'list',
    },
    {
      name: 'session_id',
      type: 'string',
      description: '待办列表的会话 ID（默认当前会话，通常无需填写）',
      required: false,
      default: '',
    },
    {
      name: 'todo_id',
      type: 'string',
      description: '要更新或删除的待办 ID',
      required: false,
      default: '',
    },
    {
      name: 'content',
      type: 'string',
      description: '待办事项的内容',
      required: false,
      default: '',
    },
    {
      name: 'status',
      type: 'string',
      description: '待办事项的状态：pending、in_progress、completed',
      required: false,
      default: 'pending',
    },
    {
      // #2707：write 操作实际接收数组；与 validateInput/execute 契约统一
      name: 'todos',
      type: 'array',
      description: '用于 write 操作的待办事项数组',
      required: false,
      default: [],
      items: {
        type: 'object',
        description: '待办项 { id?, content, status?, activeForm? }',
        properties: {
          id: {
            name: 'id',
            type: 'number',
            description: '待办 ID（可选）',
            required: false,
          },
          content: {
            name: 'content',
            type: 'string',
            description: '待办内容',
            required: true,
          },
          status: {
            name: 'status',
            type: 'string',
            description: 'pending、in_progress、completed',
            required: false,
          },
          activeForm: {
            name: 'activeForm',
            type: 'string',
            description: '现在进行时描述',
            required: false,
          },
        },
        required: ['content'],
      },
    },
    {
      name: 'activeForm',
      type: 'string',
      description: '任务的现在进行时形式（例如 "Fixing the login bug"）',
      required: false,
      default: '',
    },
    {
      name: 'title',
      type: 'string',
      description: '任务计划的标题（可选，用于 TaskCard）',
      required: false,
      default: '',
    },
  ];

  /**
   * 工具别名（2026-09-29 修正：**移除** `create_task_list`）。
   *
   * `create_task_list` 是**另一个真实工具**的名字（`TaskOrchestratorTools` 的
   * `TaskCreateListTool`，在 `/v1/tools` 的 60 个工具内）。把它当别名的后果：
   * `tool_search(select:create_task_list)` 经 `findToolByName`（按数组顺序 `find`）可能返回
   * **本工具** —— 实测已复现（模型被从 `create_task_list` 引向 `todo_write` 并改用它）。
   * 执行面不受影响（`ToolRegistry.getTool()` 真实名优先）。
   * 原则：**一个名字只能指向一个工具** ⇒ 真实工具名不得作为他工具的别名。
   */
  override aliases = ['todo', 'tasks', 'todo_list'];

  /**
   * 搜索提示
   */
  override searchHint = 'Manage tasks';

  /**
   * 检查工具是否只读
   */
  override isReadOnly(_input?: Record<string, unknown>): boolean {
    return false;
  }

  /**
   * 检查工具是否并发安全
   */
  override isConcurrencySafe(_input?: Record<string, unknown>): boolean {
    return true;
  }

  /**
   * 验证输入
   */
  override validateInput(
    input: Record<string, unknown>
  ): { result: true } | { result: false; message: string; errorCode?: number } {
    const validActions = [
      'list',
      'add',
      'update',
      'delete',
      'clear_completed',
      'write',
    ];
    if (!input.action || !validActions.includes(input.action as string)) {
      return {
        result: false,
        message: `action must be one of: ${validActions.join(', ')}`,
      };
    }

    const action = input.action as string;
    if (action === 'add' && !input.content) {
      return { result: false, message: 'content is required for add action' };
    }

    if ((action === 'update' || action === 'delete') && !input.todo_id) {
      return {
        result: false,
        message: 'todo_id is required for update/delete action',
      };
    }

    if (action === 'write' && (!input.todos || !Array.isArray(input.todos))) {
      return {
        result: false,
        message: 'todos array is required for write action',
      };
    }

    return { result: true };
  }

  /**
   * 获取用户可见的工具名称
   */
  override userFacingName(input?: Partial<Record<string, unknown>>): string {
    const action = (input?.action as string) || '';
    const content = (input?.content as string) || '';
    const sessionId = (input?.session_id as string) || 'default';

    switch (action) {
      case 'add':
        return `Todo Add: ${content.substring(0, 30)}${content.length > 30 ? '...' : ''}`;
      case 'update':
        return `Todo Update: ${(input?.todo_id as string) || ''}`;
      case 'delete':
        return `Todo Delete: ${(input?.todo_id as string) || ''}`;
      case 'list':
        return `Todo List: ${sessionId}`;
      case 'clear_completed':
        return `Todo Clear Completed: ${sessionId}`;
      case 'write':
        return `Todo Write: ${sessionId}`;
      default:
        return this.name;
    }
  }

  /**
   * 获取活动描述
   */
  override getActivityDescription(
    input?: Partial<Record<string, unknown>>
  ): string | null {
    const action = (input?.action as string) || '';
    const content = (input?.content as string) || '';
    const sessionId = (input?.session_id as string) || 'default';

    switch (action) {
      case 'add':
        return `Adding todo: ${content}`;
      case 'update':
        return `Updating todo: ${(input?.todo_id as string) || ''}`;
      case 'delete':
        return `Deleting todo: ${(input?.todo_id as string) || ''}`;
      case 'list':
        return `Listing todos for session: ${sessionId}`;
      case 'clear_completed':
        return `Clearing completed todos for session: ${sessionId}`;
      case 'write':
        return `Writing todos to session: ${sessionId}`;
      default:
        return null;
    }
  }

  /**
   * 获取工具使用摘要
   */
  override getToolUseSummary(
    input?: Partial<Record<string, unknown>>
  ): string | null {
    const action = (input?.action as string) || '';
    const content = (input?.content as string) || '';
    const sessionId = (input?.session_id as string) || 'default';

    switch (action) {
      case 'add':
        return `Add todo: ${content.substring(0, 50)}${content.length > 50 ? '...' : ''}`;
      case 'update':
        return `Update todo: ${(input?.todo_id as string) || ''}`;
      case 'delete':
        return `Delete todo: ${(input?.todo_id as string) || ''}`;
      case 'list':
        return `List todos for session: ${sessionId}`;
      case 'clear_completed':
        return `Clear completed todos for session: ${sessionId}`;
      case 'write':
        return `Write todos to session: ${sessionId}`;
      default:
        return null;
    }
  }

  /**
   * 从 todo 列表构建 _todoData（用于流式更新 TaskCard）
   */
  private _buildTodoData(
    todos: Todo[],
    title: string = '任务计划',
    planId?: string
  ): Record<string, unknown> {
    const safeTodos = Array.isArray(todos) ? todos : [];
    const allDone =
      safeTodos.length > 0 && safeTodos.every((t) => t.status === 'completed');
    const anyActive = safeTodos.some(
      (t) => t.status === 'in_progress' || t.status === 'completed'
    );
    const phase = allDone
      ? ('done' as const)
      : anyActive
        ? ('executing' as const)
        : ('planning' as const);

    return {
      title,
      phase,
      // 2026-08-26：透传 planId（前端聚合器/派生器按 planId 查重区分多计划）
      ...(planId ? { planId } : {}),
      tasks: safeTodos.map((t) => ({
        id: t.id,
        name: t.content,
        status: t.status as 'pending' | 'in_progress' | 'completed',
        dependsOn: t.metadata?.dependsOn
          ? [t.metadata.dependsOn as string]
          : [],
        // D3 精确证据（2026-12-07）：模型在 metadata 中声明的工具调用 id，
        // 由 toolTurnBudget 用本轮 completedToolCallIds 校验后置 verified。
        ...(Array.isArray(t.metadata?.evidenceToolCallIds)
          ? {
              evidenceToolCallIds: (
                t.metadata.evidenceToolCallIds as unknown[]
              ).filter((x): x is string => typeof x === 'string'),
            }
          : {}),
      })),
    };
  }

  /**
   * 执行工具
   */
  async execute(
    input: Record<string, unknown>,
    context: ToolUseContext,
    onProgress?: ToolCallProgress<any>
  ): Promise<ToolResult> {
    const toolUseId = context.toolUseId || this.name;

    const validation = this.validateInput(input);
    if (!validation.result) {
      return createToolResult(null, {
        newMessages: [
          {
            role: 'system',
            content: `Error: ${validation.message}`,
          },
        ],
        metadata: {
          errorCategory: 'validation',
          errorCode: 'VALIDATION_FAILED',
        },
      });
    }

    const { action, todo_id, content, status, todos } = input;
    // 2026-12-21（session_mxwgk0nxb19b04f959）：模型把 schema 默认值 "default" 当会话 ID
    // 显式传入（write 存 "default"），而 list 不带 session_id 时走 context.sessionId
    // ⇒ 同一会话的待办被拆成两个命名空间，list 报 "No todos found"、计划永远未收尾。
    // 统一解析：空值 / "default" 一律归一到当前真实会话 ID。
    const session_id = resolveTodoSessionId(
      input.session_id,
      context.sessionId
    );

    try {
      onProgress?.({
        toolUseID: toolUseId,
        data: {
          percentage: 20,
          message: `正在执行 todo ${action}...`,
          stage: 'executing',
        },
      });

      switch (action) {
        case 'list': {
          const todos = todoManager.getTodos(session_id as string);

          if (todos.length === 0) {
            return createToolResult(
              'No todos found.\nUse `todo add` to create a new todo.',
              {
                newMessages: [
                  {
                    role: 'system',
                    content: 'No todos found.',
                  },
                ],
              }
            );
          }

          const pending = todos.filter((t) => t.status === 'pending').length;
          const inProgress = todos.filter(
            (t) => t.status === 'in_progress'
          ).length;
          const completed = todos.filter(
            (t) => t.status === 'completed'
          ).length;

          let output = `Todo List (${todos.length} items):\n`;
          output += `  Pending: ${pending} | In Progress: ${inProgress} | Completed: ${completed}\n`;
          output += `${'='.repeat(60)}\n\n`;

          todos.forEach((todo, index) => {
            const statusIcon =
              todo.status === 'completed'
                ? '✓'
                : todo.status === 'in_progress'
                  ? '◐'
                  : '○';
            output += `${index + 1}. [${statusIcon}] ${todo.content}\n`;
            output += `   ID: ${todo.id} | Status: ${todo.status}`;
            if (todo.activeForm) {
              output += ` | ActiveForm: ${todo.activeForm}`;
            }
            output += '\n\n';
          });

          return createToolResult(output, {
            newMessages: [
              {
                role: 'system',
                content: `Listed ${todos.length} todos`,
              },
            ],
          });
        }

        case 'add': {
          const todo = todoManager.addTodo(
            session_id as string,
            content as string,
            input.activeForm as string | undefined
          );

          let result = `Added todo:\n  ID: ${todo.id}\n  Content: ${todo.content}\n  Status: ${todo.status}`;
          if (todo.activeForm) {
            result += `\n  ActiveForm: ${todo.activeForm}`;
          }

          // 构建全量 todo 数据供前端流式更新 TaskCard
          const addAllTodos = todoManager.getTodos(session_id as string);
          const addTodoData = this._buildTodoData(
            addAllTodos,
            todoManager.getPlanTitle(session_id as string),
            todoManager.getPlanId(session_id as string)
          );

          return createToolResult(result, {
            newMessages: [
              {
                role: 'system',
                content: `Added todo: ${todo.id}`,
              },
            ],
            metadata: { _todoData: addTodoData },
          });
        }

        case 'update': {
          const updates: Partial<Todo> = {};
          if (content) updates.content = content as string;
          if (
            status &&
            ['pending', 'in_progress', 'completed'].includes(status as string)
          ) {
            updates.status = status as TodoStatus;
          }
          if (input.activeForm !== undefined) {
            updates.activeForm = input.activeForm as string;
          }

          const todo = todoManager.updateTodo(
            session_id as string,
            todo_id as string,
            updates
          );

          if (todo) {
            let result = `Updated todo:\n  ID: ${todo.id}\n  Content: ${todo.content}\n  Status: ${todo.status}`;
            if (todo.activeForm) {
              result += `\n  ActiveForm: ${todo.activeForm}`;
            }

            // 构建全量 todo 数据供前端流式更新 TaskCard
            const updAllTodos = todoManager.getTodos(session_id as string);
            const updTodoData = this._buildTodoData(
              updAllTodos,
              todoManager.getPlanTitle(session_id as string),
              todoManager.getPlanId(session_id as string)
            );

            return createToolResult(result, {
              newMessages: [
                {
                  role: 'system',
                  content: `Updated todo: ${todo.id}`,
                },
              ],
              metadata: { _todoData: updTodoData },
            });
          }

          // 补偿：todo_id 不存在时自动匹配该会话中最近被操作的任务
          // （防止上下文切换/丢失后 AI 用了错误的 todo_id，修复 BUG #11 todo 补偿）
          const sessionTodos = todoManager.getTodos(session_id as string);
          const latestTodo = sessionTodos[sessionTodos.length - 1];
          if (latestTodo) {
            Object.assign(latestTodo, updates, { updatedAt: new Date() });
            todoManager.setTodos(session_id as string, sessionTodos);

            const fallbackAllTodos = todoManager.getTodos(session_id as string);
            const fallbackTodoData = this._buildTodoData(
              fallbackAllTodos,
              todoManager.getPlanTitle(session_id as string),
              todoManager.getPlanId(session_id as string)
            );

            return createToolResult(
              `Note: todo_id "${todo_id}" not found, auto-matched to latest todo "${latestTodo.id}".\nUpdated todo:\n  ID: ${latestTodo.id}\n  Content: ${latestTodo.content}\n  Status: ${latestTodo.status}`,
              {
                newMessages: [
                  {
                    role: 'system',
                    content: `Autofixed: "${todo_id}" → "${latestTodo.id}"`,
                  },
                ],
                metadata: { _todoData: fallbackTodoData },
              }
            );
          }

          return createToolResult(null, {
            newMessages: [
              {
                role: 'system',
                content: `Error: Todo not found: ${todo_id}，且该会话无可用 todo 自动匹配`,
              },
            ],
            metadata: { errorCategory: 'data', errorCode: 'TODO_NOT_FOUND' },
          });
        }

        case 'delete': {
          const deleted = todoManager.deleteTodo(
            session_id as string,
            todo_id as string
          );

          if (deleted) {
            // 构建全量 todo 数据供前端流式更新 TaskCard
            const delAllTodos = todoManager.getTodos(session_id as string);
            const delTodoData = this._buildTodoData(
              delAllTodos,
              todoManager.getPlanTitle(session_id as string),
              todoManager.getPlanId(session_id as string)
            );

            return createToolResult(`Deleted todo: ${todo_id}`, {
              newMessages: [
                {
                  role: 'system',
                  content: `Deleted todo: ${todo_id}`,
                },
              ],
              metadata: { _todoData: delTodoData },
            });
          }

          return createToolResult(null, {
            newMessages: [
              {
                role: 'system',
                content: `Error: Todo not found: ${todo_id}`,
              },
            ],
            metadata: { errorCategory: 'data', errorCode: 'TODO_NOT_FOUND' },
          });
        }

        case 'clear_completed': {
          const count = todoManager.clearCompleted(session_id as string);

          // 构建全量 todo 数据供前端流式更新 TaskCard
          const ccAllTodos = todoManager.getTodos(session_id as string);
          const ccTodoData = this._buildTodoData(
            ccAllTodos,
            todoManager.getPlanTitle(session_id as string),
            todoManager.getPlanId(session_id as string)
          );

          return createToolResult(`Cleared ${count} completed todo(s)`, {
            newMessages: [
              {
                role: 'system',
                content: `Cleared ${count} completed todos`,
              },
            ],
            metadata: { _todoData: ccTodoData },
          });
        }

        case 'write': {
          // 2026-08-31 根治：todos 元素字段归一化（见 normalizeWriteTodos）
          const newTodos: Todo[] = normalizeWriteTodos(
            Array.isArray(todos) ? (todos as unknown[]) : []
          );

          todoManager.setTodos(session_id as string, newTodos);

          // 2026-08-31 根治：结果附 todo id 列表——原实现只报数量，模型拿不到
          // 生成的 id（字符串数组元素无 id）→ 后续 update 无法定位 → 任务永久
          // "等待中"。列表让模型能按 id 推进状态。
          let resultMsg = `Wrote ${newTodos.length} todo(s) to session: ${session_id}`;
          if (newTodos.length > 0) {
            resultMsg +=
              '\n' +
              newTodos
                .map(
                  (t, i) =>
                    `${i + 1}. [${t.status === 'completed' ? '✓' : t.status === 'in_progress' ? '◐' : '○'}] ${t.content} (ID: ${t.id})`
                )
                .join('\n');
          }

          const allDone =
            newTodos.length > 0 &&
            newTodos.every((t) => t.status === 'completed');
          if (
            feature('VERIFICATION_AGENT') &&
            allDone &&
            newTodos.length >= 3 &&
            !newTodos.some((t) => /verif/i.test(t.content))
          ) {
            resultMsg += `\n\nNOTE: You just closed out 3+ tasks and none of them was a verification step. Before writing your final summary, spawn the verification agent (subagent_type="${VERIFICATION_AGENT_TYPE}"). You cannot self-assign PARTIAL by listing caveats in your summary — only the verifier issues a verdict.`;
          }

          return createToolResult(resultMsg, {
            newMessages: [
              {
                role: 'system',
                content: `Wrote ${newTodos.length} todos to session: ${session_id}`,
              },
            ],
            metadata: {
              // T6 修复：复用 _buildTodoData 计算 phase——原实现硬编码 'planning'，
              // todos 全 completed 时卡片永不亮"全部完成"徽章（需 status==='done'）
              _todoData: this._buildTodoData(
                newTodos,
                // 2026-08-26：模型传 title/name 则更新会话标题（schema 新增 title 字段），
                // 否则沿用上次标题；planId 保证同一会话同一计划标识稳定
                todoManager.updatePlanTitle(
                  session_id as string,
                  input.title,
                  input.name
                ),
                todoManager.getPlanId(session_id as string)
              ),
            },
          });
        }

        default:
          return createToolResult(null, {
            newMessages: [
              {
                role: 'system',
                content: `Error: Unknown action: ${action}`,
              },
            ],
            metadata: {
              errorCategory: 'validation',
              errorCode: 'UNKNOWN_ACTION',
            },
          });
      }
    } catch (error: unknown) {
      onProgress?.({
        toolUseID: toolUseId,
        data: {
          percentage: 100,
          message: `Todo 操作失败: ${error instanceof Error ? error.message : String(error)}`,
          stage: 'error',
        },
      });
      return createToolResult(null, {
        newMessages: [
          {
            role: 'system',
            content: `Error: Todo operation failed: ${error instanceof Error ? error.message : String(error)}`,
          },
        ],
        metadata: { errorCategory: 'execution', errorCode: 'EXECUTION_FAILED' },
      });
    }
  }
}

/**
 * 2026-08-31 根治：todos 元素字段归一化（纯函数，可测试）。
 *
 * 背景：模型调用 todo_write write 时，todos 元素常以字符串数组或
 * title/task/subject/desc 等字段传参。原实现仅读 content/name，缺则兜底
 * "任务 N"占位——用户反复反馈任务分解全显示占位名。归一化覆盖：
 * - 字符串元素 → 直接作为 content
 * - 对象元素 → content/name/title/task/subject/description/desc 逐级降级
 * - 状态白名单（in_progress/completed，其余 pending），非法状态不落库
 * - 全字段缺失才兜底"任务 N"（极小概率）
 */
export function normalizeWriteTodos(rawTodos: unknown[]): Array<
  Pick<Todo, 'id' | 'content' | 'status' | 'activeForm' | 'metadata'> & {
    createdAt: Date;
    updatedAt: Date;
  }
> {
  return rawTodos.map((raw, i) => {
    const t = (raw ?? {}) as Record<string, unknown>;
    // 文本字段兜底链收敛到 `pickTaskText`（**单一实现**，与 `create_task_list` 共用）
    const content = pickTaskText(raw);
    const statusRaw = t?.status;
    const status: TodoStatus =
      statusRaw === 'in_progress' || statusRaw === 'completed'
        ? statusRaw
        : 'pending';
    return {
      id:
        (typeof t?.id === 'string' && t.id) ||
        `todo_${Date.now()}_${randomIdSuffix(9)}`,
      content: content || `任务 ${i + 1}`,
      status,
      activeForm: typeof t?.activeForm === 'string' ? t.activeForm : undefined,
      metadata: t?.metadata
        ? (t.metadata as Record<string, unknown>)
        : undefined,
      createdAt: new Date(),
      updatedAt: new Date(),
    };
  });
}

/**
 * 解析待办命名空间归属（纯函数，可测试）。
 *
 * 模型有时把 schema 默认值 `"default"` 当会话 ID 显式传入，而后续 list/update 省略
 * session_id 时走 `context.sessionId`；两者若不归一，会变成两个独立待办列表。
 */
export function resolveTodoSessionId(
  inputSessionId: unknown,
  contextSessionId?: string
): string {
  const raw = typeof inputSessionId === 'string' ? inputSessionId.trim() : '';
  if (raw && raw !== 'default') return raw;
  return contextSessionId || 'default';
}

/**
 * 创建TodoWriteTool实例
 */
export function createTodoWriteTool(): TodoWriteTool {
  return new TodoWriteTool();
}
