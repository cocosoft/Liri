// MIT License
// Copyright (c) 2026 190615273@qq.com
//
// Permission is hereby granted, free of charge, to any person obtaining a copy
// of this software and associated documentation files (the "Software"), to deal
// in the Software without restriction, including without limitation the rights
// to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
// copies of the Software, and to permit persons to whom the Software is
// furnished to do so, subject to the following conditions:
//
// The above copyright notice and this permission notice shall be included in all
// copies or substantial portions of the Software.
//
// THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
// IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
// FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
// AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
// LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
// OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
// SOFTWARE.

/**
 * CoreAPIImpl 批 B2 纯搬迁（2026-10-05）：C12 消息读取 / 事件派生 + C13 派生校验 / 事件流 / 审批块。
 *
 * 自同目录 `CoreAPIImpl.ts` 外迁 —— 方法体逐字保留（仅把 `this.<宿主依赖>` 改写为
 * `this.deps.<getter>()`）。宿主依赖经 {@link SessionMessagesReadDeps} 的 getter 注入
 * （宿主 `chatManager` / `sessionManager` 本身即懒解析 getter ⇒ 用 getter 注入零初始化顺序陷阱）。
 *
 * 宿主保留 `getSessionMessages` / `verifySessionDerivation` / `getSessionEvents` 三个对外
 * 薄转发（`CoreAPIImpl implements CoreAPI` + HTTP 消费者）；`_deriveSessionMessagesFromEvents`
 * 由宿主 `deleteMessage`（C14，待批 B3）直调 ⇒ 此处 `public`。
 */

import { AppError, ErrorCategory, ErrorSeverity } from '@openliri/infra/error';
import { MessageToEventMigrator } from '@modules/session/storage/MessageToEventMigrator';
import {
  deriveMessagesFromEvents,
  diffDerivationMessages,
  type DerivationDiff,
  type DerivedMessage,
} from '@modules/session/storage/EventMessageDeriver';
import type { EventLogStorage } from '@modules/session/storage/EventLogStorage';
import { readEventsPaged } from '@modules/session';
import { dedupeMessagesToolCallBlocks } from '@openliri/infra/utils/chatBlocks';
import { stripThinkOnlyProjectedText } from './thoughtPollution';
import {
  alignPageStartToTurn,
  ensureReadablePageStart,
  extendPageStartToWholeRounds,
  selectVisiblePageStart,
  withPaginationSeq,
} from './paginationSeq';
// B2（2026-10-30）：按轮摘要的服务端实现（与前端 `ROUND_SUMMARY_MAX_CHARS` 同口径）
import {
  ROUND_SUMMARY_DEFAULT_ROUNDS,
  ROUND_SUMMARY_MAX_ROUNDS_PER_REQUEST,
  buildSessionRoundSummaries,
  type SessionRoundSummariesResult,
} from './roundSummaries';
import { LRUCache } from '@openliri/infra/utils/cache';
// 2026-11-24：读消息时清理陈旧的 `awaiting_approval` 收尾标记（会话已无待审批项）
import { clearAwaitingApprovalTurnMarkers } from '@shared/types';

import type { LiriEvent } from '@modules/session/types/events';
import type { SessionManager } from '@modules/session/types/session';
import type {
  UnifiedMessage,
  FrontendMessageBlock,
} from '@modules/session/types/UnifiedMessage';
import type { RuntimeChatManagerRef } from './runtimeChatManagerRef';
import { resolveWorktreeHash } from '@openliri/infra/environment';
import {
  canAccessSession,
  type SessionOwner,
} from '@openliri/infra/security/identity';
import { getRequestPrincipal } from '@openliri/kernel/identity/requestScope';
import { getLogger } from '@openliri/infra/monitoring';
import { registerMemoryAttributionProvider } from '@openliri/infra/monitoring/memProfile';
import { handleError } from '@openliri/infra/error';
// P0-4（2026-11-05）：任务分区消息（PDCA 步骤）默认不进用户面读取
import { filterTaskPartitionMessages } from './messagePartition';
// 2026-11-11：历史消息的读时覆盖（派生主源 + 投影改写不可见的修复）
import { applyMessageOverrides } from './messageOverrides';
import {
  SESSION_FACT_SOURCE,
  SessionMessageSnapshotStore,
  applySessionProjectionOverlay,
  extractSessionProjectionOverlayFromEvents,
  getSessionGatewayKernelReadProvider,
  makeEventRevision,
  ServerLiveTurnProjection,
  type LiveTurnSnapshot,
  type SessionMessageSnapshotIdentity,
  type SessionObservationMeta,
  type SessionProjectionOverlay,
} from '@modules/session';
import { createHash } from 'crypto';
// P3-1（2026-11-06）：已处理/已过期审批块也要留痕（否则"有文字没卡片"）
import {
  mergeApprovalBlocks,
  refreshPresentApprovalBlocks,
  resolveApprovalHostIndex,
  selectApprovalItemsForBlocks,
  // 2026-11-17：窗口外但绑定了 toolCallId 的已处理项也要合成（否则工具卡残留"等待审批"）
  selectResolvedApprovalsLinkedToToolCalls,
  // 2026-11-24：消息里落盘态仍是 pending 的块按 id 回查真实状态（历史老卡永不刷新的缺口）
  collectPresentPendingInboxIds,
  messagesHaveApprovalSurface,
} from './approvalBlockSelection';

const logger = getLogger('runtime:api:CoreAPIImpl');

/** #2919：memory:pressure L1+ 主动收缩派生消息缓存（返回清理条目数） */
export function clearDerivedMessagesCachesForPressure(): number {
  let cleared = 0;
  for (const instance of derivedMessagesCacheInstances) {
    cleared += instance.clearDerivedMessagesCache();
  }
  return cleared;
}

/** #2919：已实例化 SessionMessagesRead 的派生消息缓存集合（供内存归因聚合） */
const derivedMessagesCacheInstances = new Set<SessionMessagesRead>();

registerMemoryAttributionProvider({
  name: 'sessionMessagesReadDerived',
  collect: () => {
    let entries = 0;
    let approxBytes = 0;
    const topSessions: Array<{ sessionId: string; approxBytes: number }> = [];
    for (const instance of derivedMessagesCacheInstances) {
      const stats = instance.getDerivedMessagesCacheStats();
      entries += stats.entries;
      approxBytes += stats.approxBytes;
      topSessions.push(...stats.topSessions);
    }
    topSessions.sort((a, b) => b.approxBytes - a.approxBytes);
    return {
      entries,
      bytes: approxBytes,
      details: {
        instances: derivedMessagesCacheInstances.size,
        maxEntriesPerInstance: 32,
        topSessions: topSessions.slice(0, 10),
      },
    };
  },
});

/** #2886：纯 tool 回退告警按会话/窗口节流，避免同一会话重复读取刷屏 */
const pureToolFallbackWarnAt = new Map<string, number>();
const PURE_TOOL_FALLBACK_WARN_INTERVAL_MS = 5 * 60_000;

function warnPureToolFallbackOnce(
  sessionId: string,
  meta: {
    total: number;
    requestedStart: number;
    fallbackStart: number;
    kept: number;
  }
): void {
  const key = `${sessionId}|${meta.total}|${meta.requestedStart}|${meta.fallbackStart}`;
  const now = Date.now();
  const last = pureToolFallbackWarnAt.get(key);
  if (last !== undefined && now - last < PURE_TOOL_FALLBACK_WARN_INTERVAL_MS) {
    return;
  }
  pureToolFallbackWarnAt.set(key, now);
  if (pureToolFallbackWarnAt.size > 500) {
    for (const [k, at] of pureToolFallbackWarnAt) {
      if (now - at >= PURE_TOOL_FALLBACK_WARN_INTERVAL_MS) {
        pureToolFallbackWarnAt.delete(k);
      }
    }
  }
  logger.warn('pagination:pure-tool-fallback', meta);
}

/** 可见条目分页的绝对行数上限，防止工具密集单轮把响应体无界放大 */
const MAX_VISIBLE_PAGE_ROWS = 80;

export class SessionHistoryCursorError extends AppError {
  override code: 'invalid_cursor' = 'invalid_cursor';
  constructor(reason: string) {
    super(
      `invalid_cursor: ${reason}`,
      ErrorCategory.VALIDATION,
      ErrorSeverity.LOW,
      'invalid_cursor'
    );
    this.name = 'SessionHistoryCursorError';
  }
}

interface SessionHistoryCursorPayload {
  v: 1;
  sessionId: string;
  scope: string;
  before: number;
  boundaryId?: string;
}

function encodeSessionHistoryCursor(
  payload: SessionHistoryCursorPayload
): string {
  return Buffer.from(JSON.stringify(payload), 'utf-8').toString('base64url');
}

function decodeSessionHistoryCursor(
  token: string
): SessionHistoryCursorPayload {
  let parsed: Partial<SessionHistoryCursorPayload>;
  try {
    parsed = JSON.parse(
      Buffer.from(token, 'base64url').toString('utf-8')
    ) as Partial<SessionHistoryCursorPayload>;
  } catch {
    // @ignore-catch — 非法 cursor 通过下方类型化错误明确拒绝
    throw new SessionHistoryCursorError('malformed token');
  }
  if (
    parsed.v !== 1 ||
    typeof parsed.sessionId !== 'string' ||
    parsed.sessionId.length === 0 ||
    typeof parsed.scope !== 'string' ||
    typeof parsed.before !== 'number' ||
    !Number.isFinite(parsed.before) ||
    parsed.before < 0 ||
    (parsed.boundaryId !== undefined && typeof parsed.boundaryId !== 'string')
  ) {
    throw new SessionHistoryCursorError('invalid payload');
  }
  return parsed as SessionHistoryCursorPayload;
}

