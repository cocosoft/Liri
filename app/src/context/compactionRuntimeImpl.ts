/**
 * `CompactionRuntimePort` 的 app 侧实现（2026-12-10，P1 context 核心下沉）
 *
 * `packages/context-engine` 不再反向依赖 app：压缩编排所需的 AI 服务、摘要模型路由、
 * 日预算水位、Schema 熵观测，统一在此装配为窄端口。
 *
 * 两个注册点共用本实现（避免双份映射漂移）：
 * - 生产：`app/src/entrypoints/spiWiring.ts`
 * - 测试：`app/tests/setupProjectWorkspacePorts.ts`（`bunfig.toml` preload）
 *
 * 各取值均**惰性**（调用时才动态导入），不进启动图。
 */

import { registerCompactionRuntimePort } from '@openliri/context-engine/compactionRuntimePort';

export function registerCompactionRuntimeImpl(): void {
  registerCompactionRuntimePort({
    getAiService: async () => {
      const mod = await import('@modules/ai');
      return { default: mod.default };
    },
    getModelRouter: async () => {
      const { modelRouter } = await import('@modules/ai');
      return modelRouter;
    },
    getUsdState: async () => {
      const { getDailyBudget } = await import('@modules/query');
      return getDailyBudget().getUsdState();
    },
    getEscalationSignals: async () => {
      const { getLastSchemaEntropyPercent, SCHEMA_ENTROPY_PERCENT_THRESHOLD } =
        await import('@modules/tools');
      return {
        entropyPercent: getLastSchemaEntropyPercent(),
        thresholdPct: SCHEMA_ENTROPY_PERCENT_THRESHOLD,
      };
    },
  });
}
