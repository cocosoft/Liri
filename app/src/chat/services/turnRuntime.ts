// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * TurnRuntime —— 回合边界（turn/start · turn/end）的最小共享实现（2026-12-06，P1）。
 *
 * 背景（真机 `session_mxaxhbevc6e723c708`）：四条执行路径（stream / send / TAOR / PDCA）
 * 各自手写 turn 事件，出现两类偏差：
 *   ① **非流式 TAOR 完全不写** ⇒ 整轮工具活动没有 turn 归属，回放无 `finishReason`；
 *   ② 编号/收尾口径各自实现，容易漂移。
 *
 * 本模块只收敛"写事件"这一件事，不改各路径的编排逻辑；`turn` 编号统一取
 * 「事件日志最大 turn + 1」（与 `streamMessageTurnStart` / `streamResume` 同口径）。
 * 写入失败不阻断主流程（CS03），由调用方按返回值决定是否记录。
 */

import type { LiriEvent } from '@modules/session/types/events';
import type { LiriEventMap } from '@modules/session/types/eventPayloads';
// `awaiting_approval` 的唯一事实源（状态词汇棘轮：禁止裸字面量）
import { TRANSIENT_AWAITING_APPROVAL } from './ToolExecutionService';
// 2026-12-11：强制收敛原因码的唯一事实源（与收尾文案/会话状态共用）
import { CONVERGED_TURN_REASONS } from '../terminationOutput';
// 2026-12-11（口径统一）：中止判据取 `loopFacets` 的结果语义（与 `loop_runs` / 流式收尾同表），
// 不再只认 stopReason 字面量 —— 否则 `system_aborted` 会因 stopReason 仍是 `completed` 而记成正常完成。
import {
  facetForTerminationReason,
  LOOP_OUTCOME_ABORTED,
} from '@openliri/infra/system/loopFacets';

/**
 * `turn/end.finishReason` 的运行时常量（值与 `LiriEventMap['turn/end']` 的类型联合同源）。
 * 供各执行路径复用，避免在多个文件重复裸写状态词。
 */
export const TURN_FINISH_REASONS = {
  stop: 'stop',
  toolUse: 'tool_use',
  error: 'error',
  canceled: 'canceled',
} as const;

/** 本模块需要的最小宿主面（`ChatManager` / 测试替身均可满足） */
export interface TurnRuntimeHost {
  appendStreamEvent(
    sessionId: string,
    event: LiriEvent
  ): Promise<{ ok: boolean; reason?: string; tailSeq: number }>;
  getStreamMaxTurn(sessionId: string): Promise<number>;
}

export type TurnFinishReason = NonNullable<
  LiriEventMap['turn/end']['finishReason']
>;

export interface TurnHandle {
  /** 已分配的 turn 编号；`started=false` 时无意义 */
  turn: number;
  /** turn/start 是否成功落盘（失败时 `endTurn` 为 no-op） */
  started: boolean;
}

/**
 * 开启新一轮：编号 = 事件日志最大 turn + 1。
 * 失败不阻断（返回 `started=false`）。
 */
export async function beginTurn(
  host: TurnRuntimeHost,
  sessionId: string
): Promise<TurnHandle> {
  try {
    const turn = (await host.getStreamMaxTurn(sessionId)) + 1;
    const result = await host.appendStreamEvent(sessionId, {
      type: 'turn/start',
      schemaVersion: 1,
      seq: 0,
      time: Date.now(),
      sessionId,
      data: { turn },
    });
    return result.ok ? { turn, started: true } : { turn: 0, started: false };
  } catch {
    // @ignore-catch — turn 边界是时序元数据，写入失败不阻断执行（CS03）
    return { turn: 0, started: false };
  }
}

export interface TurnEndInfo {
  finishReason: TurnFinishReason;
  /** 主循环终止判定（与 `finishReason` 语义不同，见 `turn/end` 载荷注释） */
  terminationReason?: string;
  /** R-08：失败归因码（仅失败时） */
  errorCode?: string;
  /** 错误信息（仅失败时） */
  error?: string;
}

/** 闭合本轮：`started=false` 时 no-op；写入失败不阻断（CS03）。 */
export async function endTurn(
  host: TurnRuntimeHost,
  sessionId: string,
  handle: TurnHandle,
  info: TurnEndInfo
): Promise<void> {
  if (!handle.started || handle.turn <= 0) return;
  try {
    await host.appendStreamEvent(sessionId, {
      type: 'turn/end',
      schemaVersion: 1,
      seq: 0,
      time: Date.now(),
      sessionId,
      data: {
        turn: handle.turn,
        finishReason: info.finishReason,
        ...(info.terminationReason
          ? { terminationReason: info.terminationReason }
          : {}),
        ...(info.errorCode ? { errorCode: info.errorCode } : {}),
        ...(info.error ? { error: info.error } : {}),
      },
    });
  } catch {
    // @ignore-catch — 同上
  }
}

/**
 * 非流式/TAOR 的 `stopReason + terminationReason` → `turn/end.finishReason`。
 *
 * 口径：
 * - `awaiting_approval` ⇒ `tool_use`（本轮以"等待审批"收尾，不是错误）；
 * - **强制收敛**（`CONVERGED_TURN_REASONS`）⇒ `stop`（2026-12-11：主动收尾且已交付总结；
 *   TAOR 的 `onMaxIterations()` 会把 stopReason 置 `max_turns`，不先判会把收敛记成 `error`，
 *   与 `loop_converged` / 会话状态 `paused` / 前端「收敛」提示三处口径矛盾）；
 * - `aborted` ⇒ `canceled`（用户/会话中止；具体归因由 `terminationReason` 承载）；
 *   中止判据优先取 `terminationReason` 的 facet（覆盖 `system_aborted`），
 *   其次才看粗粒度 `stopReason`（调用方未传原因时的兜底）；
 * - 其余非 `completed` 的停止原因（轮次上限/预算/熔断/守卫）⇒ `error`；
 * - 正常完成 ⇒ `stop`。
 */
export function resolveTurnFinishReason(
  stopReason?: string,
  terminationReason?: string
): TurnFinishReason {
  if (terminationReason === TRANSIENT_AWAITING_APPROVAL) {
    return TURN_FINISH_REASONS.toolUse;
  }
  if (terminationReason && CONVERGED_TURN_REASONS.has(terminationReason)) {
    return TURN_FINISH_REASONS.stop;
  }
  if (
    terminationReason &&
    facetForTerminationReason(terminationReason).outcome ===
      LOOP_OUTCOME_ABORTED
  ) {
    return TURN_FINISH_REASONS.canceled;
  }
  switch (stopReason) {
    case undefined:
    case '':
    case 'completed':
      return TURN_FINISH_REASONS.stop;
    case 'aborted':
      return TURN_FINISH_REASONS.canceled;
    default:
      return TURN_FINISH_REASONS.error;
  }
}
