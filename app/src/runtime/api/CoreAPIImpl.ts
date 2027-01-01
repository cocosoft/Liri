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
 * CoreAPI 实现
 * 串联现有的 ChatManager、ToolManager、Coordinator、ConverterEngine 等服务
 * 作为应用唯一对外门面，为所有外部入口提供一致的功能入口
 */

import { existsSync, promises as fsPromises } from 'fs';
import { join } from 'path';
import { resolveScopedDataDir } from '@openliri/infra/environment';
import {
  assertMetadataRevision,
  planSessionInputEnqueue,
  readMetadataRevision,
  readSessionQueueEvents,
  SessionMessageSnapshotStore,
} from '@modules/session';
import { configManager } from '@openliri/infra/config';
import { broadcastEvent } from '@openliri/infra/utils/eventBroadcast';
// C1（2026-09-30 D-98/D-101）：任务运维**服务层端口**（用于给 `getTaskOpsPort()` 显式标注返回类型）
import type { TaskOpsPort } from '@openliri/service/runtime/api/taskOpsPorts';
import type { KnowledgeOpsPort } from '@openliri/service/runtime/api/knowledgeOpsPorts';
// C1（2026-09-30 D-106）：AI 运维**服务层端口**（用于给 `getAiOpsPort()` 显式标注返回类型）
import type { AiOpsPort } from '@openliri/service/ports/aiOpsPorts';
// C1（2026-09-30 D-111）：三个小域**服务层端口**（用于给 `getXxxOpsPort()` 显式标注返回类型）
import type { QueryOpsPort } from '@openliri/service/runtime/api/queryOpsPorts';
import type { BuddyOpsPort } from '@openliri/service/runtime/api/buddyOpsPorts';
import type { CommandsOpsPort } from '@openliri/service/runtime/api/commandsOpsPorts';
import type { WorkspaceOpsPort } from '@openliri/service/runtime/api/workspaceOpsPorts';
import type { ProjectOpsPort } from '@openliri/service/runtime/api/projectOpsPorts';
import type { PluginAdminPort } from '@openliri/service/runtime/api/pluginAdminPorts';
import type { SkillsOpsPort } from '@openliri/service/runtime/api/skillsOpsPorts';
import type { AutoReplyPort } from '@openliri/service/runtime/api/autoReplyPorts';
import type { A2APort } from '@openliri/service/runtime/api/a2aPorts';
import type { ToolsPort } from '@openliri/service/runtime/api/toolsPorts';
import type { TenantPurgeReport } from '../tenantPurgeContract';
import type { BridgePort } from '@openliri/service/runtime/api/bridgePorts';
import type { SandboxOpsPort } from '@openliri/service/runtime/api/sandboxOpsPorts';
import type { ChatRequestOpsPort } from '@openliri/service/runtime/api/chatRequestOpsPorts';
import type { AutoCompactServiceRefPort } from '@openliri/service/runtime/api/compactPorts';
import type { EmbeddingRefPort } from '@openliri/service/runtime/api/embeddingPorts';
import type { SessionCheckpointRefPort } from '@openliri/service/runtime/api/sessionCheckpointPorts';
// D-227（2026-10-02，B12 `runtime -> app` 收口）：`AutoCompactService` 原为压缩域**同步**门面所需
// （见 `createAutoCompactService()`）；现改经 `CoreApiAppDeps.createAutoCompactService` 由组合根注入
// ⇒ 删除 `@modules/compaction` 静态值导入（该「文件 × 模块」豁免对随之消失）。
// 2026-10-01（子批 F `runtime -> query` 收口）：B13 的「检查点清理同步门面」已**作废**
// —— `FileCheckpointStorage` 已下沉 `session/storage/`(service)，`session/**` 回归同模块直连
// ⇒ 本文件不再需要静态导入 `@modules/query`（该「文件 × 模块」对随之消失）。
import { DomainSnapshotOps } from './domainSnapshotOps';
import { resolveStreamFinishReason } from '@openliri/service/runtime/api/streamTermination';
import { SessionMessagesRead } from '@openliri/service/runtime/api/sessionMessagesRead';
import { MessageMutation } from '@openliri/service/runtime/api/messageMutation';
import { SessionTitling } from '@openliri/service/runtime/api/sessionTitling';
// C3-S1（2026-10-09，`.trae/specs/core-api-impl-split.md`）：工具查询 / 会话 CRUD 与查询 /
// 代理任务 / 文件类型 —— 自本文件**纯搬迁**（只搬不改）至 `sessionAgentOps.ts`；此处仅薄转发。
import { SessionAgentOps } from './sessionAgentOps';
// C3-S3（2026-10-09，`.trae/specs/core-api-impl-split.md`）：LLM 客户端懒初始化 / 模型解析 /
// 非流式 `chat` —— 自本文件**纯搬迁**（只搬不改）至 `llmChatOps.ts`；此处仅薄转发。
import { LlmChatOps } from './llmChatOps';
// S2（2026-11-19）：流式对话（chatStream + 私有助手）**纯搬迁**至 chatStreamOps.ts → 薄转发
import { ChatStreamOps } from './chatStreamOps';
import type { CoreAPI } from './CoreAPI';
import {
  setCronChangeListener,
  type CronChangeNotice,
} from '@openliri/tasks/cron/changeNotifier';
import type {
  ChatRequest,
  ChatResponse,
  ChatStreamChunk,
  ToolCallSpec,
  ToolResult,
  ToolInfo,
  SessionInfo,
  SessionCreateParams,
  SessionWorkspaceInfo,
  UpdateSessionWorkspaceResult,
  AgentTaskParams,
  AgentProgress,
  AgentResult,
  ConvertFileParams,
} from './CoreAPI';
import type {
  ConversionResult,
  FileInfo,
  ToolVisibilityReport,
} from '@modules/tools';
// D-227（2026-10-02，B12）：仅保留**类型位**（`ReturnType<typeof getConverterEngine>` / `FileTypeDetector`）；
// 值改经 `CoreApiAppDeps` 注入 ⇒ 删除 `@modules/tools` 静态值导入。
import type { getConverterEngine, FileTypeDetector } from '@modules/tools';
// C3-S3（2026-10-09）：`createPermissionManager` 随 `ensureLLMClientInitialized` 迁至 `llmChatOps.ts`
// ⇒ 本文件不再需要该静态值导入（已移除）。
import type { ChatManager } from '@modules/chat';
// D-227（2026-10-02，B12 `runtime -> app` 收口）：原静态值导入 `createChatManager` / `computeUnifiedDiff` /
// `eventNotificationService` / `getCheckpointService` 分别改经 `CoreApiAppDeps` 注入（同步门面）
// 或**方法内动态导入**（异步路径）⇒ 删除 `@modules/chat` 静态值导入（该「文件 × 模块」豁免对随之消失）。
// B2（2026-10-05）：`verifySessionDerivation` 转发签名所需的类型位（实现已外迁 `sessionMessagesRead.ts`）
import type { DerivationDiff, LiteSessionSummary } from '@modules/session';
import type { SessionRoundSummariesResult } from '@openliri/service/runtime/api/roundSummaries'; // B2：按轮摘要返回体

