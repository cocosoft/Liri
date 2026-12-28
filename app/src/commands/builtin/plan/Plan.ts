import type { CommandContext, CommandResult } from '@modules/commands';
import {
  taskRegistry,
  taskOrchestrator,
  buildPlanImpactPreview,
  renderPlanImpactPreview,
  selectPlanForPreview,
  buildSideEffectLog,
  renderSideEffectLog,
  collectPlanSideEffects,
} from '@modules/tasks';
import { TaskStatus } from '@modules/tasks/types.js';
import { NoteTask } from '@modules/tasks';
// D7 二期（2026-11-14）：副作用解析的唯一事实源
import { resolveToolEffect } from '@modules/tools';
import { PLAN_SURFACE_GUIDANCE } from '@shared/utils/planSurface';
import {
  applyPlanArtifactApproval,
  resolvePlanArtifactFromMetadata,
} from '@openliri/infra/utils/contracts/planArtifact';
import type { WorkMode } from '@openliri/infra/utils/contracts/workMode';
import { getLogger } from '@openliri/infra/monitoring';

const logger = getLogger('commands:builtin:plan');

const LEGACY_PLAN_SUBCOMMANDS = new Set([
  'show',
  'create',
  'add',
  'remove',
  'clear',
  'execute',
  'preview',
  'help',
]);

interface PlanCommandChatManagerLike {
  getSessions?: () => Array<{
    id: string;
    metadata: Record<string, unknown>;
  }>;
  persistSessionMetadata?: (
    session: unknown,
    options?: { throwOnError?: boolean }
  ) => Promise<void>;
  appendStreamEvent?: (sessionId: string, event: unknown) => Promise<unknown>;
}

async function switchPlanWorkMode(
  context: CommandContext,
  mode: WorkMode,
  message?: string
): Promise<CommandResult> {
  const chatManager = context.chatManager as
    | PlanCommandChatManagerLike
    | undefined;
  const session = chatManager
    ?.getSessions?.()
    ?.find((candidate) => candidate.id === context.sessionId);
  if (!chatManager || !session) {
    return {
      success: false,
      type: 'error',
      error: '当前会话不可用，无法切换工作模式',
      message:
        '当前会话不可用，无法切换工作模式（请在已打开的会话中使用 /plan off 或 /plan <message>）',
    };
  }

  const previous = session.metadata.workMode;
  const previousPlanArtifact = session.metadata.planArtifact;
  session.metadata.workMode = mode;
  let approvedArtifactId: string | undefined;
  let approvedRevision: number | undefined;
  if (mode === 'do') {
    const before = resolvePlanArtifactFromMetadata(session.metadata);
    if (applyPlanArtifactApproval(session.metadata)) {
      approvedArtifactId = before?.id;
      approvedRevision = before?.revision;
    }
  }

  try {
    await chatManager.persistSessionMetadata?.(session, { throwOnError: true });
  } catch (error) {
    // #1835：持久化失败必须可观测且可恢复 —— 回滚内存态，不落切换/审批事件
    session.metadata.workMode = previous;
    if (previousPlanArtifact === undefined) {
      delete session.metadata.planArtifact;
    } else {
      session.metadata.planArtifact = previousPlanArtifact;
    }
    const message =
      error instanceof Error ? error.message : String(error);
    logger.error('切换 Plan/Do 模式持久化失败，已回滚', {
      sessionId: session.id,
      targetMode: mode,
      error: message,
    });
    return {
      success: false,
      type: 'error',
      error: `切换工作模式失败: ${message}`,
      message: `切换工作模式失败（状态已回滚）: ${message}`,
    };
  }

  try {
    await chatManager.appendStreamEvent?.(session.id, {
      type: 'session/work_mode_changed',
      schemaVersion: 1,
      seq: 0,
      time: Date.now(),
      sessionId: session.id,
      data: {
        workMode: mode,
        ...(typeof previous === 'string' ? { previous } : {}),
        at: Date.now(),
      },
    });
    if (approvedArtifactId) {
      await chatManager.appendStreamEvent?.(session.id, {
        type: 'plan/artifact',
        schemaVersion: 1,
        seq: 0,
        time: Date.now(),
        sessionId: session.id,
        data: {
          action: 'approved',
          planId: approvedArtifactId,
          revision: approvedRevision ?? 1,
          status: 'approved',
          at: Date.now(),
        },
      });
    }
  } catch {
    // @ignore-catch — 事件写入失败不阻断模式切换
  }

  try {
    const { broadcastEvent } = await import('@modules/infrastructure');
    broadcastEvent('session:meta_updated', {
      id: session.id,
      work_mode: mode,
    });
  } catch {
    // @ignore-catch — SSE 广播失败不影响已落库的状态
  }

  if (mode === 'plan' && message) {
    return {
      success: true,
      type: 'text',
      message: `已进入 Plan 模式，正在规划：${message}`,
      data: { workMode: 'plan', forwardMessage: message },
    };
  }
  return {
    success: true,
    type: 'text',
    message:
      mode === 'plan'
        ? '已进入 Plan 模式（只读规划；计划获批后切到 do 执行）。'
        : '已退出 Plan 模式，进入 Do 模式。',
    data: { workMode: mode },
  };
}

