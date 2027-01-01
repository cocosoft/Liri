import { getLogger } from '@openliri/infra/monitoring';
import { shouldPersistRecalculatedTotal } from './manager/sessionRuntimeState';
import { ChatManagerDelegateBase } from './chatManagerDelegateBase';
export { shouldPersistRecalculatedTotal } from './manager/sessionRuntimeState';
import { unregisterSessionScopedCaches } from './manager/sessionScopedCleanup.js';
// U4 历史会话补评（2026-10-06）：磁盘会话的"最近更新优先"排序（纯函数）
import { rankRecentSessionIds } from './quality/sessionScan';
import { EventLogStorage, type EventLogQuery } from '@modules/session';
import type { LiriEvent } from '@modules/session/types/events';
const logger = getLogger('chat:manager');

import type { ChatManager } from './ChatManagerInterface.js';
import type {
  Message,
  SendMessageOptions,
} from '@modules/session/types/message.js';
import type { ChatSession } from '@modules/session/types/session.js';
import { SessionStateMachine } from '@openliri/infra/state/session/SessionStateMachine';
// issue #8 · Cut A（2026-10-29）：检查点边界判定 + 预算挂起/放行装配外移
import { installBudgetSuspendResume } from './manager/checkpointBudget';
// E 批外移（2026-11-05）：TAORLoop 实例工厂（空 id 拒绝 / 私有实例 / 分键缓存 / 活跃登记）
import { getOrCreateTaorLoop } from './manager/taorLoopFactory';
// issue #19 · Cut G（2026-10-29）：宿主清理外移（顺序/纪律不变）
import { cleanupHost } from './manager/shutdown';
// issue #19 · Cut H（2026-10-29）：会话流中止判定外移（契约方法保留）
import {
  abortSessionStream as abortSessionStreamImpl,
  waitForAbortSettled,
  type StreamAbortReason,
} from './manager/streamAbort';
import {
  requestReconcile,
  runPendingReconciles,
} from './manager/reconcileDrain';
import { ensureVerifierCallModel } from './manager/verifierModel';
// A8 最后一公里（B1，2026-10-04）：装配入口——assembler → 可执行路由（未接线者显式 unavailable）
// 13-P1-3（2026-10-05）：新增执行配方（recipe）与配方→验证器配置
// issue #8 · Cut B（2026-10-29）：预算挂起后的续跑编排外移（含未完成工具的幂等性分流）
import {
  resumeSuspendedSession as resumeSuspendedSessionImpl,
  type BudgetResumeDeps,
} from './manager/budgetResume';
import { TAORLoop } from '@modules/query';
import { unregisterTAORLoop } from '@modules/infrastructure';
import { LoopDetector } from '@modules/query';

/**
 * 聊天管理器实现
 *
 * ⚠️ 本文件已顶到 R04-001 的 2000 行上限（P2-1，2026-11-15 拆分后余量约 30 行）：
 * 它只做**装配 + 薄转发**，新增逻辑一律落在 `chat/manager/*`（含 `sessionRuntimeState.ts`），
 * 不在此处内联实现。
 */
