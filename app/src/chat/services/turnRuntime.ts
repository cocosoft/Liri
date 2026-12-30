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
import type { EventLogQuery } from '@modules/session';
import type { LiriEventMap } from '@modules/session/types/eventPayloads';
// 2026-12-11（口径统一）：原因 → (会话状态, turn/end 词) 的唯一表（语义取 `loopFacets`，
// 与 `loop_runs` / 会话状态收敛同表）；本文件不再自建原因清单或 facet 分支。
import { resolveTurnDisposition } from '../terminationOutput';
// L5（2026-12-12）：挂起轮不写 turn/end（跨挂起回合）—— 判定与登记都取自既有单点
import { DataSessionStatus } from '@modules/session/types/session.js';
import { markTurnSuspended } from '../turnEndRegistry';
// P0-1 / B15（2026-12-15）：新回合前收口旧未闭合/挂起轮（与流式入口共用同一守卫）
import {
  closeSupersededTurnsBeforeNewTurn,
  type TurnBeginSource,
} from './turnOwnership';
import { assertCriticalEventWritten } from './criticalEventBarrier';
import { getLogger } from '@openliri/infra/monitoring';

const logger = getLogger('chat:turnRuntime');

/**
 * #1865：同一会话的 beginTurn 串行化，避免并发调用同时读到同一 maxTurn 并复用 turn 号
 * （真机 session_my87is029c1593f7bd：聊天流与 PDCA 接管并发 beginTurn 拿到同一 turn 4，
 * 后写者 turn/end 被判 duplicate-turn-end）。
 */
const beginTurnQueues = new Map<string, Promise<unknown>>();

async function withSessionBeginTurnLock<T>(
  sessionId: string,
  fn: () => Promise<T>
): Promise<T> {
  const previous = (beginTurnQueues.get(sessionId) ?? Promise.resolve()).catch(
    () => {}
  );
  const run = previous.then(fn);
  const settled = run.then(
    () => undefined,
    () => undefined
  );
  beginTurnQueues.set(sessionId, settled);
  try {
    return await run;
  } finally {
    if (beginTurnQueues.get(sessionId) === settled) {
      beginTurnQueues.delete(sessionId);
    }
  }
}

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
  /** P0-1：事件读取面（缺省 ⇒ 旧测试替身跳过回合所有权守卫） */
  readSessionEvents?(
    sessionId: string,
    query: EventLogQuery
  ): Promise<LiriEvent[]>;
}

export type TurnFinishReason = NonNullable<
  LiriEventMap['turn/end']['finishReason']
>;

/**
 * `stopReason`（粗粒度停止原因）的规范字面量（2026-12-11，P2-S1）。
 *
 * 供**写入侧**引用（如中止补齐），避免把裸状态词散落到新的扫描点
 * （`lint:state-ratchet`）；值域与 `decideTurnEnd` 的兜底分支一致。
 */
