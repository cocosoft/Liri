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
 * SessionLifecycleManager — 会话生命周期门面（ChatManager 拆分第 1 步）
 *
 * 从 ChatManager.ts 提取：会话创建/切换/删除/加载/消息检索。
 * 与 ChatManager 共享会话状态（Map 引用 + currentSessionId 端口）。
 */

import fs from 'fs';
// C1（2026-10-09）：会话 id 熵源改用 crypto
import { randomIdSuffix } from '@openliri/infra/utils/common';
import { join } from 'path';
import { getLogger, getOTelTracing } from '@openliri/infra/monitoring';
import { SpanStatusCode } from '@opentelemetry/api';
import {
  handleError,
  AppError,
  ErrorCodes,
  ErrorSeverity,
  SecurityError,
} from '@openliri/infra/error';
import { SimpleMutex } from '@openliri/kernel';
import { resolveDataDir } from '@openliri/infra/environment';
import { SessionGateway, clearStaleRecoveryMarkers } from '@modules/session';
import { resolveSessionModuleType } from '@modules/session/types/sessionModuleType';
import { HookChainManager } from '@modules/hooks';
import { SessionAccessFacade } from './SessionAccessFacade';
import { getSessionSuspensionRegistry } from './SessionSuspensionRegistry';
import { clearSessionTurnEndState } from '../turnEndRegistry';
import { forgetApprovalOrphanReaperSession } from '../manager/approvalOrphanReaper';
import { resolveChannelSourceOnce } from './channelSourceOnce.js';
// BUG-B（2026-10-27）：请求体 workspace_path ⇒ 会话 metadata 的落盘判定（纯函数）
import { resolveRequestWorkspaceUpdate } from './toolCwdScope.js';
// P1（2026-11-04）：请求体 `chat_mode` ⇒ 会话 metadata 的更新判定（与 workspacePath 同口径）
import { resolveRequestChatModeUpdate } from '../chatModePolicy.js';
// B1（2026-11-09）：请求体 `autonomy` ⇒ 会话 metadata 的更新判定（与 chatMode 同口径）
import { resolveRequestAutonomyUpdate } from '../autonomy.js';
// B7（2026-11-09，设计稿 §5-4）：自主度变更时重置 demand 问询预算
import { resetDemandAskBudget } from '../interactionAutoApprove.js';
import { MessageService } from './MessageService.js';
import { eventNotificationService } from './EventNotificationService.js';
import { clearPathCheckCache } from './PathGuardService';
import {
  advanceSessionEpoch,
  getActiveExecutionScope,
} from '../manager/sessionExecutionScope';
import { createSystemAbortReason } from '@modules/query';
import { getLocalSession, mapSessionStatusToState } from './ChatHelper';
import type {
  ChatSession,
  CreateSessionParams,
} from '@modules/session/types/session.js';
import { DataSessionStatus } from '@openliri/kernel';
// 多租户 P1：会话归属（创建时写入请求身份；本地身份不写）
import { getRequestPrincipal } from '@openliri/kernel/identity/requestScope.js';
import { ownerOf, canAccessSession } from '@openliri/infra/security/identity';
import type { SessionOwner } from '@openliri/infra/security/identity';
import type { Message } from '@modules/session/types/message.js';

const logger = getLogger('chat:sessionLifecycle');

/**
 * 多租户 P1：创建会话时要写入的归属元数据。
 * 本地身份（桌面 / CLI / 后台）⇒ 空对象 ⇒ 会话文件与改造前逐字一致。
 */
function ownerMetadata(): {
  owner?: { tenantId: string; userId: string };
} {
  const owner = ownerOf(getRequestPrincipal());
  return owner ? { owner } : {};
}

/**
 * 当前会话 ID 访问端口（避免 ChatManager 直接引用被改动）
 */
export interface SessionCurrentIdPort {
  get(): string | null;
  set(id: string | null): void;
}

/**
 * 会话生命周期门面依赖
 */
export interface SessionLifecycleDeps {
  /** 会话内存 Map（与 ChatManager 共享引用） */
  chatSessions: Map<string, ChatSession>;
  /** 当前会话 ID 端口 */
  currentSessionIdRef: SessionCurrentIdPort;
  sessionLeaveTimes: Map<string, number>;
  sessionMutexes: Map<string, SimpleMutex>;
  sessionAbortControllers: Map<string, AbortController>;
  sessionGateway: SessionGateway;
  sessionAccess: SessionAccessFacade;
  hookChainManager: HookChainManager;
  messageService: MessageService;
  /** 2026-12-15（P0-4 / B14）：会话加载 / 下一轮前收割历史孤儿审批调用 */
  reapOrphanApprovalCalls?: (sessionId: string) => Promise<unknown>;
}

/**
 * 会话生命周期门面
 */
export class SessionLifecycleManager {
  private readonly chatSessions: Map<string, ChatSession>;
  private readonly currentId: SessionCurrentIdPort;
  private readonly sessionLeaveTimes: Map<string, number>;
  private readonly sessionMutexes: Map<string, SimpleMutex>;
  private readonly sessionAbortControllers: Map<string, AbortController>;
  private readonly sessionGateway: SessionGateway;
  private readonly sessionAccess: SessionAccessFacade;
  private readonly hookChainManager: HookChainManager;
  private readonly messageService: MessageService;
  private readonly reapOrphanApprovalCalls?: (
    sessionId: string
  ) => Promise<unknown>;

