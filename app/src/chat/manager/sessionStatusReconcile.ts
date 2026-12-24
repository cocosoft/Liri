// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * 会话状态对账 / 「在飞轮次」探针（2026-11-21）
 *
 * **真机问题**（本机 61 个会话）：52 个 `paused` + 4 个 `error`，逐个核对 `events.jsonl` 后
 * 发现**最后一个 turn 全部已闭合**（`terminationReason=completed` / `awaiting_approval`）——
 * 也就是说这些会话根本没有被中断，徽标是"陈旧"的。
 *
 * **根因**：`CrashRecoveryManager` 以「持久化状态为 ACTIVE/RUNNING + 有活动」判定"上次崩溃时
 * 这轮还在跑"，但 `active` 在本项目里的语义是**"可继续对话"**（见
 * `resolveSessionStateAfterMessage` 的口径），一轮正常结束后并不会改写 ⇒ 每次**非优雅**退出
 * （强杀 / 崩溃 / 容器重启）都会把所有用过的会话批量标成 paused（idle ≤30min）或 error（>30min）。
 *
 * **本模块做两件事（都不猜原因）**：
 *   ① `createTurnOpenProbe`：给崩溃恢复提供"该会话最后一个 turn 是否仍未闭合"的**事实判定**
 *      （事实源 = 事件日志，与 `pendingSuspensions` 同源语义）；
 *   ② `reconcileInterruptedSessionStatuses`：启动期一次性对账**历史遗留**的陈旧徽标
 *      （仅限 `metadata.crashRecovery` 为 `recovered_paused` / `failed_stale` 且轮次已闭合的会话），
 *      按**同一套收尾原因口径**收回 `active` / `requires_action`。
 *      2026-12-03：也处理**已被正常对话改回 `active`** 的会话 —— 这类会话不会再满足
 *      paused/error 的前置条件，崩溃痕迹会永久残留（真机
 *      `session_mx6ydaz0f93d189b48`：重启打断在飞 turn ⇒ 恢复标 paused ⇒ 用户一句
 *      「请继续」又改回 active，`crashRecovery` 至今未清）。对 active 会话**只清痕迹、
 *      不改状态**，且仅在收尾原因属正常成功时执行（失败/可续原因保持原状）。
 *
 * 属于「会话恢复」关键域（见 code-deletion.md CD07）：只新增判定与对账，**不删除**既有恢复路径。
 */

import { getLogger } from '@openliri/infra/monitoring';
import { classifyTurnTail, readTurnTailFromLog } from '@modules/session';
import type {
  EventLogStorage,
  SessionGateway,
  TurnTailEvent,
  TurnTailInfo,
} from '@modules/session';
import { SessionStatus } from '@modules/session/types/UnifiedSession';

// P1-C4（2026-12-11）：与运行期收敛 / `turn/end` 共用「原因 → 处置」的唯一表
import { resolveTurnDisposition } from '../terminationOutput';
import { DataSessionStatus } from '@modules/session/types/session.js';
const logger = getLogger('chat:sessionStatusReconcile');

/** 崩溃恢复写下的元数据标记（只有这两类才值得对账） */
const CRASH_MARKERS: ReadonlySet<string> = new Set([
  'recovered_paused',
  'failed_stale',
]);

/** 对账用：需要从 metadata 中清除的崩溃痕迹 */
const CRASH_META_KEYS = [
  'crashRecovery',
  'crashedAt',
  'lastActivityBeforeCrash',
] as const;

/**
 * 2026-11-25：判定函数已**下沉到 service**（`@modules/session` 的 `classifyTurnTail`）——
 * 人工复位（runtime 层）与崩溃恢复探针必须同一判据，留在 app 层会造成 `runtime → chat`
 * 分层违规。此处保留同名 re-export，既有调用点与测试逐字不变。
 */
export { classifyTurnTail };
export type { TurnTailEvent, TurnTailInfo };

