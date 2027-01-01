/**
 * SessionAgentOps 会话生命周期基类（P3-3 #1824/#1828 自 sessionAgentOps.ts 抽出）
 */
import {
  filterTaskPartitionMessages,
  isTaskPartitionMessage,
} from '@openliri/service/runtime/api/messagePartition';
import type { ChatManager } from '@modules/chat';
import { DataSessionStatus } from '@modules/session/types/session';
import { SessionStatus } from '@modules/session/types/UnifiedSession';
import {
  clearStaleRecoveryMarkers,
  closeOpenTurnForReset,
} from '@modules/session';
import type { DerivationDiff, LiteSessionSummary } from '@modules/session';
import type { LiriEvent } from '@modules/session/types/events';
import type {
  ToolInfo,
  ToolCallSpec,
  ToolResult,
  SessionInfo,
  SessionCreateParams,
  AgentProgress,
  ConvertFileParams,
} from './CoreAPI';
import type { SessionRoundSummariesResult } from '@openliri/service/runtime/api/roundSummaries';
import {
  resolveSessionCounts,
  resolveWorkspaceStatus,
} from './sessionAgentOpsSupport';
import { SessionAgentOpsToolsBase } from './sessionAgentOpsToolsBase';
import { getLogger } from '@openliri/infra/monitoring';

const logger = getLogger('runtime:api:CoreAPIImpl');

import type { SessionAgentOpsDeps } from './sessionAgentOpsSupport';

import {
  countConversationMessages,
  countUserMessages,
} from './sessionAgentOpsSupport';

export class SessionAgentOpsSessionBase extends SessionAgentOpsToolsBase {
  constructor(deps: SessionAgentOpsDeps) {
    super(deps);
  }

  async createSession(params?: SessionCreateParams): Promise<SessionInfo> {
    const session = await this.deps.getChatManager().createSession({
      ...(params?.id ? { id: params.id } : {}),
      title: params?.title || 'New Session',
      tags: params?.tags,
      mode: params?.mode,
      metadata: params?.metadata,
    });

    return {
      id: session.id,
      title: session.title,
      createdAt: session.createdAt,
      updatedAt: session.updatedAt,
      messageCount: countConversationMessages(session.messages),
      roundCount: countUserMessages(session.messages),
      metadata: session.metadata,
    };
  }

  /**
   * D3（2026-08-24）：事件级 fork——委托 ChatManager → SessionGateway.forkSession
   *
   * 子会话刚创建（messages.jsonl 为空），messageCount/roundCount 置 0；
   * 历史对话以事件前缀保留（[1..boundary]，seq 不变），血缘在 session.metadata。
   */
  async forkSession(
    sourceId: string,
    options: {
      boundary?: number;
      childTitle?: string;
      defaultChildTitle?: string;
      childId?: string;
      truncateBeforeMessageId?: string;
      sideChat?: boolean;
    } = {}
  ): Promise<{
    success: boolean;
    session?: SessionInfo;
    boundary?: number;
    copied?: number;
    error?: string;
  }> {
    const result = await this.deps
      .getChatManager()
      .forkSession(sourceId, options);
    if (!result.success || !result.session) {
      return {
        success: result.success,
        boundary: result.boundary,
        copied: result.copied,
        error: result.error,
      };
    }
    const s = result.session;
    return {
      success: true,
      session: {
        id: s.id,
        title: s.title,
        createdAt: new Date(s.createdAt),
        updatedAt: new Date(s.updatedAt),
        messageCount: 0,
        roundCount: 0,
        // UnifiedSession.metadata（SessionMetadata）展开为可序列化对象
        metadata: { ...(s.metadata as Record<string, unknown>) },
      },
      boundary: result.boundary,
      copied: result.copied,
    };
  }