  constructor(deps: SessionLifecycleDeps) {
    this.chatSessions = deps.chatSessions;
    this.currentId = deps.currentSessionIdRef;
    this.sessionLeaveTimes = deps.sessionLeaveTimes;
    this.sessionMutexes = deps.sessionMutexes;
    this.sessionAbortControllers = deps.sessionAbortControllers;
    this.sessionGateway = deps.sessionGateway;
    this.sessionAccess = deps.sessionAccess;
    this.hookChainManager = deps.hookChainManager;
    this.messageService = deps.messageService;
    this.reapOrphanApprovalCalls = deps.reapOrphanApprovalCalls;
  }

  /** 2026-12-15（P0-4 / B14）：会话加载 / 下一轮前触发孤儿收割；失败不阻断加载 */
  private async _maybeReapOrphanApprovalCalls(
    sessionId: string
  ): Promise<void> {
    if (!this.reapOrphanApprovalCalls) return;
    try {
      await this.reapOrphanApprovalCalls(sessionId);
    } catch (err) {
      // @ignore-catch — 收割失败不影响会话加载（下次回合 / 启动会重试）
      logger.warn('会话加载：孤儿审批调用收割失败（不影响加载）', {
        sessionId,
        error: String(err),
      });
    }
  }

  /**
   * 从本地缓存获取会话
   */
  private _getLocalSession(
    sessionId: string | null | undefined
  ): ChatSession | undefined {
    return getLocalSession(this.chatSessions, sessionId);
  }

  async createSession(params: CreateSessionParams): Promise<ChatSession> {
    const now = new Date();
    const sessionId =
      params.id || 'session_' + Date.now().toString(36) + randomIdSuffix(10);
    const session: ChatSession = {
      id: sessionId,
      title: params.title,
      state: DataSessionStatus.ACTIVE,
      metadata: {
        title: params.title,
        description: params.description,
        tags: params.tags,
        mode: params.mode,
        model: params.model,
        creator: params.creator,
        lastActivityAt: now,
        totalMessages: params.initialMessages?.length || 0,
        totalTokens: 0,
        totalCost: 0,
        titleAutoGenerated: false,
        // 多租户 P1：会话归属（本地身份不写 ⇒ 桌面会话文件逐字不变）
        ...ownerMetadata(),
        ...params.metadata,
      },
      messages: params.initialMessages || [],
      createdAt: now,
      updatedAt: now,
    };

    // R1-2 修复：记录是否为新建会话——回滚时仅删除新建会话，
    // 避免 params.id 复用已存在会话且持久化失败时误删内存中的旧会话。
    const isNewSession = !this.chatSessions.has(session.id);
    this.chatSessions.set(session.id, session);
    const prevCurrentId = this.currentId.get();
    this.currentId.set(session.id);

    // 持久化会话到 FileSystemUnifiedStorage
    // P0-D: 完整持久化 metadata（含 projectId/workspaceId/moduleType），此前硬编码 {} 导致重启后全部丢失
    // #13 修复：持久化失败 rethrow（原 .catch 只记录不重抛 → 内存有会话、磁盘没有，
    // 重启即消失，"创建成功"假象）。
    // R-1 修复：持久化失败时先回滚内存态（chatSessions.delete + currentId 恢复原值）再 rethrow——
    // 否则 handler 返回 500 但内存仍残留幽灵会话（磁盘没有、内存有）。
    try {
      await this.sessionGateway.createSession({
        id: session.id,
        title: params.title ?? session.title,
        metadata: session.metadata,
      });
    } catch (e) {
      if (isNewSession) {
        this.chatSessions.delete(session.id);
      }
      if (this.currentId.get() === session.id) {
        this.currentId.set(prevCurrentId);
      }
      logger.warn('createSession:持久化失败，已回滚内存态', {
        sessionId: session.id,
        isNewSession,
        error: e instanceof Error ? e.message : String(e),
      });
      await handleError(e, {
        module: 'chat:manager',
        action: '持久化会话创建失败',
        rethrow: true,
      });
    }

    // 触发 ChatSessionStart Hook
    this.hookChainManager.execute('chat', {
      event: 'chat.session-start',
      data: { sessionId: session.id },
      sessionId: session.id,
    });

    // 追踪会话活跃度
    this.sessionAccess.trackActivityStart(session.id);

    return session;
  }

