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
 * SessionAgentOps —— 工具查询 / 会话 CRUD 与查询 / 代理任务 / 文件类型（拆分自 `CoreAPIImpl`）
 *
 * 2026-10-09（文件规模债拆分，见 `.trae/specs/core-api-impl-split.md` S1）：自 `CoreAPIImpl.ts`
 * **纯搬迁**（只搬不改，CS01）—— 行为与注释逐行保留。`CoreAPIImpl` 侧仅留**薄转发**。
 *
 * 依赖经**惰性 getter**注入（对照 `sessionMessagesRead.ts` / `messageMutation.ts` / `sessionTitling.ts`），
 * 避免构造期求值与循环依赖。
 */
import * as fs from 'fs';
import { getRequestPrincipal } from '@openliri/kernel/identity/requestScope.js';
import {
  canAccessSession,
  type SessionOwner,
} from '@openliri/infra/security/identity';
import { handleError, AppError, ErrorCodes } from '@openliri/infra/error';
import { computeConversationCounts } from '@openliri/infra/utils/sessionCounts';
import {
  filterTaskPartitionMessages,
  isTaskPartitionMessage,
} from '@openliri/service/runtime/api/messagePartition';
import {
  resolveSessionApprovalMode,
  type PermissionMode,
} from '@openliri/infra/permission';
import type { ChatManager } from '@modules/chat';
import type { DerivationDiff, LiteSessionSummary } from '@modules/session';
import type {
  getConverterEngine,
  FileTypeDetector,
  ConversionResult,
  FileInfo,
  ConversionOptions,
  ToolVisibilityReport,
} from '@modules/tools';
import type {
  ToolInfo,
  ToolCallSpec,
  ToolResult,
  SessionInfo,
  SessionCreateParams,
  AgentProgress,
  ConvertFileParams,
} from './CoreAPI';
import { SessionAgentOpsSessionBase } from './sessionAgentOpsSessionBase';
import { getLogger } from '@openliri/infra/monitoring';

const logger = getLogger('runtime:api:CoreAPIImpl');

export {
  resolveSessionCounts,
  resolveWorkspaceStatus,
  mapToolExecutionResult,
} from './sessionAgentOpsSupport';
export type {
  ToolVisibilityOps,
  SessionAgentOpsDeps,
} from './sessionAgentOpsSupport';

import type { SessionAgentOpsDeps } from './sessionAgentOpsSupport';

import {
  countConversationMessages,
  countUserMessages,
} from './sessionAgentOpsSupport';

export class SessionAgentOps extends SessionAgentOpsSessionBase {
  /**
   * 2026-11-09：`过滤空壳会话` 日志的**边沿触发键**。
   * 前端每 ~4s 轮询一次 `listSessions`，稳态下每次都是同一组计数（真机 191/14/177）
   * ⇒ 每次各记一条 INFO，单日 6120 条（约占日志 10%）。改为"计数变化才记"：
   * 保留"会话缺失"排查所需的信号，去掉纯重复噪声。
   */
  private shellFilterLogKey?: string;
  constructor(deps: SessionAgentOpsDeps) {
    super(deps);
  }

