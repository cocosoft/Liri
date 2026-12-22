// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * `turn/end` 单写者登记（跨层幂等，2026-11-24 · 前端任务面板治理 · 批次 2）。
 *
 * 背景（真机 `session_mwq5ookl21aa28ea96`）：turn 2 同时出现
 * `turn/end{terminationReason:'awaiting_approval'}` 与 `turn/end{finishReason:'canceled'}`。
 *
 * 机制：管理层 `_writeTurnEnd` 已用中央幂等登记去重，但编排器兜底
 * `finalizeStreamFlow` 只检查**内存布尔** `turnTrace.ended`；一旦 finalize 在写完
 * `turn/end` 之后、置位之前抛错，兜底会再写一条 `canceled` ⇒ 前端把"等待审批"
 * 显示成"生成中断"。
 *
 * 本模块把登记下沉为**叶子模块**（零依赖），管理层的 `ChatEventLogStore` 与编排器兜底
 * 共用同一份登记 ⇒ 同一 turn 的 `turn/end` 恒为 1 条。
 */

const endedTurnsBySession = new Map<string, Set<number>>();

/** 登记某会话的指定 turn 已写 `turn/end`（`turn <= 0` 忽略） */
export function markTurnEnded(sessionId: string, turn: number): void {
  if (turn <= 0) return;
  let set = endedTurnsBySession.get(sessionId);
  if (!set) {
    set = new Set<number>();
    endedTurnsBySession.set(sessionId, set);
  }
  set.add(turn);
}

/** 该会话的指定 turn 是否已写 `turn/end` */
export function hasTurnEnded(sessionId: string, turn: number): boolean {
  return endedTurnsBySession.get(sessionId)?.has(turn) ?? false;
}

/**
 * 2026-12-06（会话 `session_mxbt7dyl9a56812e89`）：**原子占位** turn/end。
 *
 * 背景：原先各写者先 `hasTurnEnded` 再 `await append`，检查与写入之间可被另一写者
 * 插入（真机同一 turn 出现 synthetic `canceled` 与 `no_progress` 两条 end）。
 * 本函数在**同步段**完成「检查 + 占位」（JS 单线程 ⇒ 不会被打断），调用方拿到 true
 * 才允许写；写入失败时用 {@link releaseTurnEndReservation} 归还。
 */
export function tryReserveTurnEnd(sessionId: string, turn: number): boolean {
  if (turn <= 0) return false;
  let set = endedTurnsBySession.get(sessionId);
  if (!set) {
    set = new Set<number>();
    endedTurnsBySession.set(sessionId, set);
  }
  if (set.has(turn)) return false;
  set.add(turn);
  return true;
}

/**
 * 调用方已通过 `tryReserveTurnEnd` 预占终态位时，向 `appendStreamEvent` 透传的选项。
 *
 * `turnEndReservationHeld: true` ⇒ `appendStreamEvent` 不再二次占位（否则必然被判
 * `duplicate-turn-end` 导致 `turn/end` 写不出去）；写入失败也不归还占位，由调用方处理。
 */
export interface TurnEndAppendOptions {
  turnEndReservationHeld?: boolean;
  /** P1-3：本次事件的执行作用域；旧代次提交由事件追加边界拒绝 */
  executionScope?: import('./manager/sessionExecutionScope').SessionExecutionScope;
}

/** 占位后写入失败 ⇒ 归还，允许后续写者补写终态。 */
export function releaseTurnEndReservation(
  sessionId: string,
  turn: number
): void {
  endedTurnsBySession.get(sessionId)?.delete(turn);
}

/** 清空登记（仅测试用；生产无需重置——进程内单次运行） */
export function __resetTurnEndRegistry(): void {
  endedTurnsBySession.clear();
  suspendedTurnsBySession.clear();
  resumingSessions.clear();
}

// ─── L5（2026-12-12）：跨挂起回合的「挂起中」登记 ──────────────────────────────
//
// 与 `turn/end` 登记**互斥**：挂起轮不写 `turn/end`，因此不能占用"已闭合"位（否则
// 续跑真正收尾时会被 `tryReserveTurnEnd` 判重复而写不出终态）。这里单独一份集合，
// 供兜底写者（编排器 `finalizeStreamFlow` 的中止补齐）判断"这一轮是挂起，不是中断"。

const suspendedTurnsBySession = new Map<string, Set<number>>();

/** 登记某会话的指定 turn 已挂起（等待用户操作；`turn <= 0` 忽略） */
export function markTurnSuspended(sessionId: string, turn: number): void {
  if (turn <= 0) return;
  let set = suspendedTurnsBySession.get(sessionId);
  if (!set) {
    set = new Set<number>();
    suspendedTurnsBySession.set(sessionId, set);
  }
  set.add(turn);
}

/** 该会话的指定 turn 是否处于挂起中（尚未真正收尾） */
export function hasTurnSuspended(sessionId: string, turn: number): boolean {
  return suspendedTurnsBySession.get(sessionId)?.has(turn) ?? false;
}

/** 续跑接管该 turn ⇒ 摘掉挂起标记（此后由真正的 `turn/end` 收尾） */
export function clearTurnSuspended(sessionId: string, turn: number): void {
  suspendedTurnsBySession.get(sessionId)?.delete(turn);
}

/** 该会话当前挂起中的 turn 号（多个时取最大；无 ⇒ null） */
export function findSuspendedTurn(sessionId: string): number | null {
  const set = suspendedTurnsBySession.get(sessionId);
  if (!set || set.size === 0) return null;
  let max = 0;
  for (const turn of set) max = Math.max(max, turn);
  return max > 0 ? max : null;
}

// ─── P0-1（2026-12-20）：续跑在飞登记 ─────────────────────────────────────────
//
// 审批批准后 `inbox` 状态先变为 `replied`，续跑再异步启动；续跑入口会调用
// `getOrLoadSession()`，其内部触发的孤儿审批收割器若把这个 `replied` 占位当成
// 「批准后未续跑」的历史孤儿，就会在真实工具执行前补写假的最终 `tool/result` +
// `abandoned`/`turn/end{canceled}`，并把 toolCallId 登记为已落盘终态 ⇒ 真实结果被
// 幂等过滤。这里登记「续跑在飞」，供收割器跳过该会话（本进程内有效）。

const resumingSessions = new Set<string>();

/** 标记该会话正在续跑（审批后续跑 / 检查点恢复） */
export function markSessionResuming(sessionId: string): void {
  if (sessionId) resumingSessions.add(sessionId);
}

/** 续跑结束（任意出口）⇒ 摘除在飞标记 */
export function clearSessionResuming(sessionId: string): void {
  resumingSessions.delete(sessionId);
}

/** 该会话当前是否有续跑在飞 */
export function isSessionResuming(sessionId: string): boolean {
  return resumingSessions.has(sessionId);
}

/** SESS-09（2026-12-20）：会话删除时清理该会话的全部进程内登记（ID 复用时不串状态） */
export function clearSessionTurnEndState(sessionId: string): void {
  endedTurnsBySession.delete(sessionId);
  suspendedTurnsBySession.delete(sessionId);
  resumingSessions.delete(sessionId);
}