import type { LiriEvent } from '@modules/session/types/events';
import type { SessionManager } from '@modules/session/types/session';
// P3-2（2026-11-16）：onToolCall 两阶段（start / end）产物外移为独立模块
// （原闭包内联段 ~280 行，曾使本文件越过 R04-001 的 2000 行上限）
import type { ToolManager } from '@modules/tools';
import type { Coordinator } from '@openliri/service/runtime/coordinator';
import { coordinator as defaultCoordinator } from '@openliri/service/runtime/coordinator';
import { getLogger } from '@openliri/infra/monitoring';
// D-227（2026-10-02，B12）：`AppError` / `ErrorCategory` / `ErrorSeverity` 供 `appDeps` 懒解析缺注入时抛错。
import { AppError, ErrorCategory, ErrorSeverity } from '@openliri/infra/error';
// C3-S3（2026-10-09）：`DEFAULT_MODEL_SENTINEL` 随 `resolveSmartModel` 迁至 `llmChatOps.ts`（已移除）。
// 状态块 statusType 契约（CS02：判据为结构化标记，勿写字面量）
// D-227（2026-10-02，B12 `runtime -> app` 收口）：`@modules/ai` 仅保留**类型位**。
// 同步门面所需（`modelRouter` / `RouteKey` / `resolveModelRoute`）改经 `CoreApiAppDeps.router` 注入；
// 异步路径（`resolveModelRoute` / `RouteKey` / `providerRegistry` / `ToolAwareClient` / `detectPhase` /
// `syncDBProvidersToRegistry` / `detectUnifiedProviders`）改**方法内动态导入**。
import type { SmartRouter, RouteDecision } from '@modules/ai';
// D-227：`getToolManager` 值改经 `CoreApiAppDeps.toolManager` 注入 ⇒ 删除静态值导入。
// 2026-10-01（子批 F `runtime -> agent` 收口）：原顶层静态导入 `getTitleGenerator`，但其**唯一**
// 使用点在 **async** 方法 `generateSessionTitle()` 内 ⇒ 按本文件**既有模式**（同 `getToolsPort()`
// 内的 `await import('@modules/tools')`）改为**方法内动态导入** ⇒ 该「文件 × 模块」对消失
// （转入 R00-003 上报），并附带**懒加载**收益（模块求值期不再拉入 `agent`）。

