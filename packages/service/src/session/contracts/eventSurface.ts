/**
 * 阶段 P1（2026-12-22）：会话事件 surface / log-only 分类（冻结契约）。
 *
 * - `surface`：参与消息面（Message/Blocks/finishReason）派生的用户可见事件；
 * - `log-only`：审计、遥测、控制与模型输入快照等——可重建但不再投影成消息面。
 *
 * 分类表与 `LiriEventType` 通过 `satisfies` 强制穷尽：新增事件类型漏登记即编译失败。
 */
import type { LiriEventType } from '../types/events';

export const EVENT_SURFACE_CLASS = {
  surface: 'surface',
  logOnly: 'log-only',
} as const;

export type EventSurfaceClass =
  (typeof EVENT_SURFACE_CLASS)[keyof typeof EVENT_SURFACE_CLASS];

export const SESSION_EVENT_SURFACE = {
  'turn/start': 'surface',
  'turn/end': 'surface',
  'turn/quality': 'log-only',
  'route/decision': 'log-only',
  'plan/artifact': 'log-only',
  'session/work_mode_changed': 'log-only',
  'user/message': 'surface',
  'assistant/thinking': 'surface',
  'assistant/text': 'surface',
  'assistant/text-batch': 'surface',
  'assistant/tool_call': 'surface',
  'tool/result': 'surface',
  'tool/canceled': 'surface',
  'assistant/status': 'surface',
  'assistant/question': 'surface',
  'assistant/todo': 'surface',
  'assistant/doc_workflow': 'surface',
  'assistant/pdca_workflow': 'surface',
  'assistant/workflow_run_start': 'surface',
  'assistant/workflow_step_start': 'surface',
  'assistant/workflow_step_end': 'surface',
  'assistant/workflow_run_end': 'surface',
  'assistant/truncation': 'surface',
  'assistant/code_run': 'surface',
  'assistant/deliverable': 'surface',
  'assistant/diff': 'surface',
  'context/compaction': 'surface',
  'context/summary': 'log-only',
  'context/steering': 'log-only',
  'context/meter': 'log-only',
  'context/model-input': 'log-only',
  'context/image-offload': 'log-only',
  'session/summary': 'log-only',
  'system/error': 'log-only',
  'system/warning': 'log-only',
  'system/info': 'log-only',
  'metric/timing': 'log-only',
  'channel/connect': 'log-only',
  'channel/disconnect': 'log-only',
  'channel/message': 'log-only',
  'request/start': 'log-only',
  'request/end': 'log-only',
  'goal/created': 'log-only',
  'goal/updated': 'log-only',
  'goal/status_changed': 'log-only',
  'goal/injected': 'log-only',
  'goal/deviation': 'log-only',
  'validation/injected': 'log-only',
  'validation/output_guard_applied': 'log-only',
  'agent/recovery': 'log-only',
  'session/start': 'log-only',
  'session/end': 'log-only',
  'session/wake': 'log-only',
  'evolution/applied': 'log-only',
  'session/title': 'log-only',
  'session/workspace_changed': 'log-only',
  'session/suspension': 'log-only',
  'session/message_projection': 'log-only',
  'pattern/decision': 'log-only',
  'execution/status_changed': 'log-only',
  'execution/recovery': 'log-only',
  'execution/prepared': 'log-only',
  'execution/ownership_decision': 'log-only',
  'approval/requested': 'log-only',
  'approval/presented': 'log-only',
  'approval/decided': 'log-only',
  'approval/recorded': 'log-only',
  'permission/auto_allowed': 'log-only',
  'state/transition': 'log-only',
} as const satisfies Record<LiriEventType, EventSurfaceClass>;

export function isMessageSurfaceEvent(type: LiriEventType): boolean {
  return SESSION_EVENT_SURFACE[type] === EVENT_SURFACE_CLASS.surface;
}

export function isLogOnlyEvent(type: LiriEventType): boolean {
  return SESSION_EVENT_SURFACE[type] === EVENT_SURFACE_CLASS.logOnly;
}