  async listSessions(): Promise<SessionInfo[]> {
    const all = this.deps.getSessionManager().getSessions();
    // TB-14（2026-09-24）：同 getSession——列表侧也须过滤"磁盘目录已消失"的幽灵会话
    //（跨进程/跨实例软删除，`chatSessions` 内存 Map 未同步；实测复验第 5 步删除后仍列出）。
    // 2026-11-09（批量查询）：一次存储层列表替代 N 次 `getSession`——原实现对每个会话逐个
    // 回查磁盘（191 会话 × 1~2 次 `existsSync`），而前端每 ~4s 轮询一次列表。存储层
    // `listSessions` 已改为批量目录快照，且同样会摘除幽灵会话（TB-14 自愈语义不变）。
    // `includeTemporary: true`：`getSession` 不过滤临时会话，此处保持一致。
    const gateway = this.deps.getChatManager().getSessionGateway();
    const persistedById = new Map(
      (await gateway.listSessions({ includeTemporary: true })).map((p) => [
        p.id,
        p,
      ])
    );
    // #23（2026-10-30）：同一次持久层回查顺带取出**磁盘状态**——列表此前只投影内存
    // `session.state`（`mapSessionStatusToState` 对 `error` 无映射 ⇒ 出错会话显示成正常）。
    // 状态是**持久事实**，故以持久层为准（`persistedById.get(id).status`），缺失才回退内存态。
    const persistedSessions = all.filter((s) => persistedById.has(s.id));
    // SESS-10（2026-12-20）：临时会话不入历史列表 —— 与 `SessionGateway.listSessions()`
    // 默认过滤 / `LiteSessionLister` 同口径；此前这里用 includeTemporary:true 放行，
    // 新建临时会话立刻出现在侧栏历史列表（重启后才消失）。
    const sessions = persistedSessions.filter(
      (s) =>
        (
          persistedById.get(s.id)?.metadata as
            | { temporary?: unknown }
            | undefined
        )?.temporary !== true
    );
    const persistedStatus = new Map<string, string | undefined>();
    all.forEach((s) =>
      persistedStatus.set(s.id, persistedById.get(s.id)?.status)
    );
    // P1-5（2026-11-05）：计数取**持久层 metadata**（存储层写消息时维护），
    // 而不是内存 `ChatSession.metadata`——后者是启动期加载的快照，可能早于后台补齐/
    // 后续写入（真机实测：磁盘 36/18，内存 36/16）。
    const persistedCountsMeta = new Map<string, Record<string, unknown>>();
    all.forEach((s) => {
      persistedCountsMeta.set(
        s.id,
        (persistedById.get(s.id)?.metadata as
          | Record<string, unknown>
          | undefined) ?? {}
      );
    });
    // 多租户 P1：`getSessions()` 是**进程级内存 Map**（含其他身份的会话）⇒
    // 非本地身份再按归属过滤一次（本地身份不过滤，零行为变更）。
    const principal = getRequestPrincipal();
    const visible = sessions.filter((s) =>
      canAccessSession(
        (s.metadata as { owner?: SessionOwner } | undefined)?.owner,
        principal
      )
    );
    const ghostCount = all.length - persistedSessions.length;
    if (ghostCount > 0) {
      logger.info('listSessions:已过滤磁盘不存在的幽灵会话', {
        ghostCount,
        total: all.length,
      });
    }

    let filteredCount = 0;
    const result = visible
      // 过滤空壳会话：崩溃残留，有 session.json 但无消息
      .filter((session) => {
        const msgCount = countConversationMessages(session.messages);
        if (msgCount > 0) return true;
        // 有消息的会话一定保留；无消息但有崩溃标记的是空壳，过滤掉
        const crashRecovery = (
          session.metadata as Record<string, unknown> | undefined
        )?.crashRecovery;
        const keep = !crashRecovery;
        if (!keep) filteredCount += 1;
        return keep;
      })
      .map((session) => {
        // P0-4（2026-11-05）：任务分区消息（PDCA 步骤）不计入用户面消息数/轮次
        const visibleMessages = session.messages.filter(
          (m) => !isTaskPartitionMessage(m)
        );
        // P1-5（2026-11-05）：**优先取持久化计数**（存储层写/删消息时维护；取持久层而非内存
        // 快照）—— 内存数组对未打开/已卸载会话只是切片，按它计数会偏小甚至为 0（真机 7 vs 698）。
        const metadata = persistedCountsMeta.get(session.id);
        const persistedMessageCount =
          typeof metadata?.messageCount === 'number'
            ? metadata.messageCount
            : undefined;
        const persistedRoundCount =
          typeof metadata?.roundCount === 'number'
            ? metadata.roundCount
            : undefined;
        const fallbackCounts = computeConversationCounts(visibleMessages);
        return {
          id: session.id,
          title: session.title,
          createdAt: session.createdAt,
          updatedAt: session.updatedAt,
          messageCount: persistedMessageCount ?? fallbackCounts.messageCount,
          roundCount: persistedRoundCount ?? fallbackCounts.roundCount,
          source: this.resolveSessionSource(session),
          // 持久层权威；`persistedById` 缺失（已过滤）时不会走到这里
          status: persistedStatus.get(session.id) ?? session.state,
          metadata: session.metadata,
        };
      });
    // P2-2：记录空壳会话被过滤条数，便于排查"会话缺失"类问题（总数 vs 返回数对不上）
    // 2026-11-09：改为边沿触发（计数变化才记），避免轮询路径每 4s 重复刷同一条 INFO。
    if (filteredCount > 0) {
      const logKey = `${visible.length}/${filteredCount}/${result.length}`;
      if (logKey !== this.shellFilterLogKey) {
        this.shellFilterLogKey = logKey;
        logger.info('listSessions:过滤空壳会话', {
          total: visible.length,
          filteredCount,
          returned: result.length,
        });
      }
    } else {
      // 归零后清空，下次再出现空壳仍会记一条（不吞掉真实状态跃迁）
      this.shellFilterLogKey = undefined;
    }
    return result;
  }

