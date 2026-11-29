/**
 * SmartRouter 初始化步骤（S0 搬运，2026-11-29）
 *
 * 原文位置：`main.ts` T1.8。
 * 依赖注入：`resolveDefaultTiers`（DB 档位默认值）仍由 `main.ts` 提供 —— 该 helper 属"读 DB
 * 选聊天模型"的独立逻辑，搬出会扩大 S0 的改动面；S1 之后再决定它归属。
 */
import { configManager } from '@openliri/infra/config';
import { setUserDataDirOverride } from '@openliri/infra/environment';

import { migrateSoulAndUserToConfigManager } from './preflight.js';
import type { BootStepDeps } from './bootStepTypes';

/** SmartRouter 档位默认值（DB 派生；空对象形态由调用方给出） */
export type DefaultTiers = Record<
  string,
  { model: string; providerHint: string }
>;

export interface SmartRouterStepDeps extends BootStepDeps {
  /** `main.ts#resolveDefaultTiersFromDb`（DB 优先的档位候选） */
  resolveDefaultTiers: () => Promise<DefaultTiers>;
}

/** 初始化 SmartRouter（含会话黏性存储、数据目录恢复、SOUL/USER 迁移、会话预热） */
export async function initializeSmartRouter(
  deps: SmartRouterStepDeps
): Promise<void> {
  const { run, logger } = deps;

  await run(
    'SmartRouter',
    async () => {
      const { SmartRouter } = await import('@modules/ai');
      const { providerRegistry } = await import('@modules/ai');

      // 从 DB 动态获取 tiers 默认值（替代空字符串）
      const dbTiers = await deps.resolveDefaultTiers();

      // 从 configManager 读取路由配置，若无则使用默认值
      const savedRouter = (configManager.getGlobalConfig().models?.router ??
        {}) as Partial<import('@modules/ai').RouterConfig>;
      const routerConfig: import('@modules/ai').RouterConfig = {
        enabled: savedRouter.enabled !== false,
        defaultTier: savedRouter.defaultTier || 'medium',
        sessionSticky: savedRouter.sessionSticky !== false,
        tiers: {
          simple: savedRouter.tiers?.simple ?? dbTiers.simple,
          medium: savedRouter.tiers?.medium ?? dbTiers.medium,
          complex: savedRouter.tiers?.complex ?? dbTiers.complex,
          reasoning: savedRouter.tiers?.reasoning ?? dbTiers.reasoning,
        },
        fallback: savedRouter.fallback,
        judge: savedRouter.judge,
        zeroUsageRetry: savedRouter.zeroUsageRetry,
        transientRetry: savedRouter.transientRetry,
        stats: savedRouter.stats,
      };

      // U7/§21.4（2026-10-06，用户裁定「接线」）：注入**会话黏性存储** —— 开启
      // `SmartRouter.decide()` 层 3（同会话命中即**跳过 LLM Judge**，复用上次档位）。
      // 唯一构造点 = `ai/router/SessionRouterStore.ts#getSessionRouterStore`；
      // 初始化失败 ⇒ 返回 null ⇒ 退回"每轮 Judge"（= 接线前行为，不影响正确性）。
      // 用户显式配置的任务分工**不受影响**（`resolveModelRoute` 先查用户显式配置，
      // 见 `ai/router/resolveModelRoute.ts:52-101`）；可由 `models.router.sessionSticky:false` 关闭。
      const { getSessionRouterStore } =
        await import('../ai/router/SessionRouterStore.js');
      const sessionStore = await getSessionRouterStore();

      const smartRouter = new SmartRouter({
        config: routerConfig,
        providerRegistry,
        ...(sessionStore ? { sessionStore } : {}),
      });

      // 注入 CoreAPIImpl 全局单例
      const { getCoreAPI } = await import('@modules/runtime/api/CoreAPIImpl');
      getCoreAPI().setSmartRouter(smartRouter);

      // 从 ConfigManager 或 settings.json 恢复用户自定义数据目录
      const { loadUserSettings } =
        await import('@openliri/infra/config/settings/userSettings');

      // 优先读取 ConfigManager（新），fallback settings.json（旧，自动迁移）
      let dataDirectory = configManager.getConfigValue(
        'system.dataDirectory'
      ) as string | undefined;
      if (!dataDirectory) {
        const settings = loadUserSettings();
        dataDirectory = settings.dataDirectory as string | undefined;
        // 自动迁移：settings.json → ConfigManager
        if (
          dataDirectory &&
          typeof dataDirectory === 'string' &&
          dataDirectory.trim()
        ) {
          configManager.setConfigValue(
            'system.dataDirectory',
            dataDirectory.trim()
          );
        }
      }
      if (
        dataDirectory &&
        typeof dataDirectory === 'string' &&
        dataDirectory.trim()
      ) {
        setUserDataDirOverride(dataDirectory.trim());
        logger.info(`用户数据目录已从设置恢复: ${dataDirectory}`);
      }

      // Phase 2.2: SOUL.md / USER.md → ConfigManager 自动迁移
      await migrateSoulAndUserToConfigManager(configManager);

      // 预热：确保会话从磁盘加载，HTTP handler 首次请求即可返回
      await getCoreAPI().ensureSessionsLoaded();
    },
    { fallbackMsg: '使用静态路由' }
  );
}