export const TURN_STOP_REASONS = {
  /** 用户/消费方提前关闭（切会话、关页、断连） */
  aborted: 'aborted',
  /** 正常跑完 */
  completed: 'completed',
} as const;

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
  sessionId: string,
  source?: TurnBeginSource
): Promise<TurnHandle> {
  return withSessionBeginTurnLock(sessionId, async () => {
    try {
      // P0-1：先收口旧未闭合/挂起轮；失败则拒绝分配新编号（fail-closed）
      const readSessionEvents = host.readSessionEvents;
      if (typeof readSessionEvents === 'function') {
        const superseded = await closeSupersededTurnsBeforeNewTurn({
          sessionId,
          ...(source ? { source } : {}),
          readEvents: (query) => readSessionEvents(sessionId, query),
          appendEvent: (event) => host.appendStreamEvent(sessionId, event),
        });
        if (superseded.failedTurns.length > 0)
          return { turn: 0, started: false };
      }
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
  });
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
  // L5（2026-12-12，INV-EC-C3 字面口径）：**挂起轮不写 `turn/end`** —— 回合跨挂起保持
  // 未闭合，批准后的续跑接管同一 turn（`streamResume`），真正跑完才写唯一一条 `turn/end`。
  // 判定读**唯一表**（`resolveTurnDisposition`），不在此处新写原因字面量；
  // `REQUIRES_ACTION` 只由「等待审批」映射而来（见 `terminationOutput`）。
  const disposition = resolveTurnDisposition(info.terminationReason);
  if (disposition?.sessionStatus === DataSessionStatus.REQUIRES_ACTION) {
    const appended = await host.appendStreamEvent(sessionId, {
      type: 'session/suspension',
      seq: 0,
      time: Date.now(),
      sessionId,
      data: {
        phase: 'suspended',
        turn: handle.turn,
        // L5 补：回合级终态随事件走（刷新/回放的服务端派生据此还原状态）
        ...(info.terminationReason
          ? { terminationReason: info.terminationReason }
          : {}),
      },
    });
    assertCriticalEventWritten(appended, sessionId, 'session/suspension');
    markTurnSuspended(sessionId, handle.turn);
    return;
  }
  const appended = await host.appendStreamEvent(sessionId, {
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
  // #1865：并发/旧轮已被其它写者闭合 ⇒ duplicate-turn-end 视为幂等已闭合，不重复抛错；
  // 其它写入失败仍按 P1-9 交给 assertCriticalEventWritten 上抛。
  if (!appended.ok && appended.reason === 'duplicate-turn-end') {
    logger.info('endTurn: turn/end 已由其它写者闭合，跳过重复写入', {
      sessionId,
      turn: handle.turn,
    });
    return;
  }
  assertCriticalEventWritten(appended, sessionId, 'turn/end');
}

/**
 * **唯一判定点**：`terminationReason`（主循环为何停下）+ `stopReason`（粗粒度停止原因）
 * → `turn/end.finishReason`。所有写入点（流式收尾 / 非工具轮 / 续跑 / TAOR / PDCA）都必须走这里。
 *
 * 为什么必须唯一：真机全库 904 条 `turn/end` 里 112 条自相矛盾（`stop|awaiting_approval`、
 * `tool_use|exploration_fatigue`、`tool_use|reasoning_error` …），根因是 5 个写入点各写一套三元。
 *
 * P1-C4（2026-12-11，用户裁定）：原因分支不再在本文件手写，统一读
 * `terminationOutput.resolveTurnDisposition`（语义取 `loopFacets`，与 `loop_runs` 台账、
 * 会话状态收敛同一张表）：
 * 1. 等审批 ⇒ `tool_use`（调用级挂起，不是失败）；
 * 2. 中止 facet（`aborted` / `system_aborted` …）⇒ `canceled`；
 * 3. 失败 facet（`error` / `reasoning_error` / `circuit_breaker` / 未登记原因 …）⇒ `error`；
 * 4. 其余（成功 / 未完成 / 等待型暂停，含**全部 `resumable` 的未完成原因**）⇒ `stop`
 *    —— 这类收尾都有可见提示（`terminationNotice`），不以 `error` 表达；
 *    例外：正常完成且 provider 末次响应仍带 tool_calls ⇒ `tool_use`（回合本应继续）。
 *
 * 无终止原因时才看 `stopReason`：正常/缺省 ⇒ 有最终工具调用 `tool_use`、否则 `stop`；
 * `aborted` ⇒ `canceled`；其余（`length` 等 provider 词）⇒ `error`。
 */
export function decideTurnEnd(facts: {
  terminationReason?: string;
  stopReason?: string;
  hasFinalToolCalls?: boolean;
}): TurnFinishReason {
  // 1–4：有原因码 ⇒ 由唯一表给结论（与会话状态收敛读同一张表；工具活动只在"正常完成"时参与）
  const disposition = resolveTurnDisposition(facts.terminationReason, {
    hasFinalToolCalls: facts.hasFinalToolCalls,
  });
  if (disposition) return disposition.finishReason;
  // 5：无原因码 ⇒ 按粗粒度 `stopReason` 兜底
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
