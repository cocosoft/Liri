import { feature } from '@openliri/kernel';
/**
 * 通道运行时初始化（2026-11-05，从 `main.ts` 外移并抽为共用实现）
 *
 * 背景（P38 取证）：这段逻辑此前**只内联在 `launchREPL`** ⇒ `daemon` 模式（桌面端/后台
 * 的实际启动方式）**通道全挂**：`/v1/channels/health` 恒为空、没有任何入站消息，
 * `effect_queue` / `channel_message_states` 长期 0 行，P38 影子双跑因此永远拿不到渠道样本。
 *
 * 口径：REPL 与 DAEMON 调**同一实现**（单一来源，CS01），失败只记 error、不阻断启动。
 */
import { getLogger } from '@openliri/infra/monitoring';

const logger = getLogger('entrypoints:channelRuntime');

/**
 * 初始化通道持久化 → 从 DB 恢复配置 → 注册通道就地放行端口 → 后台连接。
 *
 * 注意：`lazyConnectChannels()` 刻意**不 await**（连接不阻塞启动）。
 */
export async function startChannelRuntime(): Promise<void> {
  try {
    const { setupChannelsFromConfig, lazyConnectChannels } =
      await import('@modules/channels/setupChannels');
    const { channelRegistry } =
      await import('@modules/channels/registry/ChannelRegistry');

    await channelRegistry.initPersistence();
    logger.info('通道持久化初始化完成');

    // 从 DB 恢复已保存的通道配置（注册到内存）
    await setupChannelsFromConfig();
    logger.info('通道配置已从 DB 恢复');

    // 2026-10-17（Spec `.trae/specs/channel-budget-inline-relief.md` §D4）：注册**通道就地放行**
    // 动作端口 —— channels 层**不得**反依赖 `query/**`（R01-007）⇒ 由**组合根**在此装配：
    // 入站按钮动作只把 `{sessionId, kind}` 交上来，放行链（协调器复核 + 既有 `applyRelief`）留在这里。
    // 端口缺省**不注册**时通道侧会如实回 `{code:1}` 并 warn（不静默，见 `budgetReliefAction`）。
    try {
      const { setBudgetReliefActionHandler } =
        await import('@modules/channels/bridge/budgetReliefAction');
      const { getBudgetSuspendCoordinator } =
        await import('@modules/query/budgetSuspend');
      const { getDailyBudget } =
        await import('@modules/query/DailyBudgetManager');
      setBudgetReliefActionHandler(async ({ sessionId, kind }) => {
        // **复核**（守 spec §D3 边界）：按 `sessionId` 反查确处于**有效**挂起态才放行
        // —— 按钮数据可被伪造/陈旧，不能只信它自报。
        const coordinator = getBudgetSuspendCoordinator();
        if (!coordinator.isSuspended(sessionId)) {
          return { code: 3, message: '该会话当前不在挂起中（可能已放行）' };
        }
        getDailyBudget().applyRelief(
          kind === 'boost'
            ? { kind: 'boost', factor: 2, ttlMs: 3_600_000 }
            : { kind },
          // **收窄**：只唤醒本会话（与桌面端卡片同口径，见 `long-task-suspend-resume` v1.11）
          sessionId
        );
        return { code: 0, message: '已放行，本会话将自动续跑' };
      });
      logger.info('通道就地放行动作端口已注册');
    } catch (err) {
      logger.error('通道就地放行动作端口注册失败', { error: String(err) });
    }

    // P38-b（2026-11-10）：reply effects 端口接线（影子写/入队）。
    // 此前只在**生产未引用**的 `BootPipelineIntegrator` Phase 5 里注入 ⇒ 影子队列永远无行；
    // 现随通道运行时（REPL/DAEMON 共用）一并接线，模块内幂等。
    await (await import('./replyEffectWiring')).wireReplyEffectRuntime();

    // 入站监视 G3/P4（2026-11-21）：阈值告警随通道运行时启动（开关默认关 ⇒ 零定时器）
    await startInboundAlertRuntime();

    // 出站监视 P3（2026-12-09）：投递失败率告警随通道运行时启动（开关默认关 ⇒ 零定时器）
    await startOutboundAlertRuntime();

    // 后台连接已启用的通道（不阻塞启动）
    lazyConnectChannels().catch((err) => {
      logger.error('延迟通道连接异常', { error: String(err) });
    });
  } catch (err) {
    logger.error('通道初始化失败', { error: String(err) });
  }
}