// [v1.2] costTracker.addCost / recordCost / getCostMetricsBridge 已迁移到 COST_RECORDED 事件订阅者（cost/index.ts）

const logger = getLogger('runtime:api:CoreAPIImpl');
import type { CoreApiAppDeps } from './coreApiAppDepsTypes';
export type { CoreApiAppDeps, ModelRouteResolver } from './coreApiAppDepsTypes';

let _coreApiInstance: CoreAPIImpl | null = null;

// C3-S1（2026-10-09）：`countConversationMessages` / `countUserMessages` 已随会话查询实现
// 迁至 `sessionAgentOps.ts`（仅在彼处使用）。

/** 组合根注册（entry 层调用；见 `bootstrap/pipeline/BootPipelineIntegrator.ts`） */
export function setCoreApiAppDeps(deps: CoreApiAppDeps): void {
  setRegisteredAppDeps(deps);
}

/**
 * 创建 CoreAPIImpl 实例
 * 支持传入可选依赖覆盖，未传入时使用全局默认实例
 */
export function createCoreAPI(
  options?: ConstructorParameters<typeof CoreAPIImpl>[0]
): CoreAPIImpl {
  return new CoreAPIImpl(options);
}

/**
 * 获取全局 CoreAPIImpl 单例
 * 首次调用时自动创建，使用全局默认依赖
 */
export function getCoreAPI(): CoreAPIImpl {
  if (!_coreApiInstance) {
    _coreApiInstance = createCoreAPI();
  }
  return _coreApiInstance;
}

/**
 * S2（2026-11-19，`.trae/specs/core-api-impl-split.md`）：`resolveStreamErrorCode` /
 * `shouldPersistStreamFallback` 两个纯函数随 `chatStream` **原样搬迁**至 `chatStreamOps.ts`
 * （其消费面就是该文件的流式主路径；契约单测已改指新文件）。
 */

// 2026-11-06（N-2）：`resolveStreamFinishReason` 已外移到
// `@openliri/service/runtime/api/streamTermination`（本文件逼近 R04-001 的 2000 行上限）；
// 此处**转发导出**保留既有消费面（测试与通道侧仍从 CoreAPIImpl 取用）。
export { resolveStreamFinishReason };

