/**
 * CoreAPIImpl 端口/会话代理基类（P3-3 #1824/#1828 自 CoreAPIImpl.ts 抽出）
 */
import { existsSync, promises as fsPromises } from 'fs';
import {
  assertMetadataRevision,
  planSessionInputEnqueue,
  readMetadataRevision,
  readSessionQueueEvents,
  SessionMessageSnapshotStore,
} from '@modules/session';
import { broadcastEvent } from '@openliri/infra/utils/eventBroadcast';
import type { TaskOpsPort } from '@openliri/service/runtime/api/taskOpsPorts';
import type { KnowledgeOpsPort } from '@openliri/service/runtime/api/knowledgeOpsPorts';
import type { AiOpsPort } from '@openliri/service/ports/aiOpsPorts';
import type { QueryOpsPort } from '@openliri/service/runtime/api/queryOpsPorts';
import type { BuddyOpsPort } from '@openliri/service/runtime/api/buddyOpsPorts';
import type { CommandsOpsPort } from '@openliri/service/runtime/api/commandsOpsPorts';
import type { WorkspaceOpsPort } from '@openliri/service/runtime/api/workspaceOpsPorts';
import type { ProjectOpsPort } from '@openliri/service/runtime/api/projectOpsPorts';
import type { SkillsOpsPort } from '@openliri/service/runtime/api/skillsOpsPorts';
import { SessionMessagesRead } from '@openliri/service/runtime/api/sessionMessagesRead';
import type { CoreAPI } from './CoreAPI';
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
import type { DerivationDiff, LiteSessionSummary } from '@modules/session';
import type { SessionRoundSummariesResult } from '@openliri/service/runtime/api/roundSummaries';
import type { LiriEvent } from '@modules/session/types/events';
import type { CoreApiAppDeps } from './coreApiAppDepsTypes';
import { CoreAPIImplBase } from './coreApiImplBase';
import { getLogger } from '@openliri/infra/monitoring';

const logger = getLogger('runtime:api:CoreAPIImpl');

export abstract class CoreAPIImplSessionBase extends CoreAPIImplBase {
  async getKnowledgeOpsPort(): Promise<KnowledgeOpsPort> {
    const port = await this.domainSnapshotOps.getKnowledgeOpsPort();
    return {
      ...port,
      createSemanticStore: async (indexDir: string) => {
        const ops = await this.requireAppFacade(
          'semanticStoreOps',
          this.appDeps.semanticStoreOps
        );
        return ops.createSemanticStore(indexDir);
      },
    };
  }

  async getTaskOpsPort(): Promise<TaskOpsPort> {
    return this.requireAppFacade('taskOps', this.appDeps.taskOps);
  }

  async getAiOpsPort(): Promise<AiOpsPort> {
    return this.requireAppFacade('aiOps', this.appDeps.aiOps);
  }

  async getQueryOpsPort(): Promise<QueryOpsPort> {
    return this.requireAppFacade('queryOps', this.appDeps.queryOps);
  }

  async getBuddyOpsPort(): Promise<BuddyOpsPort> {
    // 2026-11-24（R00-003 收口）：经注入门面（见 `CoreApiAppDeps.buddyOps`）
    return this.appDeps.buddyOps();
  }

  async getCommandsOpsPort(): Promise<CommandsOpsPort> {
    // 2026-11-24（R00-003 收口）：实现由组合根注入（见 `CoreApiAppDeps.commandsOps`）
    return this.appDeps.commandsOps(this.chatManager);
  }

  async getWorkspaceOpsPort(): Promise<WorkspaceOpsPort> {
    return this.requireAppFacade('workspaceOps', this.appDeps.workspaceOps);
  }

  async getSkillsOpsPort(): Promise<SkillsOpsPort> {
    return this.requireAppFacade('skillsOps', this.appDeps.skillsOps);
  }

