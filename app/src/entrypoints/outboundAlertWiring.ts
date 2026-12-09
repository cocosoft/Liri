/**
 * 出站阈值告警接线（出站监视 P3，2026-12-09）
 *
 * 与 `inboundAlertWiring` 同构：开关解析（`feature()`）与收件箱投递属于**装配**职责，
 * channels 包只提供评估器（读者/时钟可注入）；生命周期与通道运行时同源
 * （REPL / DAEMON 都经 `startChannelRuntime()` ⇒ 同一处启动）。
 *
 * 开关 `CHANNEL_OUTBOUND_ALERTS` **默认关**：关 ⇒ 零定时器、零通知。
 */
import { getLogger } from '@openliri/infra/monitoring';
import { feature } from '@openliri/kernel';

const logger = getLogger('entrypoints:outbound-alerts');

/**
 * 启动出站告警评估器（幂等由 evaluator 自身保证；失败只记 error，不阻断启动）。
 */
export async function startOutboundAlertRuntime(): Promise<void> {
  if (!feature('CHANNEL_OUTBOUND_ALERTS')) {
    logger.info('出站阈值告警未启用（CHANNEL_OUTBOUND_ALERTS=false）');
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
    logger.info('出站阈值告警评估器已接线');
  } catch (err) {
    logger.error('出站阈值告警启动失败', { error: String(err) });
  }
}