/**
 * 读某会话尾部 turn 事件（窗口扩张与判据的**唯一实现**在 `@modules/session`
 * 的 `readTurnTailFromLog`——网关默认探针与本处共用，避免两份窗口逻辑漂移）。
 */
async function readTurnTail(
  getOrCreateEventLog: (sessionId: string) => EventLogStorage,
  sessionId: string
): Promise<TurnTailInfo> {
  return readTurnTailFromLog(getOrCreateEventLog(sessionId));
}

/**
 * 生成崩溃恢复用的「在飞轮次」探针。
 *
 * 判定失败（读盘异常）由调用方兜底 —— `CrashRecoveryManager` 侧会把异常当作"可能中断"（保守）。
 */
export function createTurnOpenProbe(
  getOrCreateEventLog: (sessionId: string) => EventLogStorage,
  getTurnTail?: (sessionId: string) => Promise<TurnTailInfo>
): (sessionId: string) => Promise<boolean> {
  return async (sessionId: string) => {
    const tail = getTurnTail
      ? await getTurnTail(sessionId)
      : await readTurnTail(getOrCreateEventLog, sessionId);
    // L5（2026-12-12）：挂起中的轮（等用户审批）**故意未闭合** ⇒ 不算"在飞"。
    // 否则重启后会把"待审批"会话按崩溃中断标成 paused/error（与 `fileTurnOpenProbe` 同口径）。
    return tail.open && !tail.suspended;
  };
}

/** 宿主事件日志存储（内核/旧链统一 turn tail 读取）探针工厂。 */
export function createTurnOpenProbeFromStore(store: {
  getOrCreateEventLog: (sessionId: string) => EventLogStorage;
  getTurnTail: (sessionId: string) => Promise<TurnTailInfo>;
}): (sessionId: string) => Promise<boolean> {
  return createTurnOpenProbe(
    (sid) => store.getOrCreateEventLog(sid),
    (sid) => store.getTurnTail(sid)
  );
}

export interface ReconcileStats {
  /** 收回为 active / requires_action 的会话数 */
  reconciled: number;
  /** 仍在飞、或收尾原因不支持收回（失败/可续 ⇒ 保留原状）的会话数 */
  kept: number;
}

/**
 * 按收尾原因决定"陈旧徽标"应收回成什么状态。
 *
 * 只处理两类可确定的迁移：正常收尾 ⇒ `active`（可继续对话）、等待审批 ⇒ `requires_action`。
 * 失败 / 可续（`empty_output` / `timeout` …）原因**保持原状** —— 徽标本就如实。
 */
function resolveReconciledStatus(
  reason: string | undefined
): SessionStatus | null {
  // P1-C4：档位由唯一表给出（与 `turn/end.finishReason`、运行期会话状态同源）
  const disposition = resolveTurnDisposition(reason);
  if (!disposition) return null;
  if (disposition.sessionStatus === DataSessionStatus.REQUIRES_ACTION) {
    return SessionStatus.REQUIRES_ACTION;
  }
  if (disposition.sessionStatus === DataSessionStatus.ACTIVE) {
    return SessionStatus.ACTIVE;
  }
  // 失败 / 可续：徽标本就如实，保持原状
  return null;
}

/**
 * 启动期一次性对账：`paused` / `error` / `active` 且带**崩溃恢复标记**、但最后一个 turn
 * 已闭合的会话 ⇒ 按收尾原因收回状态并清除崩溃痕迹（幂等：清除后不再匹配本函数的条件）。
 *
 * `active` 会话只清痕迹、不改状态，且仅当收尾原因属正常成功（或无 turn 事件）。
 * 为什么不放在运行时：这类徽标是历史遗留（对账逻辑上线前写下的），运行期的新对话
 * 由 `resolveSessionStateAfterMessage` 正常收敛，不需要本函数参与。
 */
