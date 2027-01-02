/**
 * OBS-1：运行时内存/冷却/事件循环阈值的单一来源回归。
 */
import { describe, expect, it } from 'bun:test';
import { MEMORY_RSS_WARNING_MB } from '@openliri/infra/common';
import { MonitoringService } from '@openliri/infra/monitoring/MonitoringService';
import {
  RUNTIME_ALERT_COOLDOWN_MS,
  RUNTIME_HEALTH_LAG_WARN_COOLDOWN_MS,
  RUNTIME_HEALTH_LAG_WARN_MS,
  RUNTIME_MEMORY_WARN_THRESHOLDS_MB,
} from '@openliri/infra/runtimeHost/defaults';
import {
  classifyEventLoopLag,
  SLEEP_WAKE_LAG_MS,
} from '@openliri/infra/diagnostics/infrastructure-diagnostics';

describe('OBS-1 可观测性阈值单一来源', () => {
  it('内存告警首档与 MonitoringService 换算共用 MEMORY_RSS_WARNING_MB', () => {
    expect(RUNTIME_MEMORY_WARN_THRESHOLDS_MB[0]).toBe(MEMORY_RSS_WARNING_MB);
    const service = new MonitoringService();
    expect(service.getAlertThresholds().memoryUsage).toBe(
      MEMORY_RSS_WARNING_MB * 1024 * 1024
    );
  });

  it('告警冷却窗口与事件循环延迟冷却使用同一常量', () => {
    expect(RUNTIME_ALERT_COOLDOWN_MS).toBe(60_000);
    expect(RUNTIME_HEALTH_LAG_WARN_COOLDOWN_MS).toBe(RUNTIME_ALERT_COOLDOWN_MS);
  });

  it('事件循环诊断按共享阈值与睡眠唤醒边界分类', () => {
    expect(classifyEventLoopLag(RUNTIME_HEALTH_LAG_WARN_MS)).toEqual({
      warn: false,
      sleepWake: false,
    });
    expect(classifyEventLoopLag(RUNTIME_HEALTH_LAG_WARN_MS + 1)).toEqual({
      warn: true,
      sleepWake: false,
    });
    expect(classifyEventLoopLag(SLEEP_WAKE_LAG_MS)).toEqual({
      warn: true,
      sleepWake: false,
    });
    expect(classifyEventLoopLag(SLEEP_WAKE_LAG_MS + 1)).toEqual({
      warn: false,
      sleepWake: true,
    });
  });
});
