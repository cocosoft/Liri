// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * ChatEventLogStore —— 会话事件日志（`EventLogStorage`）实例的缓存与生命周期
 *
 * **来源**：首批提取自 `ChatManager.ts`（D-01/D-03 文件规模债拆分）；
 * 方案与依赖验证见 `.trae/specs/file-size-debt-partition-plan.md` §7。
 *
 * **职责（单一）**：
 *   ① per-session `EventLogStorage` 的懒创建 + LRU 缓存（上限 `EVENT_LOG_CACHE_MAX`）
 *   ② 淘汰/释放（**先** `flushTextBuffer` 落盘、**再** `releaseMemory`；Write-Ahead 语义）
 *   ③ 会话切换时释放**非当前会话**的事件快照
 *   ④ `turn/end` 单写者幂等登记（`markTurnEnded` / `hasTurnEnded`）
 *   ⑤ 懒建 + 旧数据迁移就绪（`ensureEventLogReady`）
 *
 * **日志 module 名保持 `chat:manager`**：拆分不改变日志口径（行为等价）。
 *
 * **注入依赖**（`ChatEventLogStoreDeps`）：跨簇共享状态（当前会话 ID / 代码上下文 /
 * toolCallSeqMap 及其重建集合）仍归宿主所有，经 getter / 同引用访问 ⇒ 无反向依赖、无环。
 */

import {
  EventLogStorage,
  MessageToEventMigrator,
  parseSessionSummaries,
  findSummaryByKeyword,
  KERNEL_RUNTIME_REASON,
  classifyTurnTail,
  readTurnTailFromLog,
  type EventLogQuery,
  type SessionSummaryRecord,
} from '@modules/session';
import type { LiriEvent } from '@modules/session/types/events';
import {
  createInitialSessionReplayState,
  reduceSessionReplayState,
  replaySessionEvents,
  validateSessionEvent,
  type SessionInvariantViolation,
  type SessionReplayState,
} from '@openliri/service/session/state/sessionInvariant';
import {
  resolveWorktreeHash,
  resolveScopedDataDir,
} from '@openliri/infra/environment';
// 多租户 P1：事件日志根随身份分区（本地身份零变更）
import {
  getRequestPrincipal,
  getRequestPrincipalKey,
  isLocalPrincipal,
} from '@openliri/kernel/identity/requestScope.js';
import { join } from 'path';
// 2026-11-24（批次 2）：turn/end 单写者登记下沉为叶子模块（与编排器兜底共用）
import {
  clearTurnSuspended,
  markTurnEnded,
  markTurnSuspended,
  releaseTurnEndReservation,
  tryReserveTurnEnd,
  type TurnEndAppendOptions,
} from '../turnEndRegistry';
import { getLogger } from '@openliri/infra/monitoring';
import { handleError } from '@openliri/infra/error';
import { CacheService } from '@openliri/infra/cache/CacheService';
import { isAwaitingApprovalPayload } from '@openliri/infra/utils/toolContract';
import { readAllEventLog } from '@modules/session/storage/EventLogReadAll';
import { EventLogTextBuffer } from '@modules/session/storage/EventLogTextBuffer';
import {
  assertScopeCurrent,
  getActiveExecutionScope,
  isScopeCurrent,
  type ScopedStreamAppend,
  type SessionExecutionScope,
} from './sessionExecutionScope';
import type { KernelSessionReadHook } from './kernelStreamRead';
import { maxTurnFromKernelEvents } from './kernelStreamRead';
import {
  EventLogReadStoreBase,
  eventLogCacheKeyFor,
  type AppendStreamEventOptions,
  type ChatEventLogStoreDeps,
  type SessionLookupArgs,
  type SessionLookupResult,
  type AppendStreamEventResult,
} from './eventLogReadStore';
export {
  resolveSessionLookupWindow,
  resolveSessionLookupCursor,
  type ChatEventLogStoreDeps,
  type SessionLookupArgs,
  type SessionLookupResult,
  type AppendStreamEventOptions,
  type AppendStreamEventResult,
} from './eventLogReadStore';

const logger = getLogger('chat:manager');