  async getSession(
    sessionId: string,
    options?: { skipMessageCounts?: boolean }
  ): Promise<SessionInfo | undefined> {
    const session = this.deps.getSessionManager().getSession(sessionId);
    if (!session) {
      return undefined;
    }
    // TB-14（2026-09-24）：同 getCurrentSession——`sessionManager` 的 `chatSessions` 是
    // **进程内存 Map**，对跨进程/跨实例的软删除一无所知，会把幽灵会话当有效返回
    //（实测复验第 6 步：删除后 `GET /v1/sessions/:id` 仍 200）。故返回前校验持久层
    // 是否仍存在（存储层已按磁盘目录回查，见 FileSystemUnifiedStorage.getSession）。
    const persisted = await this.deps
      .getChatManager()
      .getSessionGateway()
      .getSession(sessionId);
    if (!persisted) {
      logger.info('getSession:会话已不存在于持久层,按不存在返回', {
        sessionId,
      });
      return undefined;
    }

    let counts = {
      messageCount: persisted.metadata.messageCount ?? 0,
      roundCount: persisted.metadata.roundCount ?? 0,
    };
    if (options?.skipMessageCounts !== true) {
      // P1-5（2026-11-05）：计数以**持久层消息**为准 —— 内存 `chatSessions[].messages`
      // 对未加载/已卸载的会话只持有切片（实测 messageCount=7 vs /messages=698）。
      let persistedMessages: Array<{ role: string }> | undefined;
      try {
        const read = await this.deps
          .getSessionMessagesRead()
          .getSessionMessages(sessionId);
        persistedMessages = read.messages;
      } catch (err) {
        // @ignore-catch — 读持久层失败不应影响会话详情本身；计数回退内存并留痕
        logger.warn('getSession:读取持久层消息失败，计数回退内存', {
          sessionId,
          error: String(err),
        });
      }
      counts = resolveSessionCounts({
        persistedMessages,
        // P0-4：内存回退同样排除任务分区消息（与读接口/UI 口径一致）
        memoryMessages: filterTaskPartitionMessages(session.messages),
        metadataRoundCount: session.metadata.roundCount,
      });

      // P1-5（2026-11-05）：把**事件派生**计数回写持久层。
      // 投影（`messages.jsonl`）可能落后事件日志 1–2 条（真机 35 个会话中 7 个），而详情以事件
      // 派生为准 ⇒ 打开会话即校正 `metadata.messageCount/roundCount`，列表（读持久层）随之一致。
      // 不计入 `updatedAt`：「打开会话」不是内容更新。
      if (
        persisted.metadata.messageCount !== counts.messageCount ||
        persisted.metadata.roundCount !== counts.roundCount
      ) {
        persisted.metadata = {
          ...persisted.metadata,
          messageCount: counts.messageCount,
          roundCount: counts.roundCount,
        };
        try {
          await this.deps
            .getChatManager()
            .getSessionGateway()
            .updateSession(persisted);
        } catch (err) {
          /* @ignore-catch — 校正失败不影响详情返回（下次打开会再校正） */
          logger.warn('会话计数回写持久层失败（非致命）', {
            sessionId,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }
    }

    // #2717：metadata 中冗余计数与顶层派生计数保持同源，避免同会话返回两套矛盾值
    const syncedMetadata = {
      ...(session.metadata ?? {}),
      messageCount: counts.messageCount,
      roundCount: counts.roundCount,
    };
    session.metadata.messageCount = counts.messageCount;
    session.metadata.roundCount = counts.roundCount;
    return {
      id: session.id,
      title: session.title,
      createdAt: session.createdAt,
      updatedAt: session.updatedAt,
      messageCount: counts.messageCount,
      roundCount: counts.roundCount,
      source: this.resolveSessionSource(session),
      // #23：状态取持久层（与列表同口径）
      status: persisted.status,
      metadata: syncedMetadata,
      // P0-1（2026-11-05）：工作区是否已失效（读时派生，不落库）——
      // 让前端在**发消息前**就能提示，而不是等首次工具调用报「越界 / ENOENT」。
      workspaceStatus: resolveWorkspaceStatus(session.metadata),
    };
  }

  async getSessionMessages(
    sessionId: string,
    query?: {
      limit?: number;
      before?: number;
      maxVisible?: number;
      cursor?: string;
      includeTaskMessages?: boolean;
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
      /** 末事件 seq（版本/墓碑口径；前端仅在缺首键时兜底） */
      lastEventSeq?: number;
    }>;
    hasMore: boolean;
    nextCursor?: string;
    backwardsCursor?: string;
    projectionRevision?: string;
  }> {
    return this.deps
      .getSessionMessagesRead()
      .getSessionMessages(sessionId, query);
  }

  async verifySessionDerivation(sessionId: string): Promise<{
    available: boolean;
    diff?: DerivationDiff;
    reason?: string;
  }> {
    return this.deps
      .getSessionMessagesRead()
      .verifySessionDerivation(sessionId);
  }

  /** B2（2026-10-30）：整会话按轮摘要（绝对轮号）—— 轮次导航一次请求补齐未加载轮次 */
  async getSessionRoundSummaries(
    sessionId: string,
    query?: { limit?: number }
  ): Promise<SessionRoundSummariesResult> {
    return this.deps
      .getSessionMessagesRead()
      .getSessionRoundSummaries(sessionId, query);
  }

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
    liveTurnSnapshot?: import('@modules/session').LiveTurnSnapshot | null;
  }> {
    return this.deps
      .getSessionMessagesRead()
      .getSessionEvents(sessionId, query);
  }

  /**
   * 2026-11-11：**立即复位**「启动期被崩溃恢复判 failed_stale」的会话（维护入口）。
   *
   * 启动期强杀留下的 `crashRecovery=failed_stale` 只有在会话下次被使用时才自愈；
   * 本方法提供显式入口：清恢复标记 + 内存状态 ERROR→ACTIVE（判据与
   * `clearStaleRecoveryMarkers` 同源，真实业务失败不受影响）。
   *
   * 2026-11-25 补：复位同时把残留的**未闭合轮次**以非合成 `turn/end` 正式闭合
   * （见 `ChatManager.closeOpenTurnsForReset`）——否则崩溃恢复补的 `synthetic` closer
   * 仍被探针判为"未闭合"，下次硬重启会把会话再标回 `failed_stale`（复位不持久）。
   */
  async recoverStaleSession(sessionId: string): Promise<boolean> {
    const gateway = this.deps.getChatManager().getSessionGateway();
    const cleared = await clearStaleRecoveryMarkers(
      gateway.getStorage(),
      sessionId
    );
    // 2026-11-25：复位要**持久** —— 崩溃恢复补的 closer 带 `synthetic: true`，探针仍判
    // 该轮未闭合 ⇒ 只清标记会在下次硬重启被再次判 stale。
    // 因此无论本次是否清到标记，都把残留未闭合轮次正式闭合（**非合成** `turn/end`）：
    // 幂等（无未闭合轮次 ⇒ 0），在飞轮次由存储层跳过（不给正在跑的轮次伪造收尾）。
    const chat = this.deps.getChatManager();
    let closed = 0;
    // 在飞会话不伪造收尾（正在跑的轮次由运行态自己写真实 turn/end）
    if (!chat.isSessionStreaming(sessionId)) {
      closed = await closeOpenTurnForReset({
        sessionId,
        getTailSeq: () => chat.getStreamTailSeq(sessionId),
        read: (query) => chat.readSessionEvents(sessionId, query),
        append: (event) => chat.appendStreamEvent(sessionId, event),
      });
    }
    if (closed > 0) {
      logger.info('会话复位：已正式闭合未完成轮次（reset_by_user）', {
        sessionId,
        closed,
      });
    }
    // 状态收敛：崩溃恢复写下的两种落败态都回 `active`
    // （`clearStaleRecoveryMarkers` 只把 failed_stale+ERROR 复位；`recovered_paused` 需在此收口，
    //  否则"轮次已正式闭合"的会话仍挂"已暂停"徽标）
    const stored = await gateway.getSession(sessionId);
    if (
      stored &&
      (stored.status === SessionStatus.PAUSED ||
        stored.status === SessionStatus.ERROR)
    ) {
      await gateway.updateSession(
        { ...stored, status: SessionStatus.ACTIVE },
        // 维护类写入：会话只是被打开/复位，不等于产生新活动
        { touch: false }
      );
    }
    const session = this.deps.getSessionManager().getSession(sessionId);
    if (session) {
      const metadata = session.metadata as Record<string, unknown> | undefined;
      if (metadata?.crashRecovery !== undefined) {
        delete metadata.crashRecovery;
        delete metadata.crashedAt;
        delete metadata.lastActivityBeforeCrash;
      }
      if (
        session.state === DataSessionStatus.ERROR ||
        session.state === DataSessionStatus.PAUSED
      ) {
        session.state = DataSessionStatus.ACTIVE;
      }
      this.deps.getSessionManager().updateSession?.(session);
    }
    return cleared;
  }

  async updateMessageBlocks(
    sessionId: string,
    messageId: string,
    blocks: Array<Record<string, unknown>>,
    text?: string,
    override?: { content?: string; hiddenBlockIds?: string[] }
  ): Promise<void> {
    return this.deps
      .getMessageMutation()
      .updateMessageBlocks(sessionId, messageId, blocks, text, override);
  }

  /**
   * 删除单条消息（软删除）
   */
  async deleteMessage(
    sessionId: string,
    messageId: string
  ): Promise<{ success: boolean; messages: Array<Record<string, unknown>> }> {
    return this.deps.getMessageMutation().deleteMessage(sessionId, messageId);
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
    return this.deps
      .getMessageMutation()
      .truncateMessages(sessionId, beforeMessageId);
  }

  /**
   * 从会话对象解析来源渠道标识
   *
   * 优先级：
   * 1. session.metadata.channel（新创建的会话会在 metadata 中存储 channel）
   * 2. 从 session ID 前缀推断（兼容旧会话）
   * 3. 兜底返回 'web'（Web/Tauri 客户端等未显式标注来源的会话）
   */
  protected resolveSessionSource(
    session: import('@modules/session/types/session').ChatSession
  ): string {
    // 优先从 metadata.channel 获取
    const channel = session.metadata?.channel as string | undefined;
    if (channel) return channel;

    // 从 session ID 前缀推断（兼容 QQ 等渠道创建的历史会话）
    const id = session.id;
    if (
      typeof id === 'string' &&
      (id.startsWith('c2c:') || id.startsWith('group:'))
    ) {
      return 'qq';
    }

    // 兜底：Web/Tauri 客户端发起的会话统一标记为 web
    return 'web';
  }
}