export async function reconcileInterruptedSessionStatuses(deps: {
  gateway: Pick<SessionGateway, 'listSessions' | 'updateSession'>;
  getOrCreateEventLog: (sessionId: string) => EventLogStorage;
  getTurnTail?: (sessionId: string) => Promise<TurnTailInfo>;
}): Promise<ReconcileStats> {
  const stats: ReconcileStats = { reconciled: 0, kept: 0 };
  const sessions = await deps.gateway.listSessions();
  for (const session of sessions) {
    const interrupted =
      session.status === SessionStatus.PAUSED ||
      session.status === SessionStatus.ERROR;
    // 2026-12-03：`active` 也可能带陈旧崩溃痕迹（恢复标记写入后被正常对话改回 active）
    if (!interrupted && session.status !== SessionStatus.ACTIVE) {
      continue;
    }
    const metadata = session.metadata ?? {};
    const marker = metadata.crashRecovery;
    if (typeof marker !== 'string' || !CRASH_MARKERS.has(marker)) continue;
    if (!session.id) continue;

    let tail: TurnTailInfo;
    try {
      tail = deps.getTurnTail
        ? await deps.getTurnTail(session.id)
        : await readTurnTail(deps.getOrCreateEventLog, session.id);
    } catch (err) {
      logger.warn('会话状态对账：读事件尾部失败，保持原状', {
        sessionId: session.id,
        error: String(err),
      });
      stats.kept += 1;
      continue;
    }
    if (tail.open && !tail.suspended) {
      stats.kept += 1;
      continue;
    }
    // 口径：`terminationReason` 是主循环的终态判定（TB-16），优先于 provider 的 finishReason。
    // 旧会话从未被 turn 包裹（无 turn 事件）⇒ 与探针同判"不算被中断"，直接收回 active。
    const tailReason = tail.terminationReason ?? tail.finishReason;
    const next = interrupted
      ? // L5（2026-12-12）：尾部轮**挂起中**（等用户审批）⇒ 如实收回 `requires_action`，
        // 而不是保留崩溃徽标（挂起轮不写 turn/end，按"未闭合"会永远 kept）。
        // SESS-14（2026-12-20）：原写法先 `if (tail.open) continue` 使本分支不可达；
        // 现仅在「未闭合且非挂起」时 kept，挂起轮进入此分支。
        tail.suspended
        ? SessionStatus.REQUIRES_ACTION
        : tail.hasTurn
          ? resolveReconciledStatus(tailReason)
          : SessionStatus.ACTIVE
      : // active：只清痕迹、不改状态；仅正常成功收尾（或无 turn 事件）可清，
        // 失败/可续/等待审批保持原样（否则会掩盖真实待办）。
        tail.suspended
        ? SessionStatus.REQUIRES_ACTION
        : tail.hasTurn &&
            resolveTurnDisposition(tailReason)?.sessionStatus !==
              DataSessionStatus.ACTIVE
          ? null
          : SessionStatus.ACTIVE;
    if (!next) {
      stats.kept += 1;
      continue;
    }

    const nextMetadata = { ...metadata };
    for (const key of CRASH_META_KEYS) delete nextMetadata[key];
    nextMetadata.statusReconcile = 'closed_turn_cleared';
    try {
      session.status = next;
      session.metadata = nextMetadata;
      // 维护类写入：不得刷新 updatedAt/lastActivityAt（否则历史会话会被排到
      // 列表最前并显示为"刚刚更新"，掩盖真实最后活动时间）。
      await deps.gateway.updateSession(session, { touch: false });
      stats.reconciled += 1;
    } catch (err) {
      logger.warn('会话状态对账：写回失败，保持原状', {
        sessionId: session.id,
        error: String(err),
      });
      stats.kept += 1;
    }
  }

  if (stats.reconciled > 0) {
    logger.info('启动对账：陈旧崩溃徽标已收回（轮次已闭合）', {
      reconciled: stats.reconciled,
      kept: stats.kept,
    });
  }
  return stats;
}
