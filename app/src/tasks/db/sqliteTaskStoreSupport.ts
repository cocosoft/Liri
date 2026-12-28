/**
 * SqliteTaskStore 行映射与顶层辅助（P3-3 #1824/#1828 自 SqliteTaskStore.ts 抽出）
 */
import { getLogger } from '@openliri/infra/monitoring';
import type { TaskState } from '../types';
import type {
  TaskFlowRecord,
  TaskFlowSyncMode,
  TaskFlowStatus,
} from '../types';
import type { DeliveryRecord } from '../types';

export interface TaskRun {
  id: string;
  taskId: string;
  status: string;
  startedAt?: number;
  completedAt?: number;
  output?: string;
  error?: string;
}

export interface SearchResult {
  taskId: string;
  description: string;
  error?: string;
  score: number;
}

const logger = getLogger('tasks:sqliteStore');

export function rowToTaskState(row: any): TaskState {
  return {
    id: row.id,
    type: row.type,
    status: row.status,
    description: row.description,
    startTime: row.start_time,
    endTime: row.end_time ?? undefined,
    toolUseCount: row.tool_use_count,
    tokenCount: row.token_count,
    outputFile: row.output_file,
    outputOffset: row.output_offset,
    notified: row.notified === 1,
    error: row.error ?? undefined,
    consecutiveFailures: row.consecutive_failures ?? undefined,
    circuitBreakReason: row.circuit_break_reason ?? undefined,
    claimedBy: row.claimed_by ?? undefined,
    leaseExpiresAt: row.lease_expires_at ?? undefined,
    metadata: row.metadata ? JSON.parse(row.metadata) : undefined,
  };
}

export function taskStateToRow(state: TaskState): Record<string, unknown> {
  return {
    id: state.id,
    type: state.type,
    status: state.status,
    description: state.description,
    start_time: state.startTime,
    end_time: state.endTime ?? null,
    tool_use_count: state.toolUseCount,
    token_count: state.tokenCount,
    output_file: state.outputFile,
    output_offset: state.outputOffset,
    notified: state.notified ? 1 : 0,
    error: state.error ?? null,
    consecutive_failures: state.consecutiveFailures ?? 0,
    circuit_break_reason: state.circuitBreakReason ?? null,
    claimed_by: state.claimedBy ?? null,
    lease_expires_at: state.leaseExpiresAt ?? null,
    metadata: state.metadata ? JSON.stringify(state.metadata) : null,
    updated_at: Date.now(),
  };
}

export function rowToTaskFlowRecord(row: any): TaskFlowRecord {
  return {
    flowId: row.flow_id,
    syncMode: row.sync_mode as TaskFlowSyncMode,
    ownerKey: row.owner_key,
    revision: row.revision,
    status: row.status as TaskFlowStatus,
    goal: row.goal,
    currentStep: row.current_step ?? undefined,
    blockedTaskId: row.blocked_task_id ?? undefined,
    stateJson: row.state_json ? JSON.parse(row.state_json) : undefined,
    waitJson: row.wait_json ? JSON.parse(row.wait_json) : undefined,
    cancelRequestedAt: row.cancel_requested_at ?? undefined,
  };
}

export function taskFlowRecordToRow(
  record: TaskFlowRecord
): Record<string, unknown> {
  return {
    flow_id: record.flowId,
    sync_mode: record.syncMode,
    owner_key: record.ownerKey,
    revision: record.revision,
    status: record.status,
    goal: record.goal,
    current_step: record.currentStep ?? null,
    blocked_task_id: record.blockedTaskId ?? null,
    state_json: record.stateJson ? JSON.stringify(record.stateJson) : null,
    wait_json: record.waitJson ? JSON.stringify(record.waitJson) : null,
    cancel_requested_at: record.cancelRequestedAt ?? null,
  };
}

export function parseJsonStringArrayField(value: unknown): string[] {
  if (typeof value !== 'string' || value.length === 0) return [];
  try {
    const parsed: unknown = JSON.parse(value);
    return Array.isArray(parsed)
      ? parsed.filter((item): item is string => typeof item === 'string')
      : [];
  } catch {
    // @ignore-catch — 非法 JSON 视为空数组（不因历史脏数据阻断任务板读取）
    return [];
  }
}

export function rowToTaskRun(row: any): TaskRun {
  return {
    id: row.id,
    taskId: row.task_id,
    status: row.status,
    startedAt: row.started_at ?? undefined,
    completedAt: row.completed_at ?? undefined,
    output: row.output ?? undefined,
    error: row.error ?? undefined,
  };
}

export function rowToDeliveryRecord(row: any): DeliveryRecord {
  return {
    taskId: row.task_id,
    status: row.status,
    lastAttempt: row.delivered_at ?? row.deliver_at ?? Date.now(),
    attemptCount: row.retry_count ?? 0,
    error: row.error ?? undefined,
  };
}
