/**
 * CrashRecoveryManager — 会话崩溃恢复管理器
 *
 * 在应用启动时检测上次异常中断的会话（Status=RUNNING/ACTIVE），
 * 根据会话状态和存活时间决定恢复策略：
 * - 存活较短的会话 → 标记为 PAUSED（可恢复）
 * - 存活较久的会话 → 标记为 FAILED（不可恢复）
 *
 * 参考：
 * - Hermes-Agent gateway/session.py::suspend_recently_active()
 * - OpenClaw main-session-restart-recovery.ts
 */

import { getLogger } from '@openliri/infra/monitoring';
import { broadcastEvent } from '@openliri/infra/utils/eventBroadcast';
import { SessionStatus } from '../types/UnifiedSession';
import type {
  UnifiedSession,
  SessionFilter,
} from '../types/UnifiedSession';

export interface CrashRecoveryStoragePort {
  listSessions(filter?: SessionFilter): Promise<UnifiedSession[]>;
  getSession(sessionId: string): Promise<UnifiedSession | null>;
  updateSession(session: UnifiedSession): Promise<void>;
}

const logger = getLogger('session:crashRecovery');

export const DEFAULT_STALE_THRESHOLD_MS = 30 * 60 * 1000;

// 2026-09-26 **删除**：原 `DEFAULT_RECOVERY_DELAY_MS`(5000) / `MAX_RECOVERY_RETRIES`(3)
// 及其配置项（`recoveryDelayMs` / `maxRetries`）是**死配置** —— 全文件只有"声明 + 构造函数赋值"，
// 而 `recoverAfterCrash` / `processSession` / `recoverSingleSession` **无一读取** ⇒ 配了它们的人
// 会误以为"崩溃恢复会退避 5s 重试 3 次"，实际是**单次扫描、无退避、无重试**。
// 处置取向：按 **CS03**（本地 SQLite / 文件操作失败概率极低，本就不该为它加退避回退）
// **既不补实现、也不保留字段**，直接删除以消除"API 撒谎"。
// 台账：`dev_docs/error_repairs/预存错误与待处理问题.md` → 「死配置」条。

/** M4（2026-09-17）：优雅关闭标记 key——写 session.metadata.cleanShutdown=true，恢复流程据此跳过 */
export const CLEAN_SHUTDOWN_MARKER = 'cleanShutdown';

/** M4：判断会话是否为「上次优雅关闭」（非崩溃中断） */
export function isCleanShutdown(session: UnifiedSession): boolean {
  return session.metadata?.[CLEAN_SHUTDOWN_MARKER] === true;
}

export type CrashRecoveryAction = 'recovered' | 'failed' | 'skipped' | 'paused';

export interface CrashRecoveryDetail {
  sessionId: string;
  action: CrashRecoveryAction;
  reason?: string;
  duration?: number;
}

export interface CrashRecoveryResult {
  totalChecked: number;
  recoveredSessions: number;
  failedSessions: number;
  pausedSessions: number;
  skippedSessions: number;
  details: CrashRecoveryDetail[];
}

export interface CrashRecoveryConfig {
  storage: CrashRecoveryStoragePort;
  staleThresholdMs?: number;
  /**
   * 2026-11-21：「该会话最后一个 turn 是否仍未闭合」探针（事实源 = 事件日志，
   * 由宿主注入）。缺省 ⇒ 沿用旧口径（ACTIVE/RUNNING + 有活动即视为可能被中断）。
   *
   * **为什么需要**：`active` 在本项目里的语义是"可继续对话"（见
   * `resolveSessionStateAfterMessage`），一轮正常结束后不改状态 ⇒ 旧口径下每次**非优雅**
   * 退出都会把所有用过的会话批量标成 paused/error（真机 52 paused + 4 error，逐条核对
   * 轮次均已闭合）。
   */
  isTurnOpen?: (sessionId: string) => boolean | Promise<boolean>;
}

export class CrashRecoveryManager {
  private storage: CrashRecoveryStoragePort;
  private staleThresholdMs: number;
  private isTurnOpen?: (sessionId: string) => boolean | Promise<boolean>;
  private initialized = false;

