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
  LOOP_OUTCOME_FAILED,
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
 * 「未完成但可续」的终止原因 ⇒ `stop`（2026-12-11 用户裁定，方案 A）：
 * 轮次上限、环境阻塞、无进展熔断都已有可见提示（`terminationNotice`），回合本身是正常收尾，
 * 不应再以 `tool_use`（仍在等工具）或 `error`（失败）表达。
 *
 * `no_progress`（C3 口径统一，2026-12-11）：facet 已改 `incomplete + resumable`（见
 * `loopFacets` 同名条目），此处显式列出而不依赖 `stopReason` 兜底 —— 各写入点传的
 * `stopReason` 不统一，兜底分支会把 `length` 之类判成 `error`，口径会再次裂开。
 */
const RESUMABLE_INCOMPLETE_TURN_REASONS: ReadonlySet<string> = new Set([
  'max_turns',
  'environment_blocked',
  'no_progress',
]);

/**
 * **唯一判定点**：`terminationReason`（主循环为何停下）+ `stopReason`（粗粒度停止原因）
 * → `turn/end.finishReason`。所有写入点（流式收尾 / 非工具轮 / 续跑 / TAOR / PDCA）都必须走这里。
 *
 * 为什么必须唯一：真机全库 904 条 `turn/end` 里 112 条自相矛盾（`stop|awaiting_approval`、
 * `tool_use|exploration_fatigue`、`tool_use|reasoning_error` …），根因是 5 个写入点各写一套三元。
 *
 * 口径（2026-12-11 方案 A）：
 * 1. `awaiting_approval` ⇒ `tool_use`（调用级挂起，不是失败）；
 * 2. 中止 facet（`aborted` / `system_aborted` …）⇒ `canceled`；
 * 3. 强制收敛（`CONVERGED_TURN_REASONS`）⇒ `stop`（主动收尾且已交付总结，可续）；
 * 4. 失败 facet（`reasoning_error` / `circuit_breaker` …）⇒ `error`；
 * 5. 其余带原因的未完成（`max_turns` / `environment_blocked` / `no_progress` …）⇒ `stop`（可续收尾）；
 * 6. 无终止原因 ⇒ 看 `stopReason`：正常/缺省 ⇒ 有最终工具调用 `tool_use`、否则 `stop`；
 *    `aborted` ⇒ `canceled`；其余（`length` 等）⇒ `error`。
 */
export function decideTurnEnd(facts: {
  terminationReason?: string;
  stopReason?: string;
  hasFinalToolCalls?: boolean;
}): TurnFinishReason {
  const reason = facts.terminationReason;
  if (reason === TRANSIENT_AWAITING_APPROVAL) {
    return TURN_FINISH_REASONS.toolUse;
  }
  const outcome = reason
    ? facetForTerminationReason(reason).outcome
    : undefined;
  if (outcome === LOOP_OUTCOME_ABORTED) return TURN_FINISH_REASONS.canceled;
  if (reason && CONVERGED_TURN_REASONS.has(reason)) {
    return TURN_FINISH_REASONS.stop;
  }
  if (outcome === LOOP_OUTCOME_FAILED) return TURN_FINISH_REASONS.error;
  // 6. 用户裁定的「未完成但可续」两类原因 ⇒ stop（其余带原因者继续按 `stopReason` 兜底判失败）
  if (reason && RESUMABLE_INCOMPLETE_TURN_REASONS.has(reason)) {
    return TURN_FINISH_REASONS.stop;
  }
  switch (facts.stopReason) {
    case undefined:
    case '':
    case 'completed':
    case 'stop':
      return facts.hasFinalToolCalls
        ? TURN_FINISH_REASONS.toolUse
        : TURN_FINISH_REASONS.stop;
    case 'aborted':
      return TURN_FINISH_REASONS.canceled;
    default:
      return TURN_FINISH_REASONS.error;
  }
}

/**
 * 兼容旧签名（`stopReason, terminationReason`）—— 内部走同一判定点，禁止在此再写一套规则。
 */
export function resolveTurnFinishReason(
  stopReason?: string,
  terminationReason?: string
): TurnFinishReason {
  return decideTurnEnd({ stopReason, terminationReason });
}