  /**
   * 全文搜索消息（FTS5 倒排索引）
   * 2026-09-18：全局搜索"搜不到历史消息"根因是前端只做会话标题
   * 客户端过滤、从未接入后端消息全文搜索；此方法暴露 FTS 能力。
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
    return (
      await this.searchMessagesFTSWithMeta(query, limit, allowedSessionIds)
    ).results;
  }

  /**
   * 全文搜索消息（带元信息）
   *
   * 2026-12-07：返回 `skippedShards` / `timedOut`，供 HTTP 层与 UI 如实提示部分结果。
   */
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
    const gateway = this.deps.getChatManager().getSessionGateway();
    // N-66：`allowedSessionIds` 由调用方（HTTP handler 按 moduleType 算好）下推，
    // 谓词在 FTS 引擎内生效 ⇒ 见 SessionGateway.searchMessagesFTS 的说明
    const { results, meta } = await gateway.searchMessagesFTSWithMeta(
      query,
      undefined,
      limit ?? 10,
      allowedSessionIds
    );
    return {
      results: results.map((r) => ({
        id: r.document.id,
        sessionId: (r.document.metadata as Record<string, unknown> | undefined)
          ?.sessionId as string | undefined,
        // 2026-12-07：返回裸消息 id，供前端全局搜索点击后滚动定位到命中消息
        messageId: (r.document.metadata as Record<string, unknown> | undefined)
          ?.messageId as string | undefined,
        title: r.document.title,
        content: r.document.content,
        snippet: r.snippet,
        score: r.score,
        timestamp: r.document.timestamp,
      })),
      meta,
    };
  }

  /** 轻量列出会话元数据 — 只读文件头 64KB，不加载完整会话（P2：含作用域字段） */
  async listLiteSessions(): Promise<LiteSessionSummary[]> {
    try {
      const gateway = this.deps.getChatManager().getSessionGateway();
      if (
        gateway &&
        'listLiteSessions' in (gateway as unknown as Record<string, unknown>)
      ) {
        return (
          gateway as unknown as {
            listLiteSessions: () => Promise<LiteSessionSummary[]>;
          }
        ).listLiteSessions();
      }
    } catch (_err) {
      // 降级到内存列表
    }
    // 降级：内存列表
    return this.deps
      .getSessionManager()
      .getSessions()
      .map((s) => {
        const md = (s.metadata ?? {}) as Record<string, unknown>;
        return {
          id: s.id,
          title: s.title,
          status: s.state,
          updatedAt: s.updatedAt?.toISOString(),
          moduleType: md.moduleType != null ? String(md.moduleType) : undefined,
          projectId: md.projectId != null ? String(md.projectId) : undefined,
        };
      });
  }

  async deleteSession(sessionId: string): Promise<void> {
    // 多租户 P1：跨身份删除**直接拒绝**（不落任何删除动作）——
    // `chatSessions` 是进程级共享 Map，若不拦，B 的请求会把 A 的内存会话删掉。
    // SESS-11（2026-12-20）：拒绝必须抛 404（与「不存在」同响应，不泄露存在性），
    // 不再静默 return —— 此前 handler 照常返回 200 `{success:true}` 并广播 `session:deleted`。
    const principal = getRequestPrincipal();
    const target = this.deps.getSessionManager().getSession(sessionId);
    let owner: SessionOwner | undefined;
    if (target) {
      owner = (target.metadata as { owner?: SessionOwner } | undefined)?.owner;
    } else {
      // 冷会话不在内存：同样要校验持久层归属（此前漏检 ⇒ 可跨身份删磁盘会话）
      const stored = await this.deps
        .getChatManager()
        .getSessionGateway()
        .getSession(sessionId);
      owner = (stored?.metadata as { owner?: SessionOwner } | undefined)?.owner;
      if (!stored) {
        // 不存在：保持幂等删除（走既有删除路径即可）
        await this.deps.getChatManager().deleteSession(sessionId);
        this.deps.getSessionTitling().deleteTracker(sessionId);
        return;
      }
    }
    if (!canAccessSession(owner, principal)) {
      logger.warn('deleteSession:拒绝跨身份删除', { sessionId });
      const notFound = AppError.fromCode(ErrorCodes.ENTITY_NOT_FOUND, {
        context: { sessionId },
      });
      (notFound as unknown as Record<string, unknown>).statusCode = 404;
      throw notFound;
    }
    // 走 ChatManager 完整删除路径（持久化删除会话 + 联动清理检查点）；
    // 原实现走 sessionManager(轻量 adapter) 仅删内存，导致磁盘会话与检查点残留
    await this.deps.getChatManager().deleteSession(sessionId);
    // D-LIFE（2026-09-17）：会话删除 → 释放其执行阶段追踪器（防 per-session Map 永久驻留）
    // B4（2026-10-05）：Map 随 C17 外迁 ⇒ 经模块方法删除。
    this.deps.getSessionTitling().deleteTracker(sessionId);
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
    return this.deps.getChatManager().getSessionGateway().listTrashSessions();
  }

  async restoreSessionFromTrash(
    sessionId: string,
    trashId?: string
  ): Promise<{
    ok: boolean;
    sessionId: string;
    reason?: 'not_found' | 'already_exists' | 'invalid';
  }> {
    return this.deps
      .getChatManager()
      .getSessionGateway()
      .restoreTrashSession(sessionId, trashId);
  }

  async clearAllSessions(moduleType?: string): Promise<void> {
    // moduleType 可选：仅清空指定模块会话（防其他调用方误删项目会话）
    await this.deps.getChatManager().clearAllSessions(moduleType);
    // D-LIFE（2026-09-17）：清空会话 → 同步释放全部执行阶段追踪器
    // B4（2026-10-05）：Map 随 C17 外迁 ⇒ 经模块方法清空。
    this.deps.getSessionTitling().clearTrackers();
  }

  async switchSession(sessionId: string): Promise<void> {
    // 2026-09-25（附带发现 8 根因）：原写法 `this.chatManager.switchSession(sessionId);`
    // **既不 await 也不 catch** ⇒ 两个后果：① 该 promise 的 rejection 无人消费，泄漏为全局
    // `unhandledRejection`（曾产生 37 份崩溃转储）；② **`await coreAPI.switchSession()` 的调用方
    // （如 `session-handlers.ts` 的 HTTP 处理器）立刻拿到 `undefined`**，导致"切到不存在会话"
    // **返回成功而非设计中的 404**，前端 P2-3 的跳转/清空分支从未生效。
    // 必须**传播**该 promise（`return`），让 404 语义与拒绝归属都回到调用方。
    return this.deps.getChatManager().switchSession(sessionId);
  }

  /**
   * P2-5 修复：压缩会话 — 委托 ChatManager 正式 API。
   * 原实现经 coreAPI.sessionGateway 取门面（CoreAPIImpl 无此属性）恒 undefined
   * → 恒 501，前端右键"压缩会话"无任何反应。
   */
  async compactSession(sessionId: string): Promise<unknown> {
    return this.deps.getChatManager().compactSession(sessionId);
  }

  /**
   * 修剪（清理过期/超出保留策略的会话）— 委托 ChatManager 正式 API。
   * 原 handlePruneSession 反射 coreAPI.sessionGateway.pruneNow 恒 501（与 P2-5 同根因）。
   */
  async pruneSessions(): Promise<unknown> {
    const gateway = this.deps.getChatManager().getSessionGateway();
    return gateway.pruneNow();
  }

  /**
   * 重命名会话标题（实现已外迁 `sessionTitling.ts`；`implements CoreAPI` + HTTP/命令/测试消费者）
   */
  async renameSession(
    sessionId: string,
    title: string,
    source: 'user' | 'ai' = 'user'
  ): Promise<void> {
    return this.deps
      .getSessionTitling()
      .renameSession(sessionId, title, source);
  }

  /**
   * E-3（2026-08-23，方案 D2-B）：设置占位标题（实现已外迁 `sessionTitling.ts`；测试消费者）
   */
  async setPreliminaryTitle(sessionId: string, title: string): Promise<void> {
    return this.deps.getSessionTitling().setPreliminaryTitle(sessionId, title);
  }

  /**
   * E-3（2026-08-23，方案 D2-B）：是否需要生成/精化标题
   * （实现已外迁 `sessionTitling.ts`；测试消费者经实例方法调用形态访问宿主）
   */
  shouldAutoTitle(sessionId: string): boolean {
    return this.deps.getSessionTitling().shouldAutoTitle(sessionId);
  }

  /**
   * 更新会话元数据（实现已外迁 `sessionTitling.ts`；`implements CoreAPI` + HTTP 消费者）
   */
  async updateSessionMeta(
    sessionId: string,
    meta: {
      model?: string;
      workspaceId?: string;
      providerId?: string;
      tasksOverride?: Record<string, string>;
      pinned?: boolean;
      /** plan/do 工作模式（见 `.trae/specs/plan-do-mode.md`；输入区开关写入） */
      workMode?: 'plan' | 'do';
      /** B1（2026-11-09）：会话自主度（`demand` = 许愿式；缺省 === interactive） */
      autonomy?: 'interactive' | 'demand';
      /** P4b（2026-10-16）：会话级工具 profile 能力标签（`media` / `coding` 等）⇒ 追加对应工具类别 */
      toolProfile?: string[];
      /** PR-3（2026-10-23）：会话级审批模式（`auto-local` = 只读 + 工作区内本地写自动执行） */
      approvalMode?: 'ask' | 'auto-local';
      /** P1（2026-11-04）：会话级权限模式（UI 第三层；`null` ⇒ 跟随进程默认档） */
      permissionMode?: PermissionMode | null;
      /** 2026-12-19（P0 默认安全）：会话级沙箱权限位（三档 preset 写入） */
      sandboxPermissionLevel?: 'readonly' | 'standard' | 'full';
      /** §九（2026-11-03）：项目重新定位时同步会话工作区（绝对路径）；`null` = 清除会话覆盖 */
      workspacePath?: string | null;
      lastReadSeq?: number;
      lastReadAt?: number;
      archivedAt?: string | null;
      section?: string | null;
      expectedMetadataRevision?: number;
      attachments?:
        | import('@modules/session/kernel/SessionAttachments').SessionAttachment[]
        | null;
      autoResumeMode?: 'resume' | 'ask' | 'off';
      autoResumeAttempts?: number;
      autoResumeLastAttemptAt?: number;
      autoResumeSettled?: boolean;
    }
  ): Promise<void> {
    return this.deps.getSessionTitling().updateSessionMeta(sessionId, meta);
  }

  /**
   * 生成会话标题（实现已外迁 `sessionTitling.ts`；`implements CoreAPI` + HTTP 消费者）
   */
  async generateSessionTitle(
    sessionId: string,
    userMessage: string,
    assistantResponse: string
  ): Promise<string | null> {
    return this.deps
      .getSessionTitling()
      .generateSessionTitle(sessionId, userMessage, assistantResponse);
  }

  async getCurrentSession(): Promise<SessionInfo | undefined> {
    const session = this.deps.getSessionManager().getCurrentSession();
    if (!session) {
      return undefined;
    }
    // TB-14（2026-09-24）：当前会话指针是**进程内存**字段，删除只在"执行删除的那个进程"内
    // 复位。因此当会话被**另一个进程/实例**（如 CLI 命令）删除后，本进程的指针仍指向它，
    // 直接返回会把"幽灵 id"暴露给前端（前端据"id 不在会话列表中"告警并回退）。
    // 故返回前校验持久层是否仍存在，失效则视为无当前会话——语义与 switchSession 的
    // P2-3（切换不存在的会话抛 404，不静默重建）一致，复用既有 gateway 句柄，不新增依赖。
    const gateway = this.deps.getChatManager().getSessionGateway();
    const persisted = await gateway.getSession(session.id);
    if (!persisted) {
      logger.info(
        'getCurrentSession:当前会话已不存在于持久层,按无当前会话返回',
        {
          sessionId: session.id,
        }
      );
      return undefined;
    }
    return {
      id: session.id,
      title: session.title,
      createdAt: session.createdAt,
      updatedAt: session.updatedAt,
      messageCount: countConversationMessages(session.messages),
      roundCount: countUserMessages(session.messages),
      // #23：状态取持久层（与列表同口径）
      status: persisted.status,
      metadata: session.metadata,
    };
  }

  async getAgentProgress(agentId: string): Promise<AgentProgress | undefined> {
    const task = this.deps.getCoordinator().getTaskStatus(agentId);
    if (!task) {
      return undefined;
    }

    const progressMap: Record<string, number> = {
      pending: 0,
      running: 50,
      completed: 100,
      failed: 100,
      stopped: 100,
      timed_out: 100,
    };

    return {
      agentId: task.id,
      state: task.status,
      progress: progressMap[task.status] || 0,
      message: task.description || task.error || task.status,
    };
  }

  async convertFile(params: ConvertFileParams): Promise<ConversionResult> {
    const options: ConversionOptions = {
      maxFileSize: params.options?.maxFileSize as number | undefined,
      includeMetadata: params.options?.includeMetadata as boolean | undefined,
      formatSpecific: params.options?.formatSpecific as
        | Record<string, unknown>
        | undefined,
    };

    return this.deps.getConverterEngine().convertFile(params.filePath, options);
  }

  async detectFileType(filePath: string): Promise<FileInfo> {
    let size = 0;
    try {
      const stat = fs.statSync(filePath);
      size = stat.size;
    } catch (_err) {
      size = 0;
    }

    return this.deps.getFileTypeDetector().detect(filePath, size);
  }
}
