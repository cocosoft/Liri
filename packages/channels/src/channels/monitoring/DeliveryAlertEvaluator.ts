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
 * DeliveryAlertEvaluator — 渠道**出站**失败阈值告警（出站监视 P3，2026-12-09）
 *
 * 规则（阈值集中在本文件顶部常量，不散落）：
 * `DELIVERY_FAILURE_BURST`：同一渠道 **5 分钟**内发送失败 `≥ 20` 且失败占比 `≥ 50%`。
 *
 * 数据源：`channels.delivery.send_total{platform=...,result=ok|fail}` 的**累计值增量**
 * （由 `DeliveryRouter` 埋点，含租户实例路径）—— 与入站告警同口径：
 * 窗口结束时比较相邻两次累计值，避免依赖滑窗存储。
 *
 * 边界：
 * - **观测不在判定路径上**：评估失败只留痕（`logger.warn`），不抛给调用方；
 * - **投递成功才记静默期**（复用 `channel_alert_state` 落盘）⇒ 失败下个 tick 自然重试；
 * - 定时器 `unref`，`stop()` 幂等；读者/时钟可注入，便于单测。
 */

import { getLogger, getMetricsService } from '@openliri/infra/monitoring';
import {
  ChannelAlertStateStore,
  getChannelAlertStateStore,
} from './ChannelAlertStateStore';

const logger = getLogger('channels:monitoring:delivery-alerts');

/** 规则 ID（同时用于静默期主键与日志） */
export type DeliveryAlertRuleId = 'DELIVERY_FAILURE_BURST';

/** 失败率突增：窗口 / 最小失败条数 / 最小失败占比 */
export const DELIVERY_FAILURE_WINDOW_MS = 5 * 60 * 1000;
export const DELIVERY_FAILURE_MIN_COUNT = 20;
export const DELIVERY_FAILURE_MIN_RATIO = 0.5;
/** 静默期（同 `(规则, 渠道)` 在该窗口内只投递一次） */
export const DELIVERY_ALERT_SILENCE_MS = 30 * 60 * 1000;
/** 默认评估周期（每分钟；与入站告警一致） */
export const DELIVERY_ALERT_TICK_MS = 60 * 1000;

/** 单渠道出站计数（来自 `channels.delivery.send_total` 累计值） */
export interface DeliveryCounters {
  /** 发送总数（ok + fail） */
  total: number;
  /** 失败数 */
  failed: number;
}

/** 待投递的告警 */
export interface DeliveryAlert {
  ruleId: DeliveryAlertRuleId;
  channel: string;
  title: string;
  content: string;
  firedAt: number;
}

export interface DeliveryAlertEvaluatorOptions {
  /** 投递口（由组合根注入：收件箱 / 测试桩） */
  notify: (alert: DeliveryAlert) => void | Promise<void>;
  /** 静默期状态存储（测试可传临时库） */
  stateStore?: ChannelAlertStateStore;
  /** 出站计数读取（默认读 `MetricsService`） */
  counters?: () => ReadonlyMap<string, DeliveryCounters>;
  /** 时钟（测试注入） */
  now?: () => number;
  /** 评估周期（默认 60s） */
  tickMs?: number;
}

/** 从指标键 `name{label=v,...}` 中提取标签 */
function parseLabels(labelStr: string): Record<string, string> {
  const labels: Record<string, string> = {};
  for (const part of labelStr.split(',')) {
    const eq = part.indexOf('=');
    if (eq !== -1) labels[part.slice(0, eq)] = part.slice(eq + 1);
  }
  return labels;
}

/**
 * 读取 `channels.delivery.send_total` 的**按渠道累计值**。
 *
 * 同一渠道有 ok / fail 两条序列 ⇒ `total` 求和、`failed` 只取 fail。
 */
export function readDeliveryCounters(): ReadonlyMap<string, DeliveryCounters> {
  const out = new Map<string, DeliveryCounters>();
  for (const [key, metric] of getMetricsService().getAllMetrics()) {
    const matched = /^channels\.delivery\.send_total\{(.+)\}$/.exec(key);
    if (!matched) continue;
    const labels = parseLabels(matched[1]);
    const channel = labels.platform;
    if (!channel) continue;
    const value =
      typeof metric?.get === 'function' ? Number(metric.get()) : Number.NaN;
    if (!Number.isFinite(value)) continue;
    const current = out.get(channel) ?? { total: 0, failed: 0 };
    current.total += value;
    if (labels.result === 'fail') current.failed += value;
    out.set(channel, current);
  }
  return out;
}

