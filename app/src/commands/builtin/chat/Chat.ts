/**
 * Chat命令
 * 与LLM进行对话
 * 集成成本跟踪和多供应商模型支持
 */
import type { CommandContext } from '@modules/commands';
import { getLogger } from '@openliri/infra/monitoring';
import { modelManager } from '@modules/ai';
import { providerRegistry } from '@modules/ai';
import { ToolAwareClient } from '@modules/ai';
import { costTracker } from '@openliri/infra/cost';
import { getConfig, configManager } from '@openliri/infra/config/index';
// 2026-10-08（架构治理 P1 · D1）：工具面统一走**全局唯一注册表 + 内置工具加载器**。
// 原此处局部 `new ToolRegistry()` + 手工 10 工具清单已删除 —— 它绕开 `getToolRegistry()` 与
// `ToolManagerUtils.buildBuiltinToolLoaders()` 单一事实源，必然与 `TOOL_CATEGORIES`/生成物漂移。
// `ToolRegistry` 现仅作类型使用（字段声明）。
import type { ToolRegistry } from '@modules/tools';
import { getToolManager } from '@modules/tools';
import { ToolExecutor } from '@modules/tools';
import { livePermissionManager } from '../../livePermissionManager.js';
import { resolveModelRoute, RouteKey } from '@modules/ai';
import { estimateMessagesTokens } from '@modules/ai';
import { handleError } from '@openliri/infra/error';
// G-2/M（2026-10-11，Spec §5-D-1 M）：CLI `/chat` 的日预算闸门与计账
import { recordDailyBudgetFromUsage } from '@modules/query/DailyBudgetManager';
import { resolveEntryBudgetDenial } from '@modules/query/dailyBudgetGate';
import { getRuntimeConfig } from '@openliri/infra/config';

const logger = getLogger('Chat');

interface ChatResult {
  type: 'text';
  value: string;
}

interface ChatOptions {
  stream?: boolean;
  sessionId?: string;
  model?: string;
  showCost?: boolean;
  provider?: string;
}

function formatCost(amount: number): string {
  return '$' + amount.toFixed(4);
}

export class ChatCommand {
  private chatManager: any = null;
  private llmClient: any = null;
  private toolRegistry: ToolRegistry | null = null;
  private toolExecutor: ToolExecutor | null = null;
  private currentSessionId: string | null = null;

  private async initializeServices(options?: ChatOptions): Promise<void> {
    // 根据选项选择客户端
    if (options?.provider) {
      try {
        this.llmClient = providerRegistry.getOrCreate(
          options.provider
        ) as unknown as ToolAwareClient;
      } catch (error) {
        logger.warning(
          `Failed to get client for provider ${options.provider}, using default`,
          { error }
        );
        this.llmClient =
          providerRegistry.getDefaultProvider() as unknown as ToolAwareClient;
      }
    } else if (!this.llmClient) {
      const chatModel = await resolveModelRoute(RouteKey.CHAT);
      let provider = chatModel
        ? providerRegistry.getByModel(chatModel)
        : undefined;

      if (!provider) {
        const config = getConfig();
        const apiKey =
          config['ai.deepseek.apiKey'] ||
          config.ai?.deepseek?.apiKey ||
          getRuntimeConfig<string>('ai.deepseek.apiKey') ||
          '';
        provider = providerRegistry.getOrCreate('deepseek', { apiKey });
      }

      this.llmClient = provider as unknown as ToolAwareClient;
    }

    if (!this.toolRegistry || !this.toolExecutor) {
      // 2026-10-08（D1）：与 `CoreAPIImpl` 同口径 —— 先加载内置工具，再取**同一**全局注册表
      // （`getToolManager()` 的 registry 缺省即 `getToolRegistry()` 单例）。
      const toolManager = getToolManager();
      toolManager.loadBuiltinTools();
      this.toolRegistry = toolManager.getRegistry();
      // 2026-11-11：与主聊天链（ToolExecutionService）/ `/permissions mode` **共用同一个**
      // PermissionManager 实例；此前 `new ToolExecutor()` 会自建一个独立实例 ⇒
      // 命令里设的模式在这条路径上不生效。
      this.toolExecutor = new ToolExecutor(livePermissionManager());
      this.llmClient.setToolExecutor(this.toolExecutor);
      this.llmClient.setToolRegistry(this.toolRegistry);
    }
  }