/**
 * N-55（2026-09-20，长会话读性能）：事件派生结果的消息形状（供派生缓存复用）。
 */
type DerivedSessionMessages = Array<{
  id: string;
  role: string;
  content: string;
  timestamp: number;
  startedAt?: number;
  finishReason?: string;
  tool_calls?: Array<Record<string, unknown>>;
  toolCallId?: string;
  blocks?: Array<Record<string, unknown>>;
  metadata?: Record<string, unknown>;
  /** 末事件 seq（投影版本覆盖 / 删除墓碑专用；**禁止**用于排序，见 H1） */
  lastEventSeq?: number;
  /** 首事件 seq（排序键 + 分页游标，必须透传给前端） */
  firstEventSeq?: number;
}>;

/**
 * N-55：派生结果缓存的**副本**。
 *
 * 消费方 `_attachPendingApprovalBlocks` 会往最后一条助手消息的 `blocks` 里追加审批卡片
 *（直接改写入参）⇒ 命中缓存时必须返回副本，否则缓存被污染、后续读会带上别人的卡片。
 */
function cloneDerivedMessages(
  messages: DerivedSessionMessages
): DerivedSessionMessages {
  return messages.map((m) => ({
    ...m,
    blocks: Array.isArray(m.blocks)
      ? (m.blocks as Array<Record<string, unknown>>).map((b) => ({ ...b }))
      : m.blocks,
  }));
}

/**
 * B2（2026-10-05）：宿主依赖（全 getter，零初始化顺序陷阱）。
 */
export interface SessionMessagesReadDeps {
  getChatManager: () => RuntimeChatManagerRef;
  getSessionManager: () => SessionManager;
  /**
   * N-50（2026-09-20）：按会话元数据"删除墓碑"过滤**事件派生**消息
   * （宿主 `CoreAPIImpl._filterDeletedRanges`；按 spec §18 归属 C14，待批 B3 迁出前仍留宿主）。
   */
  getFilterDeletedRanges: () => <T>(sessionId: string, messages: T[]) => T[];
  /** 可重建的持久化消息读快照存储；缺失/未启用时返回 null。 */
  getMessageSnapshotStore?: () => SessionMessageSnapshotStore | null;
  /**
   * #2918：无 pending 审批时，把读路径清理掉陈旧 awaiting_approval 标记的消息一次性落盘
   * （metadata 读时覆盖 + 旧链投影清理）；缺失/失败时仅读时清理，不阻断读取。
   */
  persistClearedApprovalMarkers?: (
    sessionId: string,
    messageIds: readonly string[]
  ) => Promise<void>;
}

/**
 * B2（2026-10-05）：消息读取 / 事件派生 / 派生校验 / 事件流 / 审批块。
 */
export class SessionMessagesRead {
  constructor(private readonly deps: SessionMessagesReadDeps) {
    derivedMessagesCacheInstances.add(this);
  }

  /** #2919：压力场景清空派生消息缓存（只清派生缓存，不推进事实源） */
  clearDerivedMessagesCache(): number {
    const size = this._derivedMessagesCache.size();
    this._derivedMessagesCache.clear();
    return size;
  }

  /** #2919：派生消息缓存统计（供内存归因采样；约算字节数，不触发派生） */
  getDerivedMessagesCacheStats(): {
    entries: number;
    approxBytes: number;
    topSessions: Array<{ sessionId: string; approxBytes: number }>;
  } {
    let approxBytes = 0;
    const topSessions: Array<{ sessionId: string; approxBytes: number }> = [];
    for (const sessionId of this._derivedMessagesCache.keys()) {
      const value = this._derivedMessagesCache.get(sessionId);
      if (!value) continue;
      let bytes = 0;
      try {
        bytes = JSON.stringify(value.messages).length;
      } catch {
        // @ignore-catch — 序列化失败按 0 字节统计，不影响读取
        bytes = 0;
      }
      approxBytes += bytes;
      topSessions.push({ sessionId, approxBytes: bytes });
    }
    topSessions.sort((a, b) => b.approxBytes - a.approxBytes);
    return {
      entries: topSessions.length,
      approxBytes,
      topSessions: topSessions.slice(0, 5),
    };
  }

  /**
   * 多租户 P3 续（2026-10-23）：**事件派生读取的显式归属校验**。
   *
   * 此前 `getSessionMessages` / `getSessionEvents` / `verifySessionDerivation` 直接按
   * `sessionId` 读事件日志，归属只靠**存储分区**兜底（HTTP 前置 404 也只覆盖部分入口）。
   * 这里补一层 fail-closed：本地身份恒放行（桌面/CLI/后台零行为变更）；已认证身份
   * 必须归属匹配（`canAccessSession` 同一口径）。
   *
   * - 会话不存在 ⇒ 放行（保持既有"空结果"语义，不把不存在伪装成越权）；
   * - 无网关 / 网关无 `getSession`（测试替身、早期启动）⇒ 放行，不把守卫变成硬依赖；
   * - 读取归属失败 ⇒ **拒绝**（fail-closed）。
   */
  private async _canReadSession(sessionId: string): Promise<boolean> {
    const cached = this.deps.getSessionManager().getSession(sessionId);
    if (cached) {
      const owner = (cached.metadata as { owner?: SessionOwner } | undefined)
        ?.owner;
      return canAccessSession(owner, getRequestPrincipal());
    }

    try {
      const gateway = this.deps.getChatManager().getSessionGateway?.();
      if (!gateway || typeof gateway.getSession !== 'function') return true;
      const stored = (await gateway.getSession(sessionId)) as {
        metadata?: Record<string, unknown>;
      } | null;
      if (!stored) return true;
      const owner = (stored.metadata as { owner?: SessionOwner } | undefined)
        ?.owner;
      return canAccessSession(owner, getRequestPrincipal());
    } catch (err) {
      logger.warn('会话读取归属判定失败（按不可读处理）', {
        sessionId,
        error: err instanceof Error ? err.message : String(err),
      });
      return false;
    }
  }

