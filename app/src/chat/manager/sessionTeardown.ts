// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * ChatSessionTeardown —— 会话**拆除 / 级联收口**（ChatManager 拆分批 A6）
 *
 * **来源**：提取自 `ChatManager.ts` 的 C21 簇（D-01/D-03 文件规模债拆分）；
 * 方案见 `.trae/specs/file-size-debt-partition-plan.md` §9.3 / §16。
 *
 * **职责（单一：删会话/清空会话时的级联收口）**：
 *   ① `deleteSession`：委托 lifecycle 删除 + PDCA 收口 + 检查点/协商状态/事件日志缓存/
 *      轮次计数清理 + 孤儿审批项关闭
 *   ② `clearAllSessions`：批量清空前按 `moduleType` 过滤清理各会话检查点
 *   ③ 私有级联助手：孤儿审批项关闭 / PDCA 收口（abort 活跃 PDL + checkpoint 置 abort）/
 *      检查点清理 / 工具结果图片持久化清理（fire-and-forget，均不阻塞删除主流程）
 *
 * **⚠️ A6 范围收窄（2026-10-05，依据 §2「可命名职责簇」+ R06-006）**：C21 中 `createSession` /
 * `forkSession` / `switchSession` / `getCurrentSession` / `getSessions` / `saveSession` /
 * `loadSession(s)` / `getSessionMessages` / `searchMessages` / `addMessage` /
 * `getMessageService` / `getStreamService` / `getSessionGateway` / `getSessionManager`
 * **均为 1 行薄委托或平凡访问器**（真正的实现早已在 `SessionLifecycleManager`）⇒ **不迁**
 * （迁出只会制造"薄转发僵尸方法"）；本模块只收**含真实逻辑**的拆除族。
 *
 * **日志 module 名保持不变**：仍为 `chat:manager`（行为等价）。
 *
 * **注入依赖**（`ChatSessionTeardownDeps`，全 getter ⇒ 无初始化顺序陷阱）：
 * 会话生命周期/网关/检查点服务/事件日志缓存/轮次计数仍归宿主所有。
 */

import { getLogger } from '@openliri/infra/monitoring';
import { handleError } from '@openliri/infra/error';
import { normalizeToolResultImages } from '@openliri/infra/utils/toolContract';
import { getRequestPrincipal } from '@openliri/kernel/identity/requestScope.js';
import {
  canAccessSession,
  type SessionOwner,
} from '@openliri/infra/security/identity';
import type { SessionGateway } from '@modules/session';
import { resolveSessionModuleType } from '@modules/session/types/sessionModuleType';
import { clearModelCompactionRequest } from '@modules/compaction';
import { abortSessionPlans } from '../planAbortRegistry.js';
import { deleteNegotiationState } from '../services/NegotiationState';
import type { SessionLifecycleManager } from '../services/SessionLifecycleManager.js';
import { createCheckpointService } from '../services/SessionCheckpointService.js';

const logger = getLogger('chat:manager');

/** 本模块所需的注入依赖（跨簇共享状态仍归宿主 `ChatManager` 所有，经 getter 访问） */
export interface ChatSessionTeardownDeps {
  /** 会话生命周期管理（删除/清空的实际实现） */
  getSessionLifecycle: () => SessionLifecycleManager;
  /** 会话网关（批量清空前列举待清理会话） */
  getSessionGateway: () => SessionGateway;
  /** 检查点服务 */
  getCheckpointService: () => ReturnType<typeof createCheckpointService>;
  /** 释放某会话的事件日志缓存实例（`ChatEventLogStore.dropSession`） */
  dropEventLogSession: (sessionId: string) => void;
  /** 清理某会话的工具轮次计数 */
  clearToolRound: (sessionId: string) => void;
}

export class ChatSessionTeardown {
  constructor(private readonly deps: ChatSessionTeardownDeps) {}