  /**
   * 解析输入参数字符串，提取聊天选项和剩余的消息内容。
   * 支持解析 --stream, --show-cost, --model=<value>, --provider=<value> 等标志。
   *
   * @param args - 原始输入参数字符串
   * @returns 包含解析后的消息内容和聊天选项的对象
   */
  private parseArgs(args: string): { message: string; options: ChatOptions } {
    const trimmedArgs = args.trim();
    const options: ChatOptions = {
      stream: false,
      showCost: false,
    };

    let remainingArgs = trimmedArgs;

    // 解析布尔型标志：--stream 和 --show-cost
    if (remainingArgs.includes('--stream')) {
      options.stream = true;
      remainingArgs = remainingArgs.replace('--stream', '').trim();
    }

    if (remainingArgs.includes('--show-cost')) {
      options.showCost = true;
      remainingArgs = remainingArgs.replace('--show-cost', '').trim();
    }

    // 解析带值的参数：--model 和 --provider
    const modelMatch = remainingArgs.match(/--model=(\S+)/);
    if (modelMatch) {
      options.model = modelMatch[1];
      remainingArgs = remainingArgs.replace(modelMatch[0], '').trim();
    }

    const providerMatch = remainingArgs.match(/--provider=(\S+)/);
    if (providerMatch) {
      options.provider = providerMatch[1];
      remainingArgs = remainingArgs.replace(providerMatch[0], '').trim();
    }

    return {
      message: remainingArgs,
      options,
    };
  }

  async call(args: string, context: CommandContext): Promise<ChatResult> {
    const { message, options } = this.parseArgs(args);

    if (!message.trim()) {
      return this.showHelp();
    }

    // G-2/M（2026-10-11，Spec `daily-budget-over-limit-ux.md` §5-D-1 M）：**日预算闸门**。
    // CLI `/chat` 直调 provider（非 chat 管线）⇒ 此前既不判也不记。判定放在**服务初始化之前**：
    // 预算不足时不必解析/初始化 provider。出路（终端形态）= 打印**可执行**入口：
    // `/config set costControl.dailyTokenBudget <上限>`（同上限键，重启后生效）或桌面端日限额面板。
    const budgetDenial = resolveEntryBudgetDenial({
      entry: 'cli-chat',
      estimatedTokens: estimateMessagesTokens([
        { role: 'user', content: message },
      ]),
    });
    if (budgetDenial) {
      return {
        type: 'text',
        value:
          `${budgetDenial.message}\n` +
          '终端入口：/budget set <更大的上限>（当场生效）· /budget boost · /budget unlock；' +
          '或桌面端「用量中心 → 日限额」临时提额 / 今日解除。',
      };
    }

    try {
      await this.initializeServices(options);

      if (!this.llmClient) {
        return {
          type: 'text',
          value: '错误: LLM客户端初始化失败，请检查API密钥配置',
        };
      }

      // 从配置获取默认模型
      const config = getConfig();
      const defaultModel = config.ai?.model || modelManager.getCurrentModel();
      const useModel = options.model || defaultModel;

      const chatMessages = [{ role: 'user' as const, content: message }];

      const startTime = Date.now();

      if (options.stream) {
        return await this.streamChat(chatMessages, useModel, options);
      } else {
        return await this.regularChat(chatMessages, useModel, options);
      }
    } catch (error) {
      const errorMsg = error instanceof Error ? error.message : String(error);
      return {
        type: 'text',
        value: `聊天错误: ${errorMsg}`,
      };
    }
  }

  private async regularChat(
    messages: Array<{ role: 'user' | 'assistant'; content: string }>,
    model: string,
    options: ChatOptions
  ): Promise<ChatResult> {
    const response = await this.llmClient.chat(messages, { model });

    // 从响应获取token使用情况
    const inputTokens =
      response.usage?.promptTokens || response.usage?.inputTokens || 0;
    const outputTokens =
      response.usage?.completionTokens || response.usage?.outputTokens || 0;
    const cacheReadTokens = response.usage?.cacheReadInputTokens || 0;
    const cacheCreationTokens = response.usage?.cacheCreationInputTokens || 0;

    // 添加成本记录
    const cost = costTracker.addCost(
      model,
      inputTokens,
      outputTokens,
      cacheReadTokens,
      cacheCreationTokens
    );

    // G-2/M：CLI 对话用量计入每日预算（`AIProvider` 的 `usage` 为驼峰形 ⇒ 复用上方已归一的值）
    // 日限额「USD 台账同源化」修复（2026-10-15）：补第 3 参 `model` —— 同上行 `costTracker.addCost`
    // 的同一模型值（数出同源）。缺参会让 `recordTurnCostUsd` 因模型不可得而跳过金额记账，
    // 导致 USD 台账只覆盖 29%（真机实测 $0.863 vs 计费侧 $3.6866）。
    recordDailyBudgetFromUsage({ inputTokens, outputTokens }, undefined, model);

    let resultValue =
      typeof response.content === 'string' ? response.content : '没有收到回复';

    if (options.showCost) {
      const costInfo = this.formatCostInfo(
        model,
        inputTokens,
        outputTokens,
        cost
      );
      resultValue += `\n\n${costInfo}`;
    }

    return {
      type: 'text',
      value: resultValue,
    };
  }