/**
 * 事件日志实例缓存上限（原 `ChatManagerImpl.EVENT_LOG_CACHE_MAX`，随迁为模块常量）。
 * 超出即按 LRU 淘汰最久未用实例（摘牌同步、释放异步）。
 */
const EVENT_LOG_CACHE_MAX = 8;

export class ChatEventLogStore extends EventLogReadStoreBase {
  /** 事件不变量回放态缓存（按 EventLogStorage 实例；实例淘汰后自动重建） */
  private _replayStates: WeakMap<EventLogStorage, SessionReplayState> | null =
    null;
  /** 同实例追加串行队列（校验→落盘→推进回放态必须原子串行） */
  private _appendQueues: WeakMap<EventLogStorage, Promise<void>> | null = null;

  constructor(deps: ChatEventLogStoreDeps) {
    super(deps);
  }

  private getReplayStates(): WeakMap<EventLogStorage, SessionReplayState> {
    if (!this._replayStates) this._replayStates = new WeakMap();
    return this._replayStates;
  }

  private enqueueGuardedAppend<T>(
    eventLog: EventLogStorage,
    task: () => Promise<T>
  ): Promise<T> {
    if (!this._appendQueues) this._appendQueues = new WeakMap();
    const queues = this._appendQueues;
    const prev = queues.get(eventLog) ?? Promise.resolve();
    const next = prev.then(task, task);
    const tail = next.then(
      () => undefined,
      () => undefined
    );
    queues.set(eventLog, tail);
    void tail.finally(() => {
      if (queues.get(eventLog) === tail) queues.delete(eventLog);
    });
    return next;
  }

  /**
   * 校验候选事件（P1-2，fail-closed）。
   *
   * 首次写入时会话事件日志先回放得到当前状态；候选事件按 EventLogStorage 的
   * seq 分配语义归一后再验证，拒绝时返回结构化违规且不推进状态。
   */
  private async validateAppendAgainstReplayState(
    sessionId: string,
    eventLog: EventLogStorage,
    event: LiriEvent
  ): Promise<
    | {
        ok: true;
        state: SessionReplayState;
        candidate: LiriEvent;
        baseTailSeq: number;
      }
    | { ok: false; result: AppendStreamEventResult }
  > {
    const states = this.getReplayStates();
    let baseTailSeq = 0;
    try {
      baseTailSeq = await eventLog.getTailSeq();
    } catch (e) {
      logger.warn('chat:manager 读取事件尾 seq 失败，事件追加 fail-closed', {
        sessionId,
        error: String(e),
      });
      return {
        ok: false,
        result: {
          ok: false,
          reason: 'SESSION_INVARIANT_STATE_UNAVAILABLE',
          tailSeq: 0,
        },
      };
    }
    let state = states.get(eventLog);
    if (!state) {
      if (baseTailSeq === 0) {
        // 全新会话无需全量 read 回放；直接从初始状态开始（避免触发修复/磁盘读）
        state = createInitialSessionReplayState(sessionId);
      } else {
        try {
          const existing = await readAllEventLog(eventLog);
          const replayed = replaySessionEvents(existing, sessionId);
          state = replayed.state;
          if (replayed.violations.length > 0) {
            logger.warn(
              'chat:manager 历史事件存在不变量违规，按有效事件继续回放',
              {
                sessionId,
                violationCount: replayed.violations.length,
                codes: [...new Set(replayed.violations.map((v) => v.code))],
              }
            );
          }
        } catch (e) {
          logger.warn('chat:manager 加载会话回放态失败，事件追加 fail-closed', {
            sessionId,
            error: String(e),
          });
          return {
            ok: false,
            result: {
              ok: false,
              reason: 'SESSION_INVARIANT_STATE_UNAVAILABLE',
              tailSeq: 0,
            },
          };
        }
      }
    }
    if (baseTailSeq > state.lastSeq) {
      state = { ...state, lastSeq: baseTailSeq };
    }
    states.set(eventLog, state);
    const targetSeq =
      event.seq > 0 && event.seq > baseTailSeq ? event.seq : baseTailSeq + 1;
    const candidate =
      event.seq === targetSeq
        ? event
        : (Object.freeze({ ...event, seq: targetSeq }) as LiriEvent);
    const violation = validateSessionEvent(state, candidate);
    if (violation) {
      logger.warn('chat:manager 事件被会话不变量拒绝写入', {
        sessionId,
        eventSeq: candidate.seq,
        eventType: event.type,
        code: violation.code,
        detail: violation.detail,
      });
      return {
        ok: false,
        result: {
          ok: false,
          reason: 'SESSION_INVARIANT_VIOLATION',
          tailSeq: baseTailSeq,
          violation,
        },
      };
    }
    return { ok: true, state, candidate, baseTailSeq };
  }

