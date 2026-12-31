/**
 * DSH 兼容启动装配（entry 层，feature-flagged 默认关闭）：
 * 把嵌入 DSH 运行时内未修改 Host 插件贡献的工具/技能注册进 Liri 工具面/技能面。
 * 工具仍走 Liri 既有 ToolRegistry 风险分档与审批链（适配器默认分档 write）。
 */

// @ts-ignore
import * as gracefulShutdownModule from '@openliri/infra/utils/gracefulShutdown';
import { handleError } from '@openliri/infra/error';
import { getLogger } from '@openliri/infra/monitoring';
import {
  collectDshProviderEnv,
  createLiriDshTools,
  loadDshSkills,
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

async function buildProviderEnv(): Promise<Record<string, string>> {
  if (process.env['LIRI_DSH_COMPAT_INJECT_PROVIDER_KEYS'] === 'false') {
    return {};
  }
  try {
    const { ModelRegistry } = await import('@modules/ai');
    const registry = ModelRegistry.getInstance();
    const env = collectDshProviderEnv((providerId) =>
      registry.getProviderConfig(providerId)
    );
    if (Object.keys(env).length > 0) {
      logger.info('向嵌入 DSH 注入模型 Provider 环境变量', {
        envNames: Object.keys(env),
      });
    }
    return env;
  } catch (error) {
    logger.warning('读取 Liri Provider 凭据失败（跳过注入）', {
      error: error instanceof Error ? error.message : String(error),
    });
    return {};
  }
}

export async function startDshCompatBridge(): Promise<void> {
  if (process.env['LIRI_DSH_COMPAT_ENABLED'] !== 'true') return;
  try {
    const { ensureDshCompatBridge } =
      await import('@modules/runtime/dshCompatRuntime');
    const providerEnv = await buildProviderEnv();
    const handle = await ensureDshCompatBridge({ env: providerEnv });
    const snapshot = await handle.client.snapshot();
    const tools = createLiriDshTools(snapshot.tools, handle.client);
    if (tools.length > 0) {
      const { globalToolManager } = await import('../tools/index.js');
      for (const tool of tools) {
        globalToolManager.registerTool(tool);
      }
      registeredToolNames = tools.map((tool) => tool.name);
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
  } catch (error) {
    void handleError(error, {
      module: 'entrypoints:dshCompat',
      action: 'startDshCompatBridge',
    });
  }
}