  private async streamChat(
    messages: Array<{ role: 'user' | 'assistant'; content: string }>,
    model: string,
    options: ChatOptions
  ): Promise<ChatResult> {
    let fullResponse = '';
    let inputTokens = 0;
    let outputTokens = 0;

    try {
      const stream = this.llmClient.chatStream(messages, { model });

      // T14（遗留 #4）：**手动迭代以取回生成器返回值** —— `AIProvider.chatStream` 的
      // `return` 是终态 `ChatResponse`（usage 在其中），而 `for await` 会**丢弃返回值**
      // ⇒ 流式路径此前 inputTokens/outputTokens 恒为 0（既无成本也无日预算计账）。
      const iterator = stream[Symbol.asyncIterator]();
      for (;;) {
        const step = await iterator.next();
        if (step.done) {
          const finalUsage = (
            step.value as { usage?: Record<string, number> } | undefined
          )?.usage;
          if (finalUsage) {
            inputTokens =
              finalUsage.promptTokens ?? finalUsage.inputTokens ?? 0;
            outputTokens =
              finalUsage.completionTokens ?? finalUsage.outputTokens ?? 0;
          }
          break;
        }
        // 仅累积文本 chunk（`ThinkingProviderChunk` 等非字符串 chunk 不并入正文）
        if (typeof step.value === 'string') fullResponse += step.value;
      }
    } catch (err) {
      void handleError(err, {
        module: 'commands:builtin',
        action: 'catch_error',
      });
    }

    const cost = costTracker.addCost(model, inputTokens, outputTokens);

    // G-2/M：流式 CLI 对话同样计入每日预算（usage 取自流终态回显；无回显则计入 0 ⇒ 不虚增）
    // 日限额「USD 台账同源化」修复（2026-10-15）：补第 3 参 `model`（同上行 `costTracker.addCost` 同源）
    recordDailyBudgetFromUsage({ inputTokens, outputTokens }, undefined, model);

    let resultValue = fullResponse || '没有收到回复';

    if (options.showCost) {
      const costInfo = this.formatCostInfo(
        model,
        inputTokens,
        outputTokens,
        cost
      );
      resultValue += `\n\n${costInfo}`;
    }

    return {
      type: 'text',
      value: resultValue,
    };
  }

  private formatCostInfo(
    model: string,
    inputTokens: number,
    outputTokens: number,
    cost: number
  ): string {
    const lines: string[] = [];
    lines.push('--- 成本统计 ---');
    lines.push(`模型: ${modelManager.getModelDisplayName(model) || model}`);
    lines.push(`输入token: ${inputTokens.toLocaleString()}`);
    lines.push(`输出token: ${outputTokens.toLocaleString()}`);
    lines.push(`本次花费: ${formatCost(cost)}`);
    lines.push(`会话总成本: ${formatCost(costTracker.getTotalCostUSD())}`);
    lines.push(
      `会话总输入: ${costTracker.getTotalInputTokens().toLocaleString()}`
    );
    lines.push(
      `会话总输出: ${costTracker.getTotalOutputTokens().toLocaleString()}`
    );
    return lines.join('\n');
  }

  private showHelp(): ChatResult {
    const config = getConfig();
    const currentProvider = config.ai?.provider || '';
    const currentModel = config.ai?.model || modelManager.getCurrentModel();
    const availableModels = modelManager.getModelInfoList();

    let modelList = availableModels
      .map((m) => `  - ${m.id}: ${m.name} - ${m.description}`)
      .join('\n');

    // 获取配置的供应商状态
    const providers = [
      {
        name: 'DeepSeek',
        key: 'deepseek',
        configured:
          !!config['ai.deepseek.apiKey'] ||
          !!config.ai?.deepseek?.apiKey ||
          !!getRuntimeConfig<string>('ai.deepseek.apiKey'),
      },
      {
        name: 'Anthropic',
        key: 'anthropic',
        configured:
          !!config.ai?.anthropic?.apiKey ||
          !!getRuntimeConfig<string>('ai.anthropic.apiKey'),
      },
      {
        name: 'OpenAI',
        key: 'openai',
        configured:
          !!config.ai?.openai?.apiKey ||
          !!getRuntimeConfig<string>('ai.openai.apiKey'),
      },
      { name: 'Azure', key: 'azure', configured: !!config.ai?.azure?.apiKey },
      {
        name: 'Vertex',
        key: 'vertex',
        configured: !!config.ai?.vertex?.projectId,
      },
    ];

    const providerStatus = providers
      .map((p) => `  ${p.name}: ${p.configured ? '✓ 已配置' : '✗ 未配置'}`)
      .join('\n');

    return {
      type: 'text',
      value: `用法: /chat <消息内容> [选项]

与LLM进行对话。

选项:
  --stream          使用流式输出
  --model=<model>   使用指定模型
  --show-cost      显示成本统计
  --provider=<p>   使用指定供应商 (deepseek/anthropic/openai/azure/vertex)

当前供应商: ${currentProvider}
当前模型: ${modelManager.getModelDisplayName(currentModel) || currentModel}

供应商状态:
${providerStatus}

可用模型:
${modelList}

示例:
  /chat 你好
  /chat --show-cost 帮我写一段Python代码
  /chat --stream --model=deepseek-reasoner 请给我写一个算法
  /chat --provider=deepseek --model=deepseek-chat 你好

注意: 需要配置相应的API密钥才能使用此命令。
使用 /cost 查看总花费
使用 /model 切换模型`,
    };
  }

  getSessionId(): string | null {
    return this.currentSessionId;
  }
}

export default new ChatCommand();