/**
 * CoreAPI 实现类
 * 通过构造函数注入依赖，所有参数均为可选，默认使用全局单例
 */
import { CoreAPIImplSessionBase } from './coreApiImplSessionBase';
import { setRegisteredAppDeps } from './coreApiImplBase';

export class CoreAPIImpl extends CoreAPIImplSessionBase implements CoreAPI {
  async getSessionObservation(sessionId: string): Promise<{
    observation: import('@modules/session').SessionObservation;
    liveTurnSnapshot: import('@modules/session').LiveTurnSnapshot | null;
  } | null> {
    const kernelOps = await this.requireAppFacade(
      'kernelObservationOps',
      this.appDeps.kernelObservationOps
    );
    await this.ensureSessionsLoaded();
    const kernelObservation = await kernelOps.observeSession(sessionId);
    if (kernelObservation) return kernelObservation;
    // 2026-12-25：legacy/未切内核会话回退——由同一事件读取面派生 observation，
    // 保持 /observation 对全部会话可用（不再对旧会话返回 404）。
    const session = await this.getSession(sessionId, {
      skipMessageCounts: true,
    });
    if (!session) return null;
    const eventResult = (await this.getSessionEvents(sessionId, {
      limit: 1_000_000_000,
    })) as unknown as {
      events: import('@modules/session/types/events').LiriEvent[];
      tailSeq: number;
      eventRevision?: string;
      liveTurnSnapshot?: import('@modules/session').LiveTurnSnapshot | null;
    };
    const events = eventResult.events;
    const tailSeq = eventResult.tailSeq ?? 0;
    const [{ projectSessionSummary }, { deriveSessionSurface }] =
      await Promise.all([
        import('@modules/session/kernel/SessionQueryProjection'),
        import('@modules/session/kernel/SessionSurfaceProjection'),
      ]);
    const summary = projectSessionSummary(events);
    const surface = deriveSessionSurface(events);
    const fallbackRevision = `1:${tailSeq}:${events.length}`;
    const eventRevision = eventResult.eventRevision ?? fallbackRevision;
    const [generationRaw, lastSeqRaw, countRaw] = eventRevision.split(':');
    const generation = Number.parseInt(generationRaw ?? '1', 10) || 1;
    const lastSeq = Number.parseInt(lastSeqRaw ?? String(tailSeq), 10);
    const eventCount = Number.parseInt(countRaw ?? String(events.length), 10);
    return {
      observation: {
        sessionId,
        generation,
        lastSeq: Number.isFinite(lastSeq) ? lastSeq : tailSeq,
        eventCount: Number.isFinite(eventCount) ? eventCount : events.length,
        eventRevision,
        summary,
        surface,
      },
      liveTurnSnapshot: eventResult.liveTurnSnapshot ?? null,
    };
  }

  async getSessionObservationMeta(
    sessionId: string
  ): Promise<import('@modules/session').SessionObservationMeta | null> {
    const kernelOps = await this.requireAppFacade(
      'kernelObservationOps',
      this.appDeps.kernelObservationOps
    );
    await this.ensureSessionsLoaded();
    const kernelMeta = await kernelOps.observeSessionMeta(sessionId);
    if (kernelMeta) return kernelMeta;
    // legacy/未切内核会话：轻量计数与 revision，不读完整事件数组
    const session = await this.getSession(sessionId, {
      skipMessageCounts: true,
    });
    if (!session) return null;
    return this.sessionMessagesRead.getLegacyObservationMeta(sessionId);
  }

  async getSessionObservationLite(sessionId: string): Promise<{
    observation: import('@modules/session').SessionObservationMeta;
    liveTurnSnapshot: import('@modules/session').LiveTurnSnapshot | null;
  } | null> {
    const kernelOps = await this.requireAppFacade(
      'kernelObservationOps',
      this.appDeps.kernelObservationOps
    );
    await this.ensureSessionsLoaded();
    const kernelLite = await kernelOps.observeSessionLite(sessionId);
    if (kernelLite) return kernelLite;
    const session = await this.getSession(sessionId, {
      skipMessageCounts: true,
    });
    if (!session) return null;
    const observation =
      await this.sessionMessagesRead.getLegacyObservationMeta(sessionId);
    if (!observation) return null;
    return { observation, liveTurnSnapshot: null };
  }