  /**
   * 确保会话已加载（内存缓存 → Gateway 降级 → 创建新会话）
   * @param createIfMissing 找不到会话时是否创建新会话（默认 true）。
   *   switchSession 传 false —— 指向已删除/过期 ID 的切换不允许"幽灵复活"。
   */
  private async _ensureSessionLoaded(
    sessionId: string,
    createIfMissing = true
  ): Promise<ChatSession> {
    // Step 1: 内存缓存命中
    const cached = this.chatSessions.get(sessionId);
    if (cached) {
      return cached;
    }

    // Step 2: 尝试从 Gateway（持久化存储）加载
    try {
      const storedSession = await this.sessionGateway.getSession(sessionId);
      if (storedSession) {
        const storedMessages = await this.sessionGateway.getMessages(sessionId);
        const messages: Message[] = (storedMessages || []).map((m) => {
          let content: string;
          if (typeof m.content === 'string') {
            content = m.content;
          } else if (Array.isArray(m.content)) {
            const textBlocks = m.content.filter((b) => b.type === 'text');
            content =
              textBlocks.length > 0
                ? textBlocks
                    .map((b) => (b as { type: 'text'; text: string }).text)
                    .join('')
                : '';
          } else {
            content = '';
          }
          return {
            id: m.id,
            role: m.role,
            content,
            createdAt: new Date(m.timestamp),
            updatedAt: new Date(m.timestamp),
            sessionId: storedSession.id,
            toolCallId: m.metadata?.toolCallId,
            metadata: m.metadata as Record<string, unknown> | undefined,
            blocks: m.blocks as unknown as
              | Record<string, unknown>[]
              | undefined,
            tool_calls: m.metadata?.tool_calls,
          } as Message;
        });
        const chatSession: ChatSession = {
          id: storedSession.id,
          title: storedSession.title,
          state: mapSessionStatusToState(storedSession.status),
          metadata: {
            ...storedSession.metadata,
            title:
              storedSession.title ||
              (typeof storedSession.metadata?.title === 'string'
                ? storedSession.metadata.title
                : '') ||
              '',
            totalMessages: messages.length,
            lastActivityAt: new Date(storedSession.lastActivityAt),
          },
          messages,
          createdAt: new Date(storedSession.createdAt),
          updatedAt: new Date(storedSession.updatedAt),
        };
        this.chatSessions.set(storedSession.id, chatSession);
        logger.info('从 Gateway 降级加载会话成功', { sessionId });
        return chatSession;
      }
    } catch (e) {
      logger.warn('Gateway 降级加载失败，将创建新会话', {
        sessionId,
        error: String(e),
      });
    }

    // Step 3: Gateway 也未找到
    // P2-3 修复：createIfMissing=false（switchSession 场景）时拒绝"幽灵复活"——
    // 指向已删除/过期 ID 的切换（localStorage 持久化的旧 currentSessionId、
    // 跨端删除、历史"清空所有"误删等）若静默重建空会话，前端拿到空壳会话
    // 表现为"复活成空会话"。抛 404 由前端处理（跳转/清空）。
    if (!createIfMissing) {
      logger.warn('会话不存在，拒绝切换', { sessionId });
      const notFound = AppError.fromCode(ErrorCodes.ENTITY_NOT_FOUND, {
        context: { sessionId },
      });
      (notFound as unknown as Record<string, unknown>).statusCode = 404;
      throw notFound;
    }
    logger.warn('会话未找到，创建新会话', { sessionId });
    return await this.createSession({
      title: 'New Session',
      id: sessionId,
    });
  }

  /**
   * M4-T4.1（2026-08-31）：会话来源 set_once——通道会话首次带 channel 元数据的
   * 请求到达时，把来源补写到会话 metadata（仅首次，不覆盖既有来源）。
   *
   * 根因：getOrLoadSession 的 metadata 参数只在新会话创建时生效，已存在会话
   * （通道复用场景）从不写入 → _resolveSessionSource 只能靠 session ID 前缀推断
   * （仅 QQ 的 c2c:/group: 有效），telegram/webhook 等渠道错误 fallback 为 'web'。
   *
   * @param session 会话对象（内存，可能已缓存或刚从 gateway 加载）
   * @param metadata 本次请求传入的元数据（含 channel）
   */
  private async _applyChannelSourceOnce(
    session: ChatSession,
    metadata?: Record<string, unknown>
  ): Promise<void> {
    const channel = resolveChannelSourceOnce(
      metadata,
      session.metadata?.channel
    );
    if (!channel) return;
    session.metadata = { ...session.metadata, channel };
    try {
      const stored = await this.sessionGateway.getSession(session.id);
      if (stored) {
        stored.metadata = { ...stored.metadata, channel };
        await this.sessionGateway.updateSession(stored);
      }
    } catch (e) {
      // @ignore-catch — 来源持久化失败不影响内存标记（下次请求再补）
      logger.warn('会话来源 set_once 持久化失败', {
        sessionId: session.id,
        channel,
        error: e instanceof Error ? e.message : String(e),
      });
    }
  }

  /**
   * 2026-11-03 实时巡检：会话**真正被使用**时清除崩溃恢复遗留标记。
   *
   * 背景：启动期 `failed_stale` 会把会话置为 ERROR 并写 `crashRecovery/crashedAt`；
   * 后来该会话被 AlwaysOn 重新跑起来，但没人清除这些标记 ⇒ 前端一直显示"失败/崩溃"，
   * 而事件流仍在持续产出（实测同一时刻 status=error + 连续 `assistant/status`）。
   *
   * 只在**内存里已有标记**时落一次盘（无标记 ⇒ 零 IO）。
   * 失败不影响本轮对话（标记下次请求再清）。
   */
  private async _clearStaleRecoveryMarkers(
    session: ChatSession
  ): Promise<void> {
    const metadata = session.metadata as Record<string, unknown> | undefined;
    const marker = metadata?.crashRecovery;
    if (marker === undefined) return;
    try {
      await clearStaleRecoveryMarkers(
        this.sessionGateway.getStorage(),
        session.id
      );
      const next: Record<string, unknown> = { ...metadata };
      delete next.crashRecovery;
      delete next.crashedAt;
      delete next.lastActivityBeforeCrash;
      session.metadata = next as unknown as ChatSession['metadata'];
      // 仅复位"因恢复失败而置 ERROR"的会话；真实业务失败不动
      if (
        marker === 'failed_stale' &&
        session.state === DataSessionStatus.ERROR
      ) {
        session.state = DataSessionStatus.ACTIVE;
      }
    } catch (e) {
      logger.warn('清除崩溃恢复遗留标记失败（不影响本轮对话）', {
        sessionId: session.id,
        error: String(e),
      });
    }
  }

