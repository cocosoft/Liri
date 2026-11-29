/**
 * 模型运行时步骤（S0 搬运，2026-11-29）
 *
 * 原文位置：`main.ts` T1.2 / T1.25 / T1.25.1–3。
 * 搬运约束：模型配置为 `await wrapInit`（阻塞）；llama / Ollama / 官方价格同步为
 * **fire-and-forget**（`void (async () => …)()`）—— 这里保持同样的调用形态与时序。
 */
import {
  configManager,
  injectTrustedWorkspaceFromEnv,
} from '@openliri/infra/config';
import { handleError } from '@openliri/infra/error';

import type { BootStepDeps } from './bootStepTypes';

/**
 * 读取 `LIRI_TRUSTED_WORKSPACE` 环境变量 → `permission.trustedWorkspaces`。
 *
 * 仅合并该字段；失败静默跳过（不记 `initFailures`，因依赖环境变量）。
 */
export function injectTrustedWorkspaces(): void {
  try {
    injectTrustedWorkspaceFromEnv(configManager);
  } catch {
    // 非致命：env 读取失败时静默跳过
  }
}

/** 加载模型配置（DB 优先，空库回退 YAML；最后加载 DB 定价） */
export async function loadModelRegistry(deps: BootStepDeps): Promise<void> {
  await deps.run('模型配置', async () => {
    const { ModelRegistry } = await import('@modules/ai');
    const registry = ModelRegistry.getInstance();

    // 初始化 DB（创建 model_registry 表、从 YAML 种子）
    const { modelPricingService } = await import('@modules/ai').catch(() => {
      return {
        modelPricingService:
          null as unknown as import('@modules/ai').ModelPricingService,
      };
    });
    if (modelPricingService) {
      await modelPricingService.initialize();
      const hasDbData = await registry.loadModelsFromDb();
      if (!hasDbData) {
        // DB 为空（首次运行），YAML 作为兜底
        registry.loadDefaultModels();
        registry.loadUserConfigs();
      }
    } else {
      // DB 不可用，YAML 作为兜底
      registry.loadDefaultModels();
      registry.loadUserConfigs();
    }
    await registry.loadDbPricing();
  });
}

/**
 * 本机模型 provider 接入 + 官方价格同步（三者均**不阻塞**启动）。
 *
 * 返回 `void`：调用方不得 `await`（与原实现一致 —— 启动不被下载/网络探测拖住）。
 */
export function startLocalModelProviders(deps: BootStepDeps): void {
  const { logger } = deps;

  // T1.25.1: llama.cpp 集成（非阻塞启动；二进制缺失时后台下载，就绪后注册 provider）
  void (async () => {
    try {
      const { llamaCppServerManager } =
        await import('@modules/ai/local/llama/LlamaCppServerManager.js');
      const cfg = llamaCppServerManager.getConfig();
      if (!cfg.autoStart) {
        logger.info('llama.cpp autoStart=false，跳过自动启动');
        return;
      }
      if (!cfg.model) {
        logger.info('llama.cpp 未配置 GGUF 模型，跳过自动启动');
        return;
      }
      await llamaCppServerManager.start();
      const status = await llamaCppServerManager.getStatus();
      if (status.running) {
        const { ensureLlamaCppProviderRegistered } =
          await import('@modules/ai/local/llama/registerLlamaCppProvider.js');
        await ensureLlamaCppProviderRegistered();
      }
    } catch (err) {
      await handleError(err, { module: 'ai:llama', action: 'startup' });
    }
  })();

  // T1.25.2: Ollama 集成（非阻塞；服务可用时注册 provider 并同步本地真实模型）
  void (async () => {
    try {
      const { ensureOllamaProviderRegistered } =
        await import('@modules/ai/local/ollama/registerOllamaProvider.js');
      await ensureOllamaProviderRegistered();
    } catch (err) {
      await handleError(err, { module: 'ai:ollama', action: 'startup' });
    }
  })();

  // T1.25.3: 官方价格自动同步（非阻塞、幂等；仅更新已注册模型价格，不覆盖手工配置）
  void (async () => {
    try {
      const { applyOfficialPricing } =
        await import('@modules/ai/config/official-pricing.js');
      await applyOfficialPricing();
    } catch (err) {
      await handleError(err, {
        module: 'ai:pricing:official',
        action: 'startup-sync',
      });
    }
  })();
}