  async getSessionMessages(
    sessionId: string,
    query?: {
      limit?: number;
      before?: number;
      maxVisible?: number;
      cursor?: string;
      /** P0-4：`true` = 审计视图（含 PDCA 步骤消息）；缺省只返回用户面消息 */
      includeTaskMessages?: boolean;
      /** #2858：仅返回指定 messageId（单条 blocks 回补） */
      messageId?: string;
    }
  ): Promise<{
    messages: Array<{
      id: string;
      role: string;
      content: string;
      timestamp: number;
      tool_calls?: Array<Record<string, unknown>>;
      blocks?: Array<Record<string, unknown>>;
      /** 排序键 + 前端分页游标（首事件 seq，H1） */
      firstEventSeq?: number;
      /** 末事件 seq（版本/墓碑口径；前端只在缺首键时兜底） */
      lastEventSeq?: number;
    }>;
    hasMore: boolean;
    nextCursor?: string;
    backwardsCursor?: string;
    projectionRevision?: string;
  }> {
    if (!(await this._canReadSession(sessionId))) {
      logger.warn('拒绝读取他人会话消息（事件派生读取）', { sessionId });
      return { messages: [], hasMore: false };
    }
    const effectiveQuery = this._resolveHistoryQuery(sessionId, query);
    // P2-1（2026-08-23）：优先 events 统一派生（评审 G7）——事件聚合为基线 +
    // 投影做版本覆盖。事件派生返回 user/assistant 聚合消息（tool 信息嵌入 blocks），
    // 与前端渲染契约一致；投影（messages.jsonl）含独立 tool 消息（1601/1634）且
    // lastEventSeq 覆盖低，不宜作主源（方案 B 验证否决，2026-08-29）。
    // N-55 分段计时（2026-09-20）：定位命中路径的残余成本（派生或投影读取 / 审批查询 / 分页）
    const perfStart = Date.now();
    try {
      const derived = await this._deriveSessionMessagesFromEvents(sessionId);
      if (derived) {
        const afterDerive = Date.now();
        // 删除墓碑/编辑覆盖已在 `_deriveSessionMessagesFromEvents` 内按
        // 「metadata 兼容桥 → 事件投影快照」顺序应用（事件快照权威）。
        const visible = effectiveQuery?.messageId
          ? derived.filter((m) => m.id === effectiveQuery.messageId)
          : derived;
        await this._attachPendingApprovalBlocks(
          sessionId,
          visible as unknown as UnifiedMessage[]
        );
        const afterApproval = Date.now();
        const out = this._finalizeHistoryPage(
          sessionId,
          effectiveQuery,
          visible,
          this._paginateMessages(sessionId, visible, effectiveQuery)
        );
        // N-55 分段计时：日志级别为 DEBUG（2026-09-20 由 INFO 降级）—— 常规会话读
        // 每次都打计时行属噪音，需要观测时把日志级别调到 DEBUG 即可。
        logger.debug('[perf] getSessionMessages', {
          path: 'derived',
          sessionId,
          deriveMs: afterDerive - perfStart,
          approvalMs: afterApproval - afterDerive,
          totalMs: Date.now() - perfStart,
          messages: visible.length,
          returned: out.messages.length,
          hasMore: out.hasMore,
        });
        return out;
      }
    } catch {
      // @ignore-catch — 派生失败回退投影路径
    }

    // 投影兜底（事件派生为空/失败：存量 v0 会话等）
    try {
      const gateway = this.deps.getChatManager().getSessionGateway();
      if (gateway) {
        const storedMessages = await gateway.getMessages(sessionId);
        if (storedMessages && storedMessages.length > 0) {
          // 读时合成 pending 审批卡片：提交期的 blocks 注入存在竞态（详见 InboxManager），
          // 读取时按会话动态附加，确保前端实时拿到审批交互卡片。
          await this._attachPendingApprovalBlocks(sessionId, storedMessages);
          // T1.3（2026-08-23）：投影返回前 blocks 去重（同 toolCallId 合并，终态优先）
          const mapped = storedMessages.map((m: UnifiedMessage) => ({
            id: m.id,
            role: m.role.toLowerCase(),
            content: typeof m.content === 'string' ? m.content : '',
            session_id: sessionId,
            timestamp: m.timestamp,
            // 1.6：流式开始时间回传前端（导出显示开始时间与耗时）
            startedAt: m.startedAt,
            // AB-11：finishReason 随消息持久化后回传前端（区分截断/错误/正常）
            finishReason: m.finishReason,
            tool_calls: m.metadata?.tool_calls as
              | Array<Record<string, unknown>>
              | undefined,
            toolCallId: m.metadata?.toolCallId as string | undefined,
            blocks: m.blocks as Array<Record<string, unknown>> | undefined,
            metadata: m.metadata as Record<string, unknown> | undefined,
            // 分页游标透传（方案 C）
            lastEventSeq: m.lastEventSeq,
          }));
          const deduped = dedupeMessagesToolCallBlocks(mapped);
          const fallbackMapped = effectiveQuery?.messageId
            ? deduped.filter((m) => m.id === effectiveQuery.messageId)
            : deduped;
          return this._finalizeHistoryPage(
            sessionId,
            effectiveQuery,
            fallbackMapped,
            this._paginateMessages(sessionId, fallbackMapped, effectiveQuery)
          );
        }
      }
    } catch (_err) {
      // @ignore-catch — 持久化读取失败，降级到内存缓存
    }

    // fallback: 从内存缓存读取
    const session = this.deps.getSessionManager().getSession(sessionId);
    if (!session) {
      return { messages: [], hasMore: false };
    }

    // T1.3（2026-08-23）：内存 fallback 返回前 blocks 去重（同 toolCallId 合并，终态优先）
    const mapped = (session.messages || []).map((msg) => {
      let content: string;
      if (typeof msg.content === 'string') {
        content = msg.content;
      } else if (Array.isArray(msg.content)) {
        const textBlocks = msg.content.filter((b) => b.type === 'text');
        if (textBlocks.length > 0) {
          content = textBlocks
            .map((b) => (b as unknown as { type: 'text'; text: string }).text)
            .join('');
        } else {
          const toolResultBlock = msg.content.find(
            (b) => b.type === 'tool_result'
          );
          if (toolResultBlock) {
            content =
              (
                toolResultBlock as unknown as {
                  type: 'tool_result';
                  content: string;
                }
              ).content || '';
          } else {
            content = '';
          }
        }
      } else {
        content = '';
      }

      return {
        id: msg.id,
        role: msg.role.toLowerCase(),
        content,
        session_id: sessionId,
        timestamp:
          msg.createdAt instanceof Date ? msg.createdAt.getTime() : Date.now(),
        // AB-11：内存 fallback 路径同样回传 finishReason
        finishReason: msg.finishReason,
        tool_calls: msg.tool_calls as
          | Array<Record<string, unknown>>
          | undefined,
        toolCallId:
          msg.toolCallId || (msg.metadata?.toolCallId as string | undefined),
        blocks: msg.blocks,
        metadata: msg.metadata as Record<string, unknown> | undefined,
      };
    });
    const dedupedMemory = dedupeMessagesToolCallBlocks(mapped);
    const memoryMapped = effectiveQuery?.messageId
      ? dedupedMemory.filter((m) => m.id === effectiveQuery.messageId)
      : dedupedMemory;
    return this._finalizeHistoryPage(
      sessionId,
      effectiveQuery,
      memoryMapped,
      this._paginateMessages(sessionId, memoryMapped, effectiveQuery)
    );
  }

  private _resolveHistoryQuery(
    sessionId: string,
    query?: {
      limit?: number;
      before?: number;
      maxVisible?: number;
      cursor?: string;
      includeTaskMessages?: boolean;
      messageId?: string;
    }
  ):
    | {
        limit?: number;
        before?: number;
        maxVisible?: number;
        includeTaskMessages?: boolean;
        messageId?: string;
        cursorBoundaryId?: string;
        cursorExclusive?: boolean;
      }
    | undefined {
    if (!query?.cursor) return query;
    const parsed = decodeSessionHistoryCursor(query.cursor);
    if (parsed.sessionId !== sessionId) {
      throw new SessionHistoryCursorError('session mismatch');
    }
    const scope = query.includeTaskMessages ? 'all' : 'user';
    if (parsed.scope !== scope) {
      throw new SessionHistoryCursorError('scope mismatch');
    }
    return {
      ...query,
      before: parsed.before,
      cursorBoundaryId: parsed.boundaryId,
      cursorExclusive: true,
    };
  }

  private _finalizeHistoryPage<
    T extends {
      id?: string;
      lastEventSeq?: number;
      firstEventSeq?: number;
      timestamp?: number;
    },
  >(
    sessionId: string,
    query:
      | {
          includeTaskMessages?: boolean;
          cursorExclusive?: boolean;
        }
      | undefined,
    allMessages: T[],
    page: { messages: T[]; hasMore: boolean; windowExtended?: boolean }
  ): {
    messages: T[];
    hasMore: boolean;
    windowExtended?: boolean;
    nextCursor?: string;
    backwardsCursor?: string;
    projectionRevision?: string;
  } {
    const key = (m: T): number =>
      m.firstEventSeq ?? m.lastEventSeq ?? m.timestamp ?? 0;
    let maxSeq = 0;
    for (const m of allMessages) {
      const seq = m.lastEventSeq ?? m.firstEventSeq ?? m.timestamp ?? 0;
      if (seq > maxSeq) maxSeq = seq;
    }
    const scope = query?.includeTaskMessages ? 'all' : 'user';
    const projectionRevision = `${maxSeq}:${allMessages.length}`;
    const first = page.messages[0];
    const last = page.messages[page.messages.length - 1];
    const encodeBoundary = (m: T): string =>
      encodeSessionHistoryCursor({
        v: 1,
        sessionId,
        scope,
        before: key(m),
        ...(m.id !== undefined ? { boundaryId: m.id } : {}),
      });
    return {
      ...page,
      ...(page.hasMore && first !== undefined
        ? { nextCursor: encodeBoundary(first) }
        : {}),
      ...(last !== undefined ? { backwardsCursor: encodeBoundary(last) } : {}),
      projectionRevision,
    };
  }

  /**
   * B2（2026-10-30，一致性核查 §9.4）：整会话**按轮摘要**（一次请求补齐未加载轮次）。
   *
   * 复用 `getSessionMessages()` 的全量读路径（事件派生 + 派生缓存 + 删除墓碑过滤 +
   * 审批块注入），只在其结果上做"按轮切分 + 摘要" —— 不新增任何 IO，也不会触发分页。
   * 未加载轮次因此也能拿到文本，前端不必为每轮各发一次请求。
   *
   * @param query.limit 只返回**最近** N 轮（缺省 {@link ROUND_SUMMARY_DEFAULT_ROUNDS}，
   *   上限 {@link ROUND_SUMMARY_MAX_ROUNDS_PER_REQUEST}）；`roundIndex` 仍为绝对轮号
   */
  async getSessionRoundSummaries(
    sessionId: string,
    query?: { limit?: number }
  ): Promise<SessionRoundSummariesResult> {
    const { messages } = await this.getSessionMessages(sessionId);
    const limit = Math.min(
      Math.max(query?.limit ?? ROUND_SUMMARY_DEFAULT_ROUNDS, 1),
      ROUND_SUMMARY_MAX_ROUNDS_PER_REQUEST
    );
    const { rounds, totalRounds } = buildSessionRoundSummaries(messages, {
      maxRounds: limit,
    });
    return { rounds, totalRounds, hasMore: totalRounds > rounds.length };
  }