  async recoverStaleSession(sessionId: string): Promise<boolean> {
    return this.sessionAgentOps.recoverStaleSession(sessionId);
  }

  async updateMessageBlocks(
    sessionId: string,
    messageId: string,
    blocks: Array<Record<string, unknown>>,
    text?: string,
    override?: { content?: string; hiddenBlockIds?: string[] }
  ): Promise<void> {
    return this.sessionAgentOps.updateMessageBlocks(
      sessionId,
      messageId,
      blocks,
      text,
      override
    );
  }

  /**
   * 删除单条消息（软删除）
   */
  async deleteMessage(
    sessionId: string,
    messageId: string
  ): Promise<{ success: boolean; messages: Array<Record<string, unknown>> }> {
    return this.sessionAgentOps.deleteMessage(sessionId, messageId);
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
    return this.sessionAgentOps.truncateMessages(sessionId, beforeMessageId);
  }

  async listSessions(options?: {
    includeTemporary?: boolean;
  }): Promise<SessionInfo[]> {
    return this.sessionAgentOps.listSessions(options);
  }

  /**
   * 全文搜索消息（FTS5 倒排索引）（实现已外迁 `sessionAgentOps.ts`）
   */
  async searchMessagesFTS(
    query: string,
    limit?: number,
    allowedSessionIds?: Set<string>
  ): Promise<
    Array<{
      id: string;
      sessionId?: string;
      messageId?: string;
      title: string;
      content: string;
      snippet: string;
      score: number;
      timestamp: number;
    }>
  > {
    return this.sessionAgentOps.searchMessagesFTS(
      query,
      limit,
      allowedSessionIds
    );
  }

  /** 全文搜索消息（带元信息；2026-12-07 供 UI 提示部分结果） */
  async searchMessagesFTSWithMeta(
    query: string,
    limit?: number,
    allowedSessionIds?: Set<string>
  ): Promise<{
    results: Array<{
      id: string;
      sessionId?: string;
      messageId?: string;
      title: string;
      content: string;
      snippet: string;
      score: number;
      timestamp: number;
    }>;
    meta: { skippedShards: number; timedOut: boolean };
  }> {
    return this.sessionAgentOps.searchMessagesFTSWithMeta(
      query,
      limit,
      allowedSessionIds
    );
  }

  /** 轻量列出会话元数据 — 只读文件头 64KB，不加载完整会话（P2：含作用域字段） */
  async listLiteSessions(): Promise<LiteSessionSummary[]> {
    return this.sessionAgentOps.listLiteSessions();
  }

  async listLiteSessionsPage(
    query?: import('@modules/session').LiteSessionQuery
  ): Promise<import('@modules/session').LiteSessionPage> {
    return this.sessionAgentOps.listLiteSessionsPage(query);
  }

  async listSessionsPage(
    query?: import('@modules/session').SessionListQuery
  ): Promise<import('@modules/session').SessionListPage<SessionInfo>> {
    return this.sessionAgentOps.listSessionsPage(query);
  }

  async deleteSession(sessionId: string): Promise<void> {
    return this.sessionAgentOps.deleteSession(sessionId);
  }

  async listSessionTrash(): Promise<
    Array<{
      trashId: string;
      sessionId: string;
      deletedAt: number;
      title?: string;
      messageCount?: number;
    }>
  > {
    return this.sessionAgentOps.listSessionTrash();
  }

  async restoreSessionFromTrash(
    sessionId: string,
    trashId?: string
  ): Promise<{
    ok: boolean;
    sessionId: string;
    reason?: 'not_found' | 'already_exists' | 'invalid';
  }> {
    return this.sessionAgentOps.restoreSessionFromTrash(sessionId, trashId);
  }

