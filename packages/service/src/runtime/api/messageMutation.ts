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
 * CoreAPIImpl 批 B3 纯搬迁（2026-10-05）：C14 消息编辑 / 回滚。
 *
 * 自同目录 `CoreAPIImpl.ts` 外迁 —— 方法体逐字保留（仅把 `this.<宿主依赖>` 改写为
 * `this.deps.<getter>()`）。宿主依赖经 {@link MessageMutationDeps} 的 getter 注入
 * （宿主 `chatManager` / `sessionManager` 本身即懒解析 getter ⇒ 用 getter 注入零初始化顺序陷阱）。
 *
 * 宿主保留 `updateMessageBlocks` / `deleteMessage` / `truncateMessages` 三个对外薄转发
 *（`CoreAPIImpl implements CoreAPI` + HTTP 消费者）；`_filterDeletedRanges` 随迁并改名为
 * **public** `filterDeletedRanges`（泛型 `<T>` 保留）—— 其语义属本簇（删除墓碑的读侧过滤），
 * 由宿主 `sessionMessagesRead` 的 `getFilterDeletedRanges` 经注入调用。
 *
 * ⚠️ 惰性引用环（**无构造顺序问题、无运行时递归**）：本模块的
 * `getDeriveSessionMessagesFromEvents` 指向 B2 `SessionMessagesRead._deriveSessionMessagesFromEvents`，
 * 而 B2 的 `getFilterDeletedRanges` 指向本模块 `filterDeletedRanges` —— 两模块互指。因两者均为
 * **调用时**求值的闭包（而非构造期解引用），且 `derive` 不调 `filter`、`filter` 不调 `derive`，
 * 故不存在初始化顺序陷阱，也不存在运行时递归。
 */

import {
  addDeletedRange,
  isSeqInDeletedRanges,
} from '@modules/session/storage/deletedRanges';
import {
  getSessionGatewayKernelProjectionProvider,
  type SessionProjectionOverlay,
} from '@modules/session';
import type { SessionManager } from '@modules/session/types/session';
import type { UnifiedMessage } from '@modules/session/types/UnifiedMessage.js';
import type { RuntimeChatManagerRef } from './runtimeChatManagerRef';
import type { MessageOverride } from './messageOverrides';
import { clearAwaitingApprovalTurnMarkers } from '@shared/types';
import { getLogger } from '@openliri/infra/monitoring';
import { handleError } from '@openliri/infra/error';

const logger = getLogger('runtime:api:CoreAPIImpl');

/**
 * B3（2026-10-05）：宿主依赖（全 getter，零初始化顺序陷阱）。
 */
export interface MessageMutationDeps {
  getChatManager: () => RuntimeChatManagerRef;
  getSessionManager: () => SessionManager;
  /** C20（宿主 `CoreAPIImpl.cleanupOrphanAttachments`）：删除消息后清理孤儿附件。 */
  getCleanupOrphanAttachments: () => (
    sessionId: string,
    ids: string[]
  ) => Promise<void>;
  /** B2 模块（public `_deriveSessionMessagesFromEvents`）：事件派生消息（墓碑区间定位用）。 */
  getDeriveSessionMessagesFromEvents: () => (
    sessionId: string
  ) => Promise<unknown>;
}

/**
 * B3（2026-10-05）：消息编辑 / 回滚（消息块更新 / 单条删除 / 墓碑读侧过滤 / 截断回退）。
 */
export class MessageMutation {
  constructor(private readonly deps: MessageMutationDeps) {}

  /**
   * 会话是否正在流式执行（#2852）：以 ChatManager 权威流态为准；
   * 仅在测试/旧适配器未提供 `isSessionStreaming` 时回退旧 metadata 标志。
   */
  private isSessionStreaming(sessionId: string): boolean {
    const chatManager = this.deps.getChatManager();
    if (typeof chatManager.isSessionStreaming === 'function') {
      return chatManager.isSessionStreaming(sessionId) === true;
    }
    const session = this.deps.getSessionManager().getSession(sessionId);
    return session?.metadata?.isStreaming === true;
  }