  async deleteSession(sessionId: string): Promise<void> {
    const startedAt = Date.now();
    logger.info('deleteSession:开始删除会话', { sessionId });
    // BUG-3 修复：持久化删除失败不再吞错——原 try/catch 只记日志不 rethrow，
    // handleDeleteSession 仍返回 200 → 前端本地移除但磁盘残留，刷新后会话"复活"。
    // 错误上抛由 handler 返回 500，前端据此不清理本地记录。
    await this.deps.getSessionLifecycle().deleteSession(sessionId);
    logger.info('deleteSession:会话删除完成', {
      sessionId,
      elapsedMs: Date.now() - startedAt,
    });
    this.cleanupSessionCascade(sessionId);
  }

  /** P1-5（2026-12-22）：单删/批清除共用的完整级联清理（避免批清漏清审批/缓存/TAOR 检查点）。 */
  private cleanupSessionCascade(sessionId: string): void {
    // issue #2050：删除/清空会话时清理未消费的模型主动压缩请求
    clearModelCompactionRequest(sessionId);
    // 4.2-5 共同前置（2026-09-05，审计 §9.8 ①）：删会话 PDCA 收口——
    // 活跃 PDL abort + 该会话任务 checkpoint 置 abort 终态（幂等，不阻塞删除主流程）
    this.closeSessionPdca(sessionId);
    void this.deleteSessionCheckpoints(sessionId);
    void this.clearSessionTaorCheckpoints(sessionId);
    this.releaseBudgetSuspends([sessionId]);
    deleteNegotiationState(sessionId);
    this.deps.dropEventLogSession(sessionId);
    this.deps.clearToolRound(sessionId);
    this.clearApprovedCommands(sessionId);
    void this.dismissSessionInboxItems(sessionId);
    void this.disposeToolSessionScope(sessionId);
    void this.clearToolResultRegistrySession(sessionId);
    this.cleanupToolResultImages(sessionId);
  }

  /**
   * 清理会话级工具结果注册表（内存 store + 轮次计数），避免会话删除后永久驻留。
   *
   * 动态 import：沿用本文件对 tool 层依赖的既有惯例（避免新增 chat → tool 静态边）；
   * 失败仅告警、不阻塞删除主流程。
   */
  private async clearToolResultRegistrySession(
    sessionId: string
  ): Promise<void> {
    try {
      const { toolResultRegistry } =
        await import('@modules/tool/ToolResultRegistry.js');
      toolResultRegistry.clearSession(sessionId);
    } catch (e) {
      logger.warn('deleteSession:清理工具结果缓存失败', {
        sessionId,
        error: e instanceof Error ? e.message : String(e),
      });
    }
  }

  /**
   * 释放**会话级工具作用域**（MCP 长连接等长生命周期副作用的唯一回收入口）。
   *
   * 动态 import：沿用本文件既有惯例，避免新增 chat → tool 的静态边；
   * 幂等（scope 不存在即 no-op）；失败仅告警、不阻塞删除主流程。
   */
  private async disposeToolSessionScope(sessionId: string): Promise<void> {
    try {
      const { toolScopeManager } =
        await import('@modules/tool/ToolScopeManager.js');
      await toolScopeManager.disposeSession(sessionId);
    } catch (e) {
      logger.warn('deleteSession:释放会话级工具作用域失败', {
        sessionId,
        error: e instanceof Error ? e.message : String(e),
      });
    }
  }

  /**
   * PR-2（2026-10-23）：清理某会话的审批放行缓存（含不过期的「本会话都允许」档）。
   *
   * 失败仅告警（缓存清理不影响删除主流程；进程退出一并失效）。
   */
  private clearApprovedCommands(sessionId: string): void {
    void (async () => {
      try {
        const { getApprovedCommandRegistry } =
          await import('@openliri/infra/permission');
        getApprovedCommandRegistry().clearSession(sessionId);
      } catch (e) {
        logger.warn('deleteSession:清理审批放行缓存失败', {
          sessionId,
          error: e instanceof Error ? e.message : String(e),
        });
      }
    })();
  }

  /** M2-T2.2：关闭会话所有待处理审批项（失败不阻塞删除主流程）*/
  private async dismissSessionInboxItems(sessionId: string): Promise<void> {
    try {
      const { inboxManager } =
        await import('@openliri/service/runtime/InboxManager');
      const closed = await inboxManager.dismissBySession(sessionId);
      if (closed > 0) {
        logger.info('deleteSession:关闭孤儿审批项', { sessionId, closed });
      }
    } catch (e) {
      logger.warn('deleteSession:关闭孤儿审批项失败', {
        sessionId,
        error: e instanceof Error ? e.message : String(e),
      });
    }
  }

