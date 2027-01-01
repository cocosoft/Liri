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
 * SPI 装配（**推送模型**）—— 2026-09-30 台账 D-128（`R00-003` ② 改造）
 *
 * **为什么放在 `entrypoints/`**：原各 SPI 文件（`core/spi/*`）在自身内部**动态导入**实现方
 * （`ai` / `services` / `channels` …）⇒ 每个文件各产生 **1 个 `core -> app|service` 动态跨层对**
 * （`R00-003` 的 ② 家族）。改为**推送模型**：**实现体在本文件构建 → 主动注册进 core 端口**。
 * 本文件位于 **entry** 层（可依赖任意层）⇒ **零新增跨层对**，且 SPI 文件不再反向导入。
 *
 * **时机**：由 `DIContainer.bootstrap()` 在**原注册点**调用（经 `BootstrapOptions.registerSpis`
 * 回调注入）⇒ **注册顺序与时机逐字不变**；实现体内部的动态导入保持**惰性**。
 *
 * **未注册时**：各端口回退 noop / 空值（消费方均有降级路径）—— 与改造前一致。
 */

/**
 * 装配全部 SPI 实现（推送模型）
 *
 * ⚠️ 顺序敏感：`AiAccess` 先于 `Knowledge`（后者经 `resolveAiAccess()` 取 `aiService`）。
 *
 * 2026-10-08（架构治理 P1 · D3 订正）：**可注册端口均在本文件注册**（#2930 起预留的
 * Collaboration SPI 不注册，避免空能力暗示）—— 含 Logger / OTel / Profiler 三件套、
 * Broadcast、PluginSystem、Knowledge。
 * 原文「其余（…）仍在 `DIContainer` 内注册」为**迁移期描述，已失实**（`DIContainer` 侧
 * 无任何 `register*Spi` 调用，全仓仅本文件装配）。本文件即 SPI 的**唯一注入点**
 * （由 `main.ts` 经 `BootstrapOptions.registerSpis` 调用）。
 */

import {
  registerCoreSpis,
  type SpiRegistrationContainer,
} from './spiWiringCore';
import { registerSandboxSpis } from './spiWiringSandbox';
import { registerTailSpis } from './spiWiringTail';
export type { SpiRegistrationContainer } from './spiWiringCore';

export async function registerAllSpis(
  container: SpiRegistrationContainer
): Promise<void> {
  const { markSpiRegistered } = await import('@openliri/kernel/spi');

  // ---- Logger SPI（三件套；2026-09-30 D-129 转推送模型）----
  {
    const { getLogger, setGlobalConfigProvider } =
      await import('@openliri/infra/monitoring/logs/Logger');
    const { registerLoggerSpi } = await import('@openliri/kernel/spi');
    await registerLoggerSpi(container, {
      getLogger: (module) => getLogger(module),
      setGlobalConfigProvider: (provider) => setGlobalConfigProvider(provider),
    });
    markSpiRegistered('logger');
  }

  // ---- R-09（2026-12-05，事故 session_mxa7h10r0a91d1ba17）：控制面文件启动快照 ----
  // 事故中 .env / credentials.json / history.json 无可用备份 ⇒ 先建立恢复基线（保留最近 10 份）。
  {
    const { getLogger } =
      await import('@openliri/infra/monitoring/logs/Logger');
    try {
      const { snapshotControlPlaneFiles } =
        await import('@openliri/infra/environment/controlPlaneBackup');
      const snapshot = await snapshotControlPlaneFiles();
      if (snapshot.captured.length > 0 || snapshot.failures.length > 0) {
        getLogger('entrypoints:control-plane-backup').info(
          '控制面文件启动快照',
          {
            captured: snapshot.captured.map((item) => item.file),
            unchanged: snapshot.unchanged,
            missing: snapshot.missing,
            failures: snapshot.failures,
          }
        );
      }
    } catch (error) {
      getLogger('entrypoints:control-plane-backup').warn(
        '控制面文件启动快照失败（不阻断启动）',
        { error: String(error) }
      );
    }
  }

  // ---- OTel Tracing SPI（三件套）----
  {
    const { getOTelTracing } =
      await import('@openliri/infra/monitoring/otel/OTelTracing');
    const { isSpanCovered, markSpanCovered } =
      await import('@openliri/infra/monitoring/tracing/SpanCoverageRegistry');
    const { registerOTelSpi } = await import('@openliri/kernel/spi');
    await registerOTelSpi(container, {
      getTracing: () => {
        const tracing = getOTelTracing();
        return {
          getActiveSpan: () => tracing.getActiveSpan(),
          recordError: (span, error) => tracing.recordError(span, error),
          isSpanCovered: (parentSpan, name) => isSpanCovered(parentSpan, name),
          markSpanCovered: (parentSpan, name) =>
            markSpanCovered(parentSpan, name),
          startSpan: (name, attributes, parentSpan) =>
            tracing.startSpan(name, attributes, parentSpan),
          endSpan: (span, status, message) =>
            tracing.endSpan(span, status, message),
          startSpanSafe: (name, attributes, parentSpan) =>
            tracing.startSpanSafe(name, attributes, parentSpan),
          endSpanSafe: (span, status, message) =>
            tracing.endSpanSafe(span, status, message),
        };
      },
    });
    markSpiRegistered('otel');
  }

  // ---- 启动剖析 SPI（三件套）----
  {
    const { profileCheckpoint, profilePhaseStart, profilePhaseEnd } =
      await import('@openliri/infra/performance/StartupProfiler');
    const { registerStartupProfilerSpi } = await import('@openliri/kernel/spi');
    await registerStartupProfilerSpi(container, {
      profileCheckpoint: (name) => profileCheckpoint(name),
      profilePhaseStart: (phase) => profilePhaseStart(phase),
      profilePhaseEnd: (phase) => profilePhaseEnd(phase),
    });
    markSpiRegistered('startupProfiler');
  }

  await registerCoreSpis(container);
  await registerSandboxSpis(container);
  await registerTailSpis(container);
}
