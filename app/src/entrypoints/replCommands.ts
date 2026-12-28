/**
 * REPL 辅助命令与执行入口（P2 切片 36 / issue #1763 自 repl.ts 抽出）
 *
 * 不反向 import repl.ts，`launchRepl` 保留在 repl.ts 并从此处引用。
 */
import { createInterface } from 'readline';
import chalk from 'chalk';
import { commandExecutor } from '../commands/executor/index.js';
import type { CommandContext, CommandResult } from '../commands/types/index.js';
import type { ChatManager } from '../chat/ChatManager.js';
import { getToolManager } from '@modules/tools';
import { getLogger } from '@openliri/infra/monitoring/logs/Logger';
import { getUIEnhancer } from '../ui/UIEnhancer.js';
import { profileCheckpoint } from '@openliri/infra/performance/StartupProfiler';
import { getCoreAPI } from '../runtime/api/CoreAPIImpl.js';
import { configManager } from '@openliri/infra/config';
import { modelRouter } from '@modules/ai';
import { SubAgentManager } from '@modules/subagent/SubAgentManager';
import { SubAgentFactory } from '@modules/subagent/SubAgentFactory';
import { handleError } from '@openliri/infra/error';
import { LOCAL_HTTP_HOST } from '@openliri/kernel';

const logger = getLogger('repl:commands');

/**
 * REPL配置接口
 *
 * 预启动 HTTP 服务：主入口 (main.ts) 可在启动 REPL 循环前先启动 HTTP 服务，
 * 使前端在终端引导阻塞时也能连接。传入 preStartedHttp 后 REPL 跳过 HTTP 启动。
 */
export async function startHTTPServer(
  port: number,
  host: string = LOCAL_HTTP_HOST
): Promise<
  import('@modules/infrastructure/http/LocalHTTPService').LocalHTTPService
> {
  process.stderr.write(
    `DEBUG: startHTTPServer 开始, port=${port}, host=${host}\n`
  );
  const { LocalHTTPService } =
    await import('@modules/infrastructure/http/LocalHTTPService');
  const service = new LocalHTTPService({ host, port });
  await service.start();
  process.stderr.write('DEBUG: startHTTPServer 完成, HTTP 服务已启动\n');
  return service;
}

/**
 * REPL配置接口
 */
export interface REPLConfig {
  prompt?: string;
  welcomeMessage?: string;
  exitCommand?: string;
  httpPort?: number;
  useLegacyRepl?: boolean;
  /** 已预先启动的 HTTP 服务实例（避免重复启动） */
  preStartedHttp?: import('@modules/infrastructure/http/LocalHTTPService').LocalHTTPService;
  /** 场景信任级别（chat/work/development），CLI --trust-level 参数传入 */
  trustLevel?: string;
}

/**
 * 默认REPL配置
 */
export const DEFAULT_CONFIG: REPLConfig = {
  prompt: '\u{1F4AC} ',
  welcomeMessage: chalk.cyan('欢迎使用 Liri - AI Agent'),
  exitCommand: 'exit',
};

/**
 * 初始化聊天管理器
 * 通过 CoreAPIImpl 获取共享 ChatManager，避免重复创建
 *
 * Provider 初始化策略（数出同源）:
 *   1. 优先从 DB 同步 Provider 到 ProviderRegistry（用户通过 UI/CLI 配置的 Provider）
 *   2. DB 中无 deepseek 时，从环境变量回退创建（兼容旧配置）
 *   3. DB 中的 Ollama 等 Provider 通过 syncDBProvidersToRegistry 自动注册
 */
export async function initializeChatManager(): Promise<ChatManager> {
  // D-227（2026-10-02，B12 `runtime -> app` 收口）：组合根注入 CoreAPIImpl 的 app 层能力包。
  // ⚠️ 本函数是 REPL / 单次执行（--print）/ 管道（--pipe）等入口取用 ChatManager 的**公共漏斗**，
  // 而 `--print`/`--pipe` 由 `main.ts#launch()/launchREPL` 分发（**不走** `launch()→init()` 的注册路径）
  // ⇒ 在此补一次注册（幂等；`CoreAPIImpl` 对注入包懒解析）。
  // （2026-10-02 D-229 订正：原文写「经 `entrypoints/cli.tsx` 直接分发」**有误** —— 该文件经取证为死代码，已删除。）
  const { registerCoreApiAppDeps } =
    await import('@modules/bootstrap/pipeline/BootPipelineIntegrator.js');
  await registerCoreApiAppDeps();

  const coreAPI = getCoreAPI();
  const chatManager = coreAPI.getChatManager();

  const toolManager = getToolManager();
  toolManager.loadBuiltinTools();

  // 从 DB 同步所有活跃 Provider 到运行时
  // CoreAPIImpl 在首次 chat/chatStream 调用时自动延迟初始化 LLM 客户端
  const { syncDBProvidersToRegistry } =
    await import('../ai/providers/ProviderSyncService.js');
  await syncDBProvidersToRegistry();

  // 初始化子Agent管理器并注入ChatManager
  try {
    const subAgentFactory = new SubAgentFactory();
    const subAgentManager = new SubAgentManager(subAgentFactory);
    chatManager.setSubAgentManager(subAgentManager);
    logger.info('SubAgentManager initialized and injected into ChatManager');
  } catch (error) {
    await handleError(error, { module: 'repl', action: 'subAgentInit' });
    logger.warn(
      'SubAgentManager initialization failed, continuing without it',
      { error: String(error) }
    );
  }

  return chatManager;
}

