// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * 回合所有权（INV-EC-C1 / C3）：新用户输入到达时，先确认旧回合是否仍未闭合。
 *
 * 背景（真机 `session_mxof4d8dda8faa1a8f`）：挂起轮（等审批）在用户发新消息时被直接绕过，
 * `startStreamTurn` 只做 `max+1` ⇒ 旧轮永久未闭合、与新轮重叠启动，同一会话同时存在多个
 * 活动/悬空回合（本会话 16 start / 14 end、10 次重叠、turn 4 永久悬空）。
 *
 * 本模块是**新回合分配前的唯一守卫**（`startStreamTurn` / `beginTurn` / 续跑新开轮共用）：
 *   1. 读取事件日志中所有「`turn/start` 且无同 turn `turn/end`」的未闭合轮；
 *   2. 按 turn 升序为普通用户输入显式收口：
 *      - 挂起中的轮 ⇒ 写 `session/suspension{phase:'abandoned', reason:'superseded_by_user_input'}`
 *        + 非合成 `turn/end{finishReason:'canceled', terminationReason:'superseded_by_user_input'}`；
 *      - 其它残留未闭合轮 ⇒ 同样补非合成 `turn/end{canceled, superseded_by_user_input}`；
 *      - 清理进程内挂起登记与挂起快照；
 *   3. 任一旧轮收口失败 ⇒ 返回失败列表，调用方必须**拒绝分配新 turn**（fail-closed），
 *      不得以 `max+1` 直接开新轮。
 *
 * 幂等：已写结案 suspension 但缺 `turn/end` 的历史半收口轮只补 `turn/end`，不重复写 suspension。
 */

import { getLogger } from '@openliri/infra/monitoring';
import type { LiriEvent } from '@modules/session/types/events';
import type { EventLogQuery } from '@modules/session';
import { clearTurnSuspended, markTurnEnded } from '../turnEndRegistry';
import { getSessionSuspensionRegistry } from './SessionSuspensionRegistry';

const logger = getLogger('chat:turnOwnership');

/** 普通用户文本取代未闭合/挂起轮的统一归因（结构化字段，禁文案匹配 — CS02） */
export const TURN_SUPERSEDED_BY_USER_INPUT_REASON =
  'superseded_by_user_input' as const;

/**
 * #2622：内部自动接管（PDCA/计划续跑）取代未闭合轮的独立归因。
 *
 * 自动接管发生在父轮已输出完正文、仅剩 `turn/end` 未落盘的时刻；复用
 * `superseded_by_user_input` 会把完整回答标成「用户输入导致中断」（前端显示"回复已中断"），
 * 归因与事实相反。自动接管必须用自己的 reason，且父轮以正常收尾 `stop` 结案。
 */
export const TURN_SUPERSEDED_BY_AUTO_TAKEOVER_REASON =
  'superseded_by_auto_takeover' as const;

/** 新回合来源（`user_input` 默认 / `background` 系统续跑 / `auto_takeover` 自动接管） */
export type TurnBeginSource = 'user_input' | 'background' | 'auto_takeover';

const OWNERSHIP_EVENT_TYPES: LiriEvent['type'][] = [
  'turn/start',
  'turn/end',
  'session/suspension',
];
const OWNERSHIP_READ_BATCH = 10_000;

export interface OpenTurnInfo {
  turn: number;
  open: boolean;
  suspended: boolean;
  suspendedAtCallSeq?: number;
  /** 挂起轮关联的审批卡 id（来自 session/suspension 事件载荷） */
  inboxId?: string;
  /** 挂起轮关联的 toolCallId（来自 session/suspension 事件载荷） */
  toolCallId?: string;
  /** 已有结案 suspension（expired/abandoned）但可能缺 turn/end 的半收口轮 */
  hasCloseoutSuspension: boolean;
  /** 已有结案 suspension 的归因（用于补 turn/end 时保持同源） */
  existingCloseoutReason?: string;
}

export interface TurnOwnershipPorts {
  sessionId: string;
  readEvents(query: EventLogQuery): Promise<LiriEvent[]>;
  appendEvent(
    event: LiriEvent
  ): Promise<{ ok: boolean; reason?: string; tailSeq: number }>;
  /** 作废挂起轮时关闭其仍待处理的审批卡（默认走 InboxManager.expireByIds） */
  expireApprovalCard?: (inboxId: string) => Promise<void>;
  /**
   * 本次新回合的来源：`background`（系统续跑/自唤醒/计划续跑）不得取代挂起轮，
   * 也不得作废其审批卡（默认 `user_input`，保持既有语义）。
   *
   * `auto_takeover`（#2622，PDCA 自动接管轮）：同 `background` 不碰挂起轮，
   * 且对未闭合父轮使用独立归因 `superseded_by_auto_takeover` 并以正常收尾 `stop` 结案
   * （不得复用 `superseded_by_user_input` / `canceled`）。
   */
  source?: TurnBeginSource;
  now?: () => number;
}

