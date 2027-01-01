import type { TransitionRules } from '@openliri/infra/state/engine/types';

/**
 * 阶段状态（StageOrchestrator 阶段链）—— 2027-01-02 起从 StageOrchestrator 抽出，
 * 供状态机目录/测试轻量载入（不依赖编排器重模块）。
 */
export type StageStatus =
  | 'pending'
  | 'running'
  | 'awaiting_approval'
  | 'completed'
  | 'failed';

/**
 * 阶段状态转移规则表（唯一转移事实源）。
 *
 * `pending → running → awaiting_approval/completed/failed`；
 * 交付阶段为合成阶段可 `pending → completed`；`failed` 可重试回 `running`；
 * `resumeAfterAbort` 把半途 `running` 回落 `pending`；`completed` 为终态（不再重跑）。
 */
export const STAGE_STATUS_TRANSITIONS: TransitionRules<StageStatus> = {
  pending: ['running', 'completed'],
  running: ['pending', 'awaiting_approval', 'completed', 'failed'],
  awaiting_approval: ['completed', 'running', 'failed'],
  completed: [],
  failed: ['running', 'pending'],
};
