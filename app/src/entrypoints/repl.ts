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
 * 交互式REPL模式
 * 提供交互式命令行界面
 */

import { createInterface } from 'readline';
import chalk from 'chalk';
import { commandExecutor } from '../commands/executor/index.js';
import type { CommandContext, CommandResult } from '../commands/types/index.js';
import type { ChatManager } from '../chat/ChatManager.js';
import { providerRegistry } from '@modules/ai';
import { getToolManager } from '@modules/tools';
import { getLogger } from '@openliri/infra/monitoring/logs/Logger';
import { historyManager } from '@openliri/infra/utils/history';
import { commandRegistry } from '../commands/registry/index.js';
import { getUIEnhancer } from '../ui/UIEnhancer.js';
import { profileCheckpoint } from '@openliri/infra/performance/StartupProfiler';
import { getStartupChainProfiler } from '../bootstrap/StartupChainProfiler.js';
import { getCoreAPI } from '../runtime/api/CoreAPIImpl.js';
import { getConfig, configManager } from '@openliri/infra/config';
import { modelRouter } from '@modules/ai';
import { resolveModelRoute, RouteKey } from '@modules/ai';
import { SubAgentManager } from '@modules/subagent/SubAgentManager';
import { SubAgentFactory } from '@modules/subagent/SubAgentFactory';
import { isOfflineMode } from './shared-state.js';
import { channelRegistry } from '@modules/channels/index.js';
import { channelBootstrapper } from '@modules/channels';
import { handleError } from '@openliri/infra/error';
import { LOCAL_HTTP_HOST } from '@openliri/kernel';

import {
  DEFAULT_CONFIG,
  initializeChatManager,
  executeOnce,
  executeFromPipe,
  handleSceneCommand,
  handleModelCommand,
  reportCommandResult,
} from './replCommands';
import type { REPLConfig } from './replCommands';
export {
  startHTTPServer,
  initializeChatManager,
  executeOnce,
  executeFromPipe,
  handleSceneCommand,
  handleModelCommand,
  reportCommandResult,
} from './replCommands';
export type {
  REPLConfig,
  SceneConfigPort,
  ModelRouterPort,
} from './replCommands';

const logger = getLogger('repl');

/**
 * 启动REPL模式
 */