  /**
   * BUG-B（2026-10-27 真机长程任务）：把**请求体** `workspace_path` 落到会话 metadata。
   *
   * 背景：`getOrLoadSession` 的 metadata 参数只在新会话创建时生效（见上 `_applyChannelSourceOnce`
   * 同源根因）。聊天请求携带的 `workspace_path` 因此永远进不到既有会话 ⇒ 工具 cwd 回落
   * `resolveProjectRoot()`（代码仓根），实测产物直接写进仓库。
   *
   * 判定收敛在 `resolveRequestWorkspaceUpdate`（只认绝对路径、值相同不写库）；落盘失败
   * 不影响内存标记（下次请求再补）。
   */
  private async _applyRequestWorkspacePath(
    session: ChatSession,
    metadata?: Record<string, unknown>
  ): Promise<void> {
    const next = resolveRequestWorkspaceUpdate({
      requestWorkspacePath: metadata?.workspacePath,
      sessionWorkspacePath: session.metadata?.workspacePath,
    });
    if (!next) return;
    session.metadata = { ...session.metadata, workspacePath: next };
    try {
      const stored = await this.sessionGateway.getSession(session.id);
      if (stored) {
        stored.metadata = { ...stored.metadata, workspacePath: next };
        await this.sessionGateway.updateSession(stored);
      }
    } catch (e) {
      // @ignore-catch — 工作区落盘失败不影响内存标记（下次请求再补）
      logger.warn('会话工作区落盘失败', {
        sessionId: session.id,
        workspacePath: next,
        error: e instanceof Error ? e.message : String(e),
      });
    }
  }

  /**
   * P1（2026-11-04）：把**请求体** `chat_mode` 落到会话 `metadata.chatMode`。
   *
   * 与 `_applyRequestWorkspacePath` 同源同口径：`getOrLoadSession` 的 metadata 参数只在
   * 新建会话时生效，既有会话必须显式回写。落盘的是**归一值**（`deep`/`code`…），
   * 使下一轮（含断点续跑的 `streamResume`）读到同一档位。
   *
   * 缺失 / 脏值**不覆盖**（老客户端不传该字段 ⇒ 行为不变）；值相同不写库。
   */
  private async _applyRequestChatMode(
    session: ChatSession,
    metadata?: Record<string, unknown>
  ): Promise<void> {
    const next = resolveRequestChatModeUpdate({
      requestChatMode: metadata?.chatMode,
      sessionChatMode: session.metadata?.chatMode,
    });
    if (!next) return;
    session.metadata = { ...session.metadata, chatMode: next };
    try {
      const stored = await this.sessionGateway.getSession(session.id);
      if (stored) {
        stored.metadata = { ...stored.metadata, chatMode: next };
        await this.sessionGateway.updateSession(stored);
      }
    } catch (e) {
      // @ignore-catch — 模式落盘失败不影响内存标记（下次请求再补）
      logger.warn('会话 chatMode 落盘失败', {
        sessionId: session.id,
        chatMode: next,
        error: e instanceof Error ? e.message : String(e),
      });
    }
  }

  /**
   * B1（2026-11-09）：把**请求体** `autonomy` 落到会话 `metadata.autonomy`。
   *
   * 与 `_applyRequestChatMode` 同源同口径：新建会话由 `createSession` 的 `metadata` 直接带入；
   * 既有会话必须显式回写。缺失 / 脏值**不覆盖**（未设置 === `interactive`），值相同不写库。
   * 本批只落字段，不读行为（demand 执行链在 B2 接线）。
   */
  private async _applyRequestAutonomy(
    session: ChatSession,
    metadata?: Record<string, unknown>
  ): Promise<void> {
    const next = resolveRequestAutonomyUpdate({
      requestAutonomy: metadata?.autonomy,
      sessionAutonomy: session.metadata?.autonomy,
    });
    if (!next) return;
    session.metadata = { ...session.metadata, autonomy: next };
    // B7（2026-11-09，设计稿 §5-4）：自主度**真实变更** ⇒ 重置问询预算（切回 demand 重新获得 1 次）
    resetDemandAskBudget(session);
    try {
      const stored = await this.sessionGateway.getSession(session.id);
      if (stored) {
        stored.metadata = { ...stored.metadata, autonomy: next };
        // 落盘侧同步清除（否则重启后仍被判为预算已用尽）
        delete stored.metadata.demandAskUsed;
        await this.sessionGateway.updateSession(stored);
      }
    } catch (e) {
      // @ignore-catch — 自主度落盘失败不影响内存标记（下次请求再补）
      logger.warn('会话 autonomy 落盘失败', {
        sessionId: session.id,
        autonomy: next,
        error: e instanceof Error ? e.message : String(e),
      });
    }
  }

  /**
   * 该会话在当前身份下是否**可用**（多租户 P3：HTTP 入口 404 语义的唯一判据）。
   *
   * - 任何身份都**必须确实存在**（内存缓存或按身份分区的存储）；
   * - 已认证身份还要求归属匹配；跨身份与"不存在"返回同一 `false` ⇒ HTTP 侧统一 404，不泄露存在性；
   * - 本地身份的归属判定始终放行（`canAccessSession` 对本地身份短路），
   *   但**不再豁免存在性** —— BUG-14（2026-10-22）：此前本地身份直接 `return true`，
   *   使不存在的 `session_id` 被下游 `getOrLoadSession()` 静默建造成新会话并返回 200。
   *
   * 存储读取失败 ⇒ `false`（fail-closed：宁可拒绝，不误放行）。
   */
  async canUseSession(sessionId: string): Promise<boolean> {
    const principal = getRequestPrincipal();

    const cached = this.chatSessions.get(sessionId);
    if (cached) {
      const owner = (cached.metadata as { owner?: SessionOwner } | undefined)
        ?.owner;
      return canAccessSession(owner, principal);
    }

    try {
      const stored = await this.sessionGateway.getSession(sessionId);
      if (!stored) return false;
      const owner = (stored.metadata as { owner?: SessionOwner } | undefined)
        ?.owner;
      return canAccessSession(owner, principal);
    } catch (e) {
      logger.warn('会话可用性判定失败（按不可用处理）', {
        sessionId,
        error: e instanceof Error ? e.message : String(e),
      });
      return false;
    }
  }

