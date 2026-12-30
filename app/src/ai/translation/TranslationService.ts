/**
 * MIT License
 * Copyright (c) 2026 Liri
 *
 * 翻译服务 — 核心编排层
 *
 * 管线：LanguageDetector → PromptBuilder → Provider.chat() → PostProcessor → TranslateHistoryStore
 * 增强：术语表注入（GlossaryManager）+ Few-shot 示例（历史记录采样）
 */

import { randomUUID } from 'crypto';
import { getLogger } from '@openliri/infra/monitoring';
import {
  AppError,
  ErrorCategory,
  ErrorSeverity,
} from '@openliri/infra/error/types';
import { handleError } from '@openliri/infra/error/handleError';
import { modelRouter } from '../modelRouter';
import { providerRegistry } from '../providers/ProviderRegistry';
import { trackUsage, estimateMessagesTokens } from '@modules/ai';
// G-2/K（2026-10-11，Spec `daily-budget-over-limit-ux.md` §5-D-1 K）：翻译走**非 chat 管线**
// （直调 provider）⇒ 闸门与计账都需在此单点补齐（闸门=单一收口 `checkDailyBudget`）。
import { recordDailyBudgetFromUsage } from '@modules/query/DailyBudgetManager';
import {
  assertEntryBudget,
  createEntryBudgetError,
  resolveEntryBudgetDenial,
} from '@modules/query/dailyBudgetGate';
import { LanguageDetector } from './LanguageDetector';
import { PromptBuilder } from './PromptBuilder';
import { PostProcessor } from './PostProcessor';
import { TranslateHistoryStore } from './TranslateHistoryStore';
import { GlossaryManager } from './GlossaryManager';
import type {
  TranslateRequest,
  TranslateResult,
  TranslateStreamChunk,
  TranslateHistoryRecord,
  LanguageDetectionResult,
  AlternativesRequest,
  AlternativesResult,
} from './types';
import type { ChatMessage, ChatResponse } from '../models/types';

const logger = getLogger('ai:translation');

export class TranslationService {
  private languageDetector: LanguageDetector;
  private promptBuilder: PromptBuilder;
  private postProcessor: PostProcessor;

  /**
   * 历史存储**按调用身份解析**，不在构造期钉死。
   *
   * 2026-10-24：本类有模块级单例 `translationService`（文件末尾），构造发生在**模块求值时**
   * （无请求身份）⇒ 若把 `getInstance()` 的结果存成字段，会把库永久钉在共享 `app.db`，
   * 租户请求的历史便写错库（读侧走租户库 ⇒ 看不见）。
   */
  private get historyStore(): TranslateHistoryStore {
    return TranslateHistoryStore.getInstance();
  }

  constructor() {
    this.languageDetector = new LanguageDetector();
    this.promptBuilder = new PromptBuilder();
    this.postProcessor = new PostProcessor();
  }

  /**
   * 初始化历史存储
   */
  async initialize(): Promise<void> {
    await this.historyStore.initialize();
  }