  constructor(config: CrashRecoveryConfig) {
    this.storage = config.storage;
    this.staleThresholdMs =
      config.staleThresholdMs ?? DEFAULT_STALE_THRESHOLD_MS;
    this.isTurnOpen = config.isTurnOpen;
  }

  /** 注入 / 替换「在飞轮次」探针（宿主在事件日志就绪后调用；幂等） */
  setTurnOpenProbe(
    probe?: (sessionId: string) => boolean | Promise<boolean>
  ): void {
    this.isTurnOpen = probe;
  }

  async initialize(): Promise<void> {
    if (this.initialized) return;
    this.initialized = true;
  }

  async recoverAfterCrash(): Promise<CrashRecoveryResult> {
    const result: CrashRecoveryResult = {
      totalChecked: 0,
      recoveredSessions: 0,
      failedSessions: 0,
      pausedSessions: 0,
      skippedSessions: 0,
      details: [],
    };

    const sessions = await this.storage.listSessions();
    const now = Date.now();

    for (const session of sessions) {
      if (!(await this.isInterruptibleSession(session))) {
        // P0-2（2026-11-05）：**空壳会话状态对账**。
        // `isInterruptibleSession` 对「从未有活动」的 ACTIVE 空壳返回 false（本意：别把闲置
        // 空壳批量转 paused/error），但这并不等于它可以长期对外呈现「运行中」——
        // 实测 `session_mvzzaaux…`「对话 1」0 消息 0 轮，跨 daemon 重启仍是 active。
        // 这里只纠正状态（不写 `crashRecovery` 元数据、不广播），与崩溃恢复口径区分。
        if (await this.reconcileEmptyActive(session)) {
          result.skippedSessions++;
        }
        continue;
      }

      result.totalChecked++;
      const detail = await this.processSession(session, now);
      result.details.push(detail);

      switch (detail.action) {
        case 'recovered':
          result.recoveredSessions++;
          break;
        case 'failed':
          result.failedSessions++;
          break;
        case 'paused':
          result.pausedSessions++;
          break;
        case 'skipped':
          result.skippedSessions++;
          break;
      }
    }

    if (result.totalChecked > 0) {
      logger.info('崩溃恢复完成', {
        totalChecked: result.totalChecked,
        recovered: result.recoveredSessions,
        paused: result.pausedSessions,
        failed: result.failedSessions,
        skipped: result.skippedSessions,
      });
    }

    return result;
  }

  async recoverSingleSession(
    sessionId: string
  ): Promise<CrashRecoveryDetail | null> {
    const session = await this.storage.getSession(sessionId);
    if (!session) return null;

    if (!(await this.isInterruptibleSession(session))) {
      return {
        sessionId,
        action: 'skipped',
        reason: `Session status is ${session.status}, not interruptible`,
      };
    }

    return this.processSession(session, Date.now());
  }

  /**
   * 旧口径的基础判定（状态 + 活动痕迹 + 优雅关闭标记）。
   * 优雅关闭时的 `cleanShutdown` 标记仍只看这三条 —— 标记是"下次别做崩溃恢复"的保险，
   * 与"此刻是否有在飞轮次"无关，保持既有行为不变。
   */
  private isInterruptibleSessionBase(session: UnifiedSession): boolean {
    if (
      session.status !== SessionStatus.RUNNING &&
      session.status !== SessionStatus.ACTIVE
    ) {
      return false;
    }
    // 中断治理（2026-08-15）：仅"确有活动痕迹"的会话参与崩溃恢复。
    // 空壳/从未使用的会话（lastActivityAt 未前进，== createdAt）跳过，
    // 避免每次应用启动把闲置/测试空壳批量转 paused/error。
    if (session.lastActivityAt <= session.createdAt) return false;
    // M4（2026-09-17）：上次优雅关闭的会话非崩溃中断，跳过崩溃恢复
    return !isCleanShutdown(session);
  }