  async updateMessageBlocks(
    sessionId: string,
    messageId: string,
    blocks: Array<Record<string, unknown>>,
    text?: string,
    override?: MessageOverride
  ): Promise<void> {
    await this.deps
      .getChatManager()
      .updateMessageBlocks(sessionId, messageId, blocks, text);
    if (override) {
      await this.persistMessageOverride(sessionId, messageId, override);
    }
  }

  /**
   * #2918：审批已无 pending 时，把读路径识别出的陈旧 `awaiting_approval` 标记一次性落盘。
   *
   * 1. `messageOverrides[messageId].clearAwaitingApprovalTurnMarker=true` → 读时派生覆盖
   *    幂等清理（事件日志不可变，不能回写旧事件）；
   * 2. 若旧链投影存在，清理对应消息行并折叠重复快照，确保 `messages.jsonl` 也不再残留；
   * 3. 同步内存会话消息，避免后续上下文构建继续携带旧提示。
   */
  async persistClearedApprovalMarkers(
    sessionId: string,
    messageIds: readonly string[]
  ): Promise<void> {
    const ids = [
      ...new Set(
        messageIds.filter(
          (id): id is string => typeof id === 'string' && id.length > 0
        )
      ),
    ];
    if (ids.length === 0) return;

    const session = this.deps.getSessionManager().getSession(sessionId);
    if (session && Array.isArray(session.messages)) {
      let memoryChanged = false;
      for (let i = 0; i < session.messages.length; i += 1) {
        const message = session.messages[i];
        if (!ids.includes(message.id)) continue;
        const { changed, message: clearedMessage } =
          clearAwaitingApprovalTurnMarkers(message as never);
        if (!changed) continue;
        session.messages[i] =
          clearedMessage as (typeof session.messages)[number];
        memoryChanged = true;
      }
      if (memoryChanged) {
        session.updatedAt = new Date();
        this.deps.getSessionManager().updateSession?.(session);
      }
    }

    const overrides: Record<string, MessageOverride> = {};
    for (const id of ids) {
      overrides[id] = { clearAwaitingApprovalTurnMarker: true };
    }
    await this.persistMessageOverrides(sessionId, overrides);
    await this.persistCleanedProjectionMessages(sessionId, ids);
  }

  /**
   * 2026-11-11：把本次 `blocks` / 正文写入会话元数据的**读时覆盖表**。
   *
   * 事件日志不可变、且 `getSessionMessages` 以事件派生为主源 ⇒ 历史消息的
   * `updateMessageBlocks` 只写投影时前端读不到（真机：清理重复收尾提示，投影已改、界面不变）。
   * 覆盖表由 `sessionMessagesRead` 在派生结果上读时应用（`applyMessageOverrides`）。
   */
  private async persistMessageOverride(
    sessionId: string,
    messageId: string,
    override: MessageOverride
  ): Promise<void> {
    await this.persistMessageOverrides(sessionId, { [messageId]: override });
  }