  private recordSuccessfulAppend(
    sessionId: string,
    event: LiriEvent,
    tailSeq: number
  ): void {
    if (event.type === 'assistant/tool_call') {
      const data = event.data as { toolCallId: string; name?: string };
      if (data.toolCallId) {
        this.deps.getToolCallSeqMap().set(data.toolCallId, tailSeq);
        if (data.name) {
          this.deps.getToolCallNameMap().set(data.toolCallId, data.name);
        }
      }
    }
    if (event.type === 'tool/result') {
      const data = event.data as { toolCallId?: string; result?: unknown };
      if (data.toolCallId && !isAwaitingApprovalPayload(data.result)) {
        this.deps.getToolResultCallIds().add(data.toolCallId);
      }
    }
    if (event.type === 'turn/end') {
      const turn = (event.data as { turn?: number }).turn ?? 0;
      this.markTurnEnded(sessionId, turn);
    }
  }

  private staleScopeRejection(
    sessionId: string,
    event: LiriEvent,
    scope: SessionExecutionScope | undefined
  ): AppendStreamEventResult | null {
    if (!scope) return null;
    if (scope.sessionId === sessionId && isScopeCurrent(scope)) return null;
    if (scope.sessionId === sessionId) {
      try {
        assertScopeCurrent(scope);
      } catch {
        // @ignore-catch — assertScopeCurrent 已计数并抛出，此处仅转换为结构化拒绝结果（不静默吞错）
      }
    }
    logger.warn('chat:manager 事件被过期/跨会话执行作用域拒绝写入', {
      sessionId,
      scopeSessionId: scope.sessionId,
      eventType: event.type,
      scopeEpoch: scope.epoch,
      scopeTurn: scope.turnId,
    });
    return { ok: false, reason: 'STALE_EXECUTION_COMMIT', tailSeq: 0 };
  }

  private async appendEventToLog(
    sessionId: string,
    eventLog: EventLogStorage,
    event: LiriEvent,
    options?: AppendStreamEventOptions
  ): Promise<AppendStreamEventResult> {
    const resolveScope = () =>
      options?.executionScope ?? getActiveExecutionScope(sessionId);
    const staleRejected = this.staleScopeRejection(
      sessionId,
      event,
      resolveScope()
    );
    if (staleRejected) return staleRejected;
    if (!eventLog.exists()) {
      const migrator = new MessageToEventMigrator(
        eventLog,
        sessionId,
        resolveWorktreeHash()
      );
      if (migrator.needsMigration()) {
        logger.info('chat:manager 流式前自动触发事件日志迁移', {
          sessionId,
        });
        await migrator.migrate();
      }
    }

    // 测试替身可能只实现 exists/append；真实 EventLogStorage 具备 read/getTailSeq，
    // 必须走 fail-closed 不变量校验。
    const canGuard =
      typeof (eventLog as { read?: unknown }).read === 'function' &&
      typeof (eventLog as { getTailSeq?: unknown }).getTailSeq === 'function';
    if (!canGuard) {
      const legacyResult = await eventLog.append(event);
      if (legacyResult.ok) {
        this.recordSuccessfulAppend(sessionId, event, legacyResult.tailSeq);
      }
      return {
        ok: legacyResult.ok,
        reason: legacyResult.reason,
        tailSeq: legacyResult.tailSeq,
      };
    }

    const checked = await this.validateAppendAgainstReplayState(
      sessionId,
      eventLog,
      event
    );
    if (!checked.ok) return checked.result;

    // 异步 seed/校验期间 epoch 可能已推进（切换/删除/新执行）⇒ 写入前再校验一次
    const staleAfterCheck = this.staleScopeRejection(
      sessionId,
      event,
      resolveScope()
    );
    if (staleAfterCheck) return staleAfterCheck;

    const result = await eventLog.append(event);
    if (result.ok) {
      if (result.tailSeq > checked.baseTailSeq) {
        const appliedEvent = Object.freeze({
          ...checked.candidate,
          seq: result.tailSeq,
        }) as LiriEvent;
        this.getReplayStates().set(
          eventLog,
          reduceSessionReplayState(checked.state, appliedEvent)
        );
      }
      this.recordSuccessfulAppend(sessionId, event, result.tailSeq);
    }
    return { ok: result.ok, reason: result.reason, tailSeq: result.tailSeq };
  }