  /**
   * 统一获取或加载会话（替代 _getLocalSession || createSession 模式）
   */
  async getOrLoadSession(
    sessionId: string,
    metadata?: Record<string, unknown>
  ): Promise<ChatSession> {
    const cached = this.chatSessions.get(sessionId);
    if (cached) {
      // 多租户 P3：内存缓存是**进程级**（键只有 sessionId）⇒ 命中时必须校验归属，
      // 否则并发请求会拿到别人的会话对象（含消息 / 工作区 / 待交互状态）。
      // 不可访问 ⇒ **直接拒绝**（fail-closed）：既不返回、也不以同 id 新建，
      // 避免覆盖他人缓存条目或产生"影子会话"。
      const owner = (cached.metadata as { owner?: SessionOwner } | undefined)
        ?.owner;
      if (!canAccessSession(owner, getRequestPrincipal())) {
        logger.warn('拒绝复用他人会话的内存缓存', { sessionId });
        throw new SecurityError(
          'Session does not belong to the current identity',
          ErrorSeverity.HIGH,
          'SESSION_FORBIDDEN',
          { sessionId }
        );
      }
      await this._applyChannelSourceOnce(cached, metadata);
      // BUG-B（2026-10-27）：请求体 workspace_path 落到既有会话（缓存命中分支）
      await this._applyRequestWorkspacePath(cached, metadata);
      // P1（2026-11-04）：请求体 chat_mode 落到既有会话（缓存命中分支）
      await this._applyRequestChatMode(cached, metadata);
      // B1（2026-11-09）：请求体 autonomy 落到既有会话（缓存命中分支）
      await this._applyRequestAutonomy(cached, metadata);
      await this._clearStaleRecoveryMarkers(cached);
      await this._maybeReapOrphanApprovalCalls(sessionId);
      return cached;
    }

    try {
      const storedSession = await this.sessionGateway.getSession(sessionId);
      if (storedSession) {
        const storedMessages = await this.sessionGateway.getMessages(sessionId);
        const messages: Message[] = (storedMessages || []).map((m) => {
          let content: string;
          if (typeof m.content === 'string') {
            content = m.content;
          } else if (Array.isArray(m.content)) {
            const textBlocks = m.content.filter((b) => b.type === 'text');
            content =
              textBlocks.length > 0
                ? textBlocks
                    .map((b) => (b as { type: 'text'; text: string }).text)
                    .join('')
                : '';
          } else {
            content = '';
          }
          return {
            id: m.id,
            role: m.role,
            content,
            createdAt: new Date(m.timestamp),
            updatedAt: new Date(m.timestamp),
            sessionId: storedSession.id,
            toolCallId: m.metadata?.toolCallId,
            metadata: m.metadata as Record<string, unknown> | undefined,
            blocks: m.blocks as unknown as
              | Record<string, unknown>[]
              | undefined,
            tool_calls: m.metadata?.tool_calls,
          } as Message;
        });
        const chatSession: ChatSession = {
          id: storedSession.id,
          title: storedSession.title,
          state: mapSessionStatusToState(storedSession.status),
          metadata: {
            ...storedSession.metadata,
            title:
              storedSession.title ||
              (typeof storedSession.metadata?.title === 'string'
                ? storedSession.metadata.title
                : '') ||
              '',
            totalMessages: messages.length,
            lastActivityAt: new Date(storedSession.lastActivityAt),
          },
          messages,
          createdAt: new Date(storedSession.createdAt),
          updatedAt: new Date(storedSession.updatedAt),
        };
        this.chatSessions.set(storedSession.id, chatSession);

        // Session State Hydration
        // ⚠️ 2026-09-29（台账 c2）：原 `hydrated.todos` / `hydratedTodos` 已删 ——
        // `SessionStateHydrator.extractTodos` 实测**永不命中**（详见该文件头注），
        // 且 `hydratedTodos` 全仓**零读取方**（只写不读）。
        try {
          const hydrated = this.sessionAccess.hydrateSession(chatSession);
          if ((hydrated.recentFiles?.length ?? 0) > 0) {
            chatSession.metadata = {
              ...chatSession.metadata,
              hydratedRecentFiles: hydrated.recentFiles,
              hydratedDecisions: hydrated.recentDecisions,
            };
          }
        } catch (err) {
          // 回灌失败不影响
          handleError(err, {
            module: 'chat:manager',
            action: 'hydrateDecisions_loadGateway',
          });
        }
        await this._applyChannelSourceOnce(chatSession, metadata);
        // BUG-B（2026-10-27）：请求体 workspace_path 落到既有会话（存储加载分支）
        await this._applyRequestWorkspacePath(chatSession, metadata);
        // P1（2026-11-04）：请求体 chat_mode 落到既有会话（存储加载分支）
        await this._applyRequestChatMode(chatSession, metadata);
        // B1（2026-11-09）：请求体 autonomy 落到既有会话（存储加载分支）
        await this._applyRequestAutonomy(chatSession, metadata);
        await this._clearStaleRecoveryMarkers(chatSession);
        await this._maybeReapOrphanApprovalCalls(sessionId);
        return chatSession;
      }
    } catch (e) {
      // SESS-08（2026-12-20）：读取异常 ≠ 会话不存在 —— 原实现降级为 createSession(sameId)
      // 会以 "New Session" 覆盖既有 session.json 并清空消息缓存；这里 fail-closed 上抛，
      // 只对「确实不存在」（getSession 返回空且无异常）走下方的自动新建。
      logger.warn('Gateway 加载会话失败（上抛，不自动新建覆盖）', {
        sessionId,
        error: String(e),
      });
      throw e;
    }

    return await this.createSession({
      title: 'New Session', // <-- loadSession fallback
      id: sessionId,
      metadata,
    });
  }