/**
 * 单次执行模式
 * 执行单个命令或对话后退出
 */
export async function executeOnce(
  command: string,
  args: string
): Promise<void> {
  profileCheckpoint('execute_once_start');
  try {
    if (command.startsWith('/')) {
      const parts = command.split(' ');
      const commandName = parts[0].replace(/^\//, '');
      const finalArgs = args || parts.slice(1).join(' ');

      const chatManager = await initializeChatManager();
      const context: CommandContext = {
        sessionId: `once-${Date.now()}`,
        chatManager,
      };

      profileCheckpoint('execute_once_command_start');
      const result = await commandExecutor.execute(
        commandName + ' ' + finalArgs,
        context
      );
      profileCheckpoint('execute_once_command_end');
      if (result.success) {
        if (result.message) console.log(result.message);
        else if (result.value) console.log(result.value);
        else if (result.data) console.log(JSON.stringify(result.data, null, 2));
        else console.log(JSON.stringify(result));
      } else {
        logger.warn('命令执行失败', { error: result.error });
        console.error(chalk.red(result.error || '命令执行失败'));
      }
    } else {
      profileCheckpoint('execute_once_initialize_chat_start');
      const chatManager = await initializeChatManager();
      profileCheckpoint('execute_once_initialize_chat_end');

      let sessionId = 'once-session';
      try {
        const sessions = chatManager.getSessions();
        if (sessions.length > 0) {
          sessionId = sessions[0].id;
        }
      } catch (err) {
        handleError(err, { module: 'entrypoints:repl', action: 'getSessions' });
      } // @ignore-catch: 会话查询失败，后续 sendMessage 会重试

      profileCheckpoint('execute_once_send_message_start');
      const response = await chatManager.sendMessage(command + ' ' + args, {
        sessionId: sessionId,
      });
      profileCheckpoint('execute_once_send_message_end');

      if (response.content) {
        console.log(chalk.white(response.content));
      }
    }
  } catch (error) {
    await handleError(error, { module: 'repl', action: 'executeOnce' });
    console.error(
      chalk.red('错误:'),
      error instanceof Error ? error.message : String(error)
    );
    process.exit(1);
  } finally {
    profileCheckpoint('execute_once_end');
  }
}

/**
 * 管道模式
 * 从标准输入读取命令并执行
 */
export async function executeFromPipe(): Promise<void> {
  profileCheckpoint('execute_from_pipe_start');
  const rl = createInterface({
    input: process.stdin,
    output: process.stdout,
  });

  profileCheckpoint('execute_from_pipe_initialize_chat_start');
  const chatManager = await initializeChatManager();
  profileCheckpoint('execute_from_pipe_initialize_chat_end');

  try {
    for await (const line of rl) {
      const trimmedLine = line.trim();
      if (!trimmedLine) continue;

      if (trimmedLine.startsWith('/')) {
        const parts = trimmedLine.slice(1).split(' ');
        const commandName = parts[0];
        const args = parts.slice(1).join(' ');

        const context: CommandContext = {
          sessionId: `pipe-${Date.now()}`,
          chatManager,
        };

        profileCheckpoint('execute_from_pipe_command_start');
        const result = await commandExecutor.execute(
          commandName + ' ' + args,
          context
        );
        profileCheckpoint('execute_from_pipe_command_end');

        if (result.success) {
          if (result.message) {
            console.log('\n' + result.message);
          } else if (result.value) {
            console.log('\n' + result.value);
          } else if (result.data) {
            console.log('\n' + JSON.stringify(result.data, null, 2));
          }
        } else {
          logger.warn('命令执行失败（交互模式）', { error: result.error });
          console.error(chalk.red(result.error || '命令执行失败'));
          if (result.error?.includes('Command not found')) {
            console.log(chalk.cyan('提示: 使用 /help 查看可用命令'));
          }
        }
      } else {
        try {
          profileCheckpoint('execute_from_pipe_send_message_start');
          const response = await chatManager.sendMessage(trimmedLine, {
            sessionId: 'pipe-session',
          });
          profileCheckpoint('execute_from_pipe_send_message_end');

          if (response.content) {
            console.log(chalk.white(response.content));
          }
        } catch (error) {
          await handleError(error, { module: 'repl', action: 'pipeSend' });
          console.error(
            chalk.red('处理失败:'),
            error instanceof Error ? error.message : String(error)
          );
        }
      }
    }
  } catch (error) {
    await handleError(error, { module: 'repl', action: 'pipeOuter' });
    console.error(
      chalk.red('错误:'),
      error instanceof Error ? error.message : String(error)
    );
    process.exit(1);
  } finally {
    rl.close();
    profileCheckpoint('execute_from_pipe_end');
  }
}

// ── REPL 点命令与命令结果输出（原为行处理器内联段，逐字外移） ─────────────

type ReplUi = ReturnType<typeof getUIEnhancer>;

/** `.scene` 需要的配置读写面（默认取全局 configManager；Proxy 单例不便打桩，故留注入点） */
export type SceneConfigPort = {
  getConfigValue<T = unknown>(key: string): T | undefined;
  setConfigValue<T = unknown>(key: string, value: T): void;
};

/** `.model` 需要的模型读写面（同上） */
export type ModelRouterPort = {
  getCurrentModel(): string | null;
  setCurrentModel(model: string): Promise<void>;
};

/**
 * `.scene` 点命令：查看 / 切换默认信任级别。
 * 无参数 ⇒ 显示当前场景与用法；非法级别 ⇒ 报错并列出可选值。
 */
export function handleSceneCommand(
  line: string,
  ui: ReplUi,
  config: SceneConfigPort = configManager
): void {
  const sceneName = line.startsWith('.scene ') ? line.slice(7).trim() : '';
  if (!sceneName) {
    const current = config.getConfigValue<{
      defaultTrustLevel?: string;
    }>('permission')?.defaultTrustLevel;
    const label =
      current === 'chat'
        ? '聊天'
        : current === 'work'
          ? '工作'
          : current === 'development'
            ? '开发'
            : '未设置';
    ui.showInfo(`当前场景: ${label}${current ? ` (${current})` : ''}`);
    ui.showInfo('使用 /scene <chat|work|development> 切换场景');
    return;
  }

  const validLevels = ['chat', 'work', 'development'] as const;
  if (!validLevels.includes(sceneName as (typeof validLevels)[number])) {
    ui.showError(`无效场景: ${sceneName}。可选: chat, work, development`);
    return;
  }

  const currentConfig =
    config.getConfigValue<Record<string, unknown>>('permission') || {};
  config.setConfigValue('permission', {
    ...currentConfig,
    defaultTrustLevel: sceneName,
  });
  const label =
    sceneName === 'chat' ? '聊天' : sceneName === 'work' ? '工作' : '开发';
  ui.showSuccess(`场景已切换至: ${label} (${sceneName})`);
}

/**
 * `.model` 点命令：查看 / 切换模型。
 * 切换时把模型名转换为 UUID 存储以保持 DB 一致性；查找失败则原样保存模型名。
 */
export async function handleModelCommand(
  line: string,
  ui: ReplUi,
  router: ModelRouterPort = modelRouter
): Promise<void> {
  const modelName = line.slice(7).trim();
  if (!modelName) {
    ui.showInfo(`当前模型: ${router.getCurrentModel() || '(未设置)'}`);
    return;
  }

  // 将模型名转换为 UUID 存储，保持 DB 一致性
  try {
    const { modelPricingService } =
      await import('../ai/models/ModelPricingService');
    await modelPricingService.initialize();
    const record = await modelPricingService.getPricing(modelName);
    const modelId = record?.id || modelName;
    await router.setCurrentModel(modelId);
  } catch (err) {
    // @ignore-catch: 模型查找失败，使用原始模型名
    await router.setCurrentModel(modelName);
  }
  ui.showSuccess(`模型已切换至: ${modelName}，重启对话后生效`);
}

/** 斜杠命令结果输出：成功按 message / value / data 依次降级打印，失败给具体提示 */
export function reportCommandResult(result: CommandResult, ui: ReplUi): void {
  if (result.success) {
    if (result.message) {
      console.log('\n' + chalk.yellow('⚙️ System: ') + result.message);
    } else if (result.value) {
      console.log('\n' + chalk.yellow('⚙️ System: ') + result.value);
    } else if (result.data) {
      console.log(
        '\n' +
          chalk.yellow('⚙️ System: ') +
          JSON.stringify(result.data, null, 2)
      );
    }
    return;
  }

  ui.showError(result.error || '命令执行失败');
  // 提供更具体的错误提示
  if (result.error?.includes('Command not found')) {
    ui.showInfo('提示: 使用 /help 查看可用命令');
  }
}