  /**
   * 取（或懒建）某会话的事件日志实例。
   *
   * P2-5：hash 单一真源，缓存 key 带 hash 前缀（防不同分区同 sessionId 串实例）。
   */
  getOrCreateEventLog(sessionId: string): EventLogStorage {
    const hash = resolveWorktreeHash();
    // 多租户 P1（2026-10-21）：事件日志根**随身份分区** —— 本地身份保持旧的共享路径
    // （`~/.pyapp/data/sessions/<hash>/<id>`，零变更）；已认证身份落在
    // `<data>/tenants/<t>/users/<u>/sessions/<hash>/<id>`，且缓存键带上身份，
    // 避免不同身份的同名会话共用同一实例。
    const partitioned = !isLocalPrincipal(getRequestPrincipal());
    const scopedSessionsRoot = partitioned
      ? join(resolveScopedDataDir(), 'sessions')
      : undefined;
    // 本地身份沿用原缓存键格式（既有 LRU 语义/测试零变更）；仅租户分区加身份前缀
    const key = eventLogCacheKeyFor(sessionId, hash);
    const cached = this._eventLogCache.get(key);
    if (cached) {
      // LRU：Map 保序 ⇒ 删后再插即"移到最近使用端"
      this._eventLogCache.delete(key);
      this._eventLogCache.set(key, cached);
      return cached;
    }
    const log = scopedSessionsRoot
      ? new EventLogStorage(sessionId, hash, scopedSessionsRoot)
      : new EventLogStorage(sessionId, hash);
    this._eventLogCache.set(key, log);
    this._evictOverflowEventLogs(key);
    return log;
  }

  /**
   * D2：淘汰超出上限的**最久未用**实例（`protectedKey` = 刚刚使用的那一个，永不淘汰）。
   *
   * 淘汰动作分两步且**先摘牌再异步释放**：摘牌同步完成（上限即时生效），
   * 释放（落盘缓冲正文 + 清快照）异步进行，失败只记日志——释放属"省内存"，
   * 不承担正确性（实例被摘牌后仍是被引用对象，按其自身生命周期继续工作/被 GC）。
   */
  private _evictOverflowEventLogs(protectedKey: string): void {
    while (this._eventLogCache.size > EVENT_LOG_CACHE_MAX) {
      const oldestKey = this._eventLogCache.keys().next().value as
        | string
        | undefined;
      if (oldestKey === undefined || oldestKey === protectedKey) break;
      const evicted = this._eventLogCache.get(oldestKey);
      this._eventLogCache.delete(oldestKey);
      if (evicted) {
        void this._releaseEventLogMemory(oldestKey, evicted, 'lru_evict');
      }
    }
  }

  /**
   * D2：释放某个事件日志实例的常驻内存。
   *
   * 顺序不可颠倒：**先** `flushTextBuffer()` 把缓冲正文落盘（Write-Ahead：
   * 正文缓冲不得因"省内存"而丢），**再** `releaseMemory()` 释放事件快照。
   * 两处触发点：实例 LRU 淘汰（`lru_evict`）与会话切换（`session_switch`）。
   */
  private async _releaseEventLogMemory(
    key: string,
    log: EventLogStorage,
    reason: 'lru_evict' | 'session_switch'
  ): Promise<void> {
    try {
      await log.flushTextBuffer();
      log.releaseMemory();
      logger.debug('event-log: 已释放会话事件快照', { key, reason });
    } catch (err) {
      // @ignore-catch — 释放失败只影响内存占用，不影响会话数据正确性
      logger.warn('event-log: 释放事件日志内存失败（不影响正确性）', {
        key,
        reason,
        error: String(err),
      });
    }
  }

