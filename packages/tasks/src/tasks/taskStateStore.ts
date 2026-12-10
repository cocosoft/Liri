/**
 * 任务持久化的最小投影（2026-12-10，S4 期 1）
 *
 * **为什么需要**：`TaskRegistry` 需要落盘任务状态与审计日志，但具体实现
 * （`app/src/tasks/db/SqliteTaskStore`，含 app 的 DB 装配）属应用层。
 * 若包反向 import app，会破坏物理包边界（`lint:package-independence` / R46）。
 *
 * **注入方式**：app 启动期由 `taskRegistry.setSqliteStore(store)` 注入；
 * app 的 `SqliteTaskStore` 结构上直接满足本接口，无需适配层。
 */
import type { TaskState } from './types';

/** 审计日志条目（与 `SqliteTaskStore.writeAuditLog` 形参、`queryAuditLogs` 出参一致） */
export interface TaskAuditEntry {
  taskId: string;
  eventType: string;
  oldStatus: string | null;
  newStatus: string;
  timestamp: number;
}

/** 任务状态 / 审计日志的持久化最小投影 */
export interface TaskStateStore {
  saveTaskStates(states: TaskState[]): Promise<void>;
  loadTaskStates(): Promise<TaskState[]>;
  writeAuditLog(entry: TaskAuditEntry): Promise<void>;
  queryAuditLogs(taskId: string): Promise<TaskAuditEntry[]>;
}