  /**
   * KB-LONG-SESSION（2026-08-29）：getSessionMessages 分页——消息按首事件 seq 升序，
   * 取末尾 limit 条（最近的），hasMore 精确表示是否还有更早。排序键 lastEventSeq
   * 优先，回退 timestamp（投影/内存 fallback 路径无 lastEventSeq）。不传 limit 时
   * 返回全量（行为不变），小会话前端传大 limit 也等效全量。
   *
   * P1-6b（2026-09-27，Spec §10）：**分页键归一化**（`withPaginationSeq`）。
   * 原键 `lastEventSeq ?? timestamp` 混比两种量纲（事件序号 ~1e3 vs epoch 毫秒 ~1.7e12）：
   * 一旦 `before` 落在 timestamp 量纲，`key(m) <= before` 对所有条目恒真 ⇒ **过滤失效**、
   * 每页恒返回同一批尾部消息（前端 id 去重后"点了没反应"、`hasMore` 恒 true）；
   * 且前端游标只读 `messages[0].lastEventSeq` ⇒ 尾页首条缺该字段时游标为 null。
   * 故**仅在分页启用时**（limit > 0）先回填单调键：量纲统一 + 每页首条恒有键。
   * 不传 limit 的全量响应**保持原样**（不改动其他消费者可见字段）。
   */
  private _paginateMessages<
    T extends {
      id?: string;
      lastEventSeq?: number;
      firstEventSeq?: number;
      timestamp?: number;
      role?: string;
      metadata?: Record<string, unknown> | null;
    },
  >(
    sessionId: string,
    messages: T[],
    query?: {
      limit?: number;
      before?: number;
      maxVisible?: number;
      includeTaskMessages?: boolean;
      cursorBoundaryId?: string;
      cursorExclusive?: boolean;
    }
  ): { messages: T[]; hasMore: boolean; windowExtended?: boolean } {
    // P0-4（2026-11-05）：**任务分区过滤**放在分页之前 —— 分页预算只算用户面消息，
    // 否则 PDCA 步骤消息会挤占 `limit` / `maxVisible` 名额，导致"翻页后仍然看不到历史"。
    const visible = filterTaskPartitionMessages(
      messages,
      query?.includeTaskMessages
    );
    // #2883：非有限/非法分页参数按缺省处理，避免 NaN 清空历史或绕过 limit 返回全量
    const rawLimit = query?.limit;
    const rawMaxVisible = query?.maxVisible;
    const limit =
      typeof rawLimit === 'number' &&
      Number.isFinite(rawLimit) &&
      rawLimit > 0
        ? Math.floor(rawLimit)
        : rawLimit !== undefined && !Number.isFinite(rawLimit)
          ? 1000
          : undefined;
    const maxVisible =
      typeof rawMaxVisible === 'number' &&
      Number.isFinite(rawMaxVisible) &&
      rawMaxVisible > 0
        ? Math.floor(rawMaxVisible)
        : rawMaxVisible !== undefined && !Number.isFinite(rawMaxVisible)
          ? 100
          : undefined;
    // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition
    if (limit == null && maxVisible == null) {
      return { messages: visible, hasMore: false };
    }
    const normalized = withPaginationSeq(visible);
    // 2026-11-18（H1）：分页键与派生排序键**同源**（首事件 seq 优先），
    // 否则"按 firstSeq 排、按 lastSeq 过滤"会漏条/重复。
    const key = (m: T): number =>
      m.firstEventSeq ?? m.lastEventSeq ?? m.timestamp ?? 0;
    let filtered = normalized;
    const before =
      typeof query?.before === 'number' && Number.isFinite(query.before)
        ? query.before
        : undefined;
    if (before != null) {
      // N-57（2026-09-20）：排序键 `lastEventSeq` **存在重复值**（同轮多条消息共享 seq，
      // 实测会话开头有 `1,1 / 2,2 / 3,3`）⇒ 用 `<` 会把与边界同 seq 的消息漏掉
      // （总条数落在 limit+1..limit+5 的会话会丢条）。改用 `<=` 保证不丢，
      // 边界条目会重复返回，由前端 `loadOlderMessagesImpl` 按 id 去重消除。
      if (query?.cursorExclusive) {
        if (query.cursorBoundaryId) {
          const boundaryIndex = normalized.findIndex(
            (m) => m.id === query.cursorBoundaryId
          );
          filtered =
            boundaryIndex >= 0
              ? normalized.slice(0, boundaryIndex)
              : normalized.filter((m) => key(m) < before);
        } else {
          filtered = normalized.filter((m) => key(m) < before);
        }
      } else {
        filtered = filtered.filter((m) => key(m) <= before);
      }
    }

    // #27（2026-10-30）：**可见条目预算**优先 —— 工具记录会被前端折叠进 assistant 的
    // 工具块、不占可见空间，若仍按行数切页，工具密集会话的首屏只剩 1 条对话
    // （真机：limit=30 里 27 条 tool）。行数硬上限取 `max(limit, maxVisible*6)`，
    // 既保证至少够 maxVisible 条可见内容，也不让工具密集页无界膨胀。
    if (maxVisible != null && maxVisible > 0) {
      const hardCap = Math.max(limit ?? 0, maxVisible * 6);
      const visibleStart = selectVisiblePageStart(filtered, maxVisible, {
        hardCap,
      });
      // C1（2026-10-30）：不切半轮 + 首屏至少覆盖最近 2 轮。
      //  - 补齐当前轮与补轮都设绝对行数上界（MAX_VISIBLE_PAGE_ROWS），
      //    避免工具密集单轮把 limit=10/maxVisible=5 放大到数百条/700KB 响应体。
      const expandCap = Math.min(hardCap * 2, MAX_VISIBLE_PAGE_ROWS);
      let start = extendPageStartToWholeRounds(filtered, visibleStart, {
        minRounds: 2,
        maxRows: expandCap,
        completeRoundMaxRows: expandCap,
      });
      const readable = ensureReadablePageStart(filtered, start);
      if (readable.fallbackApplied) {
        warnPureToolFallbackOnce(sessionId, {
          total: filtered.length,
          requestedStart: start,
          fallbackStart: readable.start,
          kept: filtered.length - readable.start,
        });
        start = readable.start;
      }
      // #2886：回退扩展窗口有界（最多 2× hardCap），避免无界放大响应体
      const maxExtendedRows = Math.max(hardCap * 2, 1);
      if (filtered.length - start > maxExtendedRows) {
        start = filtered.length - maxExtendedRows;
      }
      return {
        messages: filtered.slice(start),
        hasMore: start > 0,
        ...(readable.fallbackApplied ? { windowExtended: true } : {}),
      };
    }

    const hasMoreByCount = filtered.length > limit!;
    // N-57（2026-09-20）：filtered.length <= limit 时必须返回全部 —— 原
    // `filtered.slice(filtered.length - limit)` 在"剩余条数不足一页"时退化为负索引，
    // 等价于 `slice(-|残余|)` 只取尾部若干条（实测 92 条只回 8 条）且 hasMore=false ⇒
    // 最后一页丢失、中间消息永久不可达。
    let start = hasMoreByCount ? filtered.length - limit! : 0;
    // 2026-10-19（真机排查）：分页窗口不得从**一轮中间**开始 —— 原实现按条数硬切，
    // 实测长会话末页 30 条全是工具结果/助手续写（页内**没有任何 user 消息**），
    // 首屏既看不到提问、工具结果也与其 assistant tool_call 被切断（前端出现
    // "孤儿工具结果" + 顺序归一化告警）。向前扩到最近的 user 消息（最多回看一页），
    // 让每一页都从一轮的起点开始；扩到 0 ⇒ 没有更早历史。
    start = alignPageStartToTurn(filtered, start, limit!);
    const readable = ensureReadablePageStart(filtered, start);
    if (readable.fallbackApplied) {
      warnPureToolFallbackOnce(sessionId, {
        total: filtered.length,
        requestedStart: start,
        fallbackStart: readable.start,
        kept: filtered.length - readable.start,
      });
      start = readable.start;
    }
    // #2886：非 maxVisible 分支回退同样设上限（最多 2× limit）
    const maxRows = Math.max((limit ?? 0) * 2, 60);
    if (filtered.length - start > maxRows) {
      start = filtered.length - maxRows;
    }
    const page = filtered.slice(start);
    return {
      messages: page,
      hasMore: start > 0,
      ...(readable.fallbackApplied ? { windowExtended: true } : {}),
    };
  }

  /**
   * N-55（2026-09-20）：事件派生结果缓存（key=sessionId；命中要求指纹一致；命中返回副本）。
   * 容量 32 会话（LRU 淘汰），无 TTL —— 正确性由指纹保证（tailSeq/投影/压缩区间任一变化即重算）。
   */
  private readonly _derivedMessagesCache = new LRUCache<{
    fingerprint: string;
    /** #2849：轻量指纹（generation/size/overlay/metadata），用于缓存命中前免读全量事件 */
    lightFingerprint?: string;
    messages: DerivedSessionMessages;
  }>(32);

  /**
   * #2849：热读轻量指纹 —— 仅依赖 generation/size/metadata 与兼容 overlay，
   * 不读取全量 kernel events / 投影消息，命中时可直接返回缓存副本。
   */
  private async _computeLightDerivationFingerprint(
    sessionId: string
  ): Promise<string | null> {
    const hook = getSessionGatewayKernelReadProvider();
    if (!hook?.readSessionGeneration || !hook?.readSessionSizeBytes) {
      return null;
    }
    try {
      const generation = await hook.readSessionGeneration(sessionId);
      const sizeBytes = await hook.readSessionSizeBytes(sessionId);
      if (generation === undefined || sizeBytes === undefined) return null;
      const overlay = await this._readKernelProjectionOverlay(sessionId);
      const sessionMeta = this.deps.getSessionManager().getSession(sessionId)
        ?.metadata;
      const metaHash = createHash('sha256')
        .update(
          JSON.stringify({
            overlay: overlay ?? null,
            metadata: sessionMeta ?? null,
          })
        )
        .digest('hex');
      return `${generation}|${sizeBytes}|${metaHash}`;
    } catch {
      // @ignore-catch — 摘要计算失败按无摘要返回，读取路径可安全回退
      return null;
    }
  }

  /**
   * P2-7/G4（2026-09-25）：派生读路径的**取数头部**（**不含 events**）。
   *
   * 与 `_deriveSessionMessagesFromEvents` 共用，避免两处重复"分区解析 + 投影读取 + 压缩区间解析"；
   * **不含 events** 是为保持既有缓存语义：派生缓存命中时**不应读事件**（N-55 的省算语义）。
   *
   * @returns `null` = 无事件日志（未落盘 / 已删除）⇒ 无法派生
   */
  /** 读取内核承载会话的事件（非内核/未启用返回 null，调用方回退旧日志）。 */
  private async _readKernelEvents(
    sessionId: string
  ): Promise<LiriEvent[] | null> {
    const hook = getSessionGatewayKernelReadProvider();
    if (!hook?.readSessionEvents) return null;
    return hook.readSessionEvents(sessionId);
  }