function statusIcon(s: TaskStatus): string {
  switch (s) {
    case TaskStatus.COMPLETED:
      return '✓';
    case TaskStatus.RUNNING:
      return '●';
    case TaskStatus.FAILED:
      return '✗';
    case TaskStatus.KILLED:
      return '−';
    default:
      return '○';
  }
}

function statusLabel(s: TaskStatus): string {
  switch (s) {
    case TaskStatus.PENDING:
      return 'pending';
    case TaskStatus.RUNNING:
      return 'in_progress';
    case TaskStatus.COMPLETED:
      return 'completed';
    case TaskStatus.FAILED:
      return 'failed';
    case TaskStatus.KILLED:
      return 'cancelled';
    default:
      return 'unknown';
  }
}

export default {
  async execute(args: string, context: CommandContext): Promise<CommandResult> {
    const raw = args.trim();
    if (raw.toLowerCase() === 'off') {
      return switchPlanWorkMode(context, 'do');
    }
    const parts = raw.split(/\s+/);
    const subcommand = parts[0] || 'show';
    const lower = subcommand.toLowerCase();
    // #1618：`/plan <message>` 进入 Plan 模式并把用户目标作为本轮消息转发；
    // 旧子命令（show/create/add/...）保持兼容。
    if (raw && !LEGACY_PLAN_SUBCOMMANDS.has(lower)) {
      return switchPlanWorkMode(context, 'plan', raw);
    }

    switch (lower) {
      case 'show':
        return this.handleShow(context);
      case 'create':
        return this.handleCreate(parts.slice(1), context);
      case 'add':
        return this.handleAdd(parts.slice(1), context);
      case 'remove':
        return this.handleRemove(parts.slice(1), context);
      case 'clear':
        return this.handleClear(context);
      case 'execute':
        return this.handleExecute(context);
      case 'preview':
        return this.handlePreview(parts.slice(1), context);
      default:
        return this.handleHelp();
    }
  },

  async handleShow(_context: CommandContext): Promise<CommandResult> {
    const allTasks = taskRegistry.getAllTasks();
    const planTasks = allTasks.filter(
      (t) => t.taskState.status !== TaskStatus.KILLED
    );
    const total = planTasks.length;
    const completed = planTasks.filter(
      (t) => t.taskState.status === TaskStatus.COMPLETED
    ).length;
    const inProgress = planTasks.filter(
      (t) => t.taskState.status === TaskStatus.RUNNING
    ).length;

    if (total === 0) {
      return {
        success: true,
        type: 'text',
        message: '当前没有计划任务。使用 /plan add <任务描述> 添加任务。',
        data: { tasks: [], totalTasks: 0 },
      };
    }

    const lines = planTasks.map((task, i) => {
      const s = task.taskState;
      const idx = (i + 1).toString().padEnd(3);
      const icon = statusIcon(s.status);
      const label = statusLabel(s.status).padEnd(15);
      return `${icon} ${idx}${label} ${s.description}`;
    });

    const table = lines.join('\n');
    return {
      success: true,
      type: 'text',
      message:
        `当前计划:\n\n${table}\n\n` +
        `进度: ${completed}/${total} 任务完成` +
        (inProgress > 0 ? `, ${inProgress} 进行中` : ''),
      data: { tasks: planTasks.map((t) => t.taskState), totalTasks: total },
    };
  },

  async handleCreate(
    _args: string[],
    context: CommandContext
  ): Promise<CommandResult> {
    context.onDone?.('已创建新计划', { display: 'system' });
    return {
      success: true,
      type: 'text',
      message: '已创建新计划。使用 /plan add <任务描述> 添加任务。',
    };
  },

  async handleAdd(
    args: string[],
    context: CommandContext
  ): Promise<CommandResult> {
    const taskDescription = args.join(' ');
    if (!taskDescription) {
      return {
        success: false,
        type: 'error',
        error: '请提供任务描述',
        message: '用法: /plan add <任务描述>',
      };
    }

    const task = new NoteTask(taskDescription, taskDescription);
    taskRegistry.register(task, undefined);

    context.onDone?.(`已添加任务: ${taskDescription}`, { display: 'system' });
    return {
      success: true,
      type: 'text',
      message: `已添加任务: ${taskDescription}`,
      data: { taskId: task.taskState.id, description: taskDescription },
    };
  },

  async handleRemove(
    args: string[],
    context: CommandContext
  ): Promise<CommandResult> {
    const rawId = args[0];
    if (!rawId) {
      return {
        success: false,
        type: 'error',
        error: '请提供任务编号或ID',
        message: '用法: /plan remove <任务编号|任务ID>',
      };
    }

    const allTasks = taskRegistry.getAllTasks();
    const active = allTasks.filter(
      (t) => t.taskState.status !== TaskStatus.KILLED
    );

    const idx = parseInt(rawId, 10);
    let targetId: string | undefined;

    if (!Number.isNaN(idx) && idx >= 1 && idx <= active.length) {
      targetId = active[idx - 1].taskState.id;
    } else {
      const byId = allTasks.find((t) => t.taskState.id === rawId);
      if (byId) targetId = byId.taskState.id;
    }

    if (!targetId) {
      return {
        success: false,
        type: 'error',
        error: `未找到任务: ${rawId}`,
        message: `未找到任务 "${rawId}"。使用 /plan show 查看有效编号。`,
      };
    }

    const task = taskRegistry.getTask(targetId);
    if (task) await task.kill();
    await taskRegistry.remove(targetId);

    context.onDone?.(`已移除任务: ${targetId}`, { display: 'system' });
    return {
      success: true,
      type: 'text',
      message: `已移除任务: ${targetId}`,
      data: { taskId: targetId },
    };
  },

  async handleClear(context: CommandContext): Promise<CommandResult> {
    const allTasks = taskRegistry.getAllTasks();
    const active = allTasks.filter(
      (t) => t.taskState.status !== TaskStatus.KILLED
    );

    for (const task of active) {
      await task.kill();
      await taskRegistry.remove(task.taskState.id);
    }

    context.onDone?.('计划已清空', { display: 'system' });
    return {
      success: true,
      type: 'text',
      message: `已清空 ${active.length} 个计划任务。`,
    };
  },

  async handleExecute(_context: CommandContext): Promise<CommandResult> {
    const allTasks = taskRegistry.getAllTasks();
    const pending = allTasks.filter(
      (t) => t.taskState.status === TaskStatus.PENDING
    );

    if (pending.length === 0) {
      return {
        success: true,
        type: 'text',
        message: '当前没有待执行的计划任务。',
      };
    }

    // /plan 是轻量手工待办清单，不自动执行（原实现打印假"执行中"状态，属 CS04 假状态问题）
    return {
      success: true,
      type: 'text',
      message:
        `/plan 是轻量手工待办清单，不会自动执行（当前 ${pending.length} 个待办）。\n\n` +
        `如需 AI 分步执行（计划→执行→检查→总结），请用自然语言描述任务` +
        `（如"帮我做个 XX，要能分步做完再检查"），或使用 /goal 查看 PDCA 任务。`,
      data: { pending: pending.length },
    };
  },

  /**
   * D7 二期（2026-11-14）：**影响预演** —— 只读计划台账，不执行任何工具、不写文件。
   *
   * 选择：指定 planId（支持唯一前缀）> 本会话最近未终态计划 > 本会话最近计划。
   * 无候选 / 前缀歧义 ⇒ 如实报错（不虚构计划）。
   */
  async handlePreview(
    args: string[],
    context: CommandContext
  ): Promise<CommandResult> {
    await taskOrchestrator.initialize();
    const plans = taskOrchestrator.getAllPlans();
    const picked = selectPlanForPreview(plans, {
      ...(context.sessionId ? { sessionId: context.sessionId } : {}),
      ...(args[0] ? { planId: args[0] } : {}),
    });

    if (picked.ambiguous) {
      return {
        success: false,
        type: 'error',
        error: `计划 id 前缀不唯一：${picked.ambiguous.join(', ')}`,
      };
    }
    if (!picked.plan) {
      return {
        success: true,
        type: 'text',
        message:
          '未找到可预演的计划（本会话暂无计划；可用 /plan preview <planId> 指定）。',
        data: { totalPlans: plans.length },
      };
    }

    const preview = buildPlanImpactPreview(picked.plan, {
      resolveEffect: (name) => resolveToolEffect(name)?.sideEffect,
    });

    // D7 三期（2026-11-14）：附加"该计划的真实文件副作用"（来自轮快照；无 planId 归属的旧数据不计入）
    let message = renderPlanImpactPreview(preview);
    let sideEffects = null as ReturnType<typeof buildSideEffectLog> | null;
    if (context.sessionId) {
      try {
        const { listSessionSnapshots } =
          await import('@openliri/infra/security/rollback');
        const snapshots = await listSessionSnapshots(context.sessionId);
        const ops = collectPlanSideEffects(snapshots, picked.plan.id);
        if (ops.length > 0) {
          sideEffects = buildSideEffectLog(ops);
          message += `\n\n${renderSideEffectLog(sideEffects)}`;
        }
      } catch {
        // @ignore-catch — 快照不可读只影响附加信息，不阻断预演（主结论仍来自计划台账）
      }
    }
    return {
      success: true,
      type: 'text',
      message,
      data: { ...preview, sideEffects },
    };
  },

  async handleHelp(): Promise<CommandResult> {
    return {
      success: true,
      type: 'text',
      message: [
        '计划管理命令用法:',
        '',
        '/plan show        - 显示当前计划',
        '/plan off         - 退出 Plan 模式（切到 Do）',
        '/plan <message>   - 进入 Plan 模式并发起规划',
        '/plan create      - 创建新计划',
        '/plan add <任务>   - 添加任务',
        '/plan remove <编号> - 移除任务（支持编号或ID）',
        '/plan clear       - 清空计划',
        '/plan execute     - 执行计划',
        '/plan preview [id] - 影响预演（只读：进度/副作用/产物/风险，不执行）',
        '/plan help        - 显示此帮助信息',
        '',
        '示例:',
        '  /plan add 实现用户登录功能',
        '  /plan show',
        '',
        PLAN_SURFACE_GUIDANCE,
      ].join('\n'),
    };
  },
};
