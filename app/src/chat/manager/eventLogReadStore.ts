// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * ChatEventLogStore 的只读查询基类（自 eventLogStore.ts 按职责拆分）。
 *
 * 承载 session_lookup / 会话摘要 / 内核事件读取 / 查询过滤 / 尾部查询 /
 * toolCallSeqMap 重建 / 会话丢弃等读路径；依赖与缓存字段由宿主子类共享。
 */

import {
  parseSessionSummaries,
  findSummaryByKeyword,
  KERNEL_RUNTIME_REASON,
  classifyTurnTail,
  readTurnTailFromLog,
  type EventLogStorage,
  type EventLogQuery,
  type SessionSummaryRecord,
} from '@modules/session';
import type { LiriEvent } from '@modules/session/types/events';
import type { SessionInvariantViolation } from '@openliri/service/session/state/sessionInvariant';
import { getLogger } from '@openliri/infra/monitoring';
import { handleError } from '@openliri/infra/error';
import { resolveWorktreeHash } from '@openliri/infra/environment';
import { isAwaitingApprovalPayload } from '@openliri/infra/utils/toolContract';
import { CacheService } from '@openliri/infra/cache/CacheService';
import { readAllEventLog } from '@modules/session/storage/EventLogReadAll';
import { EventLogTextBuffer } from '@modules/session/storage/EventLogTextBuffer';
import {
  getRequestPrincipal,
  getRequestPrincipalKey,
  isLocalPrincipal,
} from '@openliri/kernel/identity/requestScope.js';
import type { ScopedStreamAppend } from './sessionExecutionScope';
import type { SessionExecutionScope } from './sessionExecutionScope';
import type { KernelSessionReadHook } from './kernelStreamRead';
import { maxTurnFromKernelEvents } from './kernelStreamRead';
import type { TurnEndAppendOptions } from '../turnEndRegistry';

const logger = getLogger('chat:manager');

/** SESS-16（2026-12-20）：事件日志缓存键唯一构造点（基类/子类共用） */
export function eventLogCacheKeyFor(sessionId: string, hash: string): string {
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


/** 读路径基类：字段与抽象依赖由 ChatEventLogStore 提供 */
export abstract class EventLogReadStoreBase {
  /** per-session `EventLogStorage` 实例缓存（key = `${worktreeHash}:${sessionId}`） */
  protected _eventLogCache: Map<string, EventLogStorage> = new Map();
  /** 内核承载会话的流式正文缓冲（flush 走内核 appendStreamEvent，不写旧事件日志） */
  protected _kernelTextBuffers = new Map<string, EventLogTextBuffer>();
  /** 会话是否内核承载的缓存（避免逐 chunk 重读内核事件） */
  protected _kernelStreamSessionCache = new CacheService<boolean>({
    maxSize: 1024,
    defaultTTL: 0,
    enableAutoCleanup: false,
  });

  protected readonly deps: ChatEventLogStoreDeps;

  constructor(deps: ChatEventLogStoreDeps) {
    this.deps = deps;
  }

  protected abstract getOrCreateEventLog(sessionId: string): EventLogStorage;
  protected abstract ensureEventLogReady(
    sessionId: string
  ): Promise<EventLogStorage>;
  protected abstract appendStreamEvent(
    sessionId: string,
    event: LiriEvent,
    options?: AppendStreamEventOptions
  ): Promise<AppendStreamEventResult>;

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

  protected async isKernelStreamSession(sessionId: string): Promise<boolean> {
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

  protected getKernelTextBuffer(sessionId: string): EventLogTextBuffer {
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