  /**
   * 执行翻译（非流式）
   *
   * 管线步骤：
   * 1. LanguageDetector.resolveSourceLang() — 解析源语言
   * 2. modelRouter.resolve('translation') — 获取翻译任务模型
   * 3. providerRegistry.getByModel(model) — 获取 Provider
   * 4. PromptBuilder — 构建 system + user 消息
   * 5. provider.chat() — 调用 LLM（temperature 0.3，maxTokens 自适应）
   * 6. PostProcessor.process() — 清理输出
   * 7. TranslateHistoryStore.insert() — 持久化记录
   */
  async translate(request: TranslateRequest): Promise<TranslateResult> {
    const startedAt = Date.now();

    // G-2/K（Spec §5-D-1 K）：**日预算闸门**（判定在**最前** —— 预算不足时连语言检测等准备工作都不必做）。
    // 出路 = 抛出带指引的 `DAILY_BUDGET_EXCEEDED`（`/v1/translate` 把 message 回给前端 ⇒ 用户可见）。
    assertEntryBudget({
      entry: 'translation',
      estimatedTokens: estimateMessagesTokens([
        { role: 'user', content: request.text },
      ]),
    });

    // Step 1: 解析源语言
    const langResult: LanguageDetectionResult =
      this.languageDetector.resolveSourceLang(request.text, request.sourceLang);

    // Step 2: 获取模型
    const modelName = request.model || modelRouter.resolve('translation');
    if (!modelName) {
      throw new AppError(
        '未配置翻译模型，请在"模型管理 → 任务分工"中设置翻译模型',
        ErrorCategory.EXECUTION,
        ErrorSeverity.HIGH,
        'TRANSLATION_NO_MODEL'
      );
    }

    // Step 3: 获取 Provider
    const provider = providerRegistry.getByModel(modelName);
    if (!provider) {
      throw new AppError(
        `翻译模型 ${modelName} 对应的 Provider 未找到`,
        ErrorCategory.EXECUTION,
        ErrorSeverity.HIGH,
        'TRANSLATION_NO_PROVIDER'
      );
    }

    // Step 4: 构建消息（含术语表 + Few-shot）
    const glossaryManager = GlossaryManager.getInstance();
    await glossaryManager.initialize();

    const glossaryPrompt = glossaryManager.buildGlossaryPrompt(
      langResult.detectedLanguage,
      request.targetLang
    );

    const fewShotHistory = await this.historyStore
      .query({
        page: 1,
        pageSize: 5,
        sourceLang: langResult.detectedLanguage,
        targetLang: request.targetLang,
      })
      .then((r) => r.records)
      .catch(() => [] as TranslateHistoryRecord[]);

    const messages: ChatMessage[] = this.promptBuilder.buildMessages(
      langResult.detectedLanguage,
      request.targetLang,
      request.text,
      {
        glossaryPrompt: glossaryPrompt || undefined,
        fewShotHistory,
        maxFewShot: 3,
      }
    ) as ChatMessage[];

    // Step 5: 调用 LLM
    let rawOutput: string;
    let usage: TranslateResult['usage'];

    try {
      const trackStart = Date.now();
      const response = await provider.chat(messages, {
        model: modelName,
        temperature: 0.3,
        maxTokens: Math.max(request.text.length * 2, 256),
      });

      trackUsage(response, {
        model: modelName,
        providerId: provider.id,
        latencyMs: Date.now() - trackStart,
      });

      // G-2/K：非 chat 管线用量计入每日预算（此前翻译只入成本追踪 ⇒ 可绕过日限额）
      // 债四「换算接线」（2026-10-13）：带上本轮模型 ⇒ 金额台账可取价换算（缺失 ⇒ 只记 token）
      recordDailyBudgetFromUsage(response.usage, undefined, modelName);

      rawOutput = response.content || '';

      if (response.usage) {
        usage = {
          promptTokens: response.usage.prompt_tokens,
          completionTokens: response.usage.completion_tokens,
          totalTokens: response.usage.total_tokens,
        };
      }
    } catch (err) {
      await handleError(err, {
        module: 'ai:translation',
        action: 'provider.chat',
      });
      throw new AppError(
        `翻译模型调用失败: ${(err as Error).message}`,
        ErrorCategory.EXECUTION,
        ErrorSeverity.HIGH,
        'TRANSLATION_PROVIDER_ERROR'
      );
    }

    // Step 6: 后处理
    const postResult = this.postProcessor.process(rawOutput, request.text);

    if (postResult.isNonTranslation) {
      throw new AppError(
        '模型未能完成翻译，请重试或更换模型',
        ErrorCategory.EXECUTION,
        ErrorSeverity.MEDIUM,
        'TRANSLATION_REFUSED'
      );
    }

    if (!postResult.cleaned.trim()) {
      throw new AppError(
        '模型返回空翻译结果，请重试或更换模型',
        ErrorCategory.EXECUTION,
        ErrorSeverity.MEDIUM,
        'TRANSLATION_EMPTY'
      );
    }

    const durationMs = Date.now() - startedAt;

    // Step 7: 持久化
    const groupId = randomUUID();
    const id = await this.historyStore.insert({
      groupId,
      sourceText: request.text,
      translatedText: postResult.cleaned,
      sourceLang: langResult.detectedLanguage,
      targetLang: request.targetLang,
      model: modelName,
      durationMs,
      usageJson: usage ? JSON.stringify(usage) : null,
    });

    logger.info('翻译完成', {
      sourceLang: langResult.detectedLanguage,
      targetLang: request.targetLang,
      model: modelName,
      durationMs,
      autoDetected: langResult.autoDetected,
      strategies: postResult.appliedStrategies,
    });

    return {
      id,
      sourceText: request.text,
      translatedText: postResult.cleaned,
      sourceLang: langResult.detectedLanguage,
      targetLang: request.targetLang,
      model: modelName,
      durationMs,
      confidence: langResult.autoDetected ? langResult.confidence : undefined,
      usage,
      createdAt: Math.floor(Date.now() / 1000),
    };
  }