  async getProjectOpsPort(): Promise<ProjectOpsPort> {
    return this.requireAppFacade('projectOps', this.appDeps.projectOps);
  }

  /** 实现已外迁 `sessionAgentOps.ts`（C3-S1，2026-10-09） */
  async listTools(): Promise<ToolInfo[]> {
    return this.sessionAgentOps.listTools();
  }

  async getTool(name: string): Promise<ToolInfo | undefined> {
    return this.sessionAgentOps.getTool(name);
  }

  /** P1「可解释性」（2026-10-16）：薄转发到 `sessionAgentOps`，只读、零行为变更 */
  async getToolVisibilityReport(query?: {
    taskType?: string;
    extraCategories?: readonly string[];
  }): Promise<ToolVisibilityReport[]> {
    return this.sessionAgentOps.getToolVisibilityReport(query);
  }

  async createSession(params?: SessionCreateParams): Promise<SessionInfo> {
    return this.sessionAgentOps.createSession(params);
  }

  /** D3（2026-08-24）：事件级 fork（实现已外迁 `sessionAgentOps.ts`） */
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
    return this.sessionAgentOps.forkSession(sourceId, options);
  }

  async getSession(
    sessionId: string,
    options?: { skipMessageCounts?: boolean }
  ): Promise<SessionInfo | undefined> {
    return this.sessionAgentOps.getSession(sessionId, options);
  }

  /**
   * 2026-12-05（会话工作目录显示与修改）：生效工作目录快照。
   *
   * 分层：解析实现属 app 层（`chat/manager/workspacePath`），本文件是 service→app 的
   * sanctioned 缝 ⇒ 沿用本仓既有动态导入口径（同 `getToolsPort()`）。
   */
  async getSessionWorkspaceInfo(
    sessionId: string
  ): Promise<SessionWorkspaceInfo | undefined> {
    const chat = this.chatManager;
    const memory = chat.getSessions().find((s) => s.id === sessionId);
    let metadata = memory?.metadata as Record<string, unknown> | undefined;
    if (!memory) {
      const stored = await chat.getSessionGateway().getSession(sessionId);
      if (!stored) return undefined;
      metadata = stored.metadata as Record<string, unknown> | undefined;
    }
    const workspaceOps = await this.requireAppFacade(
      'workspaceSessionInfoOps',
      this.appDeps.workspaceSessionInfoOps
    );
    const resolved =
      workspaceOps.resolveRegisteredSessionWorkspaceInfo(sessionId) ??
      workspaceOps.resolveSessionWorkspaceInfoFromMetadata({
        sessionId,
        metadata,
      });
    return {
      ...resolved,
      isStreaming: chat.isSessionStreaming(sessionId),
    };
  }

  /**
   * 2026-12-05：修改当前会话工作目录（`null` = 清除会话覆盖）。
   *
   * 与 UI 同口径的 fail-closed：流式中 / 严格边界会话拒绝（409），会话不存在 404。
   * 成功追加 `session/workspace_changed` 事件（log-only，供重启后重建 UI 状态）。
   */
  async updateSessionWorkspace(
    sessionId: string,
    workspacePath: string | null,
    options?: {
      allowDuringTurn?: boolean;
      expectedMetadataRevision?: number;
      suppressMetaBroadcast?: boolean;
    }
  ): Promise<UpdateSessionWorkspaceResult> {
    const chat = this.chatManager;
    const memory = chat.getSessions().find((s) => s.id === sessionId);
    const stored = memory
      ? undefined
      : await chat.getSessionGateway().getSession(sessionId);
    if (!memory && !stored) return { ok: false, reason: 'not_found' };
    const metadata = (memory ?? stored)?.metadata as
      | Record<string, unknown>
      | undefined;
    // 2026-12-27 Issue #1250：先做 optimistic revision 校验，冲突时不得先写审计事件
    // 造成“事件已写但 metadata 未改”的半写状态。
    if (options?.expectedMetadataRevision !== undefined) {
      assertMetadataRevision(
        options.expectedMetadataRevision,
        readMetadataRevision(metadata ?? {}),
        sessionId
      );
    }
    if (metadata?.workspaceStrict === true)
      return { ok: false, reason: 'strict' };
    if (!options?.allowDuringTurn && chat.isSessionStreaming(sessionId)) {
      return { ok: false, reason: 'turn_in_progress' };
    }

    // 2026-12-25（对标 DSH working-directory）：目标目录必须真实存在且为目录；
    // 事件为事实源优先写入，写失败 fail-closed 不改 metadata。
    if (workspacePath !== null) {
      try {
        const st = await fsPromises.stat(workspacePath);
        if (!st.isDirectory()) return { ok: false, reason: 'invalid_path' };
      } catch (err) {
        // @ignore-catch — 不存在/不可访问路径按 invalid_path 返回
        logger.warn('session/workspace_changed 目标目录校验失败', {
          sessionId,
          workspacePath,
          error: err instanceof Error ? err.message : String(err),
        });
        return { ok: false, reason: 'invalid_path' };
      }
    }

    const targetMetadata: Record<string, unknown> = { ...(metadata ?? {}) };
    if (workspacePath === null) delete targetMetadata.workspacePath;
    else targetMetadata.workspacePath = workspacePath;
    const workspaceOps = await this.requireAppFacade(
      'workspaceSessionInfoOps',
      this.appDeps.workspaceSessionInfoOps
    );
    const targetWorkspace: SessionWorkspaceInfo = {
      ...workspaceOps.resolveSessionWorkspaceInfoFromMetadata({
        sessionId,
        metadata: targetMetadata,
      }),
      isStreaming: chat.isSessionStreaming(sessionId),
    };

    try {
      const appendResult = await chat.appendStreamEvent(sessionId, {
        type: 'session/workspace_changed',
        // seq 0 ⇒ 交 EventLog 在 mutex 内原子分配（与标题事件同口径）
        seq: 0,
        time: Date.now(),
        sessionId,
        data: {
          workspacePath,
          source: targetWorkspace.source,
          effectiveCwd: targetWorkspace.effectiveCwd,
        },
      } as LiriEvent);
      if (
        appendResult &&
        typeof appendResult === 'object' &&
        'ok' in appendResult &&
        (appendResult as { ok?: unknown }).ok === false
      ) {
        logger.warn('session/workspace_changed 事件写入返回失败，未修改目录', {
          sessionId,
          workspacePath,
        });
        return { ok: false, reason: 'event_write_failed' };
      }
    } catch (err) {
      logger.warn('session/workspace_changed 事件写入失败，未修改目录', {
        sessionId,
        error: err instanceof Error ? err.message : String(err),
      });
      return { ok: false, reason: 'event_write_failed' };
    }

    await this.sessionAgentOps.updateSessionMeta(sessionId, {
      workspacePath,
      ...(options?.expectedMetadataRevision !== undefined
        ? { expectedMetadataRevision: options.expectedMetadataRevision }
        : {}),
    });
    // 2026-12-27 Issue #890：工具轮次内切换 cwd（allowDuringTurn）等所有调用方
    // 统一广播 metadata 变更，WorkspaceChip/会话列表经 SSE 同步。
    // Issue #1062：PATCH meta 合并写时由 handler 统一广播，suppressMetaBroadcast 跳过。
    if (options?.suppressMetaBroadcast !== true) {
      broadcastEvent('session:meta_updated', { id: sessionId, workspacePath });
    }
    const workspace =
      (await this.getSessionWorkspaceInfo(sessionId)) ?? targetWorkspace;
    // 2026-12-26（DSH working-directory）：目录变更成功后追加 durable steering
    // 模型可见通知（source='workspace'）；失败不回滚目录变更，仅记录告警。
    try {
      const now = Date.now();
      const noticeText =
        workspacePath === null
          ? `[工作目录] 已清除会话覆盖，当前生效目录：${workspace.effectiveCwd}`
          : `[工作目录] 已切换为：${workspace.effectiveCwd}`;
      const noticeId = `workspace_notice_${now}_${Math.random().toString(36).slice(2, 8)}`;
      await chat.appendStreamEvent(sessionId, {
        type: 'context/steering',
        schemaVersion: 1,
        seq: 0,
        time: now,
        sessionId,
        data: {
          message: noticeText,
          text: noticeText,
          source: 'workspace',
          inputId: noticeId,
          status: 'queued',
          createdAt: now,
        },
      } as LiriEvent);
      const barrier = (
        chat as unknown as {
          ensureDurabilityBarrier?: (
            sid: string,
            boundary: string
          ) => Promise<void>;
        }
      ).ensureDurabilityBarrier;
      if (typeof barrier === 'function') {
        await barrier.call(chat, sessionId, 'before_next_step');
      }
    } catch (err) {
      logger.warn('工作目录模型通知写入失败（目录变更已生效）', {
        sessionId,
        error: err instanceof Error ? err.message : String(err),
      });
    }
    return { ok: true, workspace };
  }

  /**
   * Task 3-3：向相关已加载/已存在会话追加定时任务变更通知。
   * 只写 durable `context/steering` 事件（source='schedule'），不启动轮次。
   */
  async appendScheduleNotice(
    sessionId: string,
    input: { message: string; inputId: string }
  ): Promise<{ ok: boolean; reason?: string }> {
    const session = await this.getSession(sessionId, {
      skipMessageCounts: true,
    });
    if (!session) return { ok: false, reason: 'not_found' };
    if (session.status === 'archived') return { ok: false, reason: 'archived' };
    const chatManager = this.chatManager;
    const now = Date.now();
    try {
      const appended = await chatManager.appendStreamEvent(sessionId, {
        type: 'context/steering',
        schemaVersion: 1,
        seq: 0,
        time: now,
        sessionId,
        data: {
          message: input.message,
          text: input.message,
          source: 'schedule',
          inputId: input.inputId,
          status: 'queued',
          createdAt: now,
        },
      } as LiriEvent);
      if (
        appended &&
        typeof appended === 'object' &&
        'ok' in appended &&
        appended.ok === false
      ) {
        return { ok: false, reason: 'append_failed' };
      }
      const barrier = (
        chatManager as unknown as {
          ensureDurabilityBarrier?: (
            sid: string,
            boundary: string
          ) => Promise<void>;
        }
      ).ensureDurabilityBarrier;
      if (typeof barrier === 'function') {
        await barrier.call(chatManager, sessionId, 'before_next_step');
      }
      return { ok: true };
    } catch (err) {
      logger.warn('定时任务变更通知写入失败', {
        sessionId,
        error: err instanceof Error ? err.message : String(err),
      });
      return { ok: false, reason: 'append_failed' };
    }
  }

  /**
   * 2026-12-25（对标 DSH session-control）：跨会话 Agent 消息投递。
   * 运行中会话写入持久 queued 输入（下一输入边界消费）；空闲/暂停会话先 resume 再启动轮次。
   */
  async deliverSessionMessage(
    sessionId: string,
    input: {
      content: string;
      source: string;
      sourceSessionId?: string;
      inputId: string;
      idempotencyKey?: string;
    }
  ): Promise<{
    ok: boolean;
    delivery: 'queued' | 'started';
    inputId?: string;
    reason?: string;
  }> {
    const chatManager = this.chatManager;
    try {
      if (chatManager.isSessionStreaming(sessionId)) {
        const queueEvents = await readSessionQueueEvents(this, sessionId);
        const queueCap = planSessionInputEnqueue(queueEvents);
        if (!queueCap.ok) {
          return {
            ok: false,
            delivery: 'queued',
            inputId: input.inputId,
            reason: 'queue_full',
          };
        }
        const now = Date.now();
        const appended = await chatManager.appendStreamEvent(sessionId, {
          type: 'context/steering',
          schemaVersion: 1,
          seq: 0,
          time: now,
          sessionId,
          data: {
            message: input.content,
            text: input.content,
            source: input.source,
            ...(input.sourceSessionId
              ? { sourceSessionId: input.sourceSessionId }
              : {}),
            inputId: input.inputId,
            status: 'queued',
            createdAt: now,
            ...(input.idempotencyKey
              ? { idempotencyKey: input.idempotencyKey }
              : {}),
          },
        } as LiriEvent);
        if (
          appended &&
          typeof appended === 'object' &&
          'ok' in appended &&
          appended.ok === false
        ) {
          return {
            ok: false,
            delivery: 'queued',
            reason: 'event_write_failed',
          };
        }
        const barrier = (
          chatManager as unknown as {
            ensureDurabilityBarrier?: (
              sid: string,
              boundary: string
            ) => Promise<void>;
          }
        ).ensureDurabilityBarrier;
        if (typeof barrier === 'function') {
          await barrier.call(chatManager, sessionId, 'before_next_step');
        }
        return { ok: true, delivery: 'queued', inputId: input.inputId };
      }
      const gateway = chatManager.getSessionGateway();
      if (typeof gateway.resumeSession === 'function') {
        await gateway.resumeSession(sessionId).catch((err: unknown) => {
          // @ignore-catch — 恢复失败不阻断后续 chat 尝试；chat 自身会 fail-loud
          logger.warn('deliverSessionMessage: resumeSession 失败', {
            sessionId,
            error: err instanceof Error ? err.message : String(err),
          });
        });
      }
      void this.chat({
        content: input.content,
        sessionId,
        metadata: {
          source: input.source,
          ...(input.sourceSessionId
            ? { sourceSessionId: input.sourceSessionId }
            : {}),
          inputId: input.inputId,
        },
      }).catch((err: unknown) => {
        // @ignore-catch — 后台唤醒轮次异步失败仅记录日志
        logger.warn('deliverSessionMessage: 启动目标会话轮次失败', {
          sessionId,
          error: err instanceof Error ? err.message : String(err),
        });
      });
      return { ok: true, delivery: 'started', inputId: input.inputId };
    } catch (err) {
      logger.warn('deliverSessionMessage 失败', {
        sessionId,
        error: err instanceof Error ? err.message : String(err),
      });
      return { ok: false, delivery: 'started', reason: 'delivery_failed' };
    }
  }

  // ---- B2 纯搬迁（2026-10-05）：以下「消息读取 / 事件派生 / 派生校验 / 事件流 / 审批块」
  // 的实现已外迁至同目录 `sessionMessagesRead.ts`（`SessionMessagesRead`）；
  // 此处仅保留对外入口（`implements CoreAPI` + HTTP 消费者）的薄转发。

  async getSessionMessages(
    sessionId: string,
    query?: Parameters<CoreAPI['getSessionMessages']>[1]
  ): Promise<{
    messages: Array<{
      id: string;
      role: string;
      content: string;
      timestamp: number;
      tool_calls?: Array<Record<string, unknown>>;
      blocks?: Array<Record<string, unknown>>;
    }>;
    hasMore: boolean;
  }> {
    return this.sessionAgentOps.getSessionMessages(sessionId, query);
  }

  async verifySessionDerivation(sessionId: string): Promise<{
    available: boolean;
    diff?: DerivationDiff;
    reason?: string;
  }> {
    return this.sessionAgentOps.verifySessionDerivation(sessionId);
  }

  getSessionRoundSummaries(
    id: string,
    q?: { limit?: number }
  ): Promise<SessionRoundSummariesResult> {
    return this.sessionAgentOps.getSessionRoundSummaries(id, q);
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
  }> {
    return this.sessionAgentOps.getSessionEvents(sessionId, query);
  }
}