/** 默认审批卡作废实现：只把仍 pending 的卡置 expired（已回复/处理中的不动） */
async function defaultExpireApprovalCard(inboxId: string): Promise<void> {
  const { inboxManager } =
    await import('@openliri/service/runtime/InboxManager');
  const expired = await inboxManager.expireByIds([inboxId]);
  if (expired > 0) {
    logger.info('回合所有权：旧挂起轮审批卡已置过期', { inboxId, expired });
  }
}

export interface TurnSupersedeResult {
  /** 成功收口的未闭合轮（按 turn 升序） */
  closedTurns: number[];
  /** 收口失败的轮（调用方应拒绝分配新 turn） */
  failedTurns: number[];
  /** 其中原本处于挂起/已有结案标记的轮 */
  closedSuspendedTurns: number[];
}

/**
 * 从事件流提取所有未闭合轮（纯函数，按 turn 升序）。
 *
 * 判定与 `classifyTurnTail` 同源口径：任何 `turn/end`（含合成）都视为闭合；
 * `session/suspension{suspended}` 标记挂起，`resumed`/`expired`/`abandoned` 清除挂起。
 */
export function findOpenTurns(events: readonly LiriEvent[]): OpenTurnInfo[] {
  const turns = new Map<number, OpenTurnInfo>();
  let currentTurn = 0;
  for (const event of events) {
    const data = (event.data ?? {}) as Record<string, unknown>;
    if (event.type === 'turn/start') {
      const turn = Number(data.turn ?? 0);
      if (!Number.isFinite(turn) || turn <= 0) continue;
      currentTurn = turn;
      turns.set(turn, {
        turn,
        open: true,
        suspended: false,
        hasCloseoutSuspension: false,
      });
    } else if (event.type === 'turn/end') {
      const turn = Number(data.turn ?? currentTurn ?? 0);
      if (!Number.isFinite(turn) || turn <= 0) continue;
      const prev = turns.get(turn);
      if (prev) {
        prev.open = false;
        prev.suspended = false;
      }
    } else if (event.type === 'session/suspension') {
      const turn = Number(data.turn ?? currentTurn ?? 0);
      if (!Number.isFinite(turn) || turn <= 0) continue;
      const prev = turns.get(turn);
      if (!prev) continue;
      const phase = typeof data.phase === 'string' ? data.phase : '';
      if (phase === 'suspended') {
        prev.suspended = true;
        if (
          typeof data.suspendedAtCallSeq === 'number' &&
          data.suspendedAtCallSeq > 0
        ) {
          prev.suspendedAtCallSeq = data.suspendedAtCallSeq;
        }
        if (typeof data.inboxId === 'string' && data.inboxId) {
          prev.inboxId = data.inboxId;
        }
        if (typeof data.toolCallId === 'string' && data.toolCallId) {
          prev.toolCallId = data.toolCallId;
        }
      } else if (phase === 'resumed') {
        prev.suspended = false;
      } else if (phase === 'expired' || phase === 'abandoned') {
        prev.suspended = false;
        prev.hasCloseoutSuspension = true;
        if (typeof data.inboxId === 'string' && data.inboxId) {
          prev.inboxId = data.inboxId;
        }
        if (typeof data.toolCallId === 'string' && data.toolCallId) {
          prev.toolCallId = data.toolCallId;
        }
        if (typeof data.reason === 'string' && data.reason) {
          prev.existingCloseoutReason = data.reason;
        } else if (phase === 'expired') {
          prev.existingCloseoutReason = 'approval_expired';
        } else {
          prev.existingCloseoutReason = 'abandoned';
        }
      }
    }
  }
  return [...turns.values()]
    .filter((t) => t.open)
    .sort((a, b) => a.turn - b.turn);
}

async function readOwnershipEvents(
  ports: TurnOwnershipPorts
): Promise<LiriEvent[]> {
  const all: LiriEvent[] = [];
  let fromSeq = 1;
  for (;;) {
    const batch = await ports.readEvents({
      fromSeq,
      types: OWNERSHIP_EVENT_TYPES,
      limit: OWNERSHIP_READ_BATCH,
    });
    if (batch.length === 0) break;
    all.push(...batch);
    if (batch.length < OWNERSHIP_READ_BATCH) break;
    const lastSeq = batch[batch.length - 1]?.seq;
    const next = typeof lastSeq === 'number' && lastSeq > 0 ? lastSeq + 1 : 0;
    if (next <= fromSeq) break;
    fromSeq = next;
  }
  return all;
}

/**
 * 新回合分配前收口所有未闭合轮（普通用户文本/新执行入口共用）。
 */
