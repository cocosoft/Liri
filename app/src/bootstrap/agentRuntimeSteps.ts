/**
 * 代理 / 自主执行运行时步骤（S0 搬运，2026-11-29）
 *
 * 原文位置：`main.ts` T1 Phase 3 之后 —— ConnectionRegistry → Cg3(SelfWake) → AlwaysOn →
 * Recovery（恢复编排 + 执行恢复 + unknown 工具调用审批 + 去重落盘）→ GoalResume → PlanResume。
 * 顺序不可换：Recovery 先装配 `SelfWakeResumeHandler`，续接扫描（Goal/Plan）依赖它。
 */
import type { BootStepDeps } from './bootStepTypes';

/** 连接校验 + 自主执行（SelfWake/AlwaysOn）+ 启动恢复 + 目标/计划续接 */
export async function initializeAgentRuntime(
  deps: BootStepDeps
): Promise<void> {
  const { run, logger } = deps;

  // Phase 3: Connection Registry — 验证关键组件连接
  await run('ConnectionRegistry', async () => {
    const { connectionRegistry } =
      await import('@openliri/kernel/connections/ConnectionRegistry.js');
    connectionRegistry.verifyAll();
  });

  // CG3 自主执行闭环（N-43）：`startCg3()` 曾零调用 ⇒ SelfWake 未实例化（`sleep_*` 必然失败），
  // 且「SelfWake.fire() → 会话续跑」无触发场景。AlwaysOn 侧 2026-10-08 已删除从未注入的
  // `cmdBridge` / `watchdog` 与零消费者队列（重启条件见 `AlwaysOnRuntime.tryRun()` 注释）。
  await run('Cg3', async () => {
    const { startCg3 } = await import('@modules/tasks/Cg3Bootstrap');
    const { getCoreAPI } = await import('@modules/runtime/api/CoreAPIImpl');
    await startCg3(getCoreAPI().getChatManager());
  });

  // U-02（2026-10-20）：AlwaysOn 自主执行接线（`FEATURE_ALWAYSON` 默认开；关 ⇒ 零注册/零定时器）
  await run('AlwaysOn', async () => {
    const { startAlwaysOn } = await import('../entrypoints/alwaysOnEntry.js');
    await startAlwaysOn();
  });

  // B1-3 / B1-4（2026-09-22 / 方案 §11 第 1 步）：**启动期 yield 恢复装配**。
  // 修复前装配只发生在 `streamMessage` / `sendMessage` 入口 ⇒ **无人发消息时
  // `agent_settlement_outbox` 的 `pending` 行永不回放**（O8 台账只写不生效）；
  // 且等待集不落盘 ⇒ 回放必然找不到等待者（逐次 markFailed ⇒ dropped）。
  //
  // P2-7（2026-09-25）：改由**恢复编排入口**统一承担 —— 一个 `wrapInit('Recovery')` 内按
  // `sessionCrash → [sessionState] → yieldRecovery → lineage` 顺序编排并输出**聚合报告**
  // （`sessionState` 全量重建默认跳过，避免拖慢启动；设计见 `.trae/specs/recovery-orchestration.md`）。
  await run('Recovery', async () => {
    const { getCoreAPI } = await import('@modules/runtime/api/CoreAPIImpl');
    const chatManager = getCoreAPI().getChatManager();
    await chatManager.bootstrapRecovery();
    // P0-4 / B14（2026-12-15）：启动期收割历史孤儿审批调用（仅占位无最终结果 +
    // 未闭合挂起轮收口）；失败不阻断启动（下次会话加载 / 回合前会重试）。
    try {
      await chatManager.reapOrphanApprovalCalls?.();
    } catch (reapErr) {
      logger.warn('启动期孤儿审批调用收割失败（不阻断启动）', {
        error: String(reapErr),
      });
    }
    // PR5-S2（2026-10-09，`.trae/specs/durable-execution.md`）：接入 Execution 持久化并做
    // **启动期恢复** —— 陈旧心跳的"孤儿执行" ⇒ `STALE` + `generation++`（不注入 owner，
    // 该 session 下次 acquire 视为空闲）；否则保留。DB 写入失败仅留痕，不阻断内存状态机。
    const { getExecutionManager, getExecutionStore } =
      await import('@openliri/service/execution');
    const executionManager = getExecutionManager();
    executionManager.attachStore(getExecutionStore());
    const recovery = await executionManager.recover();
    // P0-4（2026-10-10，`.trae/specs/unknown-tool-call-recovery.md`）：恢复期存在**副作用不可知**
    // 的工具调用（`unknown`）时，按工具幂等性分类 —— 非幂等/未声明 ⇒ **禁止自动重放**（需人工/补偿）。
    // 组合根是 import `@modules/tools` 的合法位置（`execution` 属 service 层，不得反向依赖 app）。
    if (recovery.unknownToolCalls.length > 0) {
      const { resolveToolRecoveryPolicy } = await import('@modules/tools');
      const manualRequired = recovery.unknownToolCalls.filter(
        (c) => resolveToolRecoveryPolicy(c.toolName) !== 'retryable'
      );
      logger.warn('恢复期存在副作用不可知的工具调用（unknown）', {
        total: recovery.unknownToolCalls.length,
        autoReplayAllowed:
          recovery.unknownToolCalls.length - manualRequired.length,
        manualRequired: manualRequired.length,
        // 仅记工具名（去重），不记参数（可能含敏感值）
        manualTools: [...new Set(manualRequired.map((c) => c.toolName))],
      });
      // D3（2026-10-11 用户裁定「复用既有审批/Inbox 通道」）：为每个"禁止自动重放"的 unknown 调用
      // 提交一条 Inbox 审批项 —— 复用既有通道让用户**明确决定**是否重放；系统**不会**自动重放非幂等工具。
      // 不新增会话事件类型 / 不新增模型可见输入 ⇒ 不触 `unknown-tool-call-recovery.md §1.6` 红线。
      if (manualRequired.length > 0) {
        try {
          const { inboxManager } =
            await import('@openliri/service/runtime/InboxManager');
          const seen = new Set<string>();
          for (const c of manualRequired) {
            const key = `${c.sessionId}\u0000${c.toolName}`;
            if (seen.has(key)) continue;
            seen.add(key);
            await inboxManager.submit({
              sessionId: c.sessionId,
              type: 'approval',
              title: `恢复期需人工确认：${c.toolName}`,
              message:
                `上次运行中工具「${c.toolName}」的调用结果**不可知**` +
                `（进程中断，副作用是否已发生无法判定）。请确认是否需要重放；` +
                `系统**不会**自动重放非幂等 / 未声明工具。`,
              offlineCapable: true,
              source: 'unknown-tool-recovery',
              metadata: {
                executionId: c.executionId,
                toolName: c.toolName,
                reason: 'unknown-non-idempotent',
                // 供 InboxManager 判定非"孤儿来源"（sourceModule 标记）
                sourceModule: 'execution-recovery',
              },
            });
          }
        } catch (error) {
          // best-effort：Inbox 落盘失败不阻断启动；如实记录（CS03-002，不静默）
          logger.warn('unknown 工具调用的 Inbox 审批提交失败（best-effort）', {
            error: String(error),
          });
        }
      }
    }
    // PR4 遗留-⑨（2026-10-09，`.trae/specs/dedup-message-state.md`）：去重**处理态落盘** +
    // 启动期 hydrate —— 跨重启仍能阻断同 `messageId` 的渠道重传（防重启窗口内重复计费）。
    // 写盘为 best-effort；未接入 ⇒ 纯内存（默认零行为变更）。
    const { getDedupStore } =
      await import('@modules/channels/dedup/DedupStore.js');
    const { hydrateFromDedupStore } =
      await import('@modules/channels/dedup/index.js');
    await hydrateFromDedupStore(getDedupStore());
  });

  // D2+（2026-11-14）：目标**跨会话续接** —— 恢复编排完成后，为"未达终态"的目标
  // （`active` / `blocked`）各登记**一次**续跑唤醒（`goal-startup:<goalId>:<updatedAt>`）。
  // 执行器已由上方 Recovery 的 `bootstrapRecovery` 装配（`setSelfWakeResumeHandler`），
  // 此处只登记、不直接跑；触发时再按"目标仍非终态且期间无推进"二次校验（有界、可作废）。
  // 未启用 CG3（无 SelfWake）或无未终结目标 ⇒ 零行为。
  await run('GoalResume', async () => {
    const { enqueueStartupGoalResumes } = await import('@modules/tasks');
    const report = await enqueueStartupGoalResumes();
    if (report.scanned > 0) {
      logger.info('目标重启续接扫描完成', { ...report });
    }
  });

  // D3（2026-11-14）：**持久 DAG 的计划续跑** —— 与目标续接并列，为"被重启打断"的计划
  // （running + 心跳过期 + 24h 内）各登记一次唤醒（`plan-startup:<planId>:<heartbeatMs>`）。
  // 只登记不执行；触发时再校验"仍可续且心跳未变"（期间有推进 ⇒ 作废）。
  // 默认开（`FEATURE_PLAN_STARTUP_RESUME=false` 关闭；2026-11-16 用户裁定翻默认开）。
  await run('PlanResume', async () => {
    const { enqueueStartupPlanResumes } = await import('@modules/tasks');
    const report = await enqueueStartupPlanResumes();
    if (report.scanned > 0) {
      logger.info('计划重启续接扫描完成', { ...report });
    }
  });

  // A1 临时对话（2026-12-12）：临时会话的**生命周期收口**。
  // 临时会话只被「可见性」过滤（lite 列表 / FTS / 记忆），本身照常落盘；历史列表看不到
  // ⇒ UI 无删除入口，运行期也没有定时剪枝（`SessionPruner` 只挂在手动路径）⇒ 被放弃的
  // 临时会话连同其 Inbox 审批项 / 检查点会永久滞留。此处清扫「非当前 + 超 TTL」的临时会话，
  // 删除走 `CoreAPI.deleteSession` ⇒ `ChatManager` 级联（审批项 / 检查点 / 工具作用域）。
  // 放在恢复与续接扫描**之后**：先让恢复看到完整会话集，再回收陈旧临时会话。
  await run('TemporarySessionSweep', async () => {
    const { getCoreAPI } = await import('@modules/runtime/api/CoreAPIImpl');
    const { sweepStaleTemporarySessions } =
      await import('@modules/chat/manager/temporarySessionSweep');
    const coreAPI = getCoreAPI();
    await coreAPI.ensureSessionsLoaded();
    // ⚠️ 必须列**持久层**（`includeTemporary: true`）：临时会话不在内存会话表里
    //（`loadSessionsFromGateway` 走默认 `listSessions()` ⇒ 排除临时会话），而
    // `coreAPI.listSessions()` 是内存投影（仅返回已加载会话）⇒ 用它一个都扫不到，
    // 正好漏掉本函数要清的那些"重启后已不在内存"的临时会话。
    const persisted = await coreAPI
      .getChatManager()
      .getSessionGateway()
      .listSessions({ includeTemporary: true });
    const current = await coreAPI.getCurrentSession();
    // P1-14：current 指针已持久化（ChatManager 写入）；启动期内存未载入临时会话时，
    // 直接从持久化指针兜底保护用户上次停留的临时会话。
    const { getRequestPrincipalKey } =
      await import('@openliri/kernel/identity/requestScope.js');
    const { readCurrentSessionPointer } =
      await import('@modules/chat/manager/currentSessionPointer');
    const persistedCurrentId = readCurrentSessionPointer(
      getRequestPrincipalKey()
    );
    await sweepStaleTemporarySessions({
      listSessions: async () => persisted,
      getCurrentSessionId: () => current?.id ?? persistedCurrentId,
      deleteSession: (sessionId) => coreAPI.deleteSession(sessionId),
    });
  });
}