  /**
   * D2：会话切换时释放**非当前会话**的事件快照（当前会话的快照仍按需复用）。
   *
   * 为什么放在切换点：这是"用户意图已转移"的最强信号，且是一次同步可枚举的窄路径
   * （不引入定时器/后台扫描）。代价：被释放的会话若再次访问需重建快照
   * （`read()` 的建快照分支，实测单会话毫秒~百毫秒级），属可接受换内存。
   */
  async releaseInactiveEventLogSnapshots(
    activeSessionId: string
  ): Promise<void> {
    const activeKey = eventLogCacheKeyFor(
      activeSessionId,
      resolveWorktreeHash()
    );
    for (const [key, log] of this._eventLogCache) {
      if (key === activeKey) continue;
      await this._releaseEventLogMemory(key, log, 'session_switch');
    }
  }

  /**
   * Fix2（2026-09-05）：登记某会话的 `turn/end` 已写（幂等去重依据）。
   *
   * 2026-11-24（批次 2）：登记下沉到叶子模块 `chat/turnEndRegistry` —— 编排器兜底
   * `finalizeStreamFlow` 与本类共用同一份登记，杜绝"管理层写完、兜底再写 canceled"。
   */
  markTurnEnded(sessionId: string, turn: number): void {
    markTurnEnded(sessionId, turn);
  }

  // ─── L5（2026-12-12）：跨挂起回合的「挂起中」登记（与 turn/end 登记互斥） ───
  /** 登记挂起轮（该轮故意不写 turn/end） */
  markTurnSuspended(sessionId: string, turn: number): void {
    markTurnSuspended(sessionId, turn);
  }

  /** 续跑接管 ⇒ 摘掉挂起标记 */
  clearTurnSuspended(sessionId: string, turn: number): void {
    clearTurnSuspended(sessionId, turn);
  }

  /** 首次使用前的 eventLog 就绪（懒建 + 旧数据迁移；`appendStreamEvent` 同款逻辑收敛复用） */
  async ensureEventLogReady(sessionId: string): Promise<EventLogStorage> {
    const eventLog = this.getOrCreateEventLog(sessionId);
    if (!eventLog.exists()) {
      const migrator = new MessageToEventMigrator(
        eventLog,
        sessionId,
        resolveWorktreeHash()
      );
      if (migrator.needsMigration()) {
        logger.info('chat:manager 流式前自动触发事件日志迁移', {
          sessionId,
        });
        await migrator.migrate();
      }
    }
    return eventLog;
  }