  /**
   * 执行流式翻译
   *
   * 复用 translate() 的 Step 1-4（语言检测、模型路由、Provider 获取、Prompt 构建），
   * Step 5 改用 provider.chatStream() 逐 token 产出。
   * 每个 token 立即 yield，流结束后进行后处理 + 持久化 + yield done。
   */
  async *translateStream(
    request: TranslateRequest
  ): AsyncGenerator<TranslateStreamChunk, TranslateResult> {
    const startedAt = Date.now();

    // G-2/K：**日预算闸门**（与 `translate()` 同口径）。流式面按本方法既有约定透出：
    // 先 `yield { type:'error', message }`（客户端可见原因 + 出路），再抛业务异常。
    const streamDenial = resolveEntryBudgetDenial({
      entry: 'translation',
      estimatedTokens: estimateMessagesTokens([
        { role: 'user', content: request.text },
      ]),
    });
    if (streamDenial) {
      yield { type: 'error', message: streamDenial.message };
      throw createEntryBudgetError(streamDenial);
    }

    // Step 1: 解析源语言
    const langResult: LanguageDetectionResult =
      this.languageDetector.resolveSourceLang(request.text, request.sourceLang);

    // Step 2: 获取模型
    const modelName = request.model || modelRouter.resolve('translation');
    if (!modelName) {
      yield {
        type: 'error',
        message: '未配置翻译模型，请在"模型管理 → 任务分工"中设置翻译模型',
      };
      throw new AppError(
        '未配置翻译模型，请在"模型管理 → 任务分工"中设置翻译模型',
        ErrorCategory.EXECUTION,
        ErrorSeverity.HIGH,
        'TRANSLATION_NO_MODEL'
      );
    }

    // Step 3: 获取 Provider
    const provider = providerRegistry.getByModel(modelName);
    if (!provider) {
      yield {
        type: 'error',
        message: `翻译模型 ${modelName} 对应的 Provider 未找到`,
      };
      throw new AppError(
        `翻译模型 ${modelName} 对应的 Provider 未找到`,
        ErrorCategory.EXECUTION,
        ErrorSeverity.HIGH,
        'TRANSLATION_NO_PROVIDER'
      );
    }

    // Step 4: 构建消息（含术语表 + Few-shot）
    const glossaryManager = GlossaryManager.getInstance();
    await glossaryManager.initialize();

    const glossaryPrompt = glossaryManager.buildGlossaryPrompt(
      langResult.detectedLanguage,
      request.targetLang
    );

    const fewShotHistory = await this.historyStore
      .query({
        page: 1,
        pageSize: 5,
        sourceLang: langResult.detectedLanguage,
        targetLang: request.targetLang,
      })
      .then((r) => r.records)
      .catch(() => [] as TranslateHistoryRecord[]);

    const messages: ChatMessage[] = this.promptBuilder.buildMessages(
      langResult.detectedLanguage,
      request.targetLang,
      request.text,
      {
        glossaryPrompt: glossaryPrompt || undefined,
        fewShotHistory,
        maxFewShot: 3,
      }
    ) as ChatMessage[];

    // Step 5: 流式调用 LLM
    let rawOutput = '';
    let usage: TranslateResult['usage'];

    try {
      const stream = provider.chatStream(messages, {
        model: modelName,
        temperature: 0.3,
        maxTokens: Math.max(request.text.length * 2, 256),
      });

      // `chatStream` 的终态 ChatResponse（含 usage）通过生成器 return 返回，
      // `for await` 会丢弃返回值；必须手动迭代取回（同 Chat.ts 的 T14 修复）。
      const iterator = stream[Symbol.asyncIterator]();
      let chatResponse: ChatResponse | undefined;
      for (;;) {
        const step = await iterator.next();
        if (step.done) {
          chatResponse = step.value;
          break;
        }
        const chunk = step.value;
        if (typeof chunk === 'string') {
          rawOutput += chunk;
          yield { type: 'token', token: chunk };
        }
        // 非字符串 chunk（如思考过程），翻译场景忽略
      }

      // 从生成器终态返回值获取 usage
      if (chatResponse?.usage) {
        usage = {
          promptTokens: chatResponse.usage.prompt_tokens,
          completionTokens: chatResponse.usage.completion_tokens,
          totalTokens: chatResponse.usage.total_tokens,
        };
        // G-2/K：流式翻译同样计入每日预算（usage 取自流终态回显）
        // 债四「换算接线」（2026-10-13）：带上本轮模型 ⇒ 金额台账可取价换算
        recordDailyBudgetFromUsage(chatResponse.usage, undefined, modelName);
      }
    } catch (err) {
      await handleError(err, {
        module: 'ai:translation',
        action: 'provider.chatStream',
      });
      yield {
        type: 'error',
        message: `翻译模型调用失败: ${(err as Error).message}`,
      };
      throw new AppError(
        `翻译模型调用失败: ${(err as Error).message}`,
        ErrorCategory.EXECUTION,
        ErrorSeverity.HIGH,
        'TRANSLATION_PROVIDER_ERROR'
      );
    }

    // Step 6: 后处理
    const postResult = this.postProcessor.process(rawOutput, request.text);

    if (postResult.isNonTranslation) {
      yield { type: 'error', message: '模型未能完成翻译，请重试或更换模型' };
      throw new AppError(
        '模型未能完成翻译，请重试或更换模型',
        ErrorCategory.EXECUTION,
        ErrorSeverity.MEDIUM,
        'TRANSLATION_REFUSED'
      );
    }

    if (!postResult.cleaned.trim()) {
      const message = '模型返回空翻译结果，请重试或更换模型';
      yield { type: 'error', message };
      throw new AppError(
        message,
        ErrorCategory.EXECUTION,
        ErrorSeverity.MEDIUM,
        'TRANSLATION_EMPTY'
      );
    }

    const durationMs = Date.now() - startedAt;

    // Step 7: 持久化
    const groupId = randomUUID();
    const id = await this.historyStore.insert({
      groupId,
      sourceText: request.text,
      translatedText: postResult.cleaned,
      sourceLang: langResult.detectedLanguage,
      targetLang: request.targetLang,
      model: modelName,
      durationMs,
      usageJson: usage ? JSON.stringify(usage) : null,
    });

    logger.info('流式翻译完成', {
      sourceLang: langResult.detectedLanguage,
      targetLang: request.targetLang,
      model: modelName,
      durationMs,
      autoDetected: langResult.autoDetected,
      strategies: postResult.appliedStrategies,
    });

    const result: TranslateResult = {
      id,
      sourceText: request.text,
      translatedText: postResult.cleaned,
      sourceLang: langResult.detectedLanguage,
      targetLang: request.targetLang,
      model: modelName,
      durationMs,
      confidence: langResult.autoDetected ? langResult.confidence : undefined,
      usage,
      createdAt: Math.floor(Date.now() / 1000),
    };

    yield { type: 'done', result };

    return result;
  }