  private async _readKernelProjectionOverlay(
    sessionId: string
  ): Promise<SessionProjectionOverlay | null> {
    const hook = getSessionGatewayKernelReadProvider();
    if (!hook?.readProjectionOverlay) return null;
    try {
      return await hook.readProjectionOverlay(sessionId);
    } catch (err) {
      logger.warn('读取内核兼容投影覆盖失败，按无覆盖处理', {
        sessionId,
        error: err instanceof Error ? err.message : String(err),
      });
      return null;
    }
  }

  private async _loadDerivationHead(sessionId: string): Promise<{
    eventLog?: EventLogStorage;
    kernelEvents?: LiriEvent[] | null;
    legacyOverlay?: SessionProjectionOverlay | null;
    tailSeq: number;
    projections: UnifiedMessage[];
    mappedProjections: DerivedMessage[];
    compactionRanges?: Array<{
      startSeq: number;
      endSeq: number;
      summaryMessageId?: string;
    }>;
  } | null> {
    // N-52 修复（2026-09-20）：与 `getSessionEvents` 用**同一访问器**取事件日志 ——
    // worktreeHash 走 `resolveWorktreeHash()` 单一真源（P2-5）并复用 ChatManager 的实例缓存。
    // 原实现 `new EventLogStorage(sessionId, 'default')` 把 `'default'` 当 worktreeHash
    // （真实分区为 worktree hash，如 `57971aa3`）⇒ `exists()` 恒 false ⇒ 派生恒返回 null、
    // 事件派生路径沦为死代码。详见 `.trae/specs/event-derivation-read-path-rootfix.md`。
    const kernelEvents = await this._readKernelEvents(sessionId);
    const legacyOverlay =
      kernelEvents !== null
        ? await this._readKernelProjectionOverlay(sessionId)
        : null;
    const chatManager = this.deps.getChatManager() as unknown as {
      _getOrCreateEventLog?(sessionId: string): EventLogStorage;
    };
    const eventLog = chatManager._getOrCreateEventLog?.(sessionId);
    if (kernelEvents === null && (!eventLog || !eventLog.exists())) {
      return null;
    }

    const gateway = this.deps.getChatManager().getSessionGateway();
    const projections: UnifiedMessage[] = gateway
      ? await gateway.getMessages(sessionId)
      : [];
    // A-3（2026-08-23）/ D4（2026-09-23）：派生时传入会话 metadata 压缩区间表
    // （trajectoryCompactions）作为**可重建缓存** —— 命中优先，但与 `context/compaction`
    // 事件冲突时**以事件为准**（并在派生器内记 warning）；缓存缺失 ⇒ 仅凭事件重建。
    const sessionMeta = this.deps.getSessionManager().getSession(sessionId)
      ?.metadata as Record<string, unknown> | undefined;
    const compactionRanges = sessionMeta?.trajectoryCompactions as
      | Array<{
          startSeq: number;
          endSeq: number;
          summaryMessageId?: string;
        }>
      | undefined;

    const tailSeq =
      kernelEvents !== null
        ? kernelEvents.length > 0
          ? kernelEvents[kernelEvents.length - 1].seq
          : 0
        : await eventLog!.getTailSeq();
    const mappedProjections: DerivedMessage[] = projections.map((m) => ({
      id: m.id,
      role: m.role.toLowerCase(),
      content: typeof m.content === 'string' ? m.content : '',
      timestamp: m.timestamp,
      startedAt: m.startedAt,
      finishReason: m.finishReason,
      tool_calls: m.metadata?.tool_calls as
        | Array<Record<string, unknown>>
        | undefined,
      toolCallId: m.metadata?.toolCallId as string | undefined,
      blocks: m.blocks as Array<Record<string, unknown>> | undefined,
      metadata: m.metadata as Record<string, unknown> | undefined,
      lastEventSeq: m.lastEventSeq,
    }));

    return {
      eventLog,
      kernelEvents,
      legacyOverlay,
      tailSeq,
      projections,
      mappedProjections,
      compactionRanges,
    };
  }

  /**
   * P2-7/G4（2026-09-25）：读取派生所需事件（**排除** `assistant/thinking`）。
   *
   * @returns `null` = 无 v1（`messageId`）事件 ⇒ 不可派生（与既有 `hasV1` 判据一致）
   */
  private async _loadDerivationEvents(head: {
    eventLog?: EventLogStorage;
    kernelEvents?: LiriEvent[] | null;
  }): Promise<LiriEvent[] | null> {
    let events: LiriEvent[];
    if (head.kernelEvents !== null && head.kernelEvents !== undefined) {
      events = head.kernelEvents.filter((e) => e.type !== 'assistant/thinking');
    } else {
      const eventLog = head.eventLog;
      if (!eventLog) return null;
      // 循环拉取 events（G5：read limit≤10000 无分页，防静默截断）
      // KB-LONG-SESSION（2026-08-29）：排除 assistant/thinking 高频细节事件——
      // 长会话 events.jsonl 中 thinking 占 90%+，载入跳过可降事件处理量一个量级，
      // 派生消息不依赖 thinking（thinking 块仅回放展示用，流式时已实时推送）。
      events = [];
      let fromSeq = 1;
      for (;;) {
        const batch = await eventLog.read({
          fromSeq,
          limit: 10000,
          excludeTypes: ['assistant/thinking'],
        });
        events.push(...batch);
        if (batch.length < 10000) break;
        fromSeq = batch[batch.length - 1].seq + 1;
      }
    }
    const hasV1 = events.some((e) => {
      const d = e.data as { messageId?: string };
      return typeof d.messageId === 'string';
    });
    return hasV1 ? events : null;
  }

