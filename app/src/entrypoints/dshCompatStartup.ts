/**
 * DSH 兼容启动装配（entry 层，默认内建懒启动）：
 * 未设置 `LIRI_DSH_COMPAT_ENABLED` 时仅注册懒启动器（首次打开面板触发）；
 * `=true` 启动即装配；`=false` 关闭。
 * 把嵌入 DSH 运行时内未修改 Host 插件贡献的工具/技能注册进 Liri 工具面/技能面。
 * 工具仍走 Liri 既有 ToolRegistry 风险分档与审批链（适配器默认分档 write）。
 */

// @ts-ignore
import * as gracefulShutdownModule from '@openliri/infra/utils/gracefulShutdown';
import { handleError } from '@openliri/infra/error';
import { getLogger } from '@openliri/infra/monitoring';
import {
  LIRI_CATALOG_PROVIDER_ROUTES,
  buildCatalogProviderPatch,
  buildCustomProviderPatch,
  collectDshProviderEnv,
  combineProviderPatches,
  createLiriDshCommandTool,
  createLiriDshTools,
  findDshProviderEnvName,
  loadDshSkills,
  type DshCatalogProviderInput,
  type LiriCustomProviderInput,
} from '@openliri/dsh-compat';

const { registerShutdownHandler } = gracefulShutdownModule as unknown as {
  registerShutdownHandler: (handler: () => void) => void;
};

const logger = getLogger('entrypoints:dshCompat');

let registeredToolNames: string[] = [];
let registeredSkillNames: string[] = [];
let shutdownRegistered = false;

async function shutdownDshCompatBridge(): Promise<void> {
  const toolNames = registeredToolNames;
  const skillNames = registeredSkillNames;
  registeredToolNames = [];
  registeredSkillNames = [];
  try {
    if (toolNames.length > 0) {
      const { globalToolManager } = await import('../tools/index.js');
      for (const name of toolNames) {
        globalToolManager.unregisterTool(name);
      }
    }
    if (skillNames.length > 0) {
      const { skillRegistry } = await import('@modules/skills');
      for (const name of skillNames) {
        skillRegistry.unregister(name);
      }
    }
  } catch (error) {
    void handleError(error, {
      module: 'entrypoints:dshCompat',
      action: 'unregisterDshCompatCapabilities',
    });
  } finally {
    try {
      const { stopDshCompatBridge } =
        await import('@modules/runtime/dshCompatRuntime');
      await stopDshCompatBridge();
    } catch (error) {
      void handleError(error, {
        module: 'entrypoints:dshCompat',
        action: 'stopDshCompatBridge',
      });
    }
  }
}

interface DshProviderSetup {
  env: Record<string, string>;
  providerPatch?: string;
}

function normalizeProviderHeaders(rawHeaders: unknown): Record<string, string> {
  const headers: Record<string, string> = {};
  if (rawHeaders && typeof rawHeaders === 'object') {
    for (const [key, value] of Object.entries(rawHeaders)) {
      if (typeof value === 'string') headers[key] = value;
    }
  }
  return headers;
}

function buildCatalogProviderInput(
  record: { id: string; name: string; providerType: string; baseUrl: string },
  config: { apiKey?: string; baseUrl?: string; headers?: unknown },
  env: Record<string, string>,
  spec: { routeId: string; includeBaseUrl: boolean }
): DshCatalogProviderInput {
  const envName = findDshProviderEnvName(record.providerType);
  const apiKey = config.apiKey?.trim();
  if (apiKey && envName && !env[envName] && !process.env[envName]?.trim()) {
    env[envName] = apiKey;
  }
  const headers = normalizeProviderHeaders(config.headers);
  const hasCredential = Boolean(
    envName && (apiKey || env[envName] || process.env[envName]?.trim())
  );
  const baseUrl = config.baseUrl || record.baseUrl;
  return {
    id: record.id,
    name: record.name,
    routeId: spec.routeId,
    ...(hasCredential && envName ? { envName } : {}),
    ...(spec.includeBaseUrl && baseUrl ? { baseUrl } : {}),
    ...(Object.keys(headers).length > 0 ? { headers } : {}),
  };
}