  /**
   * 获取备选翻译
   *
   * 对单个词汇调用 LLM 返回多个候选翻译及词性标注。
   * 使用低 temperature 确保翻译质量，超时 5 秒防止阻塞。
   */
  async getAlternatives(
    request: AlternativesRequest
  ): Promise<AlternativesResult> {
    // G-2/K：**日预算闸门**（同族入口，避免"修了 translate 却留下 alternatives 的洞"）
    assertEntryBudget({
      entry: 'translation',
      estimatedTokens: estimateMessagesTokens([
        { role: 'user', content: request.word },
      ]),
    });

    const modelName = modelRouter.resolve('translation');
    if (!modelName) {
      throw new AppError(
        '未配置翻译模型',
        ErrorCategory.EXECUTION,
        ErrorSeverity.HIGH,
        'TRANSLATION_NO_MODEL'
      );
    }

    const provider = providerRegistry.getByModel(modelName);
    if (!provider) {
      throw new AppError(
        `翻译模型 ${modelName} 对应的 Provider 未找到`,
        ErrorCategory.EXECUTION,
        ErrorSeverity.HIGH,
        'TRANSLATION_NO_PROVIDER'
      );
    }

    const contextHint = request.context ? `Context: "${request.context}"` : '';

    const systemPrompt = [
      `You are a professional translator. For the given word, provide 5 alternative translations in ${request.targetLang}.`,
      contextHint,
      'Return ONLY a JSON array of objects: [{"translation": "...", "pos": "noun/verb/adj/adv", "score": 0.0-1.0}]',
      'Score indicates how well the translation fits the context (1.0 = best).',
      'Sort by score descending. Do not include the original word.',
    ]
      .filter(Boolean)
      .join('\n');

    const messages: ChatMessage[] = [
      { role: 'system', content: systemPrompt },
      {
        role: 'user',
        content: `Word: "${request.word}"\nSource language: ${request.sourceLang}`,
      },
    ];

    let response: ChatResponse;
    try {
      const trackStart = Date.now();
      response = await provider.chat(messages, {
        model: modelName,
        temperature: 0.1,
        maxTokens: 512,
      });

      trackUsage(response, {
        model: modelName,
        providerId: provider.id,
        latencyMs: Date.now() - trackStart,
      });

      // G-2/K：同上（备选翻译同属非 chat 管线）
      // 债四「换算接线」（2026-10-13）：带上本轮模型 ⇒ 金额台账可取价换算
      recordDailyBudgetFromUsage(response.usage, undefined, modelName);
    } catch (err) {
      await handleError(err, {
        module: 'ai:translation',
        action: 'getAlternatives',
      });
      throw new AppError(
        `备选翻译模型调用失败: ${(err as Error).message}`,
        ErrorCategory.EXECUTION,
        ErrorSeverity.HIGH,
        'TRANSLATION_PROVIDER_ERROR'
      );
    }

    const rawOutput = (response.content || '').trim();

    // 尝试提取 JSON 数组
    const jsonMatch = rawOutput.match(/\[[\s\S]*\]/);
    if (!jsonMatch) {
      logger.warning('备选翻译响应格式异常', {
        rawOutput: rawOutput.slice(0, 200),
      });
      return { alternatives: [] };
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(jsonMatch[0]);
    } catch (parseErr) {
      logger.warning('备选翻译响应 JSON 解析失败', {
        rawOutput: rawOutput.slice(0, 200),
        error: parseErr instanceof Error ? parseErr.message : String(parseErr),
      });
      return { alternatives: [] };
    }

    if (!Array.isArray(parsed)) {
      logger.warning('备选翻译响应不是 JSON 数组', {
        rawOutput: rawOutput.slice(0, 200),
      });
      return { alternatives: [] };
    }

    // issue #2540：数组可能含 null/原始值/非对象元素，逐一校验后再取值
    const validItems = parsed.filter(
      (a): a is { translation: string; pos?: unknown; score?: unknown } =>
        !!a &&
        typeof a === 'object' &&
        !Array.isArray(a) &&
        typeof (a as { translation?: unknown }).translation === 'string' &&
        (a as { translation: string }).translation.length > 0
    );
    const alternatives = validItems
      .map((a) => ({
        translation: a.translation,
        pos: typeof a.pos === 'string' ? a.pos : undefined,
        score:
          typeof a.score === 'number' && Number.isFinite(a.score)
            ? a.score
            : 0.5,
      }))
      .sort((a, b) => b.score - a.score)
      .slice(0, 5);

    return { alternatives };
  }
}

/** 全局单例 */
export const translationService = new TranslationService();