  private async persistMessageOverrides(
    sessionId: string,
    overrides: Record<string, MessageOverride>
  ): Promise<void> {
    const session = this.deps.getSessionManager().getSession(sessionId);
    const gateway = this.deps.getChatManager().getSessionGateway?.();
    let stored: { metadata?: Record<string, unknown> } | null = null;
    try {
      stored = (await gateway?.getSession(sessionId)) as {
        metadata?: Record<string, unknown>;
      } | null;
    } catch (err) {
      await handleError(err, {
        module: 'runtime:api',
        action: 'persistMessageOverrides:getSession',
        context: { sessionId },
      });
    }

    const sessionMetadata = session?.metadata as
      | Record<string, unknown>
      | undefined;
    const storedMetadata = stored?.metadata;
    const baseMetadata = sessionMetadata ?? storedMetadata;
    if (!baseMetadata) {
      logger.warn('updateMessageBlocks: 会话未加载，读时覆盖未写入', {
        sessionId,
        messageIds: Object.keys(overrides),
      });
      return;
    }
    const previous =
      baseMetadata.messageOverrides &&
      typeof baseMetadata.messageOverrides === 'object'
        ? (baseMetadata.messageOverrides as Record<string, unknown>)
        : {};
    // 只存小字段（正文 + 隐藏块 id + 审批标记清理标记）；存整份 blocks 会让 session.json 膨胀到百 KB
    const next: Record<string, unknown> = { ...previous };
    for (const [messageId, override] of Object.entries(overrides)) {
      const existing =
        previous[messageId] && typeof previous[messageId] === 'object'
          ? (previous[messageId] as Record<string, unknown>)
          : {};
      next[messageId] = {
        ...existing,
        ...(override.content !== undefined
          ? { content: override.content }
          : {}),
        ...(override.hiddenBlockIds?.length
          ? { hiddenBlockIds: override.hiddenBlockIds }
          : {}),
        ...(override.clearAwaitingApprovalTurnMarker === true
          ? { clearAwaitingApprovalTurnMarker: true }
          : {}),
      };
    }
    if (session?.metadata) {
      session.metadata.messageOverrides = next;
      this.deps.getSessionManager().updateSession?.(session);
    }
    if (stored) {
      try {
        stored.metadata = {
          ...(stored.metadata ?? {}),
          messageOverrides: next,
        };
        await gateway?.updateSession(stored);
      } catch (err) {
        await handleError(err, {
          module: 'runtime:api',
          action: 'updateMessageBlocks:persistOverride',
          context: { sessionId, messageIds: Object.keys(overrides) },
        });
      }
    }
    await this.appendKernelProjectionSnapshot(sessionId);
  }

  /**
   * 清理旧链 `messages.jsonl` 投影中残留的陈旧审批标记，并折叠重复快照。
   * 仅更新投影行（不推进 lastEventSeq）；投影不可用/无变化时静默 no-op。
   */
  private async persistCleanedProjectionMessages(
    sessionId: string,
    ids: readonly string[]
  ): Promise<void> {
    const gateway = this.deps.getChatManager().getSessionGateway?.();
    if (
      !gateway ||
      typeof gateway.getMessages !== 'function' ||
      typeof gateway.updateMessage !== 'function'
    ) {
      return;
    }
    try {
      const messages = await gateway.getMessages(sessionId);
      const idSet = new Set(ids);
      let updated = 0;
      for (const message of messages ?? []) {
        if (!idSet.has(message.id)) continue;
        const cleared = clearAwaitingApprovalTurnMarkers(message as never) as {
          changed: boolean;
          message: UnifiedMessage;
        };
        if (!cleared.changed) continue;
        await gateway.updateMessage(sessionId, message.id, cleared.message);
        updated += 1;
      }
      if (updated > 0 && typeof gateway.foldMessageProjection === 'function') {
        await gateway.foldMessageProjection(sessionId);
      }
    } catch (err) {
      await handleError(err, {
        module: 'runtime:api',
        action: 'persistClearedApprovalMarkers:projection',
        context: { sessionId, messageIds: ids },
      });
    }
  }