async function buildDshProviderSetup(): Promise<DshProviderSetup> {
  if (process.env['LIRI_DSH_COMPAT_INJECT_PROVIDER_KEYS'] === 'false') {
    return { env: {} };
  }
  const env: Record<string, string> = {};
  let providerPatch: string | undefined;
  try {
    const ai = await import('@modules/ai');
    const registry = ai.ModelRegistry.getInstance();
    Object.assign(
      env,
      collectDshProviderEnv((providerId) =>
        registry.getProviderConfig(providerId)
      )
    );
    try {
      const records = await ai
        .getProviderManager()
        .listProviders({ isActive: true });
      const inputs: LiriCustomProviderInput[] = [];
      const catalogInputs: DshCatalogProviderInput[] = [];
      const seenCatalogTypes = new Set<string>();
      const autoRouteProviderTypes: readonly string[] = [
        'custom',
        'ollama',
        'llamacpp',
      ];
      for (const record of records) {
        const catalogSpec = LIRI_CATALOG_PROVIDER_ROUTES[record.providerType];
        if (catalogSpec) {
          if (seenCatalogTypes.has(record.providerType)) {
            logger.warning(
              '重复的 Liri 特殊 Provider 类型，仅首个生成 DSH 路由',
              {
                providerType: record.providerType,
                providerId: record.id,
              }
            );
            continue;
          }
          try {
            const config = ai.recordToConfig(record);
            catalogInputs.push(
              buildCatalogProviderInput(record, config, env, catalogSpec)
            );
            seenCatalogTypes.add(record.providerType);
          } catch (error) {
            logger.warning('跳过无法解析凭据的 Liri 特殊 Provider', {
              providerId: record.id,
              providerType: record.providerType,
              error: error instanceof Error ? error.message : String(error),
            });
          }
          continue;
        }
        if (!autoRouteProviderTypes.includes(record.providerType)) continue;
        try {
          const config = ai.recordToConfig(record);
          const models = (
            await ai.modelPricingService.getModelsByProviderId(record.id)
          )
            .filter(
              (model) =>
                model.enabled &&
                typeof model.modelId === 'string' &&
                model.modelId.trim().length > 0
            )
            .map((model) => model.modelId);
          const headers = normalizeProviderHeaders(config.headers);
          inputs.push({
            id: record.id,
            name: record.name,
            baseUrl: config.baseUrl || record.baseUrl,
            ...(config.apiKey ? { apiKey: config.apiKey } : {}),
            ...(Object.keys(headers).length > 0 ? { headers } : {}),
            models,
          });
        } catch (error) {
          logger.warning('跳过无法解析凭据的 Liri 自定义 Provider', {
            providerId: record.id,
            error: error instanceof Error ? error.message : String(error),
          });
        }
      }
      const built = buildCustomProviderPatch(inputs);
      Object.assign(env, built.env);
      const catalogBuilt = buildCatalogProviderPatch(catalogInputs);
      const combinedPatch = combineProviderPatches(
        built.patchYaml,
        catalogBuilt.patchYaml
      );
      if (combinedPatch) providerPatch = combinedPatch;
      if (built.providers.length > 0) {
        logger.info('生成 DSH 自定义 Provider 覆盖层', {
          providers: built.providers.map((provider) => ({
            routeKey: provider.routeKey,
            modelCount: provider.modelCount,
          })),
        });
      }
      if (built.skipped.length > 0) {
        logger.warning('部分 Liri 自定义 Provider 未生成 DSH 路由', {
          skipped: built.skipped,
        });
      }
      if (catalogBuilt.providers.length > 0) {
        logger.info('生成 DSH 特殊 Provider 覆盖层', {
          providers: catalogBuilt.providers.map((provider) => ({
            routeId: provider.routeId,
            envName: provider.envName,
          })),
        });
      }
      if (catalogBuilt.skipped.length > 0) {
        logger.warning('部分 Liri 特殊 Provider 未生成 DSH 路由', {
          skipped: catalogBuilt.skipped,
        });
      }
    } catch (error) {
      logger.warning('读取 Liri 自定义 Provider 失败（跳过生成）', {
        error: error instanceof Error ? error.message : String(error),
      });
    }
    if (Object.keys(env).length > 0) {
      logger.info('向嵌入 DSH 注入模型 Provider 环境变量', {
        envNames: Object.keys(env),
      });
    }
  } catch (error) {
    logger.warning('读取 Liri Provider 凭据失败（跳过注入）', {
      error: error instanceof Error ? error.message : String(error),
    });
  }
  return { env, ...(providerPatch ? { providerPatch } : {}) };
}