  private async isInterruptibleSession(
    session: UnifiedSession
  ): Promise<boolean> {
    if (!this.isInterruptibleSessionBase(session)) return false;
    // 2026-11-21：最后一个 turn 已闭合 ⇒ 不是"崩溃时正在跑"，不得改状态/发 paused 广播。
    // 探针缺失 ⇒ 沿用旧口径；探针异常 ⇒ 保守当作"可能中断"（宁可多提示，不可漏掉真中断）。
    if (!this.isTurnOpen) return true;
    try {
      return await this.isTurnOpen(session.id);
    } catch (err) {
      logger.warn('崩溃恢复：在飞轮次探针失败，按可能中断处理', {
        sessionId: session.id,
        error: String(err),
      });
      return true;
    }
  }

  /**
   * M4（2026-09-17）：优雅关闭时为可中断会话写 cleanShutdown 标记，下次启动跳过崩溃恢复。
   * 直写 storage（不经 SessionGateway.updateSession 以免 bump lastActivityAt 重置 stale 计时）。
   * @returns 已标记会话数
   */
  async markCleanShutdown(reason = 'graceful_shutdown'): Promise<number> {
    const sessions = await this.storage.listSessions();
    let marked = 0;
    const shutdownAt = new Date().toISOString();
    for (const session of sessions) {
      if (!this.isInterruptibleSessionBase(session)) continue;
      session.metadata = {
        ...session.metadata,
        [CLEAN_SHUTDOWN_MARKER]: true,
        lastShutdownReason: reason,
        lastShutdownAt: shutdownAt,
      };
      await this.storage.updateSession(session);
      marked++;
    }
    if (marked > 0) {
      logger.info('会话已标记优雅关闭（下次启动跳过崩溃恢复）', {
        marked,
        reason,
      });
    }
    return marked;
  }

  /**
   * P0-2（2026-11-05）：空壳会话状态对账（ACTIVE 且从未有活动 ⇒ PAUSED）。
   *
   * 与崩溃恢复的区别：这类会话**不是被中断**，只是创建后从未被使用；
   * 因此不写 `crashRecovery` 元数据、不发 `session:paused` 广播。
   * 直写 storage（不经 SessionGateway.updateSession）以免 bump `lastActivityAt`。
   */
  private async reconcileEmptyActive(
    session: UnifiedSession
  ): Promise<boolean> {
    if (session.status !== SessionStatus.ACTIVE) return false;
    if (session.lastActivityAt > session.createdAt) return false;
    session.status = SessionStatus.PAUSED;
    session.metadata = { ...session.metadata, statusReconcile: 'empty_active' };
    await this.storage.updateSession(session);
    logger.info('空壳会话状态对账：ACTIVE → PAUSED（从未有活动）', {
      sessionId: session.id,
    });
    return true;
  }

  private async processSession(
    session: UnifiedSession,
    now: number
  ): Promise<CrashRecoveryDetail> {
    const duration = now - session.lastActivityAt;
    const stale = duration > this.staleThresholdMs;

    if (stale) {
      session.status = SessionStatus.ERROR;
      session.metadata = {
        ...session.metadata,
        crashRecovery: 'failed_stale',
        crashedAt: String(now),
        lastActivityBeforeCrash: String(session.lastActivityAt),
      };
      await this.storage.updateSession(session);
      // P2（2026-11-04，前端会话跟踪）：**单会话不可恢复 ≠ 应用故障**。
      // 原实现调 `markAppError(...)` ⇒ 一个过期会话（实测：上一个进程遗留的探测会话）
      // 把全局状态机推到 `busy → error`，前端整体呈错误态，与故障范围严重不匹配。
      // 现只落会话自身终态 + WARN 留痕（可搜可统计），应用状态不受影响。
      logger.warn('会话崩溃恢复失败（stale）：仅标记该会话为 ERROR', {
        sessionId: session.id,
        idleMs: duration,
      });

      return {
        sessionId: session.id,
        action: 'failed',
        reason: `Session idle for ${Math.round(duration / 1000)}s, exceeded stale threshold`,
        duration,
      };
    }

    session.status = SessionStatus.PAUSED;
    session.metadata = {
      ...session.metadata,
      crashRecovery: 'recovered_paused',
      crashedAt: String(now),
      lastActivityBeforeCrash: String(session.lastActivityAt),
    };
    await this.storage.updateSession(session);

    logger.info('会话已暂停（崩溃恢复）', {
      sessionId: session.id,
      idleMs: duration,
    });
    // 根因 C：PAUSED 后主动推送 SSE，前端可即时提示"会话已暂停，可恢复"
    broadcastEvent('session:paused', {
      sessionId: session.id,
      reason: 'crash_recovery',
      crashedAt: now,
    });

    return {
      sessionId: session.id,
      action: 'paused',
      reason: `Session paused after crash, idle for ${Math.round(duration / 1000)}s`,
      duration,
    };
  }