  /**
   * 优雅退出（2026-09-02）：flush 全部已创建会话的 text-batch 缓冲。
   *
   * 供进程级 SIGTERM/SIGINT 钩子调用（watch 重启/Ctrl+C）——退出前把缓冲正文
   * 落盘为 `assistant/text-batch`，避免 torn-tail / open-turn 与流式正文丢失。
   * 单个失败不抛错（CS03），返回 flush 的 chunk 总数。
   */
  async flushAllPendingEventBuffers(): Promise<number> {
    let flushed = 0;
    for (const log of this._eventLogCache.values()) {
      try {
        flushed += await log.flushTextBuffer();
      } catch {
        // @ignore-catch — 退出路径 flush 失败不阻断其余会话（CS03）
      }
    }
    for (const [sessionId, buffer] of this._kernelTextBuffers) {
      if (!buffer.hasPending()) continue;
      try {
        flushed += await buffer.flushTextBuffer();
      } catch (err) {
        logger.warn('chat:manager 内核正文缓冲退出 flush 失败', {
          sessionId,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
    return flushed;
  }

  /**
   * M1 事件溯源：流式过程中追加事件到 events.jsonl
   *
   * 实现 `ChatOrchestratorHost` 接口，供 `streamMessageFlow` 在每个 chunk yield 前调用。
   * - 失败不阻断流式（CS03）
   * - `session-dir-missing` 视为主动放弃，不告警
   * - 首次使用时若需迁移旧数据，触发迁移
   */
  async appendStreamEvent(
    sessionId: string,
    event: LiriEvent,
    options?: AppendStreamEventOptions
  ): Promise<AppendStreamEventResult> {
    // 阶段 P2/P3：可选新内核 canary 写入；只在新内核事实源接管时短路旧链，
    // 策略为 legacy 时回退下方旧事件日志路径（含 turn/end 占位/不变量校验）。
    const kernelAppend = this.deps?.getKernelStreamAppend?.();
    if (kernelAppend) {
      // 保持 seq 顺序：非正文事件写内核前先 flush 待落盘正文缓冲（正文事件自身不触发递归）
      if (
        event.type !== 'assistant/text-batch' &&
        event.type !== 'assistant/text'
      ) {
        const pendingBuffer = this._kernelTextBuffers.get(sessionId);
        if (pendingBuffer?.hasPending()) {
          await pendingBuffer.flushTextBuffer();
        }
      }
      let kernelResult: AppendStreamEventResult;
      try {
        kernelResult = await kernelAppend(sessionId, event, {
          executionScope: options?.executionScope,
          ...(options?.isNewSession !== undefined
            ? { isNewSession: options.isNewSession }
            : {}),
        });
      } catch (e) {
        await handleError(e, {
          module: 'chat:manager',
          action: 'appendStreamEvent:kernel',
          context: { sessionId, eventType: event.type },
        }).catch(() => {});
        return { ok: false, reason: 'exception', tailSeq: 0 };
      }
      if (kernelResult.ok) {
        this._kernelStreamSessionCache.set(sessionId, true);
      } else if (
        kernelResult.reason === KERNEL_RUNTIME_REASON.factSourceLegacy
      ) {
        this._kernelStreamSessionCache.set(sessionId, false);
      }
      if (
        kernelResult.ok ||
        kernelResult.reason !== KERNEL_RUNTIME_REASON.factSourceLegacy
      ) {
        if (
          !kernelResult.ok &&
          kernelResult.reason !== 'STALE_EXECUTION_COMMIT'
        ) {
          logger.warn('chat:manager 新内核流式事件追加失败', {
            sessionId,
            type: event.type,
            reason: kernelResult.reason,
          });
        }
        return kernelResult;
      }
    }
    // 2026-12-06（会话 `session_mxbt7dyl9a56812e89`）：turn/end **原子占位**。
    // 检查与写入之间若被另一写者插入，会出现同一 turn 两条 end（synthetic canceled +
    // no_progress）。占位在同步段完成；写入失败再归还，允许后续补写。
    const turnEndTurn =
      event.type === 'turn/end'
        ? ((event.data as { turn?: number }).turn ?? 0)
        : 0;
    // 2026-12-21：调用方（过期收口 / 孤儿收割）已在更早的同步段预占时，这里不再二次占位；
    // 否则必然被自己判成 duplicate-turn-end ⇒ 真实路径的 turn/end 永远写不出去。
    const reservationHeldByCaller = options?.turnEndReservationHeld === true;
    const ownsTurnEndReservation = turnEndTurn > 0 && !reservationHeldByCaller;
    const reservedTurnEnd = ownsTurnEndReservation
      ? tryReserveTurnEnd(sessionId, turnEndTurn)
      : reservationHeldByCaller;
    if (turnEndTurn > 0 && !reservedTurnEnd) {
      return { ok: false, reason: 'duplicate-turn-end', tailSeq: 0 };
    }
    try {
      const eventLog = this.getOrCreateEventLog(sessionId);
      const result = await this.enqueueGuardedAppend(eventLog, () =>
        this.appendEventToLog(sessionId, eventLog, event, options)
      );
      if (!result.ok && ownsTurnEndReservation) {
        // 写入失败（含不变量拒绝）⇒ 归还占位，允许后续写者补写终态
        releaseTurnEndReservation(sessionId, turnEndTurn);
      }
      if (
        !result.ok &&
        // TB-14/E1-a：会话已被外部进程删除 ⇒ 主动放弃落盘，非真实写失败（不告警/不触发对账）
        result.reason !== 'session-dir-missing'
      ) {
        logger.warn('chat:manager 流式事件追加失败', {
          sessionId,
          seq: event.seq,
          type: event.type,
          reason: result.reason,
        });
      }
      return result;
    } catch (e) {
      if (ownsTurnEndReservation) {
        releaseTurnEndReservation(sessionId, turnEndTurn);
      }
      await handleError(e, {
        module: 'chat:manager',
        action: 'appendStreamEvent',
        context: { sessionId, eventSeq: event.seq, eventType: event.type },
      }).catch(() => {});
      return { ok: false, reason: 'exception', tailSeq: 0 };
    }
  }

  /** 统一受校验的事件追加入口（供消息持久化等直接写者复用同一护栏） */
  async appendEventChecked(
    sessionId: string,
    event: LiriEvent
  ): Promise<AppendStreamEventResult> {
    return this.appendStreamEvent(sessionId, event);
  }

  /**
   * A-2①（2026-09-02，v4 §5.2 选项①）：缓冲一条流式正文 chunk（存储层缓冲；
   * 不落盘、不分配 seq；落盘由 `flushStreamEventBuffer` / 读路径自动 flush 驱动）。
   */
  async bufferStreamTextChunk(
    sessionId: string,
    messageId: string,
    content: string
  ): Promise<{ ok: boolean }> {
    try {
      if (await this.isKernelStreamSession(sessionId)) {
        const r = await this.getKernelTextBuffer(sessionId).bufferTextChunk(
          messageId,
          content
        );
        return { ok: r.ok };
      }
      const eventLog = await this.ensureEventLogReady(sessionId);
      const r = await eventLog.bufferTextChunk(messageId, content);
      return { ok: r.ok };
    } catch (e) {
      await handleError(e, {
        module: 'chat:manager',
        action: 'bufferStreamTextChunk',
        context: { sessionId, messageId },
      }).catch(() => {});
      return { ok: false };
    }
  }

  /**
   * A-2①：flush 会话全部缓冲正文——按 messageId 聚合为 assistant/text-batch 落盘
   * （F-2 schema），批量失败回退逐 chunk（A-1）。存储层 read/getTailSeq/append
   * 前同样自动 flush（所有权闭环）。
   */
  /**
   * 语义耐久屏障（2026-12-25）：flush 正文缓冲 + 内核写句柄。
   * 与 flushStreamEventBuffer 的“失败不阻断流式”不同，本方法失败必须抛错。
   */
  async flushKernelDurability(sessionId: string): Promise<void> {
    if (await this.isKernelStreamSession(sessionId)) {
      const buffer = this._kernelTextBuffers.get(sessionId);
      if (buffer) await buffer.flushTextBuffer();
      if (this.deps?.flushKernelDurability) {
        await this.deps.flushKernelDurability(sessionId);
      }
      return;
    }
    const eventLog = await this.ensureEventLogReady(sessionId);
    await eventLog.flushTextBuffer();
  }

  async flushStreamEventBuffer(
    sessionId: string
  ): Promise<{ ok: boolean; flushed: number }> {
    try {
      if (await this.isKernelStreamSession(sessionId)) {
        const buffer = this._kernelTextBuffers.get(sessionId);
        if (!buffer) return { ok: true, flushed: 0 };
        const flushed = await buffer.flushTextBuffer();
        return { ok: true, flushed };
      }
      const eventLog = await this.ensureEventLogReady(sessionId);
      const flushed = await eventLog.flushTextBuffer();
      return { ok: true, flushed };
    } catch (e) {
      await handleError(e, {
        module: 'chat:manager',
        action: 'flushStreamEventBuffer',
        context: { sessionId },
      }).catch(() => {});
      return { ok: false, flushed: 0 };
    }
  }

  /**
   * C 阶段（2026-09-02，P1，C 详设 §4）：`session_lookup` 取回实现。
   * 按事件 seq 区间读取（复用 EventLogStorage.read + idx 二分），格式化为可读原文
   * （assistant/text-batch 经 F-2 语义展开为正文），每页 ≤ 8K 字符（≈2K tokens），
   * 截断点对齐用户轮次边界；nextFromSeq 支持续页。仅限当前会话（跨会话拒绝）。
   */
}
