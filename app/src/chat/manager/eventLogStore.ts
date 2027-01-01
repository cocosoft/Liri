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
  parseSessionSummaries,
  findSummaryByKeyword,
  classifyTurnTail,
  readTurnTailFromLog,
  type EventLogQuery,
  type SessionSummaryRecord,
} from '@modules/session';
import type { LiriEvent } from '@modules/session/types/events';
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
} from '../turnEndRegistry';
import { getLogger } from '@openliri/infra/monitoring';
import { handleError } from '@openliri/infra/error';
import { CacheService } from '@openliri/infra/cache/CacheService';
import { isAwaitingApprovalPayload } from '@openliri/infra/utils/toolContract';
import { EventLogTextBuffer } from '@modules/session/storage/EventLogTextBuffer';
import type { ScopedStreamAppend } from './sessionExecutionScope';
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
  constructor(deps: ChatEventLogStoreDeps) {
    super(deps);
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

  /** 首次使用前的 eventLog 就绪（懒建；旧数据由启动期单向迁移处理） */
  async ensureEventLogReady(sessionId: string): Promise<EventLogStorage> {
    return this.getOrCreateEventLog(sessionId);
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
    // v0.5.0：内核写入为唯一事实源；未注入测试钩子时才走下方旧事件日志路径，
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
      }
      if (!kernelResult.ok && kernelResult.reason !== 'STALE_EXECUTION_COMMIT') {
        logger.warn('chat:manager 新内核流式事件追加失败', {
          sessionId,
          type: event.type,
          reason: kernelResult.reason,
        });
      }
      return kernelResult;
    }
    // v0.5.0：内核写入是唯一事实源，不再回退旧 EventLogStorage 追加路径。
    return { ok: false, reason: 'KERNEL_STREAM_APPEND_UNAVAILABLE', tailSeq: 0 };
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