  /**
   * 把当前会话 metadata 的删除墓碑/消息编辑快照追加为内核事件（仅内核承载会话生效）；
   * 失败不阻断消息修改（metadata 兼容覆盖仍生效），记录告警供观测。
   */
  private async appendKernelProjectionSnapshot(
    sessionId: string
  ): Promise<void> {
    const provider = getSessionGatewayKernelProjectionProvider();
    if (!provider) return;
    try {
      let metadata = this.deps.getSessionManager().getSession(sessionId)
        ?.metadata as Record<string, unknown> | undefined;
      if (!metadata) {
        const gateway = this.deps.getChatManager().getSessionGateway?.();
        const stored = (await gateway?.getSession(sessionId)) as {
          metadata?: Record<string, unknown>;
        } | null;
        metadata = stored?.metadata;
      }
      if (!metadata) return;
      const deletedMessageRanges = Array.isArray(metadata.deletedMessageRanges)
        ? (metadata.deletedMessageRanges as SessionProjectionOverlay['deletedMessageRanges'])
        : [];
      const messageOverrides =
        metadata.messageOverrides &&
        typeof metadata.messageOverrides === 'object'
          ? (metadata.messageOverrides as SessionProjectionOverlay['messageOverrides'])
          : {};
      const result = await provider.appendProjection(sessionId, {
        deletedMessageRanges,
        messageOverrides,
      });
      if (!result.ok && !result.skipped) {
        logger.warn('内核投影事件写入失败（metadata 兼容覆盖仍生效）', {
          sessionId,
          reason: result.reason,
        });
      }
    } catch (err) {
      logger.warn('内核投影事件写入异常（metadata 兼容覆盖仍生效）', {
        sessionId,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  /**
   * 删除单条消息（软删除）
   */
  async deleteMessage(
    sessionId: string,
    messageId: string
  ): Promise<{ success: boolean; messages: Array<Record<string, unknown>> }> {
    const gateway = this.deps.getChatManager().getSessionGateway();
    if (!gateway) {
      throw new Error('SessionGateway not available');
    }

    // 并发防护：检查是否正在流式输出（权威运行态，见 #2852）
    if (this.isSessionStreaming(sessionId)) {
      const err = new Error('Cannot delete message while streaming');
      (err as unknown as Record<string, unknown>).statusCode = 409;
      throw err;
    }

    const session = this.deps.getSessionManager().getSession(sessionId);
    // 校验消息存在且是 user 消息
    const messages = await gateway.getMessages(sessionId);
    const targetMsg = messages.find((m) => m.id === messageId);
    if (!targetMsg) {
      const err = new Error('Message not found');
      (err as unknown as Record<string, unknown>).statusCode = 404;
      throw err;
    }
    if (targetMsg.role !== 'user' && targetMsg.role !== 'assistant') {
      const err = new Error('Only user or assistant messages can be deleted');
      (err as unknown as Record<string, unknown>).statusCode = 400;
      throw err;
    }

    /**
     * 2026-11-11：**单条 assistant 删除**（受控）。
     *
     * 用途：清理重复的收尾提示 / 重复终稿（真机 `session_mwbpcffhbe33e6fcdc` 单轮写了
     * 7 条相同的「⏸ 有工具调用正在等待你的审批」）。
     *
     * 安全边界：只允许删除**不向模型声明工具调用**的助手消息。请求构建侧只读
     * `metadata.tool_calls`（`streamMessageLifecycle.buildApiMessagesForStream`），
     * 删除这类消息不会让 `role: 'tool'` 结果失去归属；反之直接拒绝。
     * `blocks` 里的 tool_call 仅用于前端展示，故只作兜底判断。
     */
    const singleAssistant = targetMsg.role === 'assistant';
    if (singleAssistant) {
      // 2026-11-11（P1）：**结构性判定** —— 以派生结果为准收集该消息声明的 toolCallId，
      // 并确认没有 `role:'tool'` 结果引用它们。只看 `targetMsg` 会漏：投影与派生两套
      // 数据面的字段形态不同（`blocks` 可能只在一侧出现），真机曾因此删掉带工具卡片的消息。
      const declared = collectDeclaredToolCallIds(targetMsg);
      let derived: Array<Record<string, unknown>> | null = null;
      try {
        derived =
          ((await this.deps.getDeriveSessionMessagesFromEvents()(
            sessionId
          )) as Array<Record<string, unknown>> | null) ?? null;
      } catch {
        // @ignore-catch — 下方按 fail-closed 处理（无法证明无归属就不删）
        derived = null;
      }
      if (!derived) {
        const err = new Error(
          'Cannot verify tool ownership; refusing to delete assistant message'
        );
        (err as unknown as Record<string, unknown>).statusCode = 409;
        throw err;
      }
      const derivedTarget = derived.find((message) => message.id === messageId);
      if (derivedTarget) {
        for (const id of collectDeclaredToolCallIds(derivedTarget)) {
          declared.add(id);
        }
      }
      const stillReferenced = derived.some(
        (message) =>
          message.role === 'tool' && declared.has(toolCallIdOf(message) ?? '')
      );
      if (declared.size > 0 || stillReferenced) {
        const err = new Error(
          'Assistant message with tool calls cannot be deleted individually'
        );
        (err as unknown as Record<string, unknown>).statusCode = 400;
        throw err;
      }
    }

    // ── N-50（2026-09-20）修复：删除**整轮**（该提问 + 其助手/工具回复），避免遗留孤儿回复 ──
    //
    // 原实现只删该条 user 消息，其助手/工具回复仍留在投影（`messages.jsonl`）⇒ 界面上出现
    // "没有提问的回复气泡"（实测证据见台账 N-50）。改为删除该轮全部条目：
    // 从该 user 消息起，到下一个 user 消息之前止。
    //
    // 注（N-52，2026-09-20 修复 / 2026-09-22 复核）：`_deriveSessionMessagesFromEvents` 已改走
    // `_getOrCreateEventLog()`（`resolveWorktreeHash()` 单一真源 + LRU 缓存）⇒ **事件派生读路径已生效**
    //（旧实现把 `'default'` 当 worktreeHash ⇒ `exists()` 恒 false ⇒ 当时实际读源确为投影）。
    // 与之配套的"按轮次 seq 墓碑 + 读时过滤"（`_filterDeletedRanges`）已同批落地（见下方
    // `startSeq`/`endSeq`）—— 否则被删轮次会被事件重新派生出来。
    const targetIndex = messages.findIndex((m) => m.id === messageId);
    let turnEndIndex = messages.length;
    if (!singleAssistant) {
      for (let i = targetIndex + 1; i < messages.length; i++) {
        if (messages[i].role === 'user') {
          turnEndIndex = i;
          break;
        }
      }
    }
    // assistant ⇒ 只删这一条；user ⇒ 仍按 N-50 口径删整轮
    const turnMessageIds = singleAssistant
      ? [messageId]
      : messages.slice(targetIndex, turnEndIndex).map((m) => m.id);

    // N-50 墓碑（与 N-52 修复同批）：记录该轮的**事件 seq 区间** —— 派生读路径生效后，仅删
    // 投影不足以移除该轮（agg 会按事件重新派生）⇒ 读时按墓碑过滤（`_filterDeletedRanges`）。
    // 区间边界取**派生结果**的 `lastEventSeq` —— 与读时过滤比较的是同一 seq 空间。
    let startSeq: number | undefined;
    let endSeq: number | null = null;
    try {
      const derived = (await this.deps.getDeriveSessionMessagesFromEvents()(
        sessionId
      )) as Array<{ id: string; role: string; lastEventSeq?: number }> | null;
      const idx = derived?.findIndex((m) => m.id === messageId) ?? -1;
      const from = idx >= 0 ? derived?.[idx]?.lastEventSeq : undefined;
      if (idx >= 0 && typeof from === 'number' && Number.isFinite(from)) {
        startSeq = from;
        if (singleAssistant) {
          // 单条 assistant：墓碑只覆盖**本条**的 seq（闭区间），不波及相邻消息
          endSeq = from;
        } else {
          const nextUser = derived
            ?.slice(idx + 1)
            .find((m) => m.role === 'user');
          const nextSeq = nextUser?.lastEventSeq;
          if (typeof nextSeq === 'number' && Number.isFinite(nextSeq)) {
            endSeq = Math.max(nextSeq - 1, from);
          } else {
            // 无后续 user：墓碑上界取被删轮次内最大 lastEventSeq（闭区间），
            // 不能用 null——否则之后新增消息 seq 更大也会被永久过滤隐藏。
            let maxSeq = from;
            for (const m of derived?.slice(idx) ?? []) {
              const s = m.lastEventSeq;
              if (typeof s === 'number' && Number.isFinite(s) && s > maxSeq) {
                maxSeq = s;
              }
            }
            endSeq = maxSeq;
          }
        }
      }
    } catch (err) {
      await handleError(err, {
        module: 'runtime:api',
        action: 'deleteMessage:computeDeletedRange',
        context: { sessionId, messageId },
      });
    }

    if (startSeq === undefined) {
      logger.warn(
        'deleteMessage: 未能定位该轮的事件 seq 区间，墓碑未写入（投影侧仍已整轮删除）',
        { sessionId, messageId, turnMessageIds }
      );
    } else {
      const ranges = addDeletedRange(session?.metadata?.deletedMessageRanges, {
        startSeq,
        endSeq,
      });
      if (session?.metadata) {
        session.metadata.deletedMessageRanges = ranges;
        this.deps.getSessionManager().updateSession?.(session);
      }
      try {
        const storedSession = (await gateway.getSession(sessionId)) as {
          metadata: Record<string, unknown>;
        } | null;
        if (storedSession) {
          storedSession.metadata.deletedMessageRanges = ranges;
          await gateway.updateSession(storedSession);
        }
      } catch (err) {
        await handleError(err, {
          module: 'runtime:api',
          action: 'deleteMessage:persistDeletedRange',
          context: { sessionId, messageId, ranges },
        });
      }
    }

    // 投影侧：删除该轮全部条目（用户消息 + 其助手/工具回复）
    await gateway.deleteMessages(sessionId, turnMessageIds);
    await this.appendKernelProjectionSnapshot(sessionId);

    // 附件清理（引用计数归零时删除文件）
    this.deps
      .getCleanupOrphanAttachments()(sessionId, turnMessageIds)
      .catch((err) => {
        logger.debug('附件清理失败（非关键）', { error: String(err) });
      });

    // 审计日志
    logger.info('Message deleted', {
      module: 'audit:message',
      sessionId,
      messageId,
      // N-50：记录整轮删除范围 + 事件 seq 墓碑，便于追溯"连带删了哪些回复"
      deletedMessageIds: turnMessageIds,
      deletedRange: startSeq === undefined ? null : { startSeq, endSeq },
      timestamp: new Date().toISOString(),
    });

    // 返回更新后的消息列表
    const updatedMessages = await gateway.getMessages(sessionId);
    return {
      success: true,
      messages: updatedMessages.map((m) => ({
        id: m.id,
        role: m.role,
        content: typeof m.content === 'string' ? m.content : '',
        timestamp: m.timestamp,
      })),
    };
  }

  /**
   * N-50（2026-09-20）：按会话元数据的"删除墓碑"过滤**事件派生**消息。
   *
   * 无墓碑时零成本返回原数组（绝大多数会话）；过滤键为派生消息的 `lastEventSeq`
   * （事件派生两条分支都会带上：`agg.maxChunkSeq`）。仅作用于事件派生路径 ——
   * 投影回退路径依赖 `deleteMessage` 已整轮删除投影条目。
   *
   * B3（2026-10-05）：随 C14 外迁，由 `private _filterDeletedRanges` 改名为模块 public
   * `filterDeletedRanges`（泛型 `<T>` 保留）；宿主 `sessionMessagesRead` 经
   * `getFilterDeletedRanges` 注入调用。
   */
  public filterDeletedRanges<T>(sessionId: string, messages: T[]): T[] {
    const ranges = this.deps.getSessionManager().getSession(sessionId)
      ?.metadata?.deletedMessageRanges;
    if (!ranges || ranges.length === 0) return messages;
    const kept = messages.filter(
      (m) =>
        !isSeqInDeletedRanges(
          (m as { lastEventSeq?: unknown }).lastEventSeq,
          ranges
        )
    );
    if (kept.length !== messages.length) {
      logger.info('已按删除墓碑过滤事件派生消息', {
        module: 'runtime:api',
        sessionId,
        before: messages.length,
        after: kept.length,
        ranges,
      });
    }
    return kept;
  }

  /**
   * 截断消息（回退到指定消息之前）
   */
  async truncateMessages(
    sessionId: string,
    beforeMessageId: string
  ): Promise<{
    success: boolean;
    messages: Array<Record<string, unknown>>;
    remainingRollbacks: number;
    deletedMessageIds: string[];
    undoResults: Array<{ roundId: number; success: boolean; error?: string }>;
  }> {
    const gateway = this.deps.getChatManager().getSessionGateway();
    if (!gateway) {
      throw new Error('SessionGateway not available');
    }

    // 并发防护：检查是否正在流式输出（权威运行态，见 #2852）
    const session = this.deps.getSessionManager().getSession(sessionId);
    if (this.isSessionStreaming(sessionId)) {
      const err = new Error('Cannot rollback while streaming');
      (err as unknown as Record<string, unknown>).statusCode = 409;
      throw err;
    }

    // 回退次数限制检查
    const rollbackCount: number =
      (session?.metadata?.rollbackCount as number) ?? 0;
    const MAX_ROLLBACKS = 5;
    if (rollbackCount >= MAX_ROLLBACKS) {
      const err = new Error('Rollback limit reached (max 5)');
      (err as unknown as Record<string, unknown>).statusCode = 429;
      throw err;
    }

    // 收集要删除的消息 ID（beforeMessageId 及之后的所有消息）
    const messages = await gateway.getMessages(sessionId);
    const targetIndex = messages.findIndex((m) => m.id === beforeMessageId);
    if (targetIndex === -1) {
      const err = new Error('Target message not found');
      (err as unknown as Record<string, unknown>).statusCode = 404;
      throw err;
    }
    if (messages[targetIndex].role !== 'user') {
      const err = new Error('Can only rollback to a user message');
      (err as unknown as Record<string, unknown>).statusCode = 400;
      throw err;
    }

    const messagesToDelete = messages.slice(targetIndex);
    const deletedMessageIds = messagesToDelete.map((m) => m.id);

    // 事件派生读路径按 seq 墓碑过滤：截断必须记录 [startSeq, endSeq] 墓碑，
    // 否则投影删除后刷新/回放会把被截断消息重新派生出来。
    // 上界取被截断派生消息的最大 lastEventSeq（闭区间），不使用 null 避免隐藏后续新消息。
    try {
      const derived = (await this.deps.getDeriveSessionMessagesFromEvents()(
        sessionId
      )) as Array<{ id: string; role: string; lastEventSeq?: number }> | null;
      const idx = derived?.findIndex((m) => m.id === beforeMessageId) ?? -1;
      const from = idx >= 0 ? derived?.[idx]?.lastEventSeq : undefined;
      if (idx >= 0 && typeof from === 'number' && Number.isFinite(from)) {
        let maxSeq = from;
        for (const m of derived?.slice(idx) ?? []) {
          const s = m.lastEventSeq;
          if (typeof s === 'number' && Number.isFinite(s) && s > maxSeq) {
            maxSeq = s;
          }
        }
        const ranges = addDeletedRange(
          session?.metadata?.deletedMessageRanges,
          {
            startSeq: from,
            endSeq: maxSeq,
          }
        );
        if (session?.metadata) {
          session.metadata.deletedMessageRanges = ranges;
          this.deps.getSessionManager().updateSession?.(session);
        }
        try {
          const storedSession = (await gateway.getSession(sessionId)) as {
            metadata: Record<string, unknown>;
          } | null;
          if (storedSession) {
            storedSession.metadata.deletedMessageRanges = ranges;
            await gateway.updateSession(storedSession);
          }
        } catch (err) {
          await handleError(err, {
            module: 'runtime:api',
            action: 'truncateMessages:persistDeletedRange',
            context: { sessionId, beforeMessageId, ranges },
          });
        }
      } else {
        logger.warn(
          'truncateMessages: 未能定位截断的消息 seq 区间，墓碑未写入（投影侧仍已删除）',
          { sessionId, beforeMessageId, deletedMessageIds }
        );
      }
    } catch (err) {
      await handleError(err, {
        module: 'runtime:api',
        action: 'truncateMessages:computeDeletedRange',
        context: { sessionId, beforeMessageId },
      });
    }

    // === 文件回滚（核心新增） ===
    let undoResults: Array<{
      roundId: number;
      success: boolean;
      error?: string;
    }> = [];
    const roundIndex = session?.metadata?.roundIndex;
    if (roundIndex && beforeMessageId in roundIndex) {
      const targetRoundId = roundIndex[beforeMessageId];
      const maxRound =
        (session?.metadata?.roundCounter as number) ?? targetRoundId;
      try {
        undoResults = await this.deps
          .getChatManager()
          .undoRoundsSince(sessionId, targetRoundId, maxRound, roundIndex);
        logger.info('File rollback completed', {
          sessionId,
          targetRoundId,
          undoCount: undoResults.length,
          failedCount: undoResults.filter((r) => !r.success).length,
        });
      } catch (err) {
        logger.warn('File rollback failed, continuing with message deletion', {
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }

    // 批量软删除
    await gateway.deleteMessages(sessionId, deletedMessageIds);
    await this.appendKernelProjectionSnapshot(sessionId);

    // 附件清理（引用计数归零时删除文件）
    this.deps
      .getCleanupOrphanAttachments()(sessionId, deletedMessageIds)
      .catch((err) => {
        logger.debug('附件清理失败（非关键）', { error: String(err) });
      });

    // 审计日志
    logger.info('Messages truncated (rollback)', {
      module: 'audit:message',
      sessionId,
      beforeMessageId,
      deletedMessageIds,
      undoResults: undoResults.map((r) => ({
        roundId: r.roundId,
        success: r.success,
      })),
      timestamp: new Date().toISOString(),
    });

    // 递增回退计数
    if (session) {
      session.metadata.rollbackCount = rollbackCount + 1;
      this.deps.getSessionManager().updateSession?.(session);
    }

    // 返回更新后的消息列表
    const updatedMessages = await gateway.getMessages(sessionId);
    return {
      success: true,
      messages: updatedMessages.map((m) => ({
        id: m.id,
        role: m.role,
        content: typeof m.content === 'string' ? m.content : '',
        timestamp: m.timestamp,
      })),
      remainingRollbacks: MAX_ROLLBACKS - (rollbackCount + 1),
      deletedMessageIds,
      undoResults,
    };
  }
}

/**
 * 2026-11-11（P1）：收集一条消息**声明**的工具调用 id（两套数据面兼容）。
 *
 * - 请求构建面：`metadata.tool_calls[]`；
 * - 前端展示面：`blocks[]` 的 `tool_call` / `tool_use`（id 在 `toolCallId` 或 `toolCall.id`）。
 */
function collectDeclaredToolCallIds(message: unknown): Set<string> {
  const ids = new Set<string>();
  if (!message || typeof message !== 'object') return ids;
  const record = message as Record<string, unknown>;
  const declared = (record.metadata as { tool_calls?: unknown } | undefined)
    ?.tool_calls;
  if (Array.isArray(declared)) {
    for (const call of declared) {
      const id = (call as { id?: unknown } | null)?.id;
      if (typeof id === 'string' && id) ids.add(id);
    }
  }
  if (Array.isArray(record.blocks)) {
    for (const block of record.blocks) {
      const shape = block as {
        type?: string;
        toolCallId?: string;
        toolCall?: { id?: string };
      } | null;
      if (!shape) continue;
      if (shape.type !== 'tool_call' && shape.type !== 'tool_use') continue;
      const id = shape.toolCallId ?? shape.toolCall?.id;
      if (typeof id === 'string' && id) ids.add(id);
    }
  }
  return ids;
}

/** 2026-11-11（P1）：取 tool 消息引用的 toolCallId（投影 / 派生两套字段）。 */
function toolCallIdOf(message: Record<string, unknown>): string | undefined {
  if (typeof message.toolCallId === 'string' && message.toolCallId) {
    return message.toolCallId;
  }
  const metadata = message.metadata as
    | { toolCallId?: unknown; tool_call_id?: unknown }
    | undefined;
  for (const value of [metadata?.toolCallId, metadata?.tool_call_id]) {
    if (typeof value === 'string' && value) return value;
  }
  return undefined;
}
