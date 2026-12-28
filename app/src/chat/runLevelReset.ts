// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * run 级读数 / 观测队列复位（2026-12-11，R04-001 行数拆分）
 *
 * **为什么需要**：`ReActToolLoop` 的宿主状态里有一批"本段 run 的读数"（轮次计数、完成台账、
 * 压缩计数、收尾总结、待消费 todo 队列）。生产路径每条消息新建实例
 * （`createChatAgentLoop`），它们天然从零起步；但 batch / 续跑缓存会**复用实例**，
 * 残留的值每一处都有具体后果：
 *
 * - `toolTurnCount` ⇒ `beforeReasoning` 的 `=== 0` 判据失效（用户新消息的旧任务清理被静默跳过），
 *   且与 `budgetBaseline` 相加使"任务累计消耗"把上一段重算一遍；
 * - `completedToolNames` ⇒ 纯只读判定把上一段的读类工具算进本段（长任务信号误判）；
 * - `completedToolCallIds` / `totalCompletedToolCount` ⇒ todo 证据校验可引用上一段的调用 id
 *   当"本段已验证"；
 * - `loopDetected` ⇒ `reason()` 首轮直接返回空（**零轮收尾**，日志还显示轮次耗尽）；
 * - `pendingTodos` ⇒ 新 run 的转换层吐出上一段的 todo chunk；
 * - 压缩计数 ⇒ `isCompactionStalled()` 在低占用新 run 上误判"压不动且吃紧"；
 * - `maxIterationsSummary` ⇒ 本段总结请求失败时原样复用上一段总结当收尾正文。
 *
 * 归零**不等于丢弃**：同任务续跑所需的基线由 `ToolTurnBudget._initToolTurnBudget()` 从
 * `session.metadata` 回填（判据与 todo 扩容快照同源）。
 */

/** 需要复位的可写读数（结构化最小面，避免本模块依赖宿主类） */
export interface RunLevelReadings {
  toolTurnCount: number;
  llmCallCount: number;
  completedToolNames: string[];
  totalCompletedToolCount: number;
  completedToolCallIds: string[];
  loopDetected: unknown;
  pendingTodos: unknown[];
  consecutiveCompactNoEffect: number;
  lastCompactRatio?: number;
  hasExternalFetchActivity?: boolean;
  maxIterationsSummary?: string;
  /** S4/B2：本次"连续压缩 no_effect"是否已告知过用户（同一连击只告知一次） */
  noEffectNoticeEmitted?: boolean;
  /** 上一次周期性检查点所在工具轮次（同轮重入不重复落盘） */
  lastPeriodicCheckpointTurn?: number;
  /** P0-1（issue #1816）：上一次注入计量表的工具轮次（同轮重入不重复注入） */
  lastMeterTurn?: number;
}

export function resetRunLevelReadings(state: RunLevelReadings): void {
  state.toolTurnCount = 0;
  state.llmCallCount = 0;
  state.completedToolNames = [];
  state.totalCompletedToolCount = 0;
  state.completedToolCallIds = [];
  state.loopDetected = null;
  state.pendingTodos = [];
  state.consecutiveCompactNoEffect = 0;
  state.lastCompactRatio = undefined;
  state.hasExternalFetchActivity = undefined;
  state.maxIterationsSummary = undefined;
  state.noEffectNoticeEmitted = false;
  state.lastPeriodicCheckpointTurn = undefined;
  state.lastMeterTurn = undefined;
}