  /**
   * 4.2-5 共同前置（2026-09-05，审计 §9.8 ①）：删除会话时的 PDCA 收口——
   * ① 同步 abort 该会话活跃 PDL（abortSessionPlans，S3 键化后遍历该会话全部）；
   * ② 异步将该会话全部 PDCA 任务 checkpoint 置 abort 终态（防 in-flight 复活
   * completed、/goal list 与审计一致）。幂等；任何失败仅告警、不阻塞删除主流程。
   */
  private closeSessionPdca(sessionId: string): void {
    try {
      abortSessionPlans(sessionId);
    } catch (e) {
      logger.warn('deleteSession:abortSessionPlans 失败', {
        sessionId,
        error: e instanceof Error ? e.message : String(e),
      });
    }
    void (async () => {
      try {
        // S4（PR9，③）：会话级联中止——该会话 LRTO 任务 abort（taskId 私有
        // 实例安全；abort 会级联中止其当前步骤私有 loop）。动态 import 防顶层循环。
        const { abortSessionOrchestrators } =
          await import('../../tasks/lro/sessionAbort.js');
        abortSessionOrchestrators(sessionId);
      } catch (e) {
        logger.warn('deleteSession:级联中止 orchestrator 失败', {
          sessionId,
          error: e instanceof Error ? e.message : String(e),
        });
      }
      try {
        const { listPdcaCheckpoints, writePdcaCheckpoint } =
          await import('../../tasks/PdcaWorkItemBridge.js');
        const rows = (await listPdcaCheckpoints()).filter(
          (c) => (c as { sessionId?: unknown }).sessionId === sessionId
        );
        let closed = 0;
        for (const row of rows) {
          const taskId = row.taskId as string | undefined;
          if (!taskId) continue;
          await writePdcaCheckpoint(taskId, {
            status: 'abort',
            abortedAt: new Date().toISOString(),
          });
          closed++;
        }
        if (closed > 0) {
          logger.info('deleteSession:PDCA 任务已收口为 abort', {
            sessionId,
            closed,
          });
        }
      } catch (e) {
        logger.warn('deleteSession:PDCA 任务收口失败', {
          sessionId,
          error: e instanceof Error ? e.message : String(e),
        });
      }
    })();
  }

  /**
   * 清理指定会话的检查点并记录执行情况（fire-and-forget，不阻塞删除主流程）
   * 耗时日志：listMs（检查点列表查询）/ cleanupMs（删除）/ totalMs（总耗时），供性能分析
   */
  private async deleteSessionCheckpoints(sessionId: string): Promise<void> {
    let count = 0;
    const startedAt = Date.now();
    try {
      const t0 = Date.now();
      const before = await this.deps
        .getCheckpointService()
        .listCheckpoints(sessionId);
      const listMs = Date.now() - t0;
      count = before.length;
      if (count === 0) {
        logger.info('deleteSession:该会话无检查点，跳过清理', {
          sessionId,
          listMs,
        });
        return;
      }
      logger.info('deleteSession:开始清理会话检查点', {
        sessionId,
        count,
        listMs,
      });
      const t1 = Date.now();
      await this.deps
        .getCheckpointService()
        .deleteSessionCheckpoints(sessionId);
      const cleanupMs = Date.now() - t1;
      logger.info('deleteSession:会话检查点清理完成', {
        sessionId,
        removed: count,
        listMs,
        cleanupMs,
        totalMs: Date.now() - startedAt,
      });
    } catch (e) {
      logger.warn('deleteSession:会话检查点清理失败', {
        sessionId,
        count,
        elapsedMs: Date.now() - startedAt,
        error: e instanceof Error ? e.message : String(e),
      });
      await handleError(e, {
        module: 'chat:manager',
        action: 'deleteSession:清理检查点失败',
      });
    }
  }

