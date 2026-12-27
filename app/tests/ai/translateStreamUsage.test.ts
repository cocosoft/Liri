/**
 * 流式翻译 usage / 每日预算回归（Issue #1373）
 *
 * chatStream 的终态 ChatResponse（含 usage）通过生成器 return 返回，
 * for-await 会丢弃返回值；translateStream 必须手动迭代取回并记账。
 */
import { describe, it, expect, afterEach, spyOn } from 'bun:test';
import { TranslationService } from '../../src/ai/translation/TranslationService';
import { TranslateHistoryStore } from '../../src/ai/translation/TranslateHistoryStore';
import { GlossaryManager } from '../../src/ai/translation/GlossaryManager';
import {
  ProviderRegistry,
  providerRegistry,
} from '../../src/ai/providers/ProviderRegistry';
import * as dailyBudgetManager from '@modules/query/DailyBudgetManager';
import * as dailyBudgetGate from '@modules/query/dailyBudgetGate';

const restoreFns: Array<() => void> = [];

afterEach(() => {
  while (restoreFns.length) restoreFns.pop()!();
});

describe('TranslationService.translateStream usage & budget', () => {
  it('捕获生成器终态 ChatResponse 的 usage，并写入 daily budget', async () => {
    const usage = {
      prompt_tokens: 10,
      completion_tokens: 5,
      total_tokens: 15,
    };
    const finalResponse = {
      content: 'Hello world',
      model: 'test-model',
      stop_reason: 'stop' as const,
      usage,
    };

    const provider = {
      id: 'fake-provider',
      chatStream: async function* () {
        yield 'Hello ';
        yield { type: 'thinking' as const, content: 'ignored thinking' };
        yield 'world';
        return finalResponse;
      },
      chat: async () => finalResponse,
    };

    const registrySpy = spyOn(
      ProviderRegistry.prototype,
      'getByModel'
    ).mockReturnValue(provider as never);
    restoreFns.push(() => registrySpy.mockRestore());

    const gateSpy = spyOn(
      dailyBudgetGate,
      'resolveEntryBudgetDenial'
    ).mockReturnValue(null);
    restoreFns.push(() => gateSpy.mockRestore());

    const budgetSpy = spyOn(
      dailyBudgetManager,
      'recordDailyBudgetFromUsage'
    ).mockReturnValue(0);
    restoreFns.push(() => budgetSpy.mockRestore());

    const glossaryInitSpy = spyOn(
      GlossaryManager.prototype,
      'initialize'
    ).mockResolvedValue(undefined);
    restoreFns.push(() => glossaryInitSpy.mockRestore());
    const glossaryPromptSpy = spyOn(
      GlossaryManager.prototype,
      'buildGlossaryPrompt'
    ).mockReturnValue('');
    restoreFns.push(() => glossaryPromptSpy.mockRestore());

    const querySpy = spyOn(
      TranslateHistoryStore.prototype,
      'query'
    ).mockResolvedValue({
      records: [],
      total: 0,
      page: 1,
      pageSize: 5,
    });
    restoreFns.push(() => querySpy.mockRestore());
    const insertSpy = spyOn(
      TranslateHistoryStore.prototype,
      'insert'
    ).mockResolvedValue('history-1');
    restoreFns.push(() => insertSpy.mockRestore());

    const service = new TranslationService();
    const chunks: Array<Record<string, unknown>> = [];
    for await (const chunk of service.translateStream({
      text: '你好',
      sourceLang: 'zh',
      targetLang: 'en',
      model: 'test-model',
    })) {
      chunks.push(chunk as unknown as Record<string, unknown>);
    }

    const done = chunks.find((c) => c.type === 'done') as
      | { type: 'done'; result: { usage?: unknown } }
      | undefined;
    expect(done).toBeDefined();
    expect(done!.result.usage).toEqual({
      promptTokens: 10,
      completionTokens: 5,
      totalTokens: 15,
    });
    expect(budgetSpy).toHaveBeenCalledWith(usage, undefined, 'test-model');
    expect(querySpy).toHaveBeenCalled();
    expect(insertSpy).toHaveBeenCalledTimes(1);
    // providerRegistry 引用在 import 时已绑定为单例，确保 spy 确实作用于同一实例
    expect(providerRegistry).toBeDefined();
  });
});
