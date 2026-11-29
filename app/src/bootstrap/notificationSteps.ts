/**
 * 通知中心 / 主动消息步骤（S0 搬运，2026-11-29）
 *
 * 原文位置：`main.ts` T1.26（通知持久化 + 预算告警端口 + 主动消息运行时）。
 * 三步均为 `await wrapInit`（阻塞），顺序不可换：端口安装依赖持久化已建表。
 */
import type { BootStepDeps } from './bootStepTypes';

/** 通知持久化 + 预算档位告警端口 + 主动消息运行时 */
export async function initializeNotifications(
  deps: BootStepDeps
): Promise<void> {
  const { run, logger } = deps;

  // T1.26: 初始化通知持久化（建表 + FTS5 + 过期调度）
  await run('NotificationPersistence', async () => {
    const { notificationPersistence } =
      await import('@openliri/service/runtime/NotificationPersistence');
    await notificationPersistence().init();
  });

  // 2026-10-19：预算档位跨越（80% / 100%）→ 通知中心。
  // 既有的 `alert:triggered` 最终发到 `channel:send`，但全仓无订阅者 ⇒ 用户侧只剩日志；
  // 这里安装通知端口（未安装时预算侧不产生任何副作用）。
  await run('BudgetAlertNotifications', async () => {
    const { notificationPersistence } =
      await import('@openliri/service/runtime/NotificationPersistence');
    const { setBudgetAlertNotifier } = await import('@modules/query');
    setBudgetAlertNotifier(async (alert) => {
      const existing = await notificationPersistence().findBySourceRef(
        'budget',
        alert.sourceRef
      );
      if (existing) return;
      await notificationPersistence().create({
        category: 'system',
        priority: alert.mode === 'locked' ? 'urgent' : 'normal',
        title: alert.title,
        content: alert.content,
        source: 'budget',
        source_ref: alert.sourceRef,
      });
    });
  });

  // G-10 P4（2026-10-19）：主动消息运行时（队列扫描器 + 通道投递适配器）。
  // 统一由 feature('PROACTIVE') 控制，**2026-10-20 起默认开启**（U-01 用户裁定）；
  // 关闭（`FEATURE_PROACTIVE=false`）时不建表、不启动扫描器、不投递。
  await run('ProactiveRuntime', async () => {
    const { startProactiveRuntime } =
      await import('@modules/proactive/ProactiveRuntime');
    if (await startProactiveRuntime()) {
      logger.info('主动消息运行时已启动');
    }
  });
}