  async clearAllSessions(moduleType?: string): Promise<void> {
    return this.sessionAgentOps.clearAllSessions(moduleType);
  }

  async switchSession(sessionId: string): Promise<void> {
    // 2026-09-25（附带发现 8 根因）：原写法 `this.chatManager.switchSession(sessionId);`
    // **既不 await 也不 catch** ⇒ 两个后果：① 该 promise 的 rejection 无人消费，泄漏为全局
    // `unhandledRejection`（曾产生 37 份崩溃转储）；② **`await coreAPI.switchSession()` 的调用方
    // （如 `session-handlers.ts` 的 HTTP 处理器）立刻拿到 `undefined`**，导致"切到不存在会话"
    // **返回成功而非设计中的 404**，前端 P2-3 的跳转/清空分支从未生效。
    // 必须**传播**该 promise（`return`），让 404 语义与拒绝归属都回到调用方。
    return this.sessionAgentOps.switchSession(sessionId);
  }

  /**
   * P2-5 修复：压缩会话（实现已外迁 `sessionAgentOps.ts`）
   */
  async compactSession(sessionId: string): Promise<unknown> {
    return this.sessionAgentOps.compactSession(sessionId);
  }

  /**
   * 修剪（清理过期/超出保留策略的会话）（实现已外迁 `sessionAgentOps.ts`）
   */
  async pruneSessions(): Promise<unknown> {
    return this.sessionAgentOps.pruneSessions();
  }

  /**
   * 重命名会话标题（实现已外迁 `sessionAgentOps.ts`；`implements CoreAPI` + HTTP/命令/测试消费者）
   */
  async renameSession(
    sessionId: string,
    title: string,
    source: 'user' | 'ai' = 'user'
  ): Promise<void> {
    return this.sessionAgentOps.renameSession(sessionId, title, source);
  }

  /**
   * E-3（2026-08-23，方案 D2-B）：设置占位标题（实现已外迁 `sessionAgentOps.ts`）
   */
  async setPreliminaryTitle(sessionId: string, title: string): Promise<void> {
    return this.sessionAgentOps.setPreliminaryTitle(sessionId, title);
  }

  /**
   * E-3（2026-08-23，方案 D2-B）：是否需要生成/精化标题
   * （实现已外迁 `sessionAgentOps.ts` → `sessionTitling.ts`；
   * 测试消费者经实例方法调用形态访问宿主 ⇒ 保留同名私有转发）
   */
  private shouldAutoTitle(sessionId: string): boolean {
    return this.sessionAgentOps.shouldAutoTitle(sessionId);
  }

  /**
   * 更新会话元数据（实现已外迁 `sessionAgentOps.ts`；`implements CoreAPI` + HTTP 消费者）
   */
  async updateSessionMeta(
    sessionId: string,
    // 参数类型**直接取接口**（唯一事实源）——避免此处与 `CoreAPI` 漂移，
    // 也避免为本文件再抄一份字段清单（R04-001 行数上限亦受影响）。
    meta: Parameters<CoreAPI['updateSessionMeta']>[1]
  ): Promise<void> {
    return this.sessionAgentOps.updateSessionMeta(sessionId, meta);
  }

  /**
   * 生成会话标题（实现已外迁 `sessionAgentOps.ts`；`implements CoreAPI` + HTTP 消费者）
   */
  async generateSessionTitle(
    sessionId: string,
    userMessage: string,
    assistantResponse: string
  ): Promise<string | null> {
    return this.sessionAgentOps.generateSessionTitle(
      sessionId,
      userMessage,
      assistantResponse
    );
  }

  async getCurrentSession(): Promise<SessionInfo | undefined> {
    return this.sessionAgentOps.getCurrentSession();
  }