/**
 * 入站阈值告警接线（入站监视 G3/P4，2026-11-21）
 *
 * 为什么放在组合根（app/entrypoints）而不是 channels 包内：
 * - 开关解析（`feature()`）与收件箱投递（`@openliri/service/runtime/NotificationPersistence`）
 *   都属于**装配**职责；channels 只提供评估器（读者可注入），保持 service 层内聚；
 * - 生命周期与通道运行时同源：REPL / DAEMON 都经 `startChannelRuntime()` ⇒ 同一处启动。
 *
 * 开关 `CHANNEL_INBOUND_ALERTS` **默认关**：关 ⇒ 零定时器、零通知（见 `.trae/specs/inbound-message-monitoring-gaps.md` §6）。
 */

const inboundAlertLogger = getLogger('entrypoints:inbound-alerts');

/**
 * 启动入站告警评估器（幂等由 evaluator 自身保证；失败只记 error，不阻断启动）。
 */
export async function startInboundAlertRuntime(): Promise<void> {
  if (!feature('CHANNEL_INBOUND_ALERTS')) {
    inboundAlertLogger.info(
      '入站阈值告警未启用（CHANNEL_INBOUND_ALERTS=false）'
    );
    return;
  }

  try {
    const { InboundAlertEvaluator } =
      await import('@modules/channels/monitoring/InboundAlertEvaluator');
    const { getChannelRealtimeMonitor } =
      await import('@modules/channels/monitoring/ChannelRealtimeMonitor');
    // 静默规则读 `lastMessageAt` ⇒ 监控器必须在跑（start 幂等）
    getChannelRealtimeMonitor().start();

    const evaluator = new InboundAlertEvaluator({
      notify: async (alert) => {
        // 单例在 main.ts 启动期已初始化；`create()` 内部会惰性取 DB。
        // ⚠️ 不要在这里调 `init()`：它会重复起过期调度定时器。
        const { notificationPersistence } =
          await import('@openliri/service/runtime/NotificationPersistence');
        await notificationPersistence().create({
          category: 'system',
          priority: 'urgent',
          title: alert.title,
          content: alert.content,
          source: 'channel:inbound-alert',
          source_ref: alert.ruleId,
        });
      },
    });
    await evaluator.start();
    inboundAlertLogger.info('入站阈值告警评估器已接线');
  } catch (err) {
    inboundAlertLogger.error('入站阈值告警启动失败', { error: String(err) });
  }
}

/**
 * 出站阈值告警接线（出站监视 P3，2026-12-09）
 *
 * 与 `inboundAlertWiring` 同构：开关解析（`feature()`）与收件箱投递属于**装配**职责，
 * channels 包只提供评估器（读者/时钟可注入）；生命周期与通道运行时同源
 * （REPL / DAEMON 都经 `startChannelRuntime()` ⇒ 同一处启动）。
 *
 * 开关 `CHANNEL_OUTBOUND_ALERTS` **默认关**：关 ⇒ 零定时器、零通知。
 */

const outboundAlertLogger = getLogger('entrypoints:outbound-alerts');

/**
 * 启动出站告警评估器（幂等由 evaluator 自身保证；失败只记 error，不阻断启动）。
 */
export async function startOutboundAlertRuntime(): Promise<void> {
  if (!feature('CHANNEL_OUTBOUND_ALERTS')) {
    outboundAlertLogger.info(
      '出站阈值告警未启用（CHANNEL_OUTBOUND_ALERTS=false）'
    );
    return;
  }

  try {
    const { DeliveryAlertEvaluator } =
      await import('@modules/channels/monitoring/DeliveryAlertEvaluator');

    const evaluator = new DeliveryAlertEvaluator({
      notify: async (alert) => {
        // 单例在 main.ts 启动期已初始化；`create()` 内部会惰性取 DB。
        // ⚠️ 不要在这里调 `init()`：它会重复起过期调度定时器。
        const { notificationPersistence } =
          await import('@openliri/service/runtime/NotificationPersistence');
        await notificationPersistence().create({
          category: 'system',
          priority: 'urgent',
          title: alert.title,
          content: alert.content,
          source: 'channel:outbound-alert',
          source_ref: alert.ruleId,
        });
      },
    });
    await evaluator.start();
    outboundAlertLogger.info('出站阈值告警评估器已接线');
  } catch (err) {
    outboundAlertLogger.error('出站阈值告警启动失败', { error: String(err) });
  }
}
