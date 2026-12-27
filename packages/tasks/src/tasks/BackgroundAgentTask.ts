/**
 * BackgroundAgentTask - BackgroundTaskManager 到 TaskRegistry 的适配器
 *
 * 将 BackgroundTaskManager 的 BackgroundTaskInfo 包装为 BaseTask 子类型，
 * 使得 /tasks 命令可以统一从 TaskRegistry 读取所有任务数据。
 */

import { BaseTask } from './BaseTask';
import {
  TaskType,
  TaskStatus,
  isTerminalTaskStatus,
  type BackgroundTaskInfo,
  type BackgroundTaskStatus,
} from './types';
import type { TaskState } from './types';

/**
 * 将 BackgroundTaskStatus 映射到 TaskStatus
 */
function mapStatus(bgStatus: BackgroundTaskStatus): TaskStatus {
  switch (bgStatus) {
    case 'pending':
      return TaskStatus.PENDING;
    case 'running':
      return TaskStatus.RUNNING;
    case 'completed':
      return TaskStatus.COMPLETED;
    case 'failed':
      return TaskStatus.FAILED;
    case 'aborted':
      return TaskStatus.KILLED;
  }
}

/**
 * 将 TaskStatus 映射回 BackgroundTaskStatus（用于写回）
 */
function mapToBgStatus(status: TaskStatus): BackgroundTaskStatus {
  switch (status) {
    case TaskStatus.PENDING:
      return 'pending';
    case TaskStatus.RUNNING:
      return 'running';
    case TaskStatus.COMPLETED:
      return 'completed';
    case TaskStatus.FAILED:
      return 'failed';
    case TaskStatus.BLOCKED:
      // P1-1（2026-08-31）：熔断降级为失败展示（BackgroundTaskStatus 无 blocked 态）
      return 'failed';
    case TaskStatus.KILLED:
      return 'aborted';
    case TaskStatus.LOST:
      return 'aborted';
  }
}

/**
 * 将 BackgroundTaskInfo 转换为 TaskState
 */
export function backgroundTaskInfoToTaskState(
  info: BackgroundTaskInfo,
  taskId?: string
): TaskState {
  return {
    id: taskId || info.taskId,
    type: TaskType.BACKGROUND_AGENT,
    status: mapStatus(info.status),
    description: info.description || info.agentName,
    startTime: info.createdAt,
    endTime: info.completedAt,
    toolUseCount: 0,
    tokenCount: info.tokenUsage?.totalTokens || 0,
    outputFile: '',
    outputOffset: 0,
    notified: isTerminalTaskStatus(mapStatus(info.status)),
    error: info.error,
  };
}

/**
 * BackgroundAgentTask - 包装 BackgroundTaskInfo 的 BaseTask
 *
 * spawn/kill 为存根方法，实际执行由 AgentTool 通过 BackgroundTaskManager 完成。
 * 此适配器仅用于使 TaskRegistry 能统一管理和查询后台 Agent 任务。
 */
export class BackgroundAgentTask extends BaseTask {
  readonly type = TaskType.BACKGROUND_AGENT;
  private bgInfo: BackgroundTaskInfo;
  private readonly onKill?: () => Promise<void> | void;
  private killRequested = false;

  constructor(
    info: BackgroundTaskInfo,
    taskId?: string,
    onKill?: () => Promise<void> | void
  ) {
    const state = backgroundTaskInfoToTaskState(info, taskId);
    super(
      state.id,
      state.description,
      state.outputFile,
      TaskType.BACKGROUND_AGENT
    );
    this.state = state;
    this.bgInfo = info;
    this.onKill = onKill;
  }

  get backgroundInfo(): BackgroundTaskInfo {
    return { ...this.bgInfo };
  }

  async spawn(): Promise<void> {
    this.setStatus(TaskStatus.RUNNING);
  }

  async kill(): Promise<void> {
    // issue #754：先联动底层 AgentTool run 中止（失败向上抛，不伪装成功）
    if (this.onKill) await this.onKill();
    this.killRequested = true;
    this.setStatus(TaskStatus.KILLED);
    this.bgInfo.status = 'aborted';
  }

  /**
   * 从 BackgroundTaskManager 同步状态到 TaskRegistry 的 TaskState
   */
  syncFromBgInfo(info: BackgroundTaskInfo): void {
    this.bgInfo = info;
    // issue #754：run 收尾回调不得把已 kill 的任务状态覆盖回 completed/failed
    this.state.status = this.killRequested
      ? TaskStatus.KILLED
      : mapStatus(info.status);
    this.state.description = info.description || info.agentName;
    this.state.endTime = info.completedAt;
    this.state.tokenCount = info.tokenUsage?.totalTokens || 0;
    this.state.error = info.error;
    this.emit('stateChanged', this.state);
  }
}
