/**
 * 可观测性 / 上下文恢复步骤（S0 搬运，2026-11-29）
 *
 * 原文位置：`main.ts` T1 段（OTel + LLMTracker；ContextStore JSONL 恢复）。
 * 搬运约束：顺序、`wrapInit` 选项、日志 module 名（`main`）与 fire-and-forget 语义全部保持。
 */
import { hydrateOnStartup } from '@modules/context';

import type { BootStepDeps } from './bootStepTypes';

/** OTel 观测系统 + Trace 引擎 + LLM 调用跟踪器（两步，顺序不可换） */
export async function initializeObservability(
  deps: BootStepDeps
): Promise<void> {
  const { run } = deps;

  // 初始化 OTel 观测系统 + Trace 引擎（必选项）
  await run(
    'OTel',
    async () => {
      // 2026-09-30 路径随归属搬迁更新（`core/` → entry 层 `bootstrap/`，台账 D-82）
      const { initializeOTelSystem } = await import('./AppCoreOTelHelper');
      await initializeOTelSystem();
    },
    { fallbackMsg: '已跳过' }
  );

  // 初始化 LLM 调用跟踪器（DB 持久化 + 历史数据恢复）
  await run(
    'LLMTracker',
    async () => {
      const { getLLMTracker } =
        await import('@openliri/infra/monitoring/llm/getLLMTracker');
      await getLLMTracker().init();
    },
    { fallbackMsg: '使用内存模式' }
  );
}

/** 从 JSONL 恢复 ContextStore 持久化数据（失败不阻塞启动） */
export function hydrateContextStore(): void {
  hydrateOnStartup().catch(() => {
    // 恢复失败不阻塞启动
  });
}