  /**
   * 清理指定会话的 **taor 链**检查点（`taor_checkpoints`，经 `ResumeManager.clearSession`）。
   *
   * 与 `deleteSessionCheckpoints`（流式链 `session_checkpoints`）**两链对称**：会话删除必须
   * 同时清理两条链，否则 taor 行残留 ⇒ 服务重启时 `ChatBootstrap.resumeBudgetSuspends()`
   * 会把已删会话重新登记为「幽灵挂起」，放行时对已删会话尝试续跑（额外 LLM 开销/误导日志）。
   * fire-and-forget；失败仅告警、不阻塞删除主流程；不受开关门控（通用数据卫生）。
   */
  private async clearSessionTaorCheckpoints(sessionId: string): Promise<void> {
    try {
      // 沿用 bootstrap 既有惯例：动态 import 避免新增静态跨模块边（chat → query 同层）
      const { resumeManager } = await import('@modules/query/ResumeManager.js');
      const removed = await resumeManager.clearSession(sessionId);
      if (removed > 0) {
        logger.info('deleteSession:taor 检查点已清理', {
          sessionId,
          removed,
        });
      }
    } catch (e) {
      logger.warn('deleteSession:taor 检查点清理失败', {
        sessionId,
        error: e instanceof Error ? e.message : String(e),
      });
    }
  }

  /**
   * 2026-10-17（台账 `BUDGET-SUSPEND-DELETE-RELEASE`）：释放**预算挂起协调器**的进程内登记。
   *
   * 与上面两条**检查点**清理职责不同：协调器持的是 `sessionId → {chain, suspendedAt, kind, …}`
   * 的**内存**登记（非持久化事实源）⇒ 会话被删后它不会自行消失。不释放的后果见 `deleteSession`
   * 内的注释（幽灵条目 + 放行时对已删会话续跑失败）。
   *
   * **幂等**（`release` 不存在即 no-op）；失败仅告警、不阻塞删除主流程（与本文件其它清理同口径）。
   * 动态 import：沿用本文件既有惯例（`clearSessionTaorCheckpoints` / `dismissSessionInboxItems`），
   * 避免新增 chat → query 静态跨模块边。
   */
  private releaseBudgetSuspends(sessionIds: readonly string[]): void {
    if (sessionIds.length === 0) return;
    void (async () => {
      try {
        const { getBudgetSuspendCoordinator } =
          await import('@modules/query/budgetSuspend.js');
        const coordinator = getBudgetSuspendCoordinator();
        for (const sessionId of sessionIds) coordinator.release(sessionId);
      } catch (e) {
        logger.warn('deleteSession:释放预算挂起登记失败', {
          count: sessionIds.length,
          error: e instanceof Error ? e.message : String(e),
        });
      }
    })();
  }

  async clearAllSessions(moduleType?: string): Promise<void> {
    const startedAt = Date.now();
    logger.info('clearAllSessions:开始批量清空会话', {
      moduleType: moduleType ?? 'all',
    });
    // 批量删除前先清理所有存储会话的检查点（失败不阻塞清空主流程；按 moduleType 过滤）
    // SESS-18（2026-12-20）：必须含临时会话（`includeTemporary: true`），否则清空后
    // 临时会话的检查点/审批放行缓存/工具作用域/图片等级联资源残留。
    const stored = await this.deps
      .getSessionGateway()
      .listSessions({ includeTemporary: true });
    logger.info('clearAllSessions:发现待清理存储会话', {
      count: stored.length,
    });
    // P0-2（2026-12-20）：级联清理（检查点/审批放行/工具作用域/图片）同样按当前身份
    // 过滤归属，避免已认证用户清空自己会话时误伤其他身份的会话资源。
    const principal = getRequestPrincipal();
    const targets = stored.filter(
      (s) =>
        (!moduleType ||
          resolveSessionModuleType(
            s.metadata as Record<string, unknown> | undefined
          ) === moduleType) &&
        canAccessSession(
          (s.metadata as { owner?: SessionOwner } | undefined)?.owner,
          principal
        )
    );
    const targetIds = targets.map((s) => s.id);
    let failedIds: string[] = [];
    try {
      await this.deps.getSessionLifecycle().clearAllSessions(moduleType);
    } catch (err) {
      // 部分失败：只对已真正删除（持久层不再存在）的会话做级联清理，保留失败会话资源
      try {
        const remaining = await this.deps
          .getSessionGateway()
          .listSessions({ includeTemporary: true });
        const remainingIds = new Set(remaining.map((s) => s.id));
        failedIds = targetIds.filter((id) => remainingIds.has(id));
      } catch {
        failedIds = targetIds;
      }
      const deletedIds = targetIds.filter((id) => !failedIds.includes(id));
      for (const id of deletedIds) this.cleanupSessionCascade(id);
      logger.warn('clearAllSessions:部分失败，已对成功删除会话完成级联清理', {
        deleted: deletedIds.length,
        failed: failedIds.length,
      });
      throw err;
    }
    // P1-5：每个目标复用 deleteSession 同一级联清理（PDCA/两链检查点/预算挂起/协商状态/
    // 事件日志缓存/轮次计数/审批放行/审批项/工具作用域/工具结果图片），不再只清一半。
    for (const id of targetIds) this.cleanupSessionCascade(id);
    logger.info('clearAllSessions:批量清空完成', {
      sessions: stored.length,
      elapsedMs: Date.now() - startedAt,
    });
  }

