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
 * 出站监视 P3：投递失败率突增告警
 *
 * 覆盖：触发/不触发、静默期（跨实例）、投递失败不记静默期、指标读取口径。
 * 读者/时钟均注入 ⇒ 不起定时器、不读真实发送指标（指标读取单独用独立渠道名验证）。
 */
import { afterAll, describe, expect, it } from 'bun:test';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { existsSync, unlinkSync } from 'node:fs';
import {
  DeliveryAlertEvaluator,
  DELIVERY_FAILURE_WINDOW_MS,
  readDeliveryCounters,
  type DeliveryAlert,
  type DeliveryCounters,
} from '@modules/channels/monitoring/DeliveryAlertEvaluator';
import { ChannelAlertStateStore } from '@modules/channels/monitoring/ChannelAlertStateStore';
import { getMetricsService } from '@openliri/infra/monitoring';

const dbPath = join(
  tmpdir(),
  `liri-delivery-alert-state-${Date.now()}-${Math.floor(performance.now())}.db`
);
const stateStore = new ChannelAlertStateStore(dbPath);

afterAll(() => {
  stateStore.close();
  for (const suffix of ['', '-wal', '-shm']) {
    const p = `${dbPath}${suffix}`;
    if (existsSync(p)) {
      try {
        unlinkSync(p);
      } catch {
        // @ignore-catch — 测试清理：Windows 下可能仍被占用
      }
    }
  }
});

const T0 = 1_760_000_000_000;

/** 每个用例独占渠道名：静默期按 `(规则, 渠道)` 落盘 ⇒ 复用名字会跨用例互相抑制 */
let seq = 0;
function uniqueChannel(prefix: string): string {
  seq += 1;
  return `${prefix}-${Date.now()}-${seq}`;
}

function makeEvaluator(overrides: {
  counters?: () => ReadonlyMap<string, DeliveryCounters>;
  notify?: (alert: DeliveryAlert) => void | Promise<void>;
  store?: ChannelAlertStateStore;
}): DeliveryAlertEvaluator {
  return new DeliveryAlertEvaluator({
    notify: overrides.notify ?? (() => undefined),
    stateStore: overrides.store ?? stateStore,
    counters: overrides.counters ?? (() => new Map()),
    now: () => T0,
  });
}

describe('P3 出站失败率突增', () => {
  it('5 分钟窗口内失败 ≥20 且占比 ≥50% ⇒ 触发一次，静默期内不重复', async () => {
    const channel = uniqueChannel('burst');
    let counters: ReadonlyMap<string, DeliveryCounters> = new Map([
      [channel, { total: 0, failed: 0 }],
    ]);
    const fired: DeliveryAlert[] = [];
    const evaluator = makeEvaluator({
      counters: () => counters,
      notify: (alert) => {
        fired.push(alert);
      },
    });

    await evaluator.evaluateOnce(T0); // 建立基线
    counters = new Map([[channel, { total: 30, failed: 20 }]]);
    const alerts = await evaluator.evaluateOnce(
      T0 + DELIVERY_FAILURE_WINDOW_MS
    );

    expect(alerts).toHaveLength(1);
    expect(alerts[0].ruleId).toBe('DELIVERY_FAILURE_BURST');
    expect(alerts[0].channel).toBe(channel);
    expect(fired).toHaveLength(1);

    const again = await evaluator.evaluateOnce(
      T0 + DELIVERY_FAILURE_WINDOW_MS * 2
    );
    expect(again).toHaveLength(0);
  });

  it('占比不足（20/100 = 20%）⇒ 不触发', async () => {
    const channel = uniqueChannel('ratio');
    let counters: ReadonlyMap<string, DeliveryCounters> = new Map([
      [channel, { total: 0, failed: 0 }],
    ]);
    const evaluator = makeEvaluator({ counters: () => counters });

    await evaluator.evaluateOnce(T0);
    counters = new Map([[channel, { total: 100, failed: 20 }]]);
    const alerts = await evaluator.evaluateOnce(
      T0 + DELIVERY_FAILURE_WINDOW_MS
    );
    expect(alerts).toHaveLength(0);
  });

  it('失败条数不足（10/10 = 100%）⇒ 不触发', async () => {
    const channel = uniqueChannel('count');
    let counters: ReadonlyMap<string, DeliveryCounters> = new Map([
      [channel, { total: 0, failed: 0 }],
    ]);
    const evaluator = makeEvaluator({ counters: () => counters });

    await evaluator.evaluateOnce(T0);
    counters = new Map([[channel, { total: 10, failed: 10 }]]);
    const alerts = await evaluator.evaluateOnce(
      T0 + DELIVERY_FAILURE_WINDOW_MS
    );
    expect(alerts).toHaveLength(0);
  });

  it('窗口未满 ⇒ 不评估（只更新基线）', async () => {
    const channel = uniqueChannel('window');
    let counters: ReadonlyMap<string, DeliveryCounters> = new Map([
      [channel, { total: 0, failed: 0 }],
    ]);
    const evaluator = makeEvaluator({ counters: () => counters });

    await evaluator.evaluateOnce(T0);
    counters = new Map([[channel, { total: 30, failed: 20 }]]);
    const alerts = await evaluator.evaluateOnce(T0 + 60_000);
    expect(alerts).toHaveLength(0);
  });

  it('投递失败不记静默期 ⇒ 下个窗口重试成功', async () => {
    const channel = uniqueChannel('notify-fail');
    let counters: ReadonlyMap<string, DeliveryCounters> = new Map([
      [channel, { total: 0, failed: 0 }],
    ]);
    let attempts = 0;
    const evaluator = makeEvaluator({
      counters: () => counters,
      notify: () => {
        attempts += 1;
        if (attempts === 1) throw new Error('inbox down');
      },
    });

    await evaluator.evaluateOnce(T0);
    counters = new Map([[channel, { total: 30, failed: 20 }]]);
    const first = await evaluator.evaluateOnce(T0 + DELIVERY_FAILURE_WINDOW_MS);
    expect(first).toHaveLength(0);

    // 下个窗口：静默期未写入 ⇒ 再次候选并成功
    counters = new Map([[channel, { total: 60, failed: 40 }]]);
    const second = await evaluator.evaluateOnce(
      T0 + DELIVERY_FAILURE_WINDOW_MS * 2
    );
    expect(attempts).toBe(2);
    expect(second).toHaveLength(1);
  });

  it('指标读取：ok/fail 按 platform 归并（total 求和，failed 单计）', () => {
    const channel = uniqueChannel('metrics');
    const svc = getMetricsService();
    for (const [result, times] of [
      ['ok', 5],
      ['fail', 3],
    ] as const) {
      const counter = svc.createCounter({
        name: 'channels.delivery.send_total',
        description: '出站告警单测',
        labels: { module: 'test', platform: channel, result },
      });
      for (let i = 0; i < times; i += 1) counter.inc();
    }

    const counters = readDeliveryCounters();
    expect(counters.get(channel)).toEqual({ total: 8, failed: 3 });
  });
});
