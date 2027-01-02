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

import { MEMORY_RSS_WARNING_MB } from '../common/memoryPressure';

/**
 * runtimeHost 默认阈值（**B 类裸字面量归一化落点**，`lint:consts` D-2 口径）
 *
 * 为什么单独一个文件：`IdleScaleMonitor` 从内核迁入后，`app/src` 首次被 D-2 扫描到
 * （内核目录不在其扫描面内）。这三条 `*_MS` 常量按口径不得以裸数字声明在业务文件里，
 * 而 `defaults.ts` 正是「模块内默认值」的**允许位置**（`scripts/lint-consts.ts` §D-2）。
 *
 * ⚠️ 取值**一字未改**（迁出前后同一事实）：`IDLE_SCALE_TIMEOUT_MS` 与
 * `acp/session.ts` 的 `ACP_SESSION_IDLE_TIMEOUT_MS` 同名同值但**异事实**，
 * 已按域消歧（守卫：`app/tests/constants/sameNameConstsB2.test.ts` B5-2⑫）。
 */

/** 空闲判定阈值：30 分钟无活动视为空闲（P3-5 空闲降载） */
export const IDLE_SCALE_TIMEOUT_MS = 30 * 60_000;

/** 采样间隔：每分钟一次 */
export const DEFAULT_POLL_MS = 60_000;

/** 过期临时文件阈值：24 小时后清理 */
export const DEFAULT_TEMP_MAX_AGE_MS = 24 * 3600_000;

/**
 * 运行时健康探针采样间隔：15 秒
 *
 * 2026-11-08：从 `RuntimeHealthProbe.ts` 迁入（`lint:consts` D-2 B 类裸字面量）。
 * 名称带 `RUNTIME_HEALTH_` 前缀而非通用 `DEFAULT_INTERVAL_MS` —— 后者已按域消歧
 * （B5-2㉝），不得再建同名通用名。
 */
export const RUNTIME_HEALTH_PROBE_INTERVAL_MS = 15_000;

/** MonitoringService 指标采样间隔：5 秒 */
export const RUNTIME_METRICS_INTERVAL_MS = 5_000;

/** MonitoringService 健康检查间隔：30 秒 */
export const RUNTIME_HEALTH_CHECK_INTERVAL_MS = 30_000;

/** CPU 采样启动宽限期：60 秒（冷启动峰值不作为过载告警） */
export const RUNTIME_CPU_STARTUP_GRACE_MS = 60_000;

/** 运行时 CPU 使用率告警阈值（百分比） */
export const RUNTIME_CPU_WARN_PERCENT = 80;

/** 运行时响应时间告警阈值（毫秒） */
export const RUNTIME_RESPONSE_TIME_WARN_MS = 1_000;

/** 运行时错误率告警阈值（百分比） */
export const RUNTIME_ERROR_RATE_WARN_PERCENT = 5;

/** 运行时堆内存使用告警阈值（字节，1GB） */
export const RUNTIME_HEAP_USED_WARN_BYTES = 1024 * 1024 * 1024;

/**
 * 运行时内存告警阈值档位（MB）：首档与 common/memoryPressure 的
 * MEMORY_RSS_WARNING_MB 同源，避免 1500 在两处各自维护。
 */
export const RUNTIME_MEMORY_WARN_THRESHOLDS_MB = [
  MEMORY_RSS_WARNING_MB,
  2000,
  3000,
] as const;

/** 事件循环延迟告警阈值：2 秒 */
export const RUNTIME_HEALTH_LAG_WARN_MS = 2_000;

/** 告警去重冷却窗口：运行时探针与 MonitoringService 共用（60 秒） */
export const RUNTIME_ALERT_COOLDOWN_MS = 60_000;

/** 同类延迟告警的最小间隔（沿用既有导出名，与共享冷却窗口同源） */
export const RUNTIME_HEALTH_LAG_WARN_COOLDOWN_MS = RUNTIME_ALERT_COOLDOWN_MS;