let startupPromise: Promise<void> | null = null;

async function runDshCompatStartup(options: { lazy?: boolean }): Promise<void> {
  const { ensureDshCompatBridge } =
    await import('@modules/runtime/dshCompatRuntime');
  const providerSetup = await buildDshProviderSetup();
  const handle = await ensureDshCompatBridge({
    env: providerSetup.env,
    ...(providerSetup.providerPatch
      ? { providerPatch: providerSetup.providerPatch }
      : {}),
    ...(options.lazy
      ? {
          autoProvision:
            process.env['LIRI_DSH_COMPAT_AUTO_PROVISION'] !== 'false',
        }
      : {}),
  });
  const snapshot = await handle.client.snapshot();
  const tools = createLiriDshTools(snapshot.tools, handle.client);
  const exposeCommandTool =
    process.env['LIRI_DSH_COMPAT_EXPOSE_COMMAND_TOOL'] === 'true';
  const commandTool = exposeCommandTool
    ? createLiriDshCommandTool(handle.client)
    : null;
  if (commandTool && tools.some((tool) => tool.name === commandTool.name)) {
    logger.warning('DSH 命令工具名与已桥接工具冲突，跳过注册', {
      toolName: commandTool.name,
    });
  }
  const allTools = commandTool ? [...tools, commandTool] : tools;
  if (allTools.length > 0) {
    const { globalToolManager } = await import('../tools/index.js');
    for (const tool of allTools) {
      if (
        commandTool &&
        tool.name === commandTool.name &&
        tools.some((existing) => existing.name === tool.name)
      ) {
        continue;
      }
      globalToolManager.registerTool(tool);
    }
    registeredToolNames = allTools
      .filter(
        (tool) =>
          !(
            commandTool &&
            tool.name === commandTool.name &&
            tools.some((existing) => existing.name === tool.name)
          )
      )
      .map((tool) => tool.name);
  }
  const { skills, warnings } = await loadDshSkills(handle.client);
  if (skills.length > 0) {
    const { skillRegistry, SkillSource, SkillLoadMethod } =
      await import('@modules/skills');
    for (const skill of skills) {
      if (skillRegistry.has(skill.name)) {
        logger.warning('跳过与现有 Liri 技能同名的 DSH 技能', {
          skillName: skill.name,
        });
        continue;
      }
      skillRegistry.register({
        name: skill.name,
        description: skill.description,
        source: SkillSource.THIRD_PARTY,
        loadMethod: SkillLoadMethod.ADAPTER,
        loadedFrom: 'dsh',
        userInvocable: true,
        ...(skill.whenToUse !== undefined
          ? { whenToUse: skill.whenToUse }
          : {}),
        impl: {
          kind: 'prompt',
          getPromptForCommand: async () => [
            { type: 'text', text: skill.content },
          ],
        },
      });
      registeredSkillNames.push(skill.name);
    }
  }
  if (!shutdownRegistered) {
    registerShutdownHandler(() => {
      void shutdownDshCompatBridge();
    });
    shutdownRegistered = true;
  }
  logger.info('DSH 兼容桥接已装配', {
    tools: registeredToolNames.length,
    skills: registeredSkillNames.length,
    warnings: warnings.length + (snapshot.warnings?.length ?? 0),
  });
}

export async function startDshCompatBridge(
  options: { lazy?: boolean } = {}
): Promise<void> {
  const flag = process.env['LIRI_DSH_COMPAT_ENABLED']?.trim().toLowerCase();
  if (flag === 'false') return;
  try {
    const { registerDshCompatLazyStarter } =
      await import('@modules/runtime/dshCompatRuntime');
    registerDshCompatLazyStarter(() => startDshCompatBridge({ lazy: true }));
    if (!options.lazy && flag !== 'true') {
      logger.info('DSH 兼容面板已内置（按需启动）');
      return;
    }
    if (startupPromise) return startupPromise;
    const run = runDshCompatStartup(options);
    startupPromise = run;
    try {
      await run;
    } catch (error) {
      if (startupPromise === run) startupPromise = null;
      throw error;
    }
  } catch (error) {
    if (options.lazy) throw error;
    void handleError(error, {
      module: 'entrypoints:dshCompat',
      action: 'startDshCompatBridge',
    });
  }
}
