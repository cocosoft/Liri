/**
 * TranslationService 空输出处理回归（Issue #1707）
 */
import { afterEach, describe, expect, it, spyOn } from 'bun:test';
import { TranslationService } from '../../src/ai/translation/TranslationService';
import { TranslateHistoryStore } from '../../src/ai/translation/TranslateHistoryStore';
import { GlossaryManager } from '../../src/ai/translation/GlossaryManager';
import { ProviderRegistry } from '../../src/ai/providers/ProviderRegistry';
import * as dailyBudgetManager from '@modules/query/DailyBudgetManager';
import * as dailyBudgetGate from '@modules/query/dailyBudgetGate';

const restoreFns: Array<() => void> = [];

afterEach(() => {
  while (restoreFns.length) restoreFns.pop()!();
});

function setupEmptyOutputProvider(stream: boolean) {
  const finalResponse = {
    content: '   ',
    model: 'test-model',
    stop_reason: 'stop' as const,
  };
  const provider = {
    id: 'fake-provider',
    chat: async () => finalResponse,
    chatStream: async function* () {
      return finalResponse;
    },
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
  if (!stream) {
    const assertSpy = spyOn(
      dailyBudgetGate,
      'assertEntryBudget'
    ).mockImplementation(() => {});
    restoreFns.push(() => assertSpy.mockRestore());
  }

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
  return { insertSpy };
}

describe('TranslationService 空输出拒绝', () => {
  it('translate 遇到空白译文抛错且不写入历史', async () => {
    const { insertSpy } = setupEmptyOutputProvider(false);
    const service = new TranslationService();
    let rejected = false;
    try {
      await service.translate({
        text: '你好',
        sourceLang: 'zh',
        targetLang: 'en',
        model: 'test-model',
      });
    } catch {
      rejected = true;
    }
    expect(rejected).toBe(true);
    expect(insertSpy).not.toHaveBeenCalled();
  });

  it('translateStream 遇到空输出 yield error 并抛错且不写入历史', async () => {
    const { insertSpy } = setupEmptyOutputProvider(true);
    const service = new TranslationService();
    const chunks: Array<Record<string, unknown>> = [];
    let rejected = false;
    try {
      for await (const chunk of service.translateStream({
        text: '你好',
        sourceLang: 'zh',
        targetLang: 'en',
        model: 'test-model',
      })) {
        chunks.push(chunk as unknown as Record<string, unknown>);
      }
    } catch {
      rejected = true;
    }
    expect(rejected).toBe(true);
    expect(chunks.some((c) => c.type === 'error')).toBe(true);
    expect(chunks.some((c) => c.type === 'done')).toBe(false);
    expect(insertSpy).not.toHaveBeenCalled();
  });
});