  async resumeSession(sessionId: string): Promise<UnifiedSession | null> {
    const session = await this.storage.getSession(sessionId);
    if (!session) return null;

    // P1-2（2026-11-06）：`requires_action`（等待审批）同样是"已恢复"的起点 ——
    // 批准后 resumeStream 会调到这里；不复位就会让列表一直停在"待审批"。
    if (
      session.status !== SessionStatus.PAUSED &&
      session.status !== SessionStatus.REQUIRES_ACTION
    ) {
      return session;
    }

    session.status = SessionStatus.ACTIVE;
    session.lastActivityAt = Date.now();
    session.metadata = {
      ...session.metadata,
      crashRecovery: 'resumed',
      resumedAt: String(Date.now()),
    };
    // M4：恢复即清除 cleanShutdown——真实活动开始后，下次崩溃应被识别，不得再跳过
    if (CLEAN_SHUTDOWN_MARKER in session.metadata) {
      delete session.metadata[CLEAN_SHUTDOWN_MARKER];
    }
    await this.storage.updateSession(session);

    logger.info('会话已恢复', { sessionId });
    return session;
  }

  isInitialized(): boolean {
    return this.initialized;
  }
}

/**
 * 清除**崩溃恢复遗留标记**（2026-11-03 实时巡检）。
 *
 * 现场：启动期被判 `failed_stale` 的会话（`status = ERROR` + `crashRecovery/crashedAt`）
 * 后来被 AlwaysOn 重新跑起来，但**没人清除这些标记** ⇒ 前端长期显示"失败/崩溃"，
 * 而事件流仍在持续产出（实测同一时刻 status=error + `assistant/status` 连续输出）。
 *
 * 独立函数（而非 `CrashRecoveryManager` 方法）：调用方（`chat` 层）经
 * `SessionGateway.getStorage()` 拿到**同一份**存储实例即可，无需在 2000 行上限边缘的
 * `SessionGateway.ts` 里再加一层薄转发。
 *
 * 口径：
 * - 只清 `crashRecovery` / `crashedAt` / `lastActivityBeforeCrash` 三个**恢复期**字段；
 * - **仅当**标记就是 `failed_stale` 且当前状态仍是 ERROR 时，才把状态复位为 ACTIVE
 *   —— 真实业务失败（非恢复造成的 ERROR）不得被本函数抹掉；
 * - 无标记 ⇒ 不写盘（避免每次请求多一次 IO）。
 *
 * @returns 是否实际清除了标记
 */
export async function clearStaleRecoveryMarkers(
  storage: Pick<CrashRecoveryStoragePort, 'getSession' | 'updateSession'>,
  sessionId: string
): Promise<boolean> {
  const session = await storage.getSession(sessionId);
  if (!session) return false;
  const metadata = session.metadata ?? {};
  const marker = metadata.crashRecovery;
  if (marker === undefined) return false;

  const nextMetadata = { ...metadata };
  delete nextMetadata.crashRecovery;
  delete nextMetadata.crashedAt;
  delete nextMetadata.lastActivityBeforeCrash;

  const resetStatus =
    marker === 'failed_stale' && session.status === SessionStatus.ERROR;
  if (resetStatus) session.status = SessionStatus.ACTIVE;

  session.metadata = nextMetadata;
  await storage.updateSession(session);
  logger.info('已清除崩溃恢复遗留标记', { sessionId, marker, resetStatus });
  return true;
}