  /**
   * 切换会话
   * @param sessionId 会话ID
   */
  async switchSession(sessionId: string): Promise<void> {
    const otel = getOTelTracing();
    const span = otel.startSpanSafe('ChatManager.switchSession', {
      'session.id': sessionId,
    });
    try {
      // P2-3 修复：切换不存在的会话抛 404（不允许静默重建空会话）
      await this._ensureSessionLoaded(sessionId, false);

      // 目标会话确认可用后才离开当前会话并推进其 epoch：
      // 目标加载失败时当前会话保持在途操作不受影响
      const currentId = this.currentId.get();
      if (currentId && currentId !== sessionId) {
        // P1-8（2026-12-22）：离开当前会话前，若其仍有活跃流 ⇒ 先中止并等待执行
        // 作用域释放（流收尾写 turn/end），再推进 epoch；否则旧流继续消耗 token，
        // 但其后续所有事件（含 turn/end）都会被 STALE_EXECUTION_COMMIT 拒绝而永不闭合。
        const pendingAbort = this.sessionAbortControllers.get(currentId);
        if (pendingAbort && !pendingAbort.signal.aborted) {
          pendingAbort.abort(createSystemAbortReason());
        }
        // I2：客户端 abort 会立即把 controller 从 Map 删除，不能用 controller 是否存在
        // 作为判断；只要执行作用域仍活跃就必须等待（有界）流收尾写完 turn/end。
        if (getActiveExecutionScope(currentId)) {
          const deadline = Date.now() + 2000;
          while (getActiveExecutionScope(currentId) && Date.now() < deadline) {
            await new Promise((r) => setTimeout(r, 10));
          }
        }
        this.sessionLeaveTimes.set(currentId, Date.now());
        advanceSessionEpoch(currentId);
      }
      this.currentId.set(sessionId);
      // 进入目标会话不推进其 epoch：目标会话可能有仍在后台运行的流/执行，
      // 其旧代次回调已在离开时失效；此处推进只会误伤当前活跃执行。

      // 会话切换时清理路径校验缓存
      clearPathCheckCache();

      // 检测回切：离开超过 30 秒时发射召回事件
      const leaveTime = this.sessionLeaveTimes.get(sessionId);
      if (leaveTime && Date.now() - leaveTime > 30_000) {
        this.sessionLeaveTimes.delete(sessionId);
        eventNotificationService.emitCustomEvent('agent:memory:recalling', {
          sessionId,
          awayMs: Date.now() - leaveTime,
        });
      }

      logger.info('会话切换成功', { sessionId });
      otel.endSpanSafe(span);
    } catch (e) {
      otel.recordError(span, e instanceof Error ? e : new Error(String(e)));
      otel.endSpanSafe(span, SpanStatusCode.ERROR);
      await handleError(e, {
        module: 'chat:ChatManager',
        action: 'switchSession',
        context: { sessionId },
        // P2-3：rethrow 让 HTTP handler 能按 statusCode 返回 404/500，
        // 而非静默吞错导致前端误以为切换成功
        rethrow: true,
      });
    }
  }

  /**
   * 获取当前会话
   * @returns 当前会话对象
   */
  getCurrentSession(): ChatSession | undefined {
    return this._getLocalSession(this.currentId.get());
  }

  /**
   * 获取所有会话
   *
   * 多租户 P3（2026-10-23）：内存缓存是进程级 ⇒ 返回前按归属过滤
   * （本地身份恒全部可见；已认证身份只见自己的会话）。
   * runtime 的 `listSessions` 另有过滤，这里补上是为了兜住**其他直接调用方**。
   *
   * @returns 当前身份可访问的会话列表
   */
  getSessions(): ChatSession[] {
    const principal = getRequestPrincipal();
    return Array.from(this.chatSessions.values()).filter((session) =>
      canAccessSession(this._ownerOf(session), principal)
    );
  }

