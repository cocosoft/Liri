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
  findSuspendedTurn,
  hasTurnEnded,
  hasTurnSuspended,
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

const logger = getLogger('chat:manager');

/**
 * 事件日志实例缓存上限（原 `ChatManagerImpl.EVENT_LOG_CACHE_MAX`，随迁为模块常量）。
 * 超出即按 LRU 淘汰最久未用实例（摘牌同步、释放异步）。
 */
const EVENT_LOG_CACHE_MAX = 8;

/**
 * SESS-16（2026-12-20）：事件日志缓存键**唯一构造点**（与 `getOrCreateEventLog` 同源）。
 *
 * 租户身份带 `${principalKey}|` 前缀；原实现对账/删除路径硬编码 `${hash}:${sessionId}`，
 * 导致租户上下文里 `dropSession` 删错键、`releaseInactiveEventLogSnapshots` 找不到活跃键
 * 反而把当前会话快照释放。
 */
function eventLogCacheKeyFor(sessionId: string, hash: string): string {
  const partitioned = !isLocalPrincipal(getRequestPrincipal());
  return partitioned
    ? `${getRequestPrincipalKey()}|${hash}:${sessionId}`
    : `${hash}:${sessionId}`;
}

/** `session_lookup` 单次最多读取的事件条数（与既有实现一致） */
const SESSION_LOOKUP_MAX_EVENTS = 3000;
/** `session_lookup` 读取上限硬顶（防单次读入过多） */
const SESSION_LOOKUP_HARD_CAP = 10_000;

/**
 * `session_lookup` 的读取窗口（纯函数，便于单测）。
 *
 * 2026-12-06 真机 `session_mxaxhbevc6e723c708`：模型用 `offset=10, limit=12` 翻页时，
 * 旧实现先按 `limit=12` 读 12 条、再丢掉前 10 条 ⇒ 本页实际只剩 2 条，且大概率全是
 * metrics/status 等不可读事件 ⇒ 返回「区间内无可读内容」，模型误以为历史已取完。
 * 正确口径：`limit` 约束的是**本页条数**，读取窗口必须是 `offset + limit`。
 */
export function resolveSessionLookupWindow(args: {
  fromSeq?: number;
  offset?: number;
  limit?: number;
}): { from: number; startIdx: number; readLimit: number } {
  const requested = Math.min(
    args.limit ?? SESSION_LOOKUP_MAX_EVENTS,
    SESSION_LOOKUP_HARD_CAP
  );
  const from = args.fromSeq && args.fromSeq > 0 ? args.fromSeq : 1;
  const offset =
    args.offset && args.offset > 0 && !args.fromSeq ? args.offset : 0;
  return {
    from,
    startIdx: offset,
    readLimit: Math.min(offset + requested, SESSION_LOOKUP_HARD_CAP),
  };
}

/**
 * 计算下一页游标（纯函数）。
 *
 * 除“按页容量截断”外，还覆盖**空页**：本页全是不可读事件时也必须给出
 * `nextFromSeq`，否则模型看到「区间内无可读内容」会误判会话已结束。
 */
export function resolveSessionLookupCursor(params: {
  events: ReadonlyArray<{ seq: number }>;
  breakAt: number;
  readLimit: number;
  toSeq?: number;
}): number | undefined {
  const { events, breakAt, readLimit, toSeq } = params;
  if (breakAt < events.length) return events[breakAt]?.seq;
  // 2026-12-06：读完整个读取窗口（即使本页有内容）也必须给续页游标。
  // 旧实现只在"遇到超预算的轮次起点"时设 breakAt ⇒ 首页读满 limit 但没遇到轮次起点时
  // `nextFromSeq` 为空（真机 seq=9511：limit=60 返回 7930 字符但无游标），模型无法续页。
  if (events.length > 0 && events.length >= readLimit) {
    const last = events[events.length - 1];
    if (typeof toSeq !== 'number' || last.seq < toSeq) return last.seq + 1;
  }
  return undefined;
}