export async function closeSupersededTurnsBeforeNewTurn(
  ports: TurnOwnershipPorts
): Promise<TurnSupersedeResult> {
  const events = await readOwnershipEvents(ports);
  const openTurns = findOpenTurns(events);
  const result: TurnSupersedeResult = {
    closedTurns: [],
    failedTurns: [],
    closedSuspendedTurns: [],
  };
  if (openTurns.length === 0) return result;

  // 后台来源在挂起轮（等审批）存在时不得收口/取代旧轮 —— 返回 failedTurns 让调用方
  // fail-closed 拒绝分配新 turn（审批等待是会话级闸门，不是"可被自动续跑顶掉"的状态）。
  if (ports.source === 'background' || ports.source === 'auto_takeover') {
    const suspendedTurns = openTurns.filter((t) => t.suspended);
    if (suspendedTurns.length > 0) {
      logger.warn('回合所有权：后台来源遇到挂起轮，拒绝取代', {
        sessionId: ports.sessionId,
        suspendedTurns: suspendedTurns.map((t) => t.turn),
      });
      return {
        closedTurns: [],
        failedTurns: suspendedTurns.map((t) => t.turn),
        closedSuspendedTurns: [],
      };
    }
  }

  const isAutoTakeover = ports.source === 'auto_takeover';
  const now = ports.now ?? Date.now;
  for (const turnInfo of openTurns) {
    const closeReason =
      turnInfo.existingCloseoutReason ??
      (isAutoTakeover
        ? TURN_SUPERSEDED_BY_AUTO_TAKEOVER_REASON
        : TURN_SUPERSEDED_BY_USER_INPUT_REASON);
    // #2622：自动接管收口父轮不得写 canceled（父轮正文已完整输出，取消是假象）；
    // 其它既有结案归因（如 approval_expired）仍按 canceled 收口。
    const autoTakeoverNormalClose =
      isAutoTakeover && turnInfo.existingCloseoutReason === undefined;
    const needsSuspensionCloseout =
      turnInfo.suspended && !turnInfo.hasCloseoutSuspension;
    if (needsSuspensionCloseout) {
      const suspension = await ports.appendEvent({
        type: 'session/suspension',
        seq: 0,
        time: now(),
        sessionId: ports.sessionId,
        data: {
          phase: 'abandoned',
          turn: turnInfo.turn,
          reason: closeReason,
          terminationReason: closeReason,
          ...(turnInfo.suspendedAtCallSeq
            ? { suspendedAtCallSeq: turnInfo.suspendedAtCallSeq }
            : {}),
          ...(turnInfo.inboxId ? { inboxId: turnInfo.inboxId } : {}),
          ...(turnInfo.toolCallId ? { toolCallId: turnInfo.toolCallId } : {}),
        },
      });
      if (!suspension.ok) {
        logger.warn('回合所有权：旧挂起轮写 abandoned 结案失败', {
          sessionId: ports.sessionId,
          turn: turnInfo.turn,
          reason: suspension.reason,
        });
        result.failedTurns.push(turnInfo.turn);
        continue;
      }
    }

    const turnEnd = await ports.appendEvent({
      type: 'turn/end',
      seq: 0,
      time: now(),
      sessionId: ports.sessionId,
      data: {
        turn: turnInfo.turn,
        finishReason: autoTakeoverNormalClose ? 'stop' : 'canceled',
        terminationReason: closeReason,
      },
    });
    if (!turnEnd.ok && turnEnd.reason !== 'duplicate-turn-end') {
      logger.warn('回合所有权：旧未闭合轮补 turn/end 失败', {
        sessionId: ports.sessionId,
        turn: turnInfo.turn,
        reason: turnEnd.reason,
      });
      result.failedTurns.push(turnInfo.turn);
      continue;
    }
    clearTurnSuspended(ports.sessionId, turnInfo.turn);
    markTurnEnded(ports.sessionId, turnInfo.turn);
    result.closedTurns.push(turnInfo.turn);
    if (turnInfo.suspended || turnInfo.hasCloseoutSuspension) {
      result.closedSuspendedTurns.push(turnInfo.turn);
      // 2026-12-21：旧挂起轮被新输入取代后，其待审批卡必须同步作废 ——
      // 否则用户稍后点「批准」会触发续跑找不到已闭合回合，最终被孤儿收割器
      // 写成「审批已通过，但续跑未发生」（真机 session_mxwgk0nxb19b04f959）。
      if (turnInfo.inboxId) {
        try {
          await (ports.expireApprovalCard ?? defaultExpireApprovalCard)(
            turnInfo.inboxId
          );
        } catch (e) {
          // @ignore-catch — 审批卡作废失败不阻断回合收口（孤儿收割器会兜底结案）
          logger.warn('回合所有权：旧挂起轮审批卡作废失败', {
            sessionId: ports.sessionId,
            turn: turnInfo.turn,
            inboxId: turnInfo.inboxId,
            error: e instanceof Error ? e.message : String(e),
          });
        }
      }
    }
  }

  if (result.closedSuspendedTurns.length > 0) {
    // 旧挂起快照/挂起点 seq 已作废：避免下次续跑误取旧轮上下文
    getSessionSuspensionRegistry().clear(ports.sessionId);
  }
  if (result.closedTurns.length > 0 || result.failedTurns.length > 0) {
    logger.info('回合所有权：新输入前收口旧未闭合轮', {
      sessionId: ports.sessionId,
      closedTurns: result.closedTurns,
      failedTurns: result.failedTurns,
    });
  }
  return result;
}