  /**
   * P2-1（2026-08-23）：从 events 统一派生消息（事件聚合 + 投影覆盖，评审 G7/A1'）。
   * 仅当 events 含 v1（messageId）事件时返回派生结果，否则返回 null（回退投影路径，
   * 存量 v0 会话安全兼容）。
   */
  public async _deriveSessionMessagesFromEvents(
    sessionId: string
  ): Promise<Array<{
    id: string;
    role: string;
    content: string;
    timestamp: number;
    startedAt?: number;
    finishReason?: string;
    terminationReason?: string;
    tool_calls?: Array<Record<string, unknown>>;
    toolCallId?: string;
    blocks?: Array<Record<string, unknown>>;
    metadata?: Record<string, unknown>;
  }> | null> {
    // #2849：先做轻量指纹命中检查，热读命中不触发全量事件/投影读取与哈希
    const lightFingerprint =
      await this._computeLightDerivationFingerprint(sessionId);
    if (lightFingerprint) {
      const lightCached = this._derivedMessagesCache.get(sessionId);
      if (lightCached?.lightFingerprint === lightFingerprint) {
        return cloneDerivedMessages(lightCached.messages);
      }
    }
    const head = await this._loadDerivationHead(sessionId);
    if (!head) return null;
    const {
      tailSeq,
      projections,
      mappedProjections,
      compactionRanges,
      legacyOverlay,
    } = head;

    // N-55（2026-09-20，长会话读性能）：**派生结果缓存**。
    // 实测：3847 事件 / 192 消息的长会话，热读 ~34ms —— 其中"读 events"已被 EventLogStorage 的
    // 事件快照缓存覆盖（P1-2），余下主要是**每次重算派生**（聚合 + 覆盖 + 块合并 + 去重）。
    // 指纹同时纳入兼容 overlay、metadata（编辑覆盖/删除墓碑/压缩区间内容）与投影版本，
    // 任一变化都必须失效，否则热路径会绕过持久化快照返回旧消息。
    const lastProjection = projections[projections.length - 1];
    const sessionMeta = this.deps.getSessionManager().getSession(sessionId)
      ?.metadata as { messageOverrides?: unknown } | undefined;
    const overlayFingerprint = createHash('sha256')
      .update(
        JSON.stringify({
          legacyOverlay: legacyOverlay ?? null,
          sessionMeta: sessionMeta ?? null,
          compactionRanges: compactionRanges ?? [],
          projections: projections.map((projection) => ({
            id: projection.id,
            lastEventSeq: projection.lastEventSeq,
            timestamp: projection.timestamp,
          })),
        })
      )
      .digest('hex');
    const fingerprint = [
      tailSeq,
      projections.length,
      lastProjection?.id ?? '',
      compactionRanges?.length ?? 0,
      overlayFingerprint,
    ].join('|');
    const cached = this._derivedMessagesCache.get(sessionId);
    if (cached && cached.fingerprint === fingerprint) {
      // 命中 ⇒ 返回**副本**（消费方 `_attachPendingApprovalBlocks` 会改写 blocks）
      return cloneDerivedMessages(cached.messages);
    }
    logger.debug('deriveCache:未命中（重算派生）', {
      sessionId,
      tailSeq,
      projections: projections.length,
      hasCached: Boolean(cached),
    });
    let snapshotStore: SessionMessageSnapshotStore | null =
      head.kernelEvents !== null && head.kernelEvents !== undefined
        ? (this.deps.getMessageSnapshotStore?.() ?? null)
        : null;
    let snapshotIdentity: SessionMessageSnapshotIdentity | null = null;
    if (snapshotStore) {
      try {
        const kernelReadHook = getSessionGatewayKernelReadProvider();
        const generation = kernelReadHook?.readSessionGeneration
          ? ((await kernelReadHook.readSessionGeneration(sessionId)) ?? 1)
          : 1;
        const sizeBytes = kernelReadHook?.readSessionSizeBytes
          ? ((await kernelReadHook.readSessionSizeBytes(sessionId)) ?? 0)
          : 0;
        snapshotIdentity = {
          formatGeneration: generation,
          lastSeq: tailSeq,
          sizeBytes,
          overlayFingerprint,
        };
        const snapshot = await snapshotStore.load(sessionId, snapshotIdentity);
        if (snapshot) {
          const snapshotMessages = snapshot as DerivedSessionMessages;
          this._derivedMessagesCache.set(sessionId, {
            fingerprint,
            ...(lightFingerprint ? { lightFingerprint } : {}),
            messages: snapshotMessages,
          });
          return cloneDerivedMessages(snapshotMessages);
        }
      } catch (err) {
        // @ignore-catch — 快照/stat 属于可重建派生层；任何失败都回退事件派生，不改变读源
        logger.warn('deriveCache:读取消息读快照失败，回退事件派生', {
          sessionId,
          error: err instanceof Error ? err.message : String(err),
        });
        snapshotStore = null;
        snapshotIdentity = null;
      }
    }
    const deriveStart = Date.now();

    const events = await this._loadDerivationEvents(head);
    if (!events) return null;
    // issue #1950：活跃流式会话读取时不要把 running workflow 误判 interrupted
    const streamingProbe = this.deps.getChatManager() as unknown as {
      isSessionStreaming?: (sid: string) => boolean;
    };
    const sessionStreaming =
      streamingProbe?.isSessionStreaming?.(sessionId) === true;
    let derived = deriveMessagesFromEvents(events, mappedProjections, {
      compactionRanges,
      sessionStreaming,
    });
    // N-50：metadata 删除墓碑/编辑覆盖作为兼容桥先应用（事件投影快照最后覆盖）
    derived = applyMessageOverrides(
      this.deps.getFilterDeletedRanges()(sessionId, derived),
      sessionMeta?.messageOverrides
    ) as typeof derived;
    if (legacyOverlay) {
      derived = applySessionProjectionOverlay(
        derived,
        legacyOverlay
      ) as typeof derived;
    }
    const eventOverlay = extractSessionProjectionOverlayFromEvents(events);
    if (eventOverlay) {
      derived = applySessionProjectionOverlay(
        derived,
        eventOverlay
      ) as typeof derived;
    }
    // T1.3（2026-08-23）：派生结果返回前对 blocks 去重（合并同 toolCallId 的 tool_call 块，
    // 终态优先 + 保留首非空 arguments），消除 SSE 层重复发送在投影/内存中残留的污染块。
    const mapped = derived.map((m) => ({
      id: m.id,
      role: m.role,
      content: m.content,
      session_id: sessionId,
      timestamp: m.timestamp,
      startedAt: m.startedAt,
      finishReason: m.finishReason,
      // 2026-11-03 P1：终止判定随消息回传——否则历史回放时徽标消失（仅实时流可见）
      terminationReason: m.terminationReason,
      tool_calls: m.tool_calls,
      toolCallId: m.toolCallId,
      blocks: m.blocks,
      metadata: m.metadata,
      // B-2（2026-08-23）：透传排序键（事件派生序），前端 setMessages 据此排序
      lastEventSeq: m.lastEventSeq,
      // 2026-11-19（H1 补漏）：排序键已切到首事件 seq，必须**一并透传** ——
      // 只给 lastEventSeq 会让前端游标退回末事件 seq（比排序键大）⇒ 下一页边界前移、原地打转。
      firstEventSeq: m.firstEventSeq,
    }));
    // #2817：无 assistant/text 事件但投影正文与 assistant/thinking 内容一致 ⇒ 清理历史污染正文。
    const textEventIds = new Set<string>();
    for (const ev of events) {
      if (ev.type !== 'assistant/text' && ev.type !== 'assistant/text-batch') {
        continue;
      }
      const mid = (ev.data as { messageId?: unknown } | undefined)?.messageId;
      if (typeof mid === 'string' && mid) textEventIds.add(mid);
    }
    const pollutedCandidates = mapped.filter(
      (m) =>
        m.role === 'assistant' &&
        !textEventIds.has(m.id) &&
        ((typeof m.content === 'string' && m.content.trim().length > 0) ||
          (m.blocks ?? []).some(
            (b) =>
              b?.type === 'text' &&
              typeof b.content === 'string' &&
              b.content.trim().length > 0
          ))
    );
    let cleanedMapped: typeof mapped = mapped;
    if (pollutedCandidates.length > 0) {
      const thinkingEvents: LiriEvent[] = [];
      if (head.kernelEvents && head.kernelEvents.length > 0) {
        for (const ev of head.kernelEvents) {
          if (ev.type === 'assistant/thinking') thinkingEvents.push(ev);
        }
      } else if (head.eventLog) {
        let fromSeq = 1;
        for (;;) {
          const batch = await head.eventLog.read({ fromSeq, limit: 10000 });
          for (const ev of batch) {
            if (ev.type === 'assistant/thinking') thinkingEvents.push(ev);
          }
          if (batch.length < 10000) break;
          fromSeq = batch[batch.length - 1].seq + 1;
        }
      }
      if (thinkingEvents.length > 0) {
        const thinkingByMessageId = new Map<string, string>();
        for (const ev of thinkingEvents) {
          const d = ev.data as {
            messageId?: unknown;
            content?: unknown;
          };
          if (typeof d.messageId !== 'string' || !d.messageId) continue;
          if (typeof d.content === 'string' && d.content) {
            thinkingByMessageId.set(
              d.messageId,
              (thinkingByMessageId.get(d.messageId) ?? '') + d.content
            );
          }
        }
        if (thinkingByMessageId.size > 0) {
          cleanedMapped = stripThinkOnlyProjectedText(
            mapped,
            events as unknown as Array<{
              type: string;
              data?: Record<string, unknown>;
            }>,
            thinkingByMessageId
          ) as typeof mapped;
          if (cleanedMapped !== mapped) {
            logger.info('getSessionMessages:清理历史 thinking 误转正文投影', {
              sessionId,
              cleanedCount: cleanedMapped.filter(
                (m, idx) => m !== mapped[idx]
              ).length,
            });
          }
        }
      }
    }
    const result = dedupeMessagesToolCallBlocks(cleanedMapped);
    // N-55：诊断用（DEBUG）—— 长会话冷派生实测 ~1.2s（3847 事件），命中缓存后每次读不再重算
    logger.debug('deriveCache:计算完成', {
      sessionId,
      deriveMs: Date.now() - deriveStart,
      events: events.length,
      messages: result.length,
    });
    // N-55：写入派生缓存（指纹与上面的命中判据一致）
    this._derivedMessagesCache.set(sessionId, {
      fingerprint,
      ...(lightFingerprint ? { lightFingerprint } : {}),
      messages: result as DerivedSessionMessages,
    });
    if (snapshotStore && snapshotIdentity) {
      try {
        await snapshotStore.save(
          sessionId,
          snapshotIdentity,
          result as unknown[]
        );
      } catch (err) {
        // @ignore-catch — 快照写入失败不影响已派生消息返回，下次读重新派生
        logger.warn('deriveCache:写入消息读快照失败', {
          sessionId,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
    return result;
  }

  /**
   * P2-7/G4（2026-09-25）：**派生一致性校验** —— 比对"纯事件派生基线"与"落盘投影"。
   *
   * **只报告、不改写**（自动修复会掩盖根因，CS05）。基线取法：
   * `deriveMessagesFromEvents(events, [])`（`projections` 传空 ⇒ 不做投影覆盖）。
   *
   * ⚠️ 语义边界：基线与投影来自**两条写入路径**，不一致**未必**是缺陷
   * （如压缩摘要只存在于事件侧）⇒ 返回的是**事实差异报告**，本方法不判错。
   *
   * @returns `available=false` ⇒ 无事件日志 / 无 v1 事件（**无法校验**，不是"一致"）
   */
  async verifySessionDerivation(sessionId: string): Promise<{
    available: boolean;
    diff?: DerivationDiff;
    reason?: string;
  }> {
    if (!(await this._canReadSession(sessionId))) {
      logger.warn('拒绝校验他人会话派生结果', { sessionId });
      return { available: false, reason: '会话归属校验未通过' };
    }
    const head = await this._loadDerivationHead(sessionId);
    if (!head) {
      return { available: false, reason: '无事件日志（未落盘或已删除）' };
    }
    const events = await this._loadDerivationEvents(head);
    if (!events) {
      return {
        available: false,
        reason: '无 v1 事件（缺 messageId），不可派生',
      };
    }

    const baseline = deriveMessagesFromEvents(events, [], {
      compactionRanges: head.compactionRanges,
    });
    return {
      available: true,
      diff: diffDerivationMessages(baseline, head.projections),
    };
  }

  /**
   * 读时合成 pending 审批卡片 blocks（P0-2 审批链路）
   * 提交期的 blocks 注入（InboxManager._injectInboxBlock）会被流式持久化覆盖，
   * 改为消息读取时按会话动态附加，确保前端实时拿到审批交互卡片。
   */
  private async _attachPendingApprovalBlocks(
    sessionId: string,
    messages: UnifiedMessage[]
  ): Promise<void> {
    try {
      const { inboxManager } = await import('../InboxManager');
      const lastAssistant = messages
        .filter((m) => m.role === 'assistant')
        .pop();
      if (!lastAssistant) return;
      // 直查 inbox_items.session_id（而非 JOIN session_inbox_map）：
      // Web 提交的审批项无 channelSessionId 不写 map 表，getBySession 会漏掉。
      // 2026-12-26（Phase 18）：走 InboxManager 审批快照缓存（写入版本 + 5s TTL 失效）。
      const { pending: pendingItems } = await inboxManager.getApprovalSnapshot(
        sessionId,
        false
      );
      // 2026-12-26：无 pending 且消息无审批表面 ⇒ 跳过 recent 查询（多数普通消息读取省一次 DB 扫）
      const recentItems =
        pendingItems.length > 0 || messagesHaveApprovalSurface(messages)
          ? (await inboxManager.getApprovalSnapshot(sessionId, true)).recent
          : [];

      // 2026-11-24（真机 `session_mwpj4amge75a67ec4f`：审批已处理/已过期，重启后仍「待审批」）：
      // 会话已**没有**待审批项，但投影里的末条助手仍带 `awaiting_approval` 收尾标记 ⇒ 前端
      // `hasPendingApproval` 的末条兜底命中，状态栏/任务卡永久显示「等待审批」。
      // 读时把该标记与提示文案一并清掉（只认结构化字段，CS02）。
      if (pendingItems.length === 0) {
        // 2026-12-25（真机 session_my00p24cd8447b8152）：审批通过并续跑后，挂起时的
        // 「等待审批」占位保留在上一段 assistant 消息上（末条是续跑的最终回答），
        // 只清末条会让历史占位永久留在气泡与摘要里。会话已无 pending 审批时，
        // 清理所有 assistant 消息上的陈旧收尾标记与提示文案。
        const cleanedIds: string[] = [];
        for (const assistant of messages.filter(
          (m) => m.role === 'assistant'
        )) {
          const cleared = clearAwaitingApprovalTurnMarkers(
            assistant as unknown as {
              content?: unknown;
              blocks?: unknown;
              finishReason?: unknown;
              terminationReason?: unknown;
              metadata?: Record<string, unknown>;
            }
          );
          if (!cleared.changed) continue;
          const target = assistant as unknown as Record<string, unknown>;
          delete target.finishReason;
          delete target.terminationReason;
          if (cleared.message.metadata === undefined) delete target.metadata;
          else target.metadata = cleared.message.metadata;
          target.content = cleared.message.content;
          const blocks = cleared.message.blocks;
          target.blocks = Array.isArray(blocks)
            ? blocks.filter((block) => {
                const b = block as { type?: unknown; content?: unknown };
                return !(
                  b?.type === 'text' &&
                  typeof b.content === 'string' &&
                  b.content.length === 0
                );
              })
            : blocks;
          const id = (assistant as { id?: unknown }).id;
          if (typeof id === 'string' && id.length > 0) cleanedIds.push(id);
        }
        if (cleanedIds.length > 0) {
          const persisted = this.deps.persistClearedApprovalMarkers;
          if (persisted) {
            try {
              await persisted(sessionId, cleanedIds);
              logger.info(
                'attachPendingApprovalBlocks: 清理并持久化陈旧 awaiting_approval 收尾标记',
                { sessionId, messageIds: cleanedIds }
              );
            } catch (err) {
              logger.warn(
                'attachPendingApprovalBlocks: 陈旧审批标记持久化失败（本次仅读时清理）',
                {
                  sessionId,
                  messageIds: cleanedIds,
                  error: err instanceof Error ? err.message : String(err),
                }
              );
            }
          } else {
            logger.debug(
              'attachPendingApprovalBlocks: 清理陈旧的 awaiting_approval 收尾标记（未接线持久化）',
              { sessionId, messageIds: cleanedIds }
            );
          }
        }
      }

      // 锚点 = 最后一条 assistant 消息时间（缺省 now）；窗口覆盖长回合内的全部卡片
      const anchorMs =
        typeof (lastAssistant as { timestamp?: number }).timestamp === 'number'
          ? (lastAssistant as { timestamp: number }).timestamp
          : Date.now();
      const selected = mergeApprovalBlocks(
        selectApprovalItemsForBlocks({
          pending: pendingItems,
          recent: recentItems,
          anchorMs,
        }),
        // 2026-11-17（用户实测：审批已过期却长期「等待审批」）：窗口外但绑定了
        // `toolCallId` 的已处理/已过期项同样合成 —— 卡片缺席会让前端无从对账，
        // 工具卡的 `pendingApproval` 残留就永远清不掉。按 toolCallId 精确归位，不挂错轮次。
        selectResolvedApprovalsLinkedToToolCalls({ recent: recentItems })
      );
      const resolvedCount = selected.filter(
        (i) => i.status !== 'pending'
      ).length;
      // 排查 J-1.3：记录读时合成的待审批/已处理数量，确认审批卡片能注入会话消息
      // 2026-12-26：普通消息读取（无待审批/无已处理卡片）不再落 info，减少日志噪音。
      if (pendingItems.length > 0 || resolvedCount > 0) {
        logger.info('attachPendingApprovalBlocks: 查询待审批项', {
          sessionId,
          pendingCount: pendingItems.length,
          resolvedCount,
        });
      } else {
        logger.debug('attachPendingApprovalBlocks: 查询待审批项（空）', {
          sessionId,
        });
      }

      // 2026-11-24（真机 `session_mwpj4amge75a67ec4f`：审批已处理/已过期，重启后仍「待审批」）：
      // `messages.jsonl` 是追加式投影，历史卡片可能永远停留在提交时的 `pending`；而上面的
      // 选择器只覆盖「窗口内终态 / 绑定 toolCallId 的终态」⇒ 更早的老卡（无 toolCallId 且超窗口）
      // 永远不会被刷新，前端 `hasPendingApproval` 就一直读到 pending 块。
      // 这里按**消息中实际存在的 pending 块 id** 精确回查真实状态；查不到（已删除）按 expired 展示。
      const selectedIds = new Set(selected.map((i) => i.id));
      const stalePendingIds = collectPresentPendingInboxIds(messages).filter(
        (id) => !selectedIds.has(id)
      );
      const staleStatuses: Array<{
        id: string;
        status: string;
        createdAt: number;
      }> = [];
      if (stalePendingIds.length > 0) {
        const looked = await Promise.all(
          stalePendingIds.map((id) => inboxManager.get(id).catch(() => null))
        );
        looked.forEach((item, index) => {
          staleStatuses.push({
            id: stalePendingIds[index],
            status: item?.status ?? 'expired',
            createdAt: item?.createdAt ?? 0,
          });
        });
        logger.info(
          'attachPendingApprovalBlocks: 陈旧 pending 卡按后端状态对齐',
          {
            sessionId,
            staleCount: staleStatuses.length,
            refreshed: staleStatuses.filter((s) => s.status !== 'pending')
              .length,
          }
        );
      }
      if (selected.length === 0 && staleStatuses.length === 0) return;

      // P3-1（2026-11-06）：审批终态会由 InboxManager 写回**原位置的**卡片块
      // ⇒ 已存在的块只就地刷新状态（保持它在历史里的位置），不再重复合成到最后一条消息；
      // 只有从未落过块的项（提交期注入被流式覆盖 / 老会话）才补合成。
      const { missing } = refreshPresentApprovalBlocks(messages, [
        ...selected,
        ...staleStatuses,
      ]);
      const missingIds = new Set(missing);

      const missingItems = selected.filter((item) => missingIds.has(item.id));
      if (missingItems.length === 0) return;

      // 2026-11-12（真机 `session_mwd9bnoyc7e3051cde`）：审批卡必须回到**它发生的那一轮**。
      // 此前所有缺失项一律追加到最后一条 assistant 消息 ⇒ 第 1 轮的 bash 审批卡渲染在第 2 轮末尾
      // （刷新回放时「已处理」卡错位）。归属判据见 `resolveApprovalHostIndex`（时间锚点）。
      const byTarget = new Map<UnifiedMessage, FrontendMessageBlock[]>();
      for (const item of missingItems) {
        const itemMeta = item.metadata as Record<string, unknown> | undefined;
        const block = {
          id: item.id,
          type: 'inbox',
          content: '',
          inboxData: {
            inboxId: item.id,
            type: item.type,
            title: item.title,
            content: item.message || '',
            // P3-1：据实写入状态（pending / replied / expired），前端 InboxBlock 三态已支持
            status: item.status,
            priority: 'normal',
            actions: (item.options?.length
              ? item.options
              : ['approve', 'deny']
            ).map((o) => ({
              label: o === 'approve' ? '批准' : o === 'deny' ? '拒绝' : o,
              reply: o,
              style: o === 'deny' ? ('danger' as const) : ('primary' as const),
            })),
            channelSource: item.channelId,
            // 2026-12-19（P0 默认安全）：风险级与工作区内外标记（与实时注入块同源）
            ...(typeof itemMeta?.risk === 'string'
              ? { risk: itemMeta.risk }
              : {}),
            ...(typeof itemMeta?.workspaceMarker === 'string'
              ? { workspaceMarker: itemMeta.workspaceMarker }
              : {}),
          },
        } as FrontendMessageBlock;
        const toolCallId =
          typeof item.metadata?.toolCallId === 'string'
            ? item.metadata.toolCallId
            : undefined;
        const hostIdx = resolveApprovalHostIndex(messages, {
          createdAt: item.createdAt,
          toolCallId,
        });
        const target = hostIdx >= 0 ? messages[hostIdx] : lastAssistant;
        const bucket = byTarget.get(target);
        if (bucket) bucket.push(block);
        else byTarget.set(target, [block]);
      }
      for (const [target, extra] of byTarget) {
        const existing =
          (target.blocks as unknown as FrontendMessageBlock[]) ?? [];
        target.blocks = [...existing, ...extra];
      }
    } catch (err) {
      // 合成失败不影响消息读取
      void handleError(err, {
        module: 'runtime:api',
        action: 'attach_pending_approval_blocks',
      });
    }
  }

  /**
   * M1 事件溯源：获取会话事件流
   *
   * 通过 ChatManager 持有的 EventLogStorage 读取事件。
   * 首次访问时若 events.jsonl 不存在但 messages.jsonl 存在，ChatManager 自动触发迁移。
   *
   * recent=true（P8 补充，2026-08-26）：未传 fromSeq 时从会话尾部向前取 limit 条
   * （日志/轨迹面板显示最近事件，避免长会话只看到开头 1000 条）。
   */
  async getSessionEvents(
    sessionId: string,
    query?: {
      fromSeq?: number;
      toSeq?: number;
      /**
       * 向前补页（P1-1，2026-09-22）：只取 `seq < beforeSeq` 的事件，返回其中
       * **紧邻该点之前**的一页（至多 `limit` 条）。与 `fromSeq` 互斥优先。
       */
      beforeSeq?: number;
      types?: Array<string>;
      limit?: number;
      recent?: boolean;
    }
  ): Promise<{
    events: Array<LiriEvent>;
    tailSeq: number;
    /** 更早方向是否还有事件（向前补页用；与 `hasMore` 对称） */
    hasEarlier: boolean;
    hasMore: boolean;
    /** 当前未结束 turn 的有界 live 投影快照（仅内核承载会话提供） */
    liveTurnSnapshot?: LiveTurnSnapshot | null;
    /** 事件日志切面 revision（与 SessionObservation.eventRevision 同口径） */
    eventRevision?: string;
    /** 事实源标识：明确 kernel / legacy，避免客户端把字段缺失误判为异常 */
    source?: 'kernel' | 'legacy';
  }> {
    if (!(await this._canReadSession(sessionId))) {
      logger.warn('拒绝读取他人会话事件', { sessionId });
      return { events: [], tailSeq: 0, hasEarlier: false, hasMore: false };
    }
    // 内核承载会话优先读内核事件（含日志格式迁移后的当前代事件）
    const kernelEvents = await this._readKernelEvents(sessionId);
    if (kernelEvents !== null) {
      const tailSeq =
        kernelEvents.length > 0 ? kernelEvents[kernelEvents.length - 1].seq : 0;
      const limit = query?.limit ?? 1000;
      let effectiveFrom = query?.fromSeq;
      let effectiveTo = query?.toSeq;
      if (query?.recent && effectiveFrom === undefined) {
        effectiveFrom = Math.max(1, tailSeq - limit + 1);
      }
      if (query?.beforeSeq !== undefined) {
        effectiveTo = query.beforeSeq - 1;
        effectiveFrom = Math.max(1, query.beforeSeq - limit);
      }
      let selected = kernelEvents;
      if (effectiveFrom !== undefined) {
        selected = selected.filter((e) => e.seq >= effectiveFrom!);
      }
      if (effectiveTo !== undefined) {
        selected = selected.filter((e) => e.seq <= effectiveTo!);
      }
      if (query?.types && query.types.length > 0) {
        const allowed = new Set(query.types);
        selected = selected.filter((e) => allowed.has(e.type));
      }
      selected = selected.slice(0, limit);
      const hasMore =
        selected.length > 0 && selected[selected.length - 1].seq < tailSeq;
      const hasEarlier = selected.length > 0 && selected[0].seq > 1;
      let lastTurnStart = -1;
      for (let i = kernelEvents.length - 1; i >= 0; i -= 1) {
        if (kernelEvents[i].type === 'turn/start') {
          lastTurnStart = i;
          break;
        }
      }
      const liveProjection = new ServerLiveTurnProjection();
      if (lastTurnStart >= 0) {
        for (let i = lastTurnStart; i < kernelEvents.length; i += 1) {
          liveProjection.observeEvent(kernelEvents[i]);
        }
      }
      const kernelReadHook = getSessionGatewayKernelReadProvider();
      let generation = 1;
      if (kernelReadHook?.readSessionGeneration) {
        const actual = await kernelReadHook.readSessionGeneration(sessionId);
        if (typeof actual === 'number') generation = actual;
      }
      return {
        events: selected,
        tailSeq,
        hasEarlier,
        hasMore,
        liveTurnSnapshot: liveProjection.snapshot(),
        eventRevision: makeEventRevision(
          generation,
          tailSeq,
          kernelEvents.length
        ),
        source: SESSION_FACT_SOURCE.kernel,
      };
    }
    // 复用 ChatManager 的事件日志能力（ChatManager 持有 EventLogStorage 实例缓存）
    const chatManager = this.deps.getChatManager() as unknown as {
      _getOrCreateEventLog?(sessionId: string): EventLogStorage;
    };

    const log = chatManager._getOrCreateEventLog?.(sessionId);
    if (!log) {
      return { events: [], tailSeq: 0, hasEarlier: false, hasMore: false };
    }

    // 首次访问时触发迁移（与 ChatManager._appendEventsForMessage 一致）
    if (!log.exists()) {
      // N-52 同族修复（2026-09-22）：迁移器同样需要正确的 worktreeHash 才能找到该会话
      // 投影（`messages.jsonl`）所在分区 —— 传字面量 `'default'` 会查错目录、迁移恒不生效。
      const migrator = new MessageToEventMigrator(
        log,
        sessionId,
        resolveWorktreeHash()
      );
      if (migrator.needsMigration()) {
        await migrator.migrate();
      }
    }

    const limit = query?.limit ?? 1000;

    // recent=true 且未传 fromSeq：尾部优先窗口（最后 limit 条），
    // 覆盖长会话"只看到开头 1000 条"的展示缺口
    let effectiveFrom = query?.fromSeq;
    let effectiveTo = query?.toSeq;
    if (query?.recent && effectiveFrom === undefined) {
      const realTail = await log.getTailSeq();
      effectiveFrom = Math.max(1, realTail - limit + 1);
    }
    // 向前补页（P1-1，2026-09-22）：取 `[beforeSeq - limit, beforeSeq)` 这一页。
    // 说明：`EventLogStorage.read` 的语义是"从 `fromSeq` 向后至多 `limit` 条"，故把
    // `fromSeq` 预置到 `beforeSeq - limit`、`toSeq` 收到 `beforeSeq - 1` 即恰好命中该窗口
    //（**无需在存储层新增反向读能力**）。到顶时 `fromSeq` 被钳到 1 ⇒ 自然返回不足一页。
    if (query?.beforeSeq !== undefined) {
      effectiveTo = query.beforeSeq - 1;
      effectiveFrom = Math.max(1, query.beforeSeq - limit);
    }

    // types: string[] → LiriEventType[]（HTTP 入参为字符串，运行时已校验）
    const logQuery = query
      ? {
          fromSeq: effectiveFrom,
          toSeq: effectiveTo,
          types: query.types as Array<LiriEvent['type']> | undefined,
          limit: query.limit,
        }
      : undefined;
    // 2026-12-27 Issue #668：legacy 读取 limit 被夹到 10000；limit 更大的全量读取
    // （read-state/turn-revert/relations/occurrences/telemetry 等）按 fromSeq 分页取全。
    const events = await readEventsPaged((q) => log.read(q), logQuery);
    const tailSeq = await log.getTailSeq();
    const hasMore =
      events.length > 0 && events[events.length - 1].seq < tailSeq;
    // 更早方向是否还有：首条 seq > 1 即说明该侧存在更早事件（seq 自 1 起单调）
    const hasEarlier = events.length > 0 && events[0].seq > 1;

    // legacy 事实源明确标记 source=legacy，且不伪造 eventRevision/liveTurnSnapshot
    return {
      events,
      tailSeq,
      hasEarlier,
      hasMore,
      source: SESSION_FACT_SOURCE.legacy,
    };
  }

  /**
   * legacy 会话的轻量 observation identity（不读取完整事件数组/不建快照）。
   * 供 stats/outline/search 等缓存身份读取使用；kernel 会话由 KernelSessionRuntime.observeMeta 处理。
   */
  async getLegacyObservationMeta(
    sessionId: string
  ): Promise<SessionObservationMeta | null> {
    if (!(await this._canReadSession(sessionId))) {
      logger.warn('拒绝读取他人会话 observation meta', { sessionId });
      return null;
    }
    const chatManager = this.deps.getChatManager() as unknown as {
      _getOrCreateEventLog?(sessionId: string): EventLogStorage;
    };
    const log = chatManager._getOrCreateEventLog?.(sessionId);
    if (!log) return null;
    if (!log.exists()) {
      const migrator = new MessageToEventMigrator(
        log,
        sessionId,
        resolveWorktreeHash()
      );
      if (migrator.needsMigration()) {
        await migrator.migrate();
      }
    }
    const tailSeq = await log.getTailSeq();
    const eventCount = await log.getEventCount();
    const generation = 1;
    return {
      sessionId,
      generation,
      lastSeq: tailSeq,
      eventCount,
      eventRevision: makeEventRevision(generation, tailSeq, eventCount),
    };
  }
}