export class DeliveryAlertEvaluator {
  private readonly notify: (alert: DeliveryAlert) => void | Promise<void>;
  private readonly stateStore: ChannelAlertStateStore;
  private readonly readCounters: () => ReadonlyMap<string, DeliveryCounters>;
  private readonly now: () => number;
  private readonly tickMs: number;

  /** 上一窗口基线（进程内；窗口本身来自指标累计值） */
  private lastCounters: ReadonlyMap<string, DeliveryCounters> | null = null;
  private lastCountersAt = 0;
  private timer: ReturnType<typeof setInterval> | null = null;

  constructor(options: DeliveryAlertEvaluatorOptions) {
    this.notify = options.notify;
    this.stateStore = options.stateStore ?? getChannelAlertStateStore();
    this.readCounters = options.counters ?? readDeliveryCounters;
    this.now = options.now ?? (() => Date.now());
    this.tickMs = options.tickMs ?? DELIVERY_ALERT_TICK_MS;
  }

  /** 启动周期评估（幂等）；首个 tick 立刻执行（建立失败率基线） */
  async start(): Promise<void> {
    if (this.timer) return;
    await this.tick();
    this.timer = setInterval(() => {
      void this.tick();
    }, this.tickMs);
    this.timer.unref?.();
    logger.info('出站告警评估器已启动', { tickMs: this.tickMs });
  }

  /** 停止周期评估（幂等） */
  stop(): void {
    if (!this.timer) return;
    clearInterval(this.timer);
    this.timer = null;
    logger.info('出站告警评估器已停止');
  }

  private async tick(): Promise<void> {
    try {
      await this.evaluateOnce(this.now());
    } catch (err) {
      // @ignore-catch 评估失败只留痕，下个周期继续（观测面不得反噬主流程）
      logger.warn('出站告警评估失败（非致命）', { error: String(err) });
    }
  }

  /**
   * 单次评估（测试与首 tick 共用）；返回**本次成功投递**的告警。
   */
  async evaluateOnce(now: number): Promise<DeliveryAlert[]> {
    const candidates = this.collectFailureBurst(now);
    const fired: DeliveryAlert[] = [];
    for (const alert of candidates) {
      const allowed = await this.stateStore.shouldFire(
        alert.ruleId,
        alert.channel,
        DELIVERY_ALERT_SILENCE_MS,
        now
      );
      if (!allowed) continue;
      try {
        await this.notify(alert);
        // 投递成功才记静默期（失败 ⇒ 下个 tick 重试）
        await this.stateStore.markFired(alert.ruleId, alert.channel, now);
        fired.push(alert);
      } catch (err) {
        // @ignore-catch 单条投递失败不阻断其余告警
        logger.warn('出站告警投递失败（下个周期重试）', {
          ruleId: alert.ruleId,
          channel: alert.channel,
          error: String(err),
        });
      }
    }
    return fired;
  }

  /** 规则：失败率突增（窗口结束时比较累计值增量） */
  private collectFailureBurst(now: number): DeliveryAlert[] {
    const current = this.readCounters();
    const previous = this.lastCounters;
    const previousAt = this.lastCountersAt;
    this.lastCounters = current;
    this.lastCountersAt = now;
    if (!previous || now - previousAt < DELIVERY_FAILURE_WINDOW_MS) return [];

    const alerts: DeliveryAlert[] = [];
    for (const [channel, cur] of current) {
      const before = previous.get(channel) ?? { total: 0, failed: 0 };
      const deltaTotal = Math.max(0, cur.total - before.total);
      const deltaFailed = Math.max(0, cur.failed - before.failed);
      if (deltaFailed < DELIVERY_FAILURE_MIN_COUNT) continue;
      const ratio = deltaFailed / Math.max(deltaTotal, 1);
      if (ratio < DELIVERY_FAILURE_MIN_RATIO) continue;
      alerts.push({
        ruleId: 'DELIVERY_FAILURE_BURST',
        channel,
        title: `渠道出站失败率突增：${channel}`,
        content:
          `最近 ${Math.round(DELIVERY_FAILURE_WINDOW_MS / 60000)} 分钟：发送 ${deltaTotal} 条，` +
          `失败 ${deltaFailed} 条（${Math.round(ratio * 100)}%）。` +
          `请检查通道连接、凭据与出站死信（channel_delivery_deadletter）。`,
        firedAt: now,
      });
    }
    return alerts;
  }
}