  async executeAgentTask(params: AgentTaskParams): Promise<AgentResult> {
    const ops = await this.requireAppFacade(
      'agentTaskOps',
      this.appDeps.agentTaskOps
    );
    return ops.executeAgentTask(params, this.coordinator);
  }

  async getAgentProgress(agentId: string): Promise<AgentProgress | undefined> {
    return this.sessionAgentOps.getAgentProgress(agentId);
  }

  async cancelAgentTask(taskId: string): Promise<boolean> {
    return this.sessionAgentOps.cancelAgentTask(taskId);
  }

  async convertFile(params: ConvertFileParams): Promise<ConversionResult> {
    return this.sessionAgentOps.convertFile(params);
  }

  async detectFileType(filePath: string): Promise<FileInfo> {
    return this.sessionAgentOps.detectFileType(filePath);
  }

  /**
   * 获取内部 ChatManager 实例
   * 供 REPL 等入口进行 LLM 客户端配置
   */
  getChatManager(): ChatManager {
    return this.chatManager;
  }

  /**
   * 获取内部 ToolManager 实例
   * 供 REPL 等入口获取工具注册表
   */
  getToolManager(): ToolManager {
    return this.toolManager;
  }

  /**
   * 解析待处理的用户交互（question 回答）
   * 当 LLM 通过 ask_user_question 工具向用户提问后，前端调用此方法提交回答
   */
  async resolveInteraction(
    questionId: string,
    answers: string[],
    sessionId?: string
  ): Promise<boolean> {
    return this.chatManager.resolveInteraction(questionId, answers, sessionId);
  }

  /**
   * P0: 附件清理 — 删除消息后清理孤儿附件文件
   * 检查引用计数，仅当附件不被任何未删除消息引用时才删除文件
   */
  protected async cleanupOrphanAttachments(
    sessionId: string,
    deletedMessageIds: string[]
  ): Promise<void> {
    try {
      const session = this.sessionManager.getSession(sessionId);
      if (!session) return;

      const allMessages = session.messages || [];
      const deletedSet = new Set(deletedMessageIds);

      // 收集被删消息的附件 URL 列表
      const deletedAttachments = new Map<
        string,
        { name: string; url: string }
      >();
      for (const msg of allMessages) {
        if (deletedSet.has(msg.id)) {
          const attachments = (msg as unknown as Record<string, unknown>)
            .attachments as Array<{ name: string; url: string }> | undefined;
          if (attachments) {
            for (const att of attachments) {
              if (att.url) {
                deletedAttachments.set(att.url, att);
              }
            }
          }
        }
      }

      if (deletedAttachments.size === 0) return;

      // 检查剩余消息是否引用相同的附件（引用计数）
      const remainingRefs = new Set<string>();
      for (const msg of allMessages) {
        if (!deletedSet.has(msg.id)) {
          const attachments = (msg as unknown as Record<string, unknown>)
            .attachments as Array<{ url: string }> | undefined;
          if (attachments) {
            for (const att of attachments) {
              if (att.url) {
                remainingRefs.add(att.url);
              }
            }
          }
        }
      }

      // 清理零引用附件
      const { unlink } = await import('fs/promises');
      let cleanedCount = 0;
      for (const [url] of deletedAttachments) {
        if (!remainingRefs.has(url)) {
          try {
            // 尝试从 URL 解析文件路径
            // URL 格式可能是 file:///path 或绝对路径
            let filePath = url;
            if (url.startsWith('file://')) {
              filePath = url.slice(7);
            }
            if (filePath.includes('attachments')) {
              await unlink(filePath);
              cleanedCount++;
            }
          } catch {
            // 文件不存在或无法删除，跳过
          }
        }
      }

      if (cleanedCount > 0) {
        logger.info('附件清理完成', {
          sessionId,
          deletedMessageCount: deletedMessageIds.length,
          cleanedAttachments: cleanedCount,
        });
      }
    } catch (err) {
      // 非关键路径，失败不影响主流程
      logger.debug('附件清理异常', {
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }
}