/** 本模块所需的注入依赖（跨簇共享状态仍归宿主 `ChatManager` 所有，经 getter / 同引用访问） */
export interface ChatEventLogStoreDeps {
  /** 当前会话 ID（`session_lookup` 的"仅当前会话"判定） */
  getCurrentSessionId: () => string | null;
  /** 是否代码/文档上下文（取回翻页字符预算翻倍） */
  isCodeContext: () => boolean;
  /** toolCallId → 事件 seq（与宿主共享同一 Map 实例） */
  getToolCallSeqMap: () => Map<string, number>;
  /** 已重建 toolCallSeqMap 的会话集合（与宿主共享同一 Set 实例） */
  getToolCallSeqMapRebuilt: () => Set<string>;
  /**
   * 已有**终态** tool/result 的 toolCallId 集合（与宿主共享同一 Set 实例）。
   *
   * 2026-12-05：事件重放/重复持久化时按此集合跳过已落盘的 tool/result，
   * 避免同一调用在 events.jsonl 中出现第二条结果（并丢失 isError/failureKind）。
   * `awaiting_approval` 占位不计入终态（批准后仍需写真实结果）。
   */
  getToolResultCallIds: () => Set<string>;
  /**
   * 2026-12-05：toolCallId → 工具名（与宿主共享同一 Map 实例）。
   *
   * 来源 `assistant/tool_call.name`，供 `tool/result` 事件回填缺失的 `toolName`。
   */
  getToolCallNameMap: () => Map<string, string>;
  /**
   * 可选：新内核 canary 写入适配（阶段 P2/P3）。
   * 返回 `FACT_SOURCE_LEGACY` 时回退旧事件日志链；undefined/null 时保持纯旧链。
   */
  getKernelStreamAppend?: () => ScopedStreamAppend | null | undefined;
  /** 语义耐久屏障：flush 内核写句柄（失败向上抛，由耐久屏障 fail-closed） */
  flushKernelDurability?: (sessionId: string) => Promise<void>;
  /** 可选：新内核 canary 读取钩子；返回 null 表示该会话继续走旧读取 */
  getKernelStreamRead?: () => KernelSessionReadHook | null | undefined;
}

/** `session_lookup` 入参（对外契约，宿主转发共用） */
export interface SessionLookupArgs {
  sessionId: string;
  fromSeq?: number;
  toSeq?: number;
  offset?: number;
  limit?: number;
}

/** `session_lookup` 出参（对外契约，宿主转发共用） */
export interface SessionLookupResult {
  ok: boolean;
  content?: string;
  nextFromSeq?: number;
  reason?: string;
}

export interface AppendStreamEventOptions extends TurnEndAppendOptions {
  /** P1-3：本次事件的执行作用域；旧代次提交返回 STALE_EXECUTION_COMMIT */
  executionScope?: SessionExecutionScope;
  /** 显式新会话信号（canary new-sessions 模式使用） */
  isNewSession?: boolean;
}

export interface AppendStreamEventResult {
  ok: boolean;
  reason?: string;
  tailSeq: number;
  /** reason='SESSION_INVARIANT_VIOLATION' 时的结构化违规详情 */
  violation?: SessionInvariantViolation;
}

export class ChatEventLogStore {
  /** per-session `EventLogStorage` 实例缓存（key = `${worktreeHash}:${sessionId}`） */
  private _eventLogCache: Map<string, EventLogStorage> = new Map();
  /** 内核承载会话的流式正文缓冲（flush 走内核 appendStreamEvent，不写旧事件日志） */
  private _kernelTextBuffers = new Map<string, EventLogTextBuffer>();
  /** 会话是否内核承载的缓存（避免逐 chunk 重读内核事件） */
  private _kernelStreamSessionCache = new CacheService<boolean>({
    maxSize: 1024,
    defaultTTL: 0,
    enableAutoCleanup: false,
  });
  /** 事件不变量回放态缓存（按 EventLogStorage 实例；实例淘汰后自动重建） */
  private _replayStates: WeakMap<EventLogStorage, SessionReplayState> | null =
    null;
  /** 同实例追加串行队列（校验→落盘→推进回放态必须原子串行） */
  private _appendQueues: WeakMap<EventLogStorage, Promise<void>> | null = null;

