/**
 * Todo/Task Block 流式载荷契约，2026-12-01（packages 独立化 P2）
 *
 * 迁移自 `packages/service/src/runtime/api/todo-types.ts`：`ChatStreamChunk.todoData` 需要它，
 * 而流式契约要下沉 `shared/`（channels / service / app 共用）。service 侧按原路径**再导出**，
 * 既有消费者零改动。
 */

/** Todo 任务项 */
export interface TodoTaskItem {
  id: string;
  name: string;
  description?: string;
  status:
    | 'pending'
    | 'in_progress'
    | 'completed'
    | 'failed'
    | 'blocked'
    | 'skipped';
  dependsOn: string[];
  result?: string;
  durationMs?: number;
  error?: string;
  /**
   * D3（2026-12-07）：逐项执行证据——该项转为 `completed` 时，本轮是否已有
   * 成功完成的工具调用。`false` = 仅模型自报（UI 显示「待验证」）；
   * 缺省 = 旧数据/无可判信息（保持原展示）。
   */
  verified?: boolean;
  /**
   * D3 精确证据（2026-12-07）：模型在 `todo_write` 的该项 `metadata` 中声明的
   * 工具调用 id（服务端校验其存在且已完成后才置 `verified=true`）。
   */
  evidenceToolCallIds?: string[];
}

/** Todo 块数据（三阶段共享结构） */
export interface TodoBlockData {
  title: string;
  tasks: TodoTaskItem[];
  phase: 'planning' | 'executing' | 'done';
  createdAt: number;
  /** 任务计划稳定标识（2026-08-26：前端按 planId 查重，区分多计划） */
  planId?: string;
}