export class ChatManagerImpl
  extends ChatManagerDelegateBase
  implements ChatManager
{
  /**
   * P1-5: 检查指定会话是否有活跃的流式请求
   * 用于前端幽灵块检测 — 长时间无 chunk 时 ping 此状态
   */
  public isSessionStreaming(sessionId: string): boolean {
    return this._sessionAbortControllers.has(sessionId);
  }

  /**
   * BUG-9（2026-10-19）：是否存在**任意**活跃流式会话。
   *
   * 供系统级消费者（如 `DreamIdleDetector`）判定“系统是否真的空闲” ——
   * 仅靠 `USER_INTERACTION` 会把“长任务正在跑”误判为空闲。
   */
  public hasActiveStreams(): boolean {
    return this._sessionAbortControllers.size > 0;
  }

  /** #2819：当前活跃流会话 id 列表（退出排空超时前保存检查点用） */
  public getActiveStreamSessionIds(): string[] {
    return [...this._sessionAbortControllers.keys()];
  }

  /**
   * S1: 中止指定会话的流式请求
   * （issue #19 · Cut H：实现体已外移到 `manager/streamAbort.ts`，三条纪律逐字保留）
   */
  public abortSessionStream(
    sessionId: string,
    reason: StreamAbortReason = 'system'
  ): void {
    abortSessionStreamImpl(
      {
        getAbortController: (sid) => this._sessionAbortControllers.get(sid),
        deleteAbortControllerIfSame: (sid, controller) => {
          if (this._sessionAbortControllers.get(sid) === controller) {
            this._sessionAbortControllers.delete(sid);
          }
        },
      },
      sessionId,
      reason
    );
  }

  /**
   * #2784：中止全部活跃流（优雅关闭排空超时后的强制收尾），返回中止的会话数。
   */
  public abortAllActiveStreams(reason: StreamAbortReason = 'system'): number {
    const sessionIds = [...this._sessionAbortControllers.keys()];
    for (const sessionId of sessionIds) {
      this.abortSessionStream(sessionId, reason);
    }
    if (sessionIds.length > 0) {
      logger.warn('已中止全部活跃流', {
        count: sessionIds.length,
        reason,
      });
    }
    return sessionIds.length;
  }

  /** P1-4：确定性等待旧流中止后的清理（实现外移至 `manager/streamAbort.ts`） */
  protected async _waitForAbortSettled(
    sessionId: string,
    controller: AbortController
  ): Promise<void> {
    await waitForAbortSettled(
      (sid) => this._sessionAbortControllers.get(sid),
      sessionId,
      controller
    );
  }

  protected incToolRound(sessionId: string): number {
    return this._runtimeState.incToolRound(sessionId);
  }

  protected getToolRound(sessionId: string): number {
    return this._runtimeState.getToolRound(sessionId);
  }

  protected clearToolRound(sessionId: string): void {
    this._runtimeState.clearToolRound(sessionId);
    this._msgPersist.clearSessionState(sessionId);
  }

  /**
   * 阶段 3 退役（2026-09-01）：ENABLE_LOOP_V8_PHASE2 / TAORLOOP_TRAFFIC_PERCENT /
   * ENABLE_PLAN_DRIVEN_LOOP / PLAN_DRIVEN_LOOP_TRAFFIC_PERCENT 灰度开关已删除，
   * 固化单一路径（TAORLoop 统一编排 + PlanDrivenLoop 快速路径）。
   * 保留 shouldUseTAORLoop 接口签名（host 契约），行为恒为全量启用。
   */
  protected _shouldUseTAORLoop(_sessionId: string): boolean {
    return true;
  }

  getLoopDetector(sessionId: string): LoopDetector {
    return this._loopDetectors.getOrCreate(sessionId, () => new LoopDetector());
  }

  /**
   * 取（或创建）会话状态机（实体见 `manager/sessionRuntimeState.ts`）
   */
  protected getSessionMachine(sessionId: string): SessionStateMachine {
    return this._runtimeState.getSessionMachine(sessionId);
  }

  /**
   * Task 7：**惰性装配**预算挂起的**唤醒端口**（幂等；`FEATURE_BUDGET_SUSPEND_RESUME` **默认开**
   * ⇒ 关（`=false`）时零行为变更）。
   *
   * - `getDailyBudget().onReliefApplied` ⇒ 放行发生时把 kind 转给协调器决策；
   * - `coordinator.setResumeHandler` ⇒ 协调器逐会话回调本类的 `resumeSuspendedSession`
   *   （`query/budgetSuspend` **不得** import `chat/**`，故经此注入端口，不构成循环导入）。
   *
   * **惰性而非构造期**（Fix round 2）：对齐 yield 恢复器的装配纪律（`_ensureYieldResumerInstalled`
   * —— 惰性安装 + `cleanup()` 解绑）—— 入口 `sendMessage` / `streamMessage` 各调一次，`_budgetSuspendResumeWired`
   * 保证**至多一次**。构造期装配会让丢弃实例（命令处理器的 `createChatManager()`）注册监听并覆盖 handler。
   * **B3-3**：本体另经 `ChatBootstrap.resumeBudgetSuspends()` 在**启动期**装配一次
   * （修「重启后未先发消息即点放行 ⇒ 静默无效」）；仍非构造期，不违反上述裁决。
   */
  protected _ensureBudgetSuspendResumeInstalled(): void {
    // issue #8 · Cut A（2026-10-29）：装配体已外移到 `manager/checkpointBudget.ts`，
    // 此处只做**状态注入/回写**（幂等守卫与解绑函数仍由本类持有）。
    installBudgetSuspendResume({
      alreadyWired: this._budgetSuspendResumeWired,
      markWired: () => {
        this._budgetSuspendResumeWired = true;
      },
      setUninstall: (fn) => {
        this._budgetReliefUninstall = fn;
      },
      resumeSuspendedSession: (sessionId, chain) =>
        this.resumeSuspendedSession(sessionId, chain as never),
    });
  }

  /**
   * 获取或创建 TAORLoop 实例（E 批外移，2026-11-05：实现见 `manager/taorLoopFactory.ts`）
   */
  protected _getOrCreateTAORLoop(
    sessionId: string,
    opts?: {
      maxTurnsMultiplier?: number;
      privateInstance?: boolean;
      roleId?: string;
    }
  ): TAORLoop {
    return getOrCreateTaorLoop(
      {
        getQueryEngine: () => this.getQueryEngine(),
        getVerifierModel: () => this._verifier.callModel,
        loops: this._taorLoops,
      },
      sessionId,
      opts
    );
  }

  /**
   * 注销某会话的**进程级**登记，并回收本实例的**会话级缓存**。
   *
   * 2026-10-19（源码排查 D1/D2/D3 修复）：原实现只注销注册表；`_taorLoops` 与
   * `_planDrivenLoops` 全仓无 `.delete`/`.clear` ⇒ 已删会话永久占用两条循环实例
   * （扩容键 `::turnsXn` 也永不回收）。现按「会话 → 缓存键集合」精确回收。
   *
   * 幂等：进程级注册表只在本实例确登记过时才反向注销（避免误删他人登记）；
   * 三类会话级缓存（TAOR / PlanDriven / 待处理交互）**无条件** `dispose`。
   */
  protected _unregisterTaorLoop(sessionId: string): void {
    // S1（2026-10-19）：统一走 SessionScopedRegistry 的 dispose 契约 ——
    // 「会话 → 键集合」由注册表自身维护，三类会话级缓存一次回收。
    const hadRegistration = this._taorLoops.keysOf(sessionId).length > 0;
    this._taorLoops.dispose(sessionId);
    this._planDrivenLoops.dispose(sessionId);
    this._pendingInteractions.dispose(sessionId);
    this._loopDetectors.dispose(sessionId);
    if (hadRegistration) unregisterTAORLoop(sessionId);
    // S2：删除后该会话在三张会话级表中的残留必须为 0（仅非生产环境，见方法注释）
    this._assertSessionScopedDisposed(sessionId);
  }

  protected _unregisterAllTaorLoops(moduleType?: string): void {
    unregisterSessionScopedCaches(
      {
        taorLoops: this._taorLoops,
        planDrivenLoops: this._planDrivenLoops,
        pendingInteractions: this._pendingInteractions,
        loopDetectors: this._loopDetectors,
        chatSessions: this._chatSessions,
        unregister: (sessionId) => unregisterTAORLoop(sessionId),
      },
      moduleType
    );
  }

  /**
   * S2：会话拆除后，该 `sessionId` 在所有会话级注册表中的残留条目数必须为 0。
   * 不抛错（链路可能已进入不可回滚中途）；dev/test 显式 error 日志由守卫测试兜底。
   */
  protected _assertSessionScopedDisposed(sessionId: string): void {
    if (process.env.NODE_ENV === 'production') return;
    const residual = {
      taorLoopKeys: this._taorLoops.keysOf(sessionId).length,
      planDrivenLoopKeys: this._planDrivenLoops.keysOf(sessionId).length,
      pendingInteractionKeys:
        this._pendingInteractions.keysOf(sessionId).length,
      loopDetectorKeys: this._loopDetectors.keysOf(sessionId).length,
    };
    if (Object.values(residual).some((n) => n > 0)) {
      logger.error('sessionScopedRegistry:residual_after_dispose', {
        sessionId,
        ...residual,
      });
    }
  }

  /**
   * A-7（2026-08-23）：触发该会话 T-D 对账（Phase D 对账服务消费）
   *
   * issue #19 · Cut H：入队 + 熔断判定已外移到 `manager/reconcileDrain.ts`；
   * 队列与去抖调度仍归本类（实例级）。
   */
  protected _requestReconcile(
    sessionId: string,
    eventLog: EventLogStorage
  ): void {
    requestReconcile(
      {
        pendingReconcileSessions: this._pendingReconcileSessions,
        scheduleDrain: () => this._scheduleReconcileDrain(),
      },
      sessionId,
      eventLog
    );
  }

  /**
   * TB-10 修复（2026-09-23）：为待对账队列调度一次消费（延迟去抖）。
   *
   * **为何是"入队后延迟"而不是"启动时/定时轮询"**：该队列 `_pendingReconcileSessions`
   * **仅存在于内存**（进程重启即空）⇒ "启动时消费"恒为空操作；真正的触发点就是
   * "刚发生过 append 失败"这一刻。去抖用于把同一故障窗口内的多次失败合并为一次对账。
   */
  protected _scheduleReconcileDrain(): void {
    if (this._reconcileDrainTimer) clearTimeout(this._reconcileDrainTimer);
    const timer = setTimeout(() => {
      this._reconcileDrainTimer = null;
      // 逐会话的异常已在 runPendingReconciles 内部经 handleError 处理，这里只兜住"调用本身"的异常：
      // 对账是诊断路径，任何失败都不得影响消息主路径（CS03）
      // @ignore-catch — 见上，诊断路径失败无需上抛
      void this.runPendingReconciles().catch(() => {});
    }, ChatManagerImpl.reconcileDrainDelayMs);
    // 不阻止进程退出（与"仅内存态队列"的事实一致）
    (timer as unknown as { unref?: () => void }).unref?.();
    this._reconcileDrainTimer = timer;
  }

  /**
   * D-1（2026-08-23）：执行待对账会话（issue #17 · D5：实现体已外移到 `manager/reconcileDrain.ts`）。
   *
   * 对账默认只检测 + 告警 + 生成修复计划（自动修复关闭）；队列仍由本类持有，以端口传入。
   */
  async runPendingReconciles(): Promise<void> {
    return runPendingReconciles({
      pendingReconcileSessions: this._pendingReconcileSessions,
      getOrCreateEventLog: (sid) => this._getOrCreateEventLog(sid),
      sessionGateway: this.sessionGateway,
    });
  }

  /**
   * 获取或创建 per-session EventLogStorage 实例
   *
   * 同一会话复用同一实例，避免重复初始化 tailSeq。
   *
   * D2（2026-09-22）：改为 **LRU**（命中即移到队尾；超上限淘汰最久未用者并释放其快照）。
   * 修复前只增不减（仅在会话删除时 `delete`）⇒ 每个触碰过的会话都常驻一份
   * `eventsSnapshot`（预算 `min(10 000 事件, 200MB)`）。
   */
  protected _getOrCreateEventLog(sessionId: string): EventLogStorage {
    return this._eventLogStore.getOrCreateEventLog(sessionId);
  }

  /**
   * M1 事件溯源：流式过程中追加事件到 events.jsonl
   * 实现 ChatOrchestratorHost 接口，供 streamMessageFlow 在每个 chunk yield 前调用。
   * - 失败不阻断流式（CS03）
   * - `session-dir-missing` 视为主动放弃，不告警
   * - 首次使用时若需迁移旧数据，触发迁移
   */
  async appendStreamEvent(
    sessionId: string,
    event: LiriEvent,
    options?: import('./turnEndRegistry').TurnEndAppendOptions
  ): Promise<{ ok: boolean; reason?: string; tailSeq: number }> {
    return this._eventLogStore.appendStreamEvent(sessionId, event, options);
  }

  /**
   * A-2①（2026-09-02，v4 §5.2 选项①）：缓冲一条流式正文 chunk（存储层缓冲；
   * 不落盘、不分配 seq；落盘由 flushStreamEventBuffer / 读路径自动 flush 驱动）。
   */
  async bufferStreamTextChunk(
    sessionId: string,
    messageId: string,
    content: string
  ): Promise<{ ok: boolean }> {
    return this._eventLogStore.bufferStreamTextChunk(
      sessionId,
      messageId,
      content
    );
  }

  /**
   * A-2①：flush 会话全部缓冲正文——按 messageId 聚合为 assistant/text-batch 落盘
   * （F-2 schema），批量失败回退逐 chunk（A-1）。存储层 read/getTailSeq/append
   * 前同样自动 flush（所有权闭环）。
   */
  async flushStreamEventBuffer(
    sessionId: string
  ): Promise<{ ok: boolean; flushed: number }> {
    return this._eventLogStore.flushStreamEventBuffer(sessionId);
  }

  /** 语义耐久屏障：等待消息投影 + flush 内核写句柄；失败 fail-closed 向上抛 */
  async ensureDurabilityBarrier(
    sessionId: string,
    boundary:
      | 'before_model_request'
      | 'before_tool_execution'
      | 'before_next_step'
  ): Promise<void> {
    const { ensureSessionDurabilityBarrier } =
      await import('./manager/sessionDurabilityCheckpoint');
    await ensureSessionDurabilityBarrier({
      sessionId,
      boundary,
      flush: (sid) => this._eventLogStore.flushKernelDurability(sid),
      flushStreamBuffer: async (sid) => {
        await this.flushPendingPersists();
        await this._eventLogStore.flushStreamEventBuffer(sid);
      },
    });
  }

  /**
   * A6（2026-09-04）：退出兜底——flush 各会话 TAORLoop 未落盘 checkpoint。
   * 库代码不注册全局信号；由 main 信号链经 flushAllEventBuffers 到达本方法。
   * 逐条容错（幂等；无进行中 run 无操作）。
   */
  async flushAllCheckpoints(): Promise<void> {
    // 2026-10-19（源码排查 D6/S1）：`_taorLoops` 的键在扩容续跑时带 `::turnsXn` 后缀
    // ⇒ 同一会话可能有多个实例。注册表的 `firstPerSession()` 按会话去重后只 flush 一次。
    await Promise.all(
      [...this._taorLoops.firstPerSession().values()].map((loop) =>
        loop.flushCheckpoint().catch(() => {
          // @ignore-catch — 单会话 checkpoint flush 失败不阻断退出链（CS03）
        })
      )
    );
  }

  /**
   * M1 事件溯源：获取当前会话的 tailSeq
   * （实现在 `ChatEventLogStore.getStreamTailSeq`）。
   */
  async getStreamTailSeq(sessionId: string): Promise<number> {
    return this._eventLogStore.getStreamTailSeq(sessionId);
  }

  /**
   * U4（2026-10-06，`.trae/specs/online-quality-evaluation.md`）：**读**会话事件
   * （与上方 `getStreamTailSeq` 同族：都是对事件日志的薄包）。
   *
   * 消费者：① 空闲期在线质量评估器（经宿主 `ChatOrchestratorHost.readSessionEvents` 注入）；
   * ② 会话质量 SPI 实现（`entrypoints/spiWiring.ts`，供梦境按分取数）。
   * **主链不调用** ⇒ 不影响 TTFB。
   */
  async readSessionEvents(
    sessionId: string,
    query: EventLogQuery
  ): Promise<LiriEvent[]> {
    return this._eventLogStore.readSessionEvents(sessionId, query);
  }

  /**
   * U4（2026-10-06）：列出**最近更新**的会话 id（**磁盘层**，含本进程未加载的会话）。
   *
   * 用途：空闲期在线质量评估的"历史会话补评" —— 原先只覆盖 `chatSessions`（本进程已加载），
   * 磁盘上更早的会话永不评分。排序口径由 `rankRecentSessionIds` 决定（`updatedAt` 降序 + 截断）。
   *
   * 数据源复用启动期加载会话的同一入口（`SessionGateway.listSessions`，见
   * `chat/manager/bootstrap.ts:413`）⇒ **不新增第二套会话枚举**。
   */
  async listRecentSessionIds(limit: number): Promise<string[]> {
    const stored = await this.getSessionGateway().listSessions();
    return rankRecentSessionIds(
      stored.map((s) => ({ id: s.id, updatedAt: s.updatedAt })),
      limit
    );
  }

  /**
   * P4-fix: 等待所有未完成的持久化 Promise
   * 在 generator 返回前调用，确保 WAP 规范（操作结果在响应返回前已写入 DB）
   * 超时保护 3 秒
   */
  protected async flushPendingPersists(): Promise<void> {
    // S0（2026-12-11）：投影总线是**第一道**屏障——循环体 emit 后，写盘 Promise 要等
    // 订阅者开始执行才登记进 `_pendingPersistPromises`；只等后者会漏掉"刚刚 emit 的事件"。
    const projectionBarrier = this._msgPersist.projection.flush();
    const promises = [...this._pendingPersistPromises];
    const persistBarrier =
      promises.length > 0
        ? Promise.all(promises).then(() => undefined)
        : Promise.resolve();
    try {
      await Promise.race([
        Promise.all([projectionBarrier, persistBarrier]),
        new Promise<void>((resolve) => setTimeout(resolve, 3000)),
      ]);
    } catch (persistErr) {
      // KB-PERSIST-CATCH（2026-08-29）：WAP 关键路径——落盘失败/超时静默会掩盖
      // 数据未持久化，必须记录
      logger.warn('待持久化消息落盘失败/超时', {
        count: promises.length,
        projectionPending: this._msgPersist.projection.pendingCount,
        error:
          persistErr instanceof Error ? persistErr.message : String(persistErr),
      });
    }
  } /** U-22/S3 外移：终态 blocks 落盘（实现在 `manager/messagePersistence.ts`） */
  public async updateMessageBlocks(
    sessionId: string,
    messageId: string,
    blocks: Array<Record<string, unknown>>,
    text?: string
  ): Promise<void> {
    return this._msgPersist.updateMessageBlocks(
      sessionId,
      messageId,
      blocks,
      text
    );
  }

  /**
   * A3 拆分：系统提示词组装已迁至 `ChatPromptAssembly.getOrAssembleSystemPrompt`（薄转发）。
   * 原 `resolvePromptClientForSystemPrompt` 仅被本方法调用 ⇒ 整体迁出；原静态常量
   * `PROMPT_ASSEMBLY_ROUTE` 随之迁出为该模块的模块级常量（`PROMPT_ASSEMBLY_ROUTE`）。
   */
  protected async getOrAssembleSystemPrompt(
    session: ChatSession,
    currentMessage?: string,
    options?: {
      ptcToolDefinitions?: readonly import('./services/context/ptcPromptSections').PtcToolDefinitionLike[];
    }
  ): Promise<string> {
    return this._promptAssembly.getOrAssembleSystemPrompt(
      session,
      currentMessage,
      options
    );
  }

  /**
   * A4a 拆分：会话加载已迁至 `ChatBootstrap.ensureSessionsLoaded`（薄转发）。
   * `_sessionsLoaded` 幂等标记随之迁入该模块。
   */
  async ensureSessionsLoaded(): Promise<void> {
    await this._bootstrap.ensureSessionsLoaded();
  }

  /**
   * A4a 拆分：启动初始化已迁至 `ChatBootstrap.initialize`（薄转发）。
   * 原 `_cleanStalePidFiles` / `_migrateHomeFromProjectToUser` / `_resumePendingSessions` /
   * `_loadSessionsFromGateway` 仅被本簇调用 ⇒ 整体迁出；`_resumeFailCount` 熔断计数随之迁入。
   */
  async initialize(): Promise<void> {
    await this._bootstrap.initialize();
  }

  /**
   * 清理（issue #19 · Cut G：实现体已外移到 `manager/shutdown.ts`，顺序/纪律不变）
   */
  cleanup(): void {
    cleanupHost({
      yieldResumerUninstall: this._yieldResumerUninstall,
      budgetSuspendResumeWired: this._budgetSuspendResumeWired,
      budgetReliefUninstall: this._budgetReliefUninstall,
      clearYieldResumer: () => {
        this._yieldResumerUninstall = null;
        this._yieldResumerInstalled = false;
      },
      clearBudgetRelief: () => {
        this._budgetReliefUninstall = null;
        this._budgetSuspendResumeWired = false;
      },
      unregisterAllTaorLoops: () => this._unregisterAllTaorLoops(),
      resetStreamService: () => this.streamService.reset(),
    });
  }

  /**
   * 发送消息
   * @param content 消息内容
   * @param options 选项
   * @returns 消息对象
   */
  async sendMessage(
    content: string,
    options?: SendMessageOptions
  ): Promise<Message> {
    // 阶段 A（N-42 补正，2026-09-20）：**非流式入口同样懒装配 yield 恢复器**。
    // 原装配只在 `streamMessage` 入口（见 `_ensureYieldResumerInstalled`）——非流式
    // （`/v1/chat/completions`）不经该入口 ⇒ `yieldSettlementListeners` 为空 ⇒
    // 子代理结算时 `notifyYieldSettled` **静默丢弃**（等待已登记却永不恢复，且无任何日志）。
    this._ensureYieldResumerInstalled();
    // Fix round 2（2026-10-12）：惰性装配预算挂起唤醒端口（同 yield 恢复器；构造期不再装配）。
    this._ensureBudgetSuspendResumeInstalled();
    // G-3：解析 verifier 角色模型（幂等；未配置 ⇒ 不注入，行为零变化）。
    // 必须在 `chatOrchestrator.sendMessage` 创建/复用 TAORLoop **之前**完成。
    await ensureVerifierCallModel(this._verifier);
    // G-T3-1 / Important-1（Fix round 2）：进入**普通轮**前无条件清空该会话的残留续跑意图。
    // `resumeSuspendedSession` 的 taor 分支只在委托执行**前**登记意图，而消费点在 TAOR 分支
    // **内部**（`ChatOrchestrator` 的 `tool_calls` + `shouldUseTAORLoop` 两层）⇒ 若续跑轮未进入
    // 该分支（无 `tool_calls` / 未走 TAOR / 分支前抛错），意图会**滞留**并误跳过此后任意一次
    // 普通含工具轮次的 `reset()`。在此清空 ⇒ 意图生命周期收敛为「只影响紧接着的那一次执行」。
    this.clearResumeIntent(options?.sessionId || this._currentSessionId || '');
    return this.chatOrchestrator.sendMessage(content, options);
  }

  /**
   * F2 / D7（2026-10-12，预算挂起续跑 Task 3）：挂起会话的「唤醒 → 续跑」入口。
   *
   * issue #8 · Cut B（2026-10-29）：实现体已外移到 `manager/budgetResume.ts`
   * （`stream` ⇒ 先重放、无进展则重发；`taor` ⇒ `resumeFromCheckpoint` 后触发既有执行入口），
   * 此处保留同名 thin delegate（`ChatManagerInterface` 零改动）。
   *
   * @returns 是否**真正发起**了续跑（两链都"未发生后返回 `false`" ⇒ 协调器保留挂起）
   */
  async resumeSuspendedSession(
    sessionId: string,
    chain: 'stream' | 'taor'
  ): Promise<boolean> {
    return resumeSuspendedSessionImpl(
      this._budgetResumeDeps(),
      sessionId,
      chain
    );
  }

  /**
   * issue #8 · Cut B：续跑模块的依赖装配（显式注入，**不建全局单例**）。
   *
   * 每次调用重建对象（纯引用转发、无状态），避免把会话/服务快照固化成实例字段。
   */
  protected _budgetResumeDeps(): BudgetResumeDeps {
    return {
      getOrCreateTAORLoop: (sid) => this._getOrCreateTAORLoop(sid),
      sendViaOrchestrator: (content, options) =>
        this.chatOrchestrator.sendMessage(content, options),
      getLatestCheckpoint: (sid) => this.getLatestCheckpoint(sid),
      resumeStream: (sid, checkpointId) => this.resumeStream(sid, checkpointId),
      readSessionEvents: (sid, query) => this.readSessionEvents(sid, query),
      markResumeIntent: (sid) => this.markResumeIntent(sid),
      checkpointService: this._checkpointService,
    };
  }

  /**
   * G-T3-1（2026-10-12）：登记**一次性**续跑意图（`resumeSuspendedSession` 的 taor 分支专用）。
   *
   * 语义：为 `sessionId` 打一个"下一次委托执行是**续跑**"的标记 —— 委托路径据此
   * **跳过** `taorLoop.reset()`，使刚恢复的游标/steering 存活到执行入口。
   */
  markResumeIntent(sessionId: string): void {
    this._runtimeState.markResumeIntent(sessionId);
  }

  /**
   * G-T3-1（2026-10-12）：**一次性消费**续跑意图 —— 命中即删并返回 `true`；未命中返回 `false`。
   *
   * 一次性是关键：意图只应作用于紧接着的那一次委托执行；消费后（或未登记时）委托路径
   * 照常 `reset()`（既有行为不变）。
   */
  consumePendingResumeIntent(sessionId: string): boolean {
    return this._runtimeState.consumePendingResumeIntent(sessionId);
  }

  /**
   * G-T3-1 / Important-1（Fix round 2，2026-10-12）：**无条件清空**某会话的续跑意图（幂等）。
   *
   * 由 `sendMessage` 入口在每次普通轮开始前调用 —— 保证意图**只影响紧接着的那一次执行**：
   * 续跑轮若未进入委托路径的 TAOR 分支（无 `tool_calls` / 未走 TAOR / 分支前抛错），
   * 残留意图不得泄漏到后续轮次而误跳过其 `reset()`。
   */
  clearResumeIntent(sessionId: string): void {
    this._runtimeState.clearResumeIntent(sessionId);
  }
}

/**
 * 创建聊天管理器实例
 * @returns 聊天管理器实例
 */
export function createChatManager(): ChatManager {
  return new ChatManagerImpl();
}

// 向后兼容导出
export type { ChatManager } from './ChatManagerInterface.js';