  constructor(private readonly deps: ChatEventLogStoreDeps) {}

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

  /** Fix2：该会话的指定 turn 是否已写 turn/end */
  hasTurnEnded(sessionId: string, turn: number): boolean {
    return hasTurnEnded(sessionId, turn);
  }

  // ─── L5（2026-12-12）：跨挂起回合的「挂起中」登记（与 turn/end 登记互斥） ───
  /** 登记挂起轮（该轮故意不写 turn/end） */
  markTurnSuspended(sessionId: string, turn: number): void {
    markTurnSuspended(sessionId, turn);
  }

  /** 该 turn 是否处于挂起中 */
  hasTurnSuspended(sessionId: string, turn: number): boolean {
    return hasTurnSuspended(sessionId, turn);
  }

  /** 续跑接管 ⇒ 摘掉挂起标记 */
  clearTurnSuspended(sessionId: string, turn: number): void {
    clearTurnSuspended(sessionId, turn);
  }

  /** 进程内挂起中的 turn（无 ⇒ null；跨进程由调用方读事件日志兜底） */
  findSuspendedTurn(sessionId: string): number | null {
    return findSuspendedTurn(sessionId);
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
  async sessionLookup(args: SessionLookupArgs): Promise<SessionLookupResult> {
    try {
      const { sessionId, fromSeq, toSeq, offset } = args;
      if (!sessionId || sessionId !== this.deps.getCurrentSessionId()) {
        return {
          ok: false,
          reason:
            'sessionId 缺失或与当前会话不匹配（session_lookup 仅支持当前会话）',
        };
      }
      // 代码/文档会话翻倍（D5② 取回增强，2026-09-02）：代码原文按页取回更完整，
      // 仍受 LLM 输出预算与 truncation 约束
      const PAGE_CHARS = this.deps.isCodeContext() ? 16000 : 8000; // ≈2K tokens（4 chars/token 保守口径）
      // 2026-12-06：limit 约束"本页条数"，读取窗口 = offset + limit（旧实现先 limit 再丢 offset）
      const window = resolveSessionLookupWindow({
        fromSeq,
        offset,
        limit: args.limit,
      });
      const kernelEvents = await this.readKernelSessionEvents(sessionId);
      let events: LiriEvent[];
      if (kernelEvents !== null) {
        if (kernelEvents.length === 0) {
          return { ok: true, content: '（会话暂无事件记录）' };
        }
        const upper = toSeq ?? Number.MAX_SAFE_INTEGER;
        events = kernelEvents
          .filter((e) => e.seq >= window.from && e.seq <= upper)
          .slice(0, window.readLimit);
      } else {
        const eventLog = await this.ensureEventLogReady(sessionId);
        if (!eventLog.exists()) {
          return { ok: true, content: '（会话暂无事件记录）' };
        }
        events = await eventLog.read({
          fromSeq: window.from,
          toSeq: toSeq ?? Number.MAX_SAFE_INTEGER,
          limit: window.readLimit,
        });
      }
      const startIdx = window.startIdx;
      if (startIdx >= events.length) {
        return { ok: true, content: '（无更多记录）' };
      }
      const lines: string[] = [];
      let usedChars = 0;
      let breakAt = events.length; // 首个未包含事件下标
      for (let i = startIdx; i < events.length; i++) {
        const e = events[i];
        const line = this.formatEventLine(e);
        if (!line) continue;
        // 轮次边界（user/turn 起点）处允许收尾后截断；轮中断言则不截断在中间
        const isRoundStart =
          e.type === 'user/message' || e.type === 'turn/start';
        if (usedChars + line.length > PAGE_CHARS) {
          if (isRoundStart) {
            breakAt = i;
            break;
          }
          continue; // 大事件（巨型单行）直接跳过，避免撑爆单页
        }
        lines.push(line);
        usedChars += line.length;
      }
      const content =
        lines.length > 0 ? lines.join('\n') : '（区间内无可读内容）';
      // 空页也给续页游标：否则模型会把"本页全是内部事件"误判为历史已取完
      const nextFromSeq = resolveSessionLookupCursor({
        events,
        breakAt,
        readLimit: window.readLimit,
        toSeq,
      });
      return {
        ok: true,
        content,
        ...(nextFromSeq ? { nextFromSeq } : {}),
      };
    } catch (err) {
      return {
        ok: false,
        reason: err instanceof Error ? err.message : String(err),
      };
    }
  }

  /** C 阶段：单事件 → 可读行（无用户可读语义的事件返回 null 跳过） */
  private formatEventLine(e: LiriEvent): string | null {
    const d = e.data as
      | {
          content?: unknown;
          name?: string;
          args?: unknown;
          result?: unknown;
          toolCallId?: string;
          summary?: unknown;
          keywords?: unknown;
          text?: unknown;
        }
      | undefined;
    const trunc = (s: string, n: number): string =>
      s.length > n ? `${s.slice(0, n)}…[截断 ${s.length - n} 字符]` : s;
    switch (e.type) {
      case 'user/message':
        return `用户: ${trunc(String(d?.content ?? ''), 2000)}`;
      case 'assistant/text':
      case 'assistant/text-batch':
        return `助手: ${trunc(String(d?.content ?? ''), 4000)}`;
      case 'assistant/thinking':
        return `> 思考: ${trunc(String(d?.content ?? ''), 800)}`;
      case 'assistant/tool_call':
        return `工具调用: ${d?.name ?? 'unknown'}(${trunc(
          JSON.stringify(d?.args ?? {}),
          500
        )})`;
      case 'tool/result':
        return `工具结果: ${trunc(String(d?.result ?? ''), 1500)}`;
      case 'context/summary':
        return `[历史摘要] ${trunc(
          String(d?.summary ?? d?.content ?? ''),
          1500
        )}`;
      case 'session/summary':
        // D-1（2026-09-02）：会话远期摘要事件（取回原文的检索视图）
        return `[会话摘要] ${trunc(String(d?.content ?? ''), 1500)}${
          Array.isArray(d?.keywords) && (d.keywords as string[]).length > 0
            ? `\n关键词: ${(d.keywords as string[]).join('、')}`
            : ''
        }`;
      default:
        return null; // 系统/状态/心跳类事件不进取回原文
    }
  }

  /**
   * D 阶段（2026-09-02，v4 §8）：读取会话远期摘要（检索视图，事件日志只读）。
   * 返回 seq 升序的摘要记录；无事件日志/异常返回 []（CS03）。
   */
  async getSessionSummaries(
    sessionId: string,
    limit: number = 200
  ): Promise<SessionSummaryRecord[]> {
    try {
      const kernelEvents = await this.readKernelSessionEvents(sessionId);
      if (kernelEvents !== null) {
        const summaryEvents = kernelEvents
          .filter((e) => e.type === 'session/summary')
          .slice(0, Math.min(limit, 1000));
        return parseSessionSummaries(summaryEvents);
      }
      const eventLog = this.getOrCreateEventLog(sessionId);
      if (!eventLog.exists()) return [];
      const events = await eventLog.read({
        types: ['session/summary'],
        limit: Math.min(limit, 1000),
      });
      return parseSessionSummaries(events);
    } catch (err) {
      await handleError(err, {
        module: 'chat:manager',
        action: 'getSessionSummaries',
        context: { sessionId },
      }).catch(() => {});
      return [];
    }
  }

  /**
   * D 阶段：按关键词检索会话摘要（data.keywords 元数据命中优先，正文次之）。
   * 供后续知识库/记忆联动与 UI 会话摘要视图使用。
   */
  async searchSessionSummaries(
    sessionId: string,
    keyword: string,
    limit: number = 5
  ): Promise<SessionSummaryRecord[]> {
    const summaries = await this.getSessionSummaries(sessionId, 500);
    return findSummaryByKeyword(summaries, keyword, limit);
  }

  /**
   * M1 事件溯源：获取当前会话的 tailSeq（供 streamMessageFlow 分配新 seq）
   */
  /** 公开判定：该会话是否由内核承载（供消息持久化跳过旧日志迁移等使用）。 */
  async isKernelSession(sessionId: string): Promise<boolean> {
    return this.isKernelStreamSession(sessionId);
  }

  private async isKernelStreamSession(sessionId: string): Promise<boolean> {
    const cached = this._kernelStreamSessionCache.get(sessionId);
    if (cached !== undefined) return cached;
    const hook = this.deps?.getKernelStreamRead?.();
    if (!hook?.isKernelSession) return false;
    try {
      const result = await hook.isKernelSession(sessionId);
      this._kernelStreamSessionCache.set(sessionId, result);
      return result;
    } catch (err) {
      logger.warn('chat:manager 判断内核承载会话失败，按旧链处理', {
        sessionId,
        error: err instanceof Error ? err.message : String(err),
      });
      return false;
    }
  }

  private getKernelTextBuffer(sessionId: string): EventLogTextBuffer {
    let buffer = this._kernelTextBuffers.get(sessionId);
    if (!buffer) {
      buffer = new EventLogTextBuffer({
        sessionId,
        append: async (event) => {
          const result = await this.appendStreamEvent(sessionId, event);
          return { ok: result.ok, reason: result.reason };
        },
      });
      this._kernelTextBuffers.set(sessionId, buffer);
    }
    return buffer;
  }

  /** 该消息的流式正文是否已进入事件通道（内核文本缓冲或旧事件日志）。 */
  hasStreamedTextForMessage(sessionId: string, messageId: string): boolean {
    const kernelBuffer = this._kernelTextBuffers.get(sessionId);
    if (kernelBuffer?.hasStreamedTextForMessage(messageId)) return true;
    return this.getOrCreateEventLog(sessionId).hasStreamedTextForMessage(
      messageId
    );
  }

  /**
   * 公开只读内核事件访问（canary 内核承载会话返回事件数组；旧事实源返回 null 表示回退旧日志）。
   * 供模型输入快照索引重建等直接读取者复用统一口径。
   */
  async readKernelSessionEvents(
    sessionId: string
  ): Promise<LiriEvent[] | null> {
    const hook = this.deps?.getKernelStreamRead?.();
    if (!hook) return null;
    // 读前 flush 内核正文缓冲：与旧事件日志 read 前自动 flush 同口径（Read-Your-Writes）
    const pendingBuffer = this._kernelTextBuffers.get(sessionId);
    if (pendingBuffer?.hasPending()) {
      try {
        await pendingBuffer.flushTextBuffer();
      } catch (err) {
        logger.warn('chat:manager 读取前 flush 内核正文缓冲失败', {
          sessionId,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
    try {
      return await hook.readSessionEvents(sessionId);
    } catch (err) {
      logger.warn('chat:manager 新内核会话读取失败，回退旧事件日志', {
        sessionId,
        error: err instanceof Error ? err.message : String(err),
      });
      return null;
    }
  }

  private filterEventsForQuery(
    events: readonly LiriEvent[],
    query?: EventLogQuery
  ): LiriEvent[] {
    let selected = [...events];
    if (query?.fromSeq !== undefined) {
      selected = selected.filter((e) => e.seq >= query.fromSeq!);
    }
    if (query?.toSeq !== undefined) {
      selected = selected.filter((e) => e.seq <= query.toSeq!);
    }
    if (query?.types && query.types.length > 0) {
      const allowed = new Set(query.types);
      selected = selected.filter((e) => allowed.has(e.type));
    }
    if (query?.excludeTypes && query.excludeTypes.length > 0) {
      const excluded = new Set(query.excludeTypes);
      selected = selected.filter((e) => !excluded.has(e.type));
    }
    const limit = query?.limit ?? 1000;
    return selected.slice(0, limit);
  }

  /** 统一事件读取：内核事实源优先，非内核回退旧 EventLogStorage.read。 */
  async readSessionEvents(
    sessionId: string,
    query?: EventLogQuery
  ): Promise<LiriEvent[]> {
    const kernelEvents = await this.readKernelSessionEvents(sessionId);
    if (kernelEvents !== null) {
      return this.filterEventsForQuery(kernelEvents, query);
    }
    return this.getOrCreateEventLog(sessionId).read(query);
  }

  /** 读取会话全部事件（内核优先；旧链分页拉全）。 */
  async readAllSessionEvents(sessionId: string): Promise<LiriEvent[]> {
    const kernelEvents = await this.readKernelSessionEvents(sessionId);
    if (kernelEvents !== null) return kernelEvents;
    return readAllEventLog(this.getOrCreateEventLog(sessionId));
  }

  /** 尾部窗口事件（挂起恢复/续跑定位共用；内核按序列尾部窗口）。 */
  async readRecentSessionEvents(
    sessionId: string,
    options: { types?: EventLogQuery['types']; window: number }
  ): Promise<LiriEvent[]> {
    const kernelEvents = await this.readKernelSessionEvents(sessionId);
    if (kernelEvents !== null) {
      const tail = kernelEvents.length
        ? kernelEvents[kernelEvents.length - 1].seq
        : 0;
      return this.filterEventsForQuery(kernelEvents, {
        fromSeq: Math.max(1, tail - options.window + 1),
        types: options.types,
        limit: kernelEvents.length || 1,
      });
    }
    const log = this.getOrCreateEventLog(sessionId);
    const tailSeq = await log.getTailSeq();
    if (tailSeq <= 0) return [];
    return log.read({
      fromSeq: Math.max(1, tailSeq - options.window + 1),
      types: options.types,
    });
  }

  /** turn 尾部判定（内核事件/旧日志统一口径，供续跑/状态对账使用）。 */
  async getTurnTail(
    sessionId: string
  ): Promise<Awaited<ReturnType<typeof readTurnTailFromLog>>> {
    const kernelEvents = await this.readKernelSessionEvents(sessionId);
    if (kernelEvents !== null) {
      return classifyTurnTail(kernelEvents);
    }
    return readTurnTailFromLog(this.getOrCreateEventLog(sessionId));
  }

  async getStreamTailSeq(sessionId: string): Promise<number> {
    const kernelEvents = await this.readKernelSessionEvents(sessionId);
    if (kernelEvents !== null) {
      return kernelEvents.length > 0
        ? kernelEvents[kernelEvents.length - 1].seq
        : 0;
    }
    const eventLog = this.getOrCreateEventLog(sessionId);
    return eventLog.getTailSeq();
  }

  /**
   * T2.2（2026-08-23）：从 events 重建 toolCallId → 事件 seq 映射。
   *
   * 背景（A1④）：该映射原仅运行时维护（appendStreamEvent/落盘时增量 set），
   * 后端重启后为空，同轮内 tool/result 回填 callSeq 走 -1 兜底。本方法按会话**懒重建**
   * （首次需要回填且 Map 未命中时触发，每个会话只扫一次 events，结果缓存）。
   */
  async rebuildToolCallSeqMap(sessionId: string): Promise<void> {
    const rebuilt = this.deps.getToolCallSeqMapRebuilt();
    const seqMap = this.deps.getToolCallSeqMap();
    const resultCallIds = this.deps.getToolResultCallIds();
    const nameMap = this.deps.getToolCallNameMap();
    if (rebuilt.has(sessionId)) return;
    try {
      const kernelEvents = await this.readKernelSessionEvents(sessionId);
      if (kernelEvents !== null) {
        for (const e of kernelEvents) {
          if (e.type === 'assistant/tool_call') {
            const d = e.data as { toolCallId?: string; name?: string };
            if (d.toolCallId) {
              seqMap.set(d.toolCallId, e.seq);
              if (d.name) nameMap.set(d.toolCallId, d.name);
            }
          } else if (e.type === 'tool/result') {
            const d = e.data as { toolCallId?: string; result?: unknown };
            if (d.toolCallId && !isAwaitingApprovalPayload(d.result)) {
              resultCallIds.add(d.toolCallId);
            }
          }
        }
        logger.debug('chat:manager 从新内核事件重建 _toolCallSeqMap', {
          sessionId,
          entries: seqMap.size,
          resultCallIds: resultCallIds.size,
        });
        rebuilt.add(sessionId);
        return;
      }
      const eventLog = this.getOrCreateEventLog(sessionId);
      if (!eventLog.exists()) {
        rebuilt.add(sessionId);
        return;
      }
      let fromSeq = 1;
      for (;;) {
        const batch = await eventLog.read({ fromSeq, limit: 10000 });
        for (const e of batch) {
          if (e.type === 'assistant/tool_call') {
            const d = e.data as { toolCallId?: string; name?: string };
            if (d.toolCallId) {
              seqMap.set(d.toolCallId, e.seq);
              // 2026-12-05：同步重建工具名映射（重启后回填 `toolName` 的依据）。
              if (d.name) nameMap.set(d.toolCallId, d.name);
            }
          } else if (e.type === 'tool/result') {
            // 2026-12-05：同步重建「已有终态结果」集合（重放幂等判据）。
            const d = e.data as { toolCallId?: string; result?: unknown };
            if (d.toolCallId && !isAwaitingApprovalPayload(d.result)) {
              resultCallIds.add(d.toolCallId);
            }
          }
        }
        if (batch.length < 10000) break;
        fromSeq = batch[batch.length - 1].seq + 1;
      }
      logger.debug('chat:manager 重建 _toolCallSeqMap', {
        sessionId,
        entries: seqMap.size,
        resultCallIds: resultCallIds.size,
      });
      // 仅成功（或确认不存在 events 日志）才标记已重建；读失败保留重试机会
      rebuilt.add(sessionId);
    } catch {
      // @ignore-catch — 重建失败不影响主流程（回填走 -1 兜底，下次调用会重试）
    }
  }

  /**
   * M1 事件溯源：获取当前会话已有事件的最大 turn 编号（重启后恢复 turn 计数）
   *
   * 背景：turn 编号原由内存计数器 _toolRoundCount 生成，后端重启后归零，
   * 导致同一会话的 events.jsonl 中出现重复 turn 号（如 turn=1 出现多次），
   * 前端回放时误判为"重复回放"整块丢弃，造成重新进入会话信息不全/顺序错乱。
   *
   * 修复：写入 turn/start 前调用本方法取事件日志中的最大 turn，继续递增。
   */
  async getStreamMaxTurn(sessionId: string): Promise<number> {
    const kernelEvents = await this.readKernelSessionEvents(sessionId);
    if (kernelEvents !== null) {
      return maxTurnFromKernelEvents(kernelEvents);
    }
    const eventLog = this.getOrCreateEventLog(sessionId);
    return eventLog.getMaxTurn();
  }

  /** 会话删除时摘除其事件日志实例（原 `ChatManager.deleteSession` 内联逻辑） */
  dropSession(sessionId: string): void {
    this._eventLogCache.delete(
      eventLogCacheKeyFor(sessionId, resolveWorktreeHash())
    );
    this._kernelTextBuffers.delete(sessionId);
    this._kernelStreamSessionCache.delete(sessionId);
  }
}