  /**
   * 删除会话
   * @param sessionId 会话ID
   */
  async deleteSession(sessionId: string): Promise<void> {
    // 方案二 2c：删除项目会话时，惰性清理该项目沙箱根目录残留的临时/锁文件
    // （`_` 前缀脚本、`_temp_*`、`~$` Office 锁文件），仅限沙箱根目录、按前缀白名单
    const session = this.chatSessions.get(sessionId);
    const projectId = session?.metadata?.projectId as string | undefined;
    if (projectId) {
      void (async () => {
        try {
          const { existsSync, readdirSync, unlinkSync } = fs;
          const { createProjectStore } =
            await import('../../workspace/ProjectStore.js');
          const { WorkItemStore } =
            await import('../../workspace/WorkItemStore.js');
          const store = createProjectStore(
            resolveDataDir(),
            new WorkItemStore(resolveDataDir())
          );
          const project = store.get(projectId);
          if (!project?.sandboxPath || !existsSync(project.sandboxPath)) return;
          for (const e of readdirSync(project.sandboxPath, {
            withFileTypes: true,
          })) {
            if (!e.isFile()) continue;
            if (!(e.name.startsWith('_') || e.name.startsWith('~$'))) continue;
            try {
              unlinkSync(join(project.sandboxPath, e.name));
            } catch {
              /* 单个文件删除失败不阻塞 */
            }
          }
        } catch {
          // @ignore-catch 清理临时文件失败不阻塞会话删除
        }
      })();
    }

    // SESS-09（2026-12-20）：先删持久化存储，再清内存；失败上抛且保留运行时状态。
    // P1-3（2026-12-22）：若因 Windows 句柄占用（EPERM/EBUSY）删除失败，则中止活跃流
    // 释放句柄后重试一次；其它失败（如真实磁盘错误）不触碰流/互斥锁，保持 SESS-09 契约。
    try {
      await this.sessionGateway.deleteSession(sessionId);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | undefined)?.code;
      const pendingAbort = this.sessionAbortControllers.get(sessionId);
      const hasActiveScope = Boolean(getActiveExecutionScope(sessionId));
      if (
        (code === 'EPERM' || code === 'EBUSY') &&
        (pendingAbort || hasActiveScope)
      ) {
        if (pendingAbort && !pendingAbort.signal.aborted) {
          pendingAbort.abort(createSystemAbortReason());
        }
        const deadline = Date.now() + 500;
        while (getActiveExecutionScope(sessionId) && Date.now() < deadline) {
          await new Promise((r) => setTimeout(r, 10));
        }
        await this.sessionGateway.deleteSession(sessionId);
      } else {
        throw err;
      }
    }

    // 触发 ChatSessionEnd Hook
    this.hookChainManager.execute('chat', {
      event: 'chat.session-end',
      data: { sessionId },
      sessionId,
    });

    this.chatSessions.delete(sessionId);
    if (this.currentId.get() === sessionId) {
      this.currentId.set(null);
    }

