/**
 * 代理任务执行实现（2026-12-27，P1-2 切片 16 自 `sessionAgentOps.ts` 抽出）
 *
 * 入口层允许动态导入 `@modules/tasks` 等 app 模块；由 `CoreApiAppDeps.agentTaskOps`
 * 组合根门面惰性加载，CoreAPI.executeAgentTask() fail-closed 消费。
 *
 * #2503 / #2505：这是**唯一**实现。`sessionAgentOps.executeAgentTask` 曾是同一语义的第二份
 * 实现（且修复只落在那一侧，成为死代码），现已被删除，禁止再复制本文件逻辑到 runtime 层。
 */

import type { Coordinator } from '@openliri/service/runtime/coordinator';
import type { TaskStatus as TaskStatusType } from '@openliri/kernel/taskStatus';
import type { AgentTaskParams, AgentResult } from '../runtime/api/CoreAPI';

export async function executeAgentTask(
  params: AgentTaskParams,
  coordinator: Coordinator
): Promise<AgentResult> {
  const startTime = Date.now();
  // 2026-12-03（Agent 治理 P0-2）：默认执行策略由「Agent 高级」页写入，
  // 未显式指定 subagentType 时使用；未配置则沿用 Coordinator 的默认值。
  const { configManager } = await import('@openliri/infra/config');
  const configuredStrategy = configManager.getConfigValue(
    'agent.defaultStrategy'
  );
  const subagentType =
    params.subagentType ??
    (typeof configuredStrategy === 'string' && configuredStrategy.trim()
      ? configuredStrategy.trim()
      : undefined);

  const taskDescription = params.description || params.prompt || 'Agent 任务';
  // AgentTool.validateInput 限制 description <= 100；持久化仍保留完整展示名。
  const toolDescription =
    taskDescription.length > 100
      ? taskDescription.slice(0, 100)
      : taskDescription;
  const priorityWeight =
    params.priority === 'high'
      ? 3
      : params.priority === 'medium'
        ? 2
        : params.priority === 'low'
          ? 1
          : undefined;

  const taskId = coordinator.addTask(
    {
      description: toolDescription,
      prompt: params.prompt,
      subagentType,
      ...(params.model ? { model: params.model } : {}),
      ...(priorityWeight !== undefined ? { priority: priorityWeight } : {}),
    },
    // #2565：恢复路径可指定原 taskId，复用同一持久化行
    params.taskId ? { id: params.taskId } : undefined
  );

  /**
   * 2026-12-03（Agent 治理 P0-2）：执行与列表必须同源。
   * Coordinator 是**进程内存队列**，而 `/v1/agents/tasks` 读 TaskStore（SQLite）⇒
   * 本页发起的任务此前不会出现在本页列表。现在执行时同步写入 TaskStore，
   * 列表按 `metadata.agentTask` 过滤，二者使用同一份持久化状态。
   */
  const { getSharedSqliteTaskStore } =
    await import('@modules/tasks/db/sharedTaskStore');
  const { TaskType } = await import('@modules/tasks/types');
  const { TaskStatus } = await import('@openliri/kernel/taskStatus');
  const taskStore = await getSharedSqliteTaskStore();
  const baseMetadata: Record<string, unknown> = {
    ...(params.metadata ?? {}),
    agentTask: true,
    subagentType: subagentType ?? null,
    ...(params.priority ? { priority: params.priority } : {}),
    ...(params.model ? { model: params.model } : {}),
    // #2565：持久化 prompt 供 LOST 恢复时按原 taskId 重新入队（否则只能重置状态无法执行）
    ...(params.prompt ? { prompt: params.prompt } : {}),
  };
  const mapTerminalStatus = (status: string): TaskStatusType =>
    status === 'completed'
      ? TaskStatus.COMPLETED
      : status === 'stopped'
        ? TaskStatus.KILLED
        : TaskStatus.FAILED;

  const persist = async (patch: {
    status: TaskStatusType;
    endTime?: number;
    tokenCount?: number;
    error?: string;
    result?: string;
    toolUseCount?: number;
  }): Promise<void> => {
    await taskStore.saveTaskState({
      id: taskId,
      type: TaskType.LOCAL_AGENT,
      status: patch.status,
      description: taskDescription,
      startTime,
      ...(patch.endTime !== undefined ? { endTime: patch.endTime } : {}),
      toolUseCount: patch.toolUseCount ?? 0,
      tokenCount: patch.tokenCount ?? 0,
      outputFile: '',
      outputOffset: 0,
      notified: false,
      ...(patch.error ? { error: patch.error } : {}),
      metadata: {
        ...baseMetadata,
        ...(patch.result !== undefined ? { result: patch.result } : {}),
      },
    });
  };

  const persistTerminal = async (
    patch: Parameters<typeof persist>[0]
  ): Promise<void> => {
    // 取消已被用户确认落盘为 KILLED：晚到的完成/失败结果不得覆盖（issue #1110）
    const current = await taskStore.getTaskState(taskId);
    if (current?.status === TaskStatus.KILLED) return;
    await persist(patch);
  };

  try {
    await persist({ status: TaskStatus.RUNNING });
  } catch (err) {
    // 初始持久化失败：回滚刚入队的 pending 任务，避免后续 executeAll 误执行孤儿任务
    coordinator.stopTask(taskId);
    throw err;
  }

  if (!params.runInBackground) {
    // executeAll 抛错同样要落 FAILED 终态，不得让持久层永久停在 running
    const { results } = await coordinator.executeAll().catch(async (err) => {
      await persistTerminal({
        status: TaskStatus.FAILED,
        endTime: Date.now(),
        error: err instanceof Error ? err.message : String(err),
      });
      throw err;
    });
    const task = results.find((r) => r.id === taskId);

    if (!task) {
      await persistTerminal({
        status: TaskStatus.FAILED,
        endTime: Date.now(),
        error: 'Agent 任务执行结束但未返回任务结果',
      });
      return {
        agentId: taskId,
        content: '',
        state: 'failed',
        summary: {
          durationMs: Date.now() - startTime,
          tokensUsed: 0,
        },
      };
    }

    await persistTerminal({
      status: mapTerminalStatus(task.status),
      endTime: task.endTime ?? Date.now(),
      tokenCount: task.usage?.totalTokens ?? 0,
      toolUseCount: task.usage?.toolUses ?? 0,
      ...(task.error ? { error: task.error } : {}),
      ...(task.result ? { result: task.result } : {}),
    });

    return {
      agentId: taskId,
      content: task.result || task.error || '',
      state:
        task.status === 'completed'
          ? 'completed'
          : task.status === 'stopped'
            ? 'killed'
            : 'failed',
      summary: {
        durationMs:
          (task.endTime || Date.now()) - (task.startTime || startTime),
        tokensUsed: task.usage?.totalTokens || 0,
      },
    };
  }

  // 后台模式：启动执行但不阻塞返回；完成后回写 TaskStore。
  void coordinator
    .executeAll()
    .then(async ({ results }) => {
      const task = results.find((r) => r.id === taskId);
      if (!task) {
        await persistTerminal({
          status: TaskStatus.FAILED,
          endTime: Date.now(),
          error: 'Agent 任务执行结束但未返回任务结果',
        });
        return;
      }
      await persistTerminal({
        status: mapTerminalStatus(task.status),
        endTime: task.endTime ?? Date.now(),
        tokenCount: task.usage?.totalTokens ?? 0,
        toolUseCount: task.usage?.toolUses ?? 0,
        ...(task.error ? { error: task.error } : {}),
        ...(task.result ? { result: task.result } : {}),
      });
    })
    .catch((err) => {
      void persistTerminal({
        status: TaskStatus.FAILED,
        endTime: Date.now(),
        error: err instanceof Error ? err.message : String(err),
      });
    });

  return {
    agentId: taskId,
    content: '',
    state: 'running',
    summary: {
      durationMs: 0,
      tokensUsed: 0,
    },
  };
}