export async function launchRepl(
  config: REPLConfig = DEFAULT_CONFIG
): Promise<void> {
  process.stderr.write('DEBUG: launchRepl 被调用\n');
  profileCheckpoint('repl_launch_start');
  getStartupChainProfiler().markPhaseStart('first_response');
  const finalConfig = { ...DEFAULT_CONFIG, ...config };
  const ui = getUIEnhancer();

  // 显示欢迎消息
  ui.showTitle('Liri - AI Agent');

  if (isOfflineMode) {
    ui.showInfo('我是您的 AI 个人助手。当前为离线模式，AI 对话暂不可用。');
    console.log();
    ui.showSuccess('新用户起步:');
    ui.showInfo('  • "/onboard" — 3 步配置向导（推荐）');
    ui.showInfo('  • "/demo" — 预览对话效果');
    ui.showInfo('  • "/channel list" — 管理消息通道（QQ/Telegram等）');
    ui.showInfo('  • "/help" — 查看所有命令');
    ui.showInfo('  • "exit" — 退出');
  } else {
    ui.showInfo('我是您的 AI 个人助手，可以直接用自然语言与我对话。');
    console.log();
    ui.showSuccess('试试看:');
    ui.showInfo('  • 直接输入问题开始对话');
    ui.showInfo('  • "/channel list" — 管理消息通道（QQ/Telegram等）');
    ui.showInfo('  • "/help" — 查看所有命令');
    ui.showInfo('  • "/onboard" — 重新运行配置向导');
    ui.showInfo('  • "exit" — 退出');
  }

  // 根据离线/在线状态设置提示符
  if (isOfflineMode) {
    finalConfig.prompt = '\u{1F50C} [离线] ';
  }

  // 启动 LocalHTTPService（如果配置了 httpPort，或使用预启动实例）
  let localHTTPService:
    | import('@modules/infrastructure/http/LocalHTTPService').LocalHTTPService
    | null = null;
  if (finalConfig.preStartedHttp) {
    localHTTPService = finalConfig.preStartedHttp;
    ui.showInfo(
      `HTTP API 服务已在运行: http://${LOCAL_HTTP_HOST}:${finalConfig.httpPort}`
    );
  } else if (finalConfig.httpPort) {
    try {
      profileCheckpoint('repl_http_service_start');
      const { LocalHTTPService } =
        await import('@modules/infrastructure/http/LocalHTTPService');
      localHTTPService = new LocalHTTPService({
        host: LOCAL_HTTP_HOST,
        port: finalConfig.httpPort,
      });
      await localHTTPService.start();
      ui.showInfo(
        `HTTP API 服务已启动: http://${LOCAL_HTTP_HOST}:${finalConfig.httpPort}`
      );
      profileCheckpoint('repl_http_service_end');
    } catch (error) {
      await handleError(error, { module: 'repl', action: 'httpStart' });
      ui.showWarning(
        `HTTP API 服务启动失败: ${error instanceof Error ? error.message : String(error)}`
      );
    }
  }

  // 记录系统信息到日志
  logger.info('REPL 系统信息', {
    nodeVersion: process.version,
    platform: process.platform,
    arch: process.arch,
    cwd: process.cwd(),
  });

  // 启动检查（仅关键警告显示到控制台）
  try {
    profileCheckpoint('repl_startup_checks_start');
    // 数出同源：DB 是 API Key 的唯一事实来源
    const { getProviderManager } =
      await import('../ai/providers/ProviderManager.js');
    const providerManager = getProviderManager();
    const dbProviders = await providerManager.listProviders({ isActive: true });
    const hasApiKey = dbProviders.some((p) => !!p.apiKey);
    if (isOfflineMode || !hasApiKey) {
      ui.showWarning('AI 对话功能不可用：未检测到有效的 API 密钥');
      ui.showInfo(
        '请在模型管理 → 供应商中添加 API 密钥，或运行 /onboard 启动配置向导'
      );
    }

    const commandCount = commandRegistry.getCommandCount();
    logger.info('REPL 启动检查', { isOfflineMode, commandCount });
    profileCheckpoint('repl_startup_checks_end');
  } catch (error) {
    await handleError(error, { module: 'repl', action: 'startupCheck' });
    ui.showWarning(
      `启动检查失败: ${error instanceof Error ? error.message : String(error)}`
    );
  }

  // 检测通道状态，提示未连接的通道
  try {
    const registeredChannels = channelRegistry.getAll();
    const availableChannels = [
      'qq',
      'telegram',
      'dingtalk',
      'feishu',
      'wechat',
      'wecom',
      'discord',
      'slack',
      'line',
      'irc',
      'nostr',
      'email',
      'sms',
      'webhook',
      'googlechat',
      'msteams',
      'zalo',
      'yuanbao',
      'whatsapp',
      'signal',
      'matrix',
      'facebook',
      'twitter',
      'claude',
    ];
    const unconnectedChannels: string[] = [];
    for (const channelType of availableChannels) {
      const factory = channelBootstrapper.getPluginFactory(channelType);
      if (factory) {
        const isRegistered = registeredChannels.some(
          (rc: { type: string }) => rc.type === channelType
        );
        if (!isRegistered) {
          unconnectedChannels.push(channelType);
        }
      }
    }
    const connectedCount = registeredChannels.length;
    const factoryCount = availableChannels.filter((t) =>
      channelBootstrapper.getPluginFactory(t)
    ).length;
    if (factoryCount > 0 && connectedCount === 0) {
      ui.showInfo(`消息通道: ${connectedCount} 已连接 / ${factoryCount} 可用`);
      ui.showInfo('  • /onboard 的第 4 步可以配置消息通道');
      ui.showInfo('  • 或运行 /channel list 查看详情');
      console.log();
    } else if (unconnectedChannels.length > 0) {
      ui.showInfo(`消息通道: ${connectedCount} 已连接 / ${factoryCount} 可用`);
      console.log();
    }
  } catch (err) {
    // @ignore-catch: 通道检测失败不影响 REPL 启动
  }

  console.log();

  // 加载历史记录
  try {
    profileCheckpoint('repl_load_history_start');
    await historyManager.load();
    const historyCount = historyManager.getHistoryCount();
    logger.info('已加载历史命令', { count: historyCount });
    profileCheckpoint('repl_load_history_end');
  } catch (error) {
    await handleError(error, { module: 'repl', action: 'historyLoad' });
    ui.showWarning(
      `加载历史记录失败: ${error instanceof Error ? error.message : String(error)}`
    );
  }

  console.log();

  // 设置默认信任级别（从 CLI --trust-level 参数传入的全局场景）
  if (finalConfig.trustLevel) {
    try {
      const currentConfig =
        configManager.getConfigValue<Record<string, unknown>>('permission') ||
        {};
      configManager.setConfigValue('permission', {
        ...currentConfig,
        defaultTrustLevel: finalConfig.trustLevel,
      });
      ui.showInfo(
        `场景模式: ${finalConfig.trustLevel === 'chat' ? '聊天' : finalConfig.trustLevel === 'work' ? '工作' : '开发'}`
      );
    } catch (err) {
      // @ignore-catch: 信任级别设置失败不阻塞 REPL 启动
    }
  }

  profileCheckpoint('repl_initialize_chat_manager_start');
  getStartupChainProfiler().markPhaseStart('session_init');
  const chatManager = await initializeChatManager();
  profileCheckpoint('repl_initialize_chat_manager_end');
  getStartupChainProfiler().markPhaseEnd('session_init');

  // 启动全局 Cron 调度器（附带真实 AI 执行器）
  // KB-CRON-ENGINE（2026-08-29）：启动逻辑抽取到 tasks/cron/startCronEngine.ts，REPL 与 DAEMON 共用
  const { startCronEngine } = await import('../tasks/cron/startCronEngine');
  const cronEngineResult = await startCronEngine();
  if (cronEngineResult.realExecutor) {
    ui.showInfo('Cron 调度器已启动 (AI 执行引擎就绪)');
  } else {
    ui.showWarning('Cron 调度器已启动（默认执行模式 — 无 AI Provider 可用）');
  }

  // R5（2026-11-17）：本周未收录命令的**非阻塞**提示（失败 / 无样本 ⇒ 静默，不拖慢启动）
  void (async () => {
    try {
      const { readUnknownCommandDigest, formatUnknownCommandNotice } =
        await import('@openliri/infra/permission');
      const notice = formatUnknownCommandNotice(
        readUnknownCommandDigest({ sinceDays: 7, top: 1 })
      );
      if (notice) ui.showWarning(notice);
    } catch {
      // @ignore-catch — 启动提示属旁路观测（CS03：不因此影响启动）
    }
  })();

  if (!finalConfig.useLegacyRepl) {
    getStartupChainProfiler().markPhaseStart('context_init');
    getStartupChainProfiler().markPhaseEnd('context_init');
    getStartupChainProfiler().markPhaseStart('app_ready');
    getStartupChainProfiler().markPhaseEnd('app_ready');
    getStartupChainProfiler().markPhaseEnd('first_response');

    try {
      const { launchInkRepl } = await import('../ink/repl/index.js');
      await launchInkRepl(chatManager);
    } catch (error) {
      await handleError(error, { module: 'repl', action: 'inkStart' });
    }

    if (localHTTPService && localHTTPService.isStarted()) {
      try {
        await localHTTPService.stop();
      } catch (err) {
        // @ignore-catch: HTTP 服务关闭失败不影响退出流程
      }
    }
    ui.cleanup();
    profileCheckpoint('repl_launch_end');
    return;
  }

  // 上下文初始化
  getStartupChainProfiler().markPhaseStart('context_init');

  // 获取可用命令列表
  function getAvailableCommands(): string[] {
    const commands = [];
    try {
      const allCommands = commandRegistry.getVisible();
      commands.push(...allCommands.map((cmd) => cmd.name));
      // 添加命令别名
      allCommands.forEach((cmd) => {
        if (cmd.aliases) {
          commands.push(...cmd.aliases);
        }
      });
    } catch (error) {
      void handleError(error, { module: 'repl', action: 'loadCommands' });
    }
    return commands;
  }

  // 自动补全函数
  function completer(line: string): [string[], string] {
    const commands = getAvailableCommands();
    const history = historyManager.getHistory(100).map((item) => item.command);

    let completions: string[] = [];

    if (line.startsWith('/')) {
      // 命令补全
      const commandPart = line.slice(1);
      const parts = commandPart.split(' ');

      if (parts.length === 1) {
        // 补全命令名
        const cmdPart = parts[0];
        completions = commands.filter((cmd) => cmd.startsWith(cmdPart));
        completions = completions.map((cmd) => `/${cmd}`);
      } else {
        // 补全命令参数（这里可以根据具体命令添加参数补全逻辑）
        const commandName = parts[0];
        // 这里可以添加针对特定命令的参数补全逻辑
        // 例如，对于 /file 命令，可以补全文件路径
      }
    } else {
      // 历史记录补全
      completions = history.filter((cmd) => cmd.startsWith(line));
    }

    // 去重并排序
    completions = [...new Set(completions)].sort();

    return [completions, line];
  }

  const rl = createInterface({
    input: process.stdin,
    output: process.stdout,
    prompt: finalConfig.prompt,
    // 启用历史记录
    historySize: 1000,
    // 启用自动补全
    completer,
  });

  // 上下文初始化完成，进入就绪状态
  getStartupChainProfiler().markPhaseEnd('context_init');
  getStartupChainProfiler().markPhaseStart('app_ready');
  getStartupChainProfiler().markPhaseEnd('app_ready');
  getStartupChainProfiler().markPhaseEnd('first_response');

  rl.prompt();

  let isProcessing = false;

  rl.on('line', async (line: string) => {
    const trimmedLine = line.trim();

    if (trimmedLine === finalConfig.exitCommand || trimmedLine === 'quit') {
      ui.showSuccess('再见！');
      rl.close();
      return;
    }

    if (!trimmedLine) {
      rl.prompt();
      return;
    }

    // 添加命令到历史记录
    try {
      await historyManager.add(trimmedLine, 'repl-session');
    } catch (error) {
      await handleError(error, { module: 'repl', action: 'historyAdd' });
      logger.warn('添加历史记录失败', { error: String(error) });
    }

    if (isProcessing) {
      ui.showWarning('正在处理您的请求，请稍候...');
      rl.prompt();
      return;
    }

    try {
      if (trimmedLine.startsWith('.scene ') || trimmedLine === '.scene') {
        // 运行时切换场景信任级别
        handleSceneCommand(trimmedLine, ui);
        rl.prompt();
        return;
      }

      if (trimmedLine.startsWith('.model ')) {
        // 运行时切换模型
        await handleModelCommand(trimmedLine, ui);
        rl.prompt();
        return;
      }

      if (trimmedLine.startsWith('/')) {
        const parts = trimmedLine.slice(1).split(' ');
        const commandName = parts[0];
        const args = parts.slice(1).join(' ');

        const loading = ui.showLoading(`执行命令: ${commandName}`);
        const context: CommandContext = {
          sessionId: `repl-${Date.now()}`,
          chatManager,
          replReadline: rl,
          stopLoading: () => loading.stop(),
        };

        profileCheckpoint('repl_execute_command_start');
        const result = await commandExecutor.execute(
          commandName + ' ' + args,
          context
        );
        profileCheckpoint('repl_execute_command_end');
        loading.stop();

        reportCommandResult(result, ui);
      } else {
        isProcessing = true;

        try {
          profileCheckpoint('repl_send_message_start');
          // S4 补接线（G2，2026-09-25，`.trae/specs/long-task-routing.md`）：首次检测到
          // **执行类长任务意图** ⇒ 一次性告知"可 PDCA 分步推进 / 显式入口"。
          // 幂等由 `showHintIfNeeded` 自身保证（config 标记 onboarding.seen.*）；
          // 仅在 CLI REPL 触发 ⇒ 天然满足该 hint 既有口径"UI 聊天场景不重复"。
          try {
            const { isExecutionTaskIntent } =
              await import('../chat/taskIntent.js');
            if (isExecutionTaskIntent(trimmedLine)) {
              const {
                showHintIfNeeded,
                OnboardHintKey,
                HINT_METHODOLOGY_PDCA,
              } = await import('../commands/builtin/onboard/OnboardHints.js');
              showHintIfNeeded(
                OnboardHintKey.METHODOLOGY_PDCA,
                HINT_METHODOLOGY_PDCA
              );
            }
          } catch {
            // @ignore-catch — 提示展示失败不影响消息发送（CS03）
          }
          // 显示 AI 思考过程状态
          console.log(chalk.yellow('⚙️ System: 🤔 AI 正在思考...'));

          // 将 REPL 输入写入共享会话存储，使所有通道消息在统一上下文中可见
          try {
            const { getDIContainer } = await import('@openliri/kernel');
            const { randomUUID } = await import('crypto');
            const { MessageType, MessageRole } =
              await import('@modules/session/types/UnifiedMessage.js');
            const container = getDIContainer();
            if (container.has('combinedSessionGateway')) {
              const combinedGateway = container.resolve<{
                sendMessage?: (
                  sessionId: string,
                  msg: unknown
                ) => Promise<unknown>;
              }>('combinedSessionGateway');
              if (typeof combinedGateway.sendMessage === 'function') {
                await combinedGateway.sendMessage('shared-context', {
                  id: randomUUID(),
                  sessionId: 'shared-context',
                  type: MessageType.USER,
                  role: MessageRole.USER,
                  content: trimmedLine,
                  timestamp: Date.now(),
                  metadata: { channel: 'repl', sender: 'user' },
                });
              }
            }
          } catch (err) {
            // @ignore-catch: 共享写入失败不影响主流程
          }

          const currentSession = chatManager.getCurrentSession();
          const response = await chatManager.sendMessage(trimmedLine, {
            sessionId: currentSession?.id,
            stream: true,
            useSharedContext: true,
            /**
             * 工具调用回调：在终端实时展示工具调用过程
             */
            onToolCall: (phase, toolName, _toolCallId, detail) => {
              if (phase === 'start') {
                // 渲染关键参数摘要，避免输出过多
                let paramSummary = '';
                if (detail?.args) {
                  try {
                    paramSummary = (JSON.stringify(detail.args) ?? '').slice(
                      0,
                      80
                    );
                  } catch {
                    paramSummary = '';
                  }
                }
                console.log(
                  chalk.yellow('⚙️ System: 🛠 正在调用工具: ') +
                    chalk.cyan(toolName) +
                    (paramSummary ? chalk.gray(` ${paramSummary}`) : '')
                );
              } else {
                const isSuccess = detail?.ok === true;
                console.log(
                  chalk.yellow('⚙️ System: ') +
                    (isSuccess ? chalk.green('✅') : chalk.red('❌')) +
                    ` 工具 ${chalk.cyan(toolName)} 执行${isSuccess ? '完成' : '失败'}`
                );
              }
            },
            /**
             * Token 用量回调：在每次 LLM 响应后展示词元用量和成本
             */
            onUsage: (usage) => {
              const costStr =
                usage.estimatedCostUsd !== undefined
                  ? ` | 💰 $${usage.estimatedCostUsd.toFixed(6)}`
                  : '';
              console.log(
                chalk.yellow('⚙️ System: 📊 Token 用量 — ') +
                  chalk.gray(
                    `输入 ${usage.inputTokens} / 输出 ${usage.outputTokens} / 总计 ${usage.totalTokens}`
                  ) +
                  costStr
              );
            },
          });
          profileCheckpoint('repl_send_message_end');

          if (response.content) {
            console.log(chalk.green('🤖 AI: ') + response.content);
          } else {
            ui.showWarning('未收到响应，请尝试再次发送');
          }
        } catch (error) {
          await handleError(error, { module: 'repl', action: 'sendMessage' });
          ui.showError(
            `处理失败: ${error instanceof Error ? error.message : String(error)}`
          );
          // 根据错误类型提供不同的提示
          if (error instanceof Error) {
            if (isOfflineMode) {
              ui.showInfo('提示: 您当前处于离线模式，AI 对话不可用');
              ui.showInfo('  请运行 /onboard 配置 API 密钥即可使用 AI 功能');
            } else if (
              error.message.includes('API key') ||
              error.message.includes('apiKey') ||
              error.message.includes('401') ||
              error.message.includes('unauthorized')
            ) {
              ui.showInfo('提示: API 密钥无效或已过期，请重新配置');
              ui.showInfo('  运行 /onboard 重新设置 API 密钥');
              ui.showInfo('  运行 /demo 预览对话效果（无需配置）');
            } else if (
              error.message.includes('No session') ||
              error.message.includes('session')
            ) {
              ui.showInfo(
                '提示: 请先配置 API 密钥，然后重启应用即可自动创建会话'
              );
              ui.showInfo(
                '  配置命令: /config set ai.deepseek.apiKey sk-你的密钥'
              );
            } else if (
              error.message.includes('network') ||
              error.message.includes('fetch')
            ) {
              ui.showInfo('提示: 网络连接失败，请检查网络');
              ui.showInfo('  如果您已配置 API 密钥，请确保可以访问互联网');
            } else {
              ui.showInfo(
                '提示: 您可以尝试使用 /help 查看可用命令。如果是首次使用，请先配置 API 密钥：\n  运行 /onboard 启动配置向导'
              );
            }
          }
        }

        isProcessing = false;
      }
    } catch (error) {
      await handleError(error, { module: 'repl', action: 'commandExec' });
      ui.showError(
        `错误: ${error instanceof Error ? error.message : String(error)}`
      );
      ui.showInfo(
        '提示: 您可以尝试使用 /help 查看可用命令，或检查命令格式是否正确。'
      );
      isProcessing = false;
    }

    rl.prompt();
  });

  rl.on('SIGINT', () => {
    console.log();
    ui.showWarning('按 Ctrl+C 退出 REPL');
    rl.close();
  });

  rl.on('close', async () => {
    ui.showSuccess('REPL 已退出');

    // 第一步：断开所有已注册通道（长轮询、心跳、重连在此停止）
    const registeredChannels = channelRegistry.getAll();
    if (registeredChannels.length > 0) {
      const disconnectResults = await Promise.allSettled(
        registeredChannels.map((ch) => channelRegistry.disconnect(ch.name))
      );
      const failedCount = disconnectResults.filter(
        (r) => r.status === 'rejected'
      ).length;
      if (failedCount > 0) {
        ui.showWarning(`${failedCount} 个通道断开失败`);
      } else {
        ui.showInfo(`${registeredChannels.length} 个通道已断开`);
      }
    }

    // 第二步：清理 ChatManager（停止任务编排器、工具注册表、流服务）
    // P0-1/P0-2: 先断开 CG3 连线，释放 selfWake timers + alwaysOn scheduler
    try {
      const cg3 = (chatManager as unknown as Record<string, unknown>)._cg3 as
        | { teardown?: () => void }
        | undefined;
      if (cg3?.teardown) {
        cg3.teardown();
        logger.info('CG3 teardown complete');
      }
    } catch (error) {
      await handleError(error, { module: 'repl', action: 'cg3Teardown' });
      logger.warn('CG3 teardown failed', { error: String(error) });
    }

    try {
      chatManager.cleanup();
    } catch (error) {
      await handleError(error, { module: 'repl', action: 'chatCleanup' });
      ui.showWarning(
        `清理 ChatManager 失败: ${error instanceof Error ? error.message : String(error)}`
      );
    }

    // 第三步：清理子Agent管理器
    try {
      const subAgentMgr = chatManager.getSubAgentManager() as {
        cleanup?: () => Promise<void>;
      } | null;
      if (subAgentMgr?.cleanup) {
        await subAgentMgr.cleanup();
      }
    } catch (error) {
      await handleError(error, { module: 'repl', action: 'subAgentCleanup' });
      ui.showWarning(
        `清理子Agent失败: ${error instanceof Error ? error.message : String(error)}`
      );
    }

    // 第四步：停止 LocalHTTPService
    if (localHTTPService && localHTTPService.isStarted()) {
      try {
        await localHTTPService.stop();
        ui.showInfo('HTTP API 服务已停止');
      } catch (error) {
        await handleError(error, { module: 'repl', action: 'httpStopCleanup' });
        ui.showWarning(
          `停止 HTTP API 服务失败: ${error instanceof Error ? error.message : String(error)}`
        );
      }
    }

    ui.cleanup();
    process.exit(0);
  });

  profileCheckpoint('repl_launch_end');
}

export default {
  launchRepl,
  executeOnce,
  executeFromPipe,
};