  /**
   * T-11 Phase B2（2026-12-18）：清理该会话持久化的工具结果图片。
   * 仅当会话目录存在时才扫描其余会话引用（fork 可能共享原会话图片路径）⇒
   * keepPaths 内的文件不删；引用收集不完整时保守放弃清理；失败仅告警、不阻塞删除主流程。
   */
  private cleanupToolResultImages(sessionId: string): void {
    void (async () => {
      try {
        const {
          sessionToolResultImagesDirExists,
          cleanupToolResultImagesForSession,
        } = await import('@openliri/infra/media/toolResultImages');
        if (!sessionToolResultImagesDirExists(sessionId)) return;
        const keepPaths =
          await this.collectReferencedToolResultImagePaths(sessionId);
        if (keepPaths === null) return;
        const { deleted, kept } = await cleanupToolResultImagesForSession(
          sessionId,
          { keepPaths }
        );
        logger.info('deleteSession:工具结果图片清理完成', {
          sessionId,
          deleted,
          kept,
        });
      } catch (e) {
        logger.warn('deleteSession:清理工具结果图片失败', {
          sessionId,
          error: e instanceof Error ? e.message : String(e),
        });
      }
    })();
  }

  /**
   * 收集其余会话消息中仍引用的工具结果图片路径；任一读取失败返回 null（保守：不删）。
   */
  private async collectReferencedToolResultImagePaths(
    excludedSessionId: string
  ): Promise<Set<string> | null> {
    const keep = new Set<string>();
    const collectFromMessages = (
      messages: Array<{ metadata?: unknown }>
    ): void => {
      for (const message of messages) {
        const metadata = message.metadata as
          | Record<string, unknown>
          | undefined;
        const images = normalizeToolResultImages(metadata?.toolResultImages);
        if (!images) continue;
        for (const image of images) keep.add(image.path);
      }
    };
    const gateway = this.deps.getSessionGateway();
    // SESS-18（2026-12-20）：引用收集必须含临时会话（否则临时会话仍在引用的图片会被误删）
    const sessions = await gateway.listSessions({ includeTemporary: true });
    for (const session of sessions) {
      if (session.id === excludedSessionId) continue;
      let messages: Array<{ metadata?: unknown }>;
      try {
        messages = (await gateway.getMessages(session.id)) as Array<{
          metadata?: unknown;
        }>;
      } catch {
        // @ignore-catch — 引用收集不完整时保守放弃清理（避免误删仍被引用图片）
        return null;
      }
      collectFromMessages(messages);
    }
    // P2-9（2026-12-20）：内存会话可能尚未落盘（messages.jsonl 滞后），
    // 同样纳入引用集合，避免误删其他会话刚生成的工具结果图片。
    const lifecycle = this.deps.getSessionLifecycle() as unknown as {
      getSessions?: () => Array<{
        id: string;
        messages?: Array<{ metadata?: unknown }>;
      }>;
    };
    for (const session of lifecycle.getSessions?.() ?? []) {
      if (session.id === excludedSessionId) continue;
      collectFromMessages(session.messages ?? []);
    }
    return keep;
  }
}