    this._cleanupSessionRuntime(sessionId);
  }

  /**
   * SESS-09：清理会话级进程内资源（中止活跃流 + 删除 abort controller / mutex / 离开时间 /
   * 挂起快照 / turn/end 登记等 per-session 条目，防止 ID 复用串状态）。
   */
  private _cleanupSessionRuntime(sessionId: string): void {
    // P1-3：删除/清空会话即推进 epoch，旧异步回调的后续提交按 STALE_EXECUTION_COMMIT 拒绝
    advanceSessionEpoch(sessionId);
    const pendingAbort = this.sessionAbortControllers.get(sessionId);
    if (pendingAbort) {
      // 二期 O2-1（2026-09-24）：会话删除触发的**清理性中止**属系统侧 —— 带 reason 声明来源，
      // 避免被记成"用户主动放弃"（Goal 落 `system_aborted`）
      // ② 加固（2026-09-25，`.trae/specs/system-abort-reason-hardening.md`）：工厂传
      // Error 形态 reason（带真实栈）⇒ 下游若外泄可定位遗漏的 catch；每次新实例。
      pendingAbort.abort(createSystemAbortReason());
    }
    this.sessionAbortControllers.delete(sessionId);
    this.sessionMutexes.delete(sessionId);
    this.sessionLeaveTimes.delete(sessionId);
    // 停止会话活跃度追踪
    this.sessionAccess.trackActivityEnd(sessionId);
    // SESS-09：清理挂起快照与 turn/end 登记（此前未随会话删除清理）
    getSessionSuspensionRegistry().clear(sessionId);
    clearSessionTurnEndState(sessionId);
    forgetApprovalOrphanReaperSession(sessionId);
  }

  /**
   * 清除所有会话
   * @param moduleType 可选：仅清除指定模块的会话（按 metadata.moduleType 匹配）。
   *   不传时保持全删（兼容旧调用方）。此前无过滤——前端"清空所有"改为逐个 delete 后，
   *   该 API 仍可能被其他调用方误用导致项目会话被删，故提供模块级安全能力。
   */
  async clearAllSessions(moduleType?: string): Promise<void> {
    // P0-F（2026-12-22）：存量会话普遍缺 metadata.moduleType；必须与列表/前端同口径
    // （workspaceId project-* / proj_* 兜底为 project，其余为 chat），否则
    // `?moduleType=chat` 对存量聊天会话一条也删不掉。
    const matchesModule = (metadata?: Record<string, unknown>): boolean => {
      return !moduleType || resolveSessionModuleType(metadata) === moduleType;
    };
    // P0-2（2026-12-20）：批量清空必须按当前身份过滤归属（与 deleteSession 同口径），
    // 否则多租户下用户 B 可清空用户 A 的会话。
    // SESS-18（2026-12-20）：持久层候选必须含临时会话（`includeTemporary: true`）——
    // 此前 `listSessions()` 默认排除 temporary，清空历史后临时会话目录仍残留在磁盘。
    const principal = getRequestPrincipal();
    const storedSessions = await this.sessionGateway.listSessions({
      includeTemporary: true,
    });
    const storedTargets = storedSessions.filter(
      (stored) =>
        matchesModule(stored.metadata as Record<string, unknown>) &&
        canAccessSession(
          (stored.metadata as { owner?: SessionOwner } | undefined)?.owner,
          principal
        )
    );

    // 先删持久化；单个失败不阻塞其余删除，但最终如实上抛（此前 `.catch(() => {})`
    // 吞错导致 HTTP 200、刷新后会话"复活"）。
    const failedIds = new Set<string>();
    for (const stored of storedTargets) {
      try {
        await this.sessionGateway.deleteSession(stored.id);
      } catch (error) {
        failedIds.add(stored.id);
        logger.warn('clearAllSessions:删除会话失败', {
          sessionId: stored.id,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }

    // 内存清理：仅匹配模块 & 当前身份，且跳过持久层删除失败的（保留其内存态，与 deleteSession 同口径）
    const memoryTargets = Array.from(this.chatSessions.entries())
      .filter(
        ([id, s]) =>
          matchesModule(s.metadata as Record<string, unknown>) &&
          canAccessSession(this._ownerOf(s), principal) &&
          !failedIds.has(id)
      )
      .map(([id]) => id);
    for (const id of memoryTargets) {
      this.hookChainManager.execute('chat', {
        event: 'chat.session-end',
        data: { sessionId: id },
        sessionId: id,
      });
      // BUG-6 修复：复用资源清理路径——
      // 中止活跃流、删除 abort controller 与 mutex、停止活跃度追踪、清离开时间戳。
      // 原实现直接 clear()/delete() 跳过这些，导致清空后活跃流继续跑完（消耗 token）
      // 且 abort controller / mutex / leaveTimes 条目永久残留。
      this._cleanupSessionRuntime(id);
      this.chatSessions.delete(id);
    }
    const currentId = this.currentId.get();
    if (currentId && memoryTargets.includes(currentId)) {
      this.currentId.set(null);
    }

    if (failedIds.size > 0) {
      throw new Error(
        `清空会话部分失败（${failedIds.size} 个会话未删除）: ${Array.from(failedIds).join(', ')}`
      );
    }
  }

  /**
   * 保存会话
   * @param session 会话对象
   */
  async saveSession(session: ChatSession): Promise<void> {
    this.chatSessions.set(session.id, session);
  }

  /**
   * 加载会话
   * @param sessionId 会话ID
   * @returns 会话对象
   */
  async loadSession(sessionId: string): Promise<ChatSession | undefined> {
    return this._getLocalSession(sessionId);
  }

  /**
   * 加载所有会话
   * @returns 会话列表
   */
  async loadSessions(): Promise<ChatSession[]> {
    return Array.from(this.chatSessions.values());
  }

  /**
   * 获取会话消息
   *
   * 多租户 P3（2026-10-23）：内存缓存是**进程级**（键只有 sessionId）⇒ 命中后必须复核归属，
   * 与 `getOrLoadSession` 同口径（fail-closed）。此前这里只做 map 查表，
   * `brief` / `insights` 等按 `session_id` 读消息的命令因此可跨身份读取他人会话。
   *
   * 本方法是**同步只读投影**（调用方按"没有消息"处理），故拒绝时返回空数组而非抛错；
   * 拒绝事实由 warning 留痕，HTTP 侧另由 `POST /v1/commands/execute` 前置 404 兜住。
   *
   * @param sessionId 会话ID
   * @returns 消息列表（无会话 / 无权限 ⇒ 空数组）
   */
  getSessionMessages(sessionId: string): Message[] {
    const session = this._getLocalSession(sessionId);
    if (!session) return [];

    if (!canAccessSession(this._ownerOf(session), getRequestPrincipal())) {
      logger.warn('拒绝读取他人会话消息', { sessionId });
      return [];
    }

    return session.messages || [];
  }

  /**
   * 读取会话元数据（同步只读投影；无会话 / 无权限 ⇒ `undefined`）。
   *
   * 2026-10-23（`/effort` 第二步）：chat 层据此解析本轮 `thinking` 配置
   * （`metadata.effortLevel` / `metadata.thinkingBudget`），与消息读取同口径做归属校验。
   */
  getSessionMetadata(sessionId: string): Record<string, unknown> | undefined {
    const session = this._getLocalSession(sessionId);
    if (!session) return undefined;
    if (!canAccessSession(this._ownerOf(session), getRequestPrincipal())) {
      return undefined;
    }
    return session.metadata as Record<string, unknown> | undefined;
  }

  /**
   * 搜索消息
   *
   * 多租户 P3（2026-10-23）：与 `getSessionMessages` 同口径 —— 指定 `sessionId` 时复核归属，
   * 不指定时**只聚合当前身份可访问的会话**（本地身份恒放行，行为零变更）。
   *
   * @param query 搜索查询
   * @param sessionId 会话ID（可选）
   * @returns 消息列表
   */
  searchMessages(query: string, sessionId?: string): Message[] {
    const principal = getRequestPrincipal();

    if (sessionId) {
      const session = this._getLocalSession(sessionId);
      if (!session) return [];
      if (!canAccessSession(this._ownerOf(session), principal)) {
        logger.warn('拒绝搜索他人会话消息', { sessionId });
        return [];
      }
      return this.messageService.searchMessages(session.messages, query);
    }

    const allMessages: Message[] = [];
    for (const session of this.chatSessions.values()) {
      if (!canAccessSession(this._ownerOf(session), principal)) continue;
      allMessages.push(...session.messages);
    }
    return this.messageService.searchMessages(allMessages, query);
  }

  /** 读取会话归属（`metadata.owner`；本地身份创建的会话与历史会话没有该字段） */
  private _ownerOf(session: ChatSession): SessionOwner | undefined {
    return (session.metadata as { owner?: SessionOwner } | undefined)?.owner;
  }
}
