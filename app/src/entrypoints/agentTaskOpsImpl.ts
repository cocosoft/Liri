/**
 * 代理任务执行实现（2026-12-27，P1-2 切片 16 自 `sessionAgentOps.ts` 抽出）
 *
 * 入口层允许动态导入 `@modules/tasks` 等 app 模块；由 `CoreApiAppDeps.agentTaskOps`
 * 组合根门面惰性加载，CoreAPI.executeAgentTask() fail-closed 消费。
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

  const taskId = coordinator.addTask({
    description: params.description,
    prompt: params.prompt,
    subagentType,
  });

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
      description: params.description || params.prompt || 'Agent 任务',
      startTime,
      ...(patch.endTime !== undefined ? { endTime: patch.endTime } : {}),
      toolUseCount: patch.toolUseCount ?? 0,
      tokenCount: patch.tokenCount ?? 0,
      outputFile: '',
      outputOffset: 0,
      notified: false,
      ...(patch.error ? { error: patch.error } : {}),
      metadata: {
        agentTask: true,
        subagentType: subagentType ?? null,
        ...(patch.result !== undefined ? { result: patch.result } : {}),
      },
    });
  };

  await persist({ status: TaskStatus.RUNNING });

  if (!params.runInBackground) {
    const { results } = await coordinator.executeAll();
    const task = results.find((r) => r.id === taskId);

    if (!task) {
      await persist({ status: TaskStatus.FAILED, endTime: Date.now() });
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

    await persist({
      status:
        task.status === 'completed'
          ? TaskStatus.COMPLETED
          : TaskStatus.FAILED,
      endTime: task.endTime ?? Date.now(),
      tokenCount: task.usage?.totalTokens ?? 0,
      toolUseCount: task.usage?.toolUses ?? 0,
      ...(task.error ? { error: task.error } : {}),
      ...(task.result ? { result: task.result } : {}),
    });

    return {
      agentId: taskId,
      content: task.result || task.error || '',
      state: task.status === 'completed' ? 'completed' : 'failed',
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
      if (!task) return;
      await persist({
        status:
          task.status === 'completed'
            ? TaskStatus.COMPLETED
            : TaskStatus.FAILED,
        endTime: task.endTime ?? Date.now(),
        tokenCount: task.usage?.totalTokens ?? 0,
        toolUseCount: task.usage?.toolUses ?? 0,
        ...(task.error ? { error: task.error } : {}),
        ...(task.result ? { result: task.result } : {}),
      });
    })
    .catch((err) => {
      void persist({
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
