/**
 * 翻译预算估算基于完整 messages 回归（issue #2493）。
 */
import { afterEach, describe, expect, it, spyOn } from 'bun:test';
import { TranslationService } from '../../src/ai/translation/TranslationService';
import { TranslateHistoryStore } from '../../src/ai/translation/TranslateHistoryStore';
import { GlossaryManager } from '../../src/ai/translation/GlossaryManager';
import { ProviderRegistry } from '../../src/ai/providers/ProviderRegistry';
import { ModelRouter } from '../../src/ai/modelRouter';
import * as dailyBudgetManager from '@modules/query/DailyBudgetManager';
import * as dailyBudgetGate from '@modules/query/dailyBudgetGate';

const restoreFns: Array<() => void> = [];

afterEach(() => {
  while (restoreFns.length) restoreFns.pop()!();
});

function setupCommon() {
  const provider = {
    id: 'fake-provider',
    chat: async () => ({ content: '你好', model: 'test-model' }),
    chatStream: async function* () {
      return { content: '你好', model: 'test-model' };
    },
  };
  const providerSpy = spyOn(
    ProviderRegistry.prototype,
    'getByModel'
  ).mockReturnValue(provider as never);
  const modelSpy = spyOn(ModelRouter.prototype, 'resolve').mockReturnValue(
    'test-model' as never
  );
  const glossaryInit = spyOn(
    GlossaryManager.prototype,
    'initialize'
  ).mockResolvedValue(undefined);
  const glossaryPrompt = spyOn(
    GlossaryManager.prototype,
    'buildGlossaryPrompt'
  ).mockReturnValue('G'.repeat(2000));
  const querySpy = spyOn(
    TranslateHistoryStore.prototype,
    'query'
  ).mockResolvedValue({
    records: [],
    total: 0,
    page: 1,
    pageSize: 5,
  });
  const insertSpy = spyOn(
    TranslateHistoryStore.prototype,
    'insert'
  ).mockResolvedValue('h1');
  const budgetSpy = spyOn(
    dailyBudgetManager,
    'recordDailyBudgetFromUsage'
  ).mockReturnValue(0);
  restoreFns.push(
    () => providerSpy.mockRestore(),
    () => modelSpy.mockRestore(),
    () => glossaryInit.mockRestore(),
    () => glossaryPrompt.mockRestore(),
    () => querySpy.mockRestore(),
    () => insertSpy.mockRestore(),
    () => budgetSpy.mockRestore()
  );
}

describe('翻译预算完整 messages 估算（issue #2493）', () => {
  it('translate 基于构建后的 messages 估算，包含大术语表 token', async () => {
    setupCommon();
    let captured = 0;
    const assertSpy = spyOn(
      dailyBudgetGate,
      'assertEntryBudget'
    ).mockImplementation((args: { estimatedTokens: number }) => {
      captured = args.estimatedTokens;
      throw new Error('budget-stop');
    });
    restoreFns.push(() => assertSpy.mockRestore());

    const service = new TranslationService();
    await expect(
      service.translate({
        text: 'hi',
        sourceLang: 'zh',
        targetLang: 'en',
        model: 'test-model',
      })
    ).rejects.toThrow('budget-stop');
    expect(captured).toBeGreaterThan(100);
  });

  it('getAlternatives 基于完整 messages 估算', async () => {
    setupCommon();
    let captured = 0;
    const assertSpy = spyOn(
      dailyBudgetGate,
      'assertEntryBudget'
    ).mockImplementation((args: { estimatedTokens: number }) => {
      captured = args.estimatedTokens;
      throw new Error('budget-stop');
    });
    restoreFns.push(() => assertSpy.mockRestore());
    const service = new TranslationService();
    await expect(
      service.getAlternatives({
        word: 'hi',
        sourceLang: 'zh',
        targetLang: 'en',
      })
    ).rejects.toThrow('budget-stop');
    expect(captured).toBeGreaterThan(20);
  });

  it('translateStream 基于完整 messages 估算并拒绝超额', async () => {
    setupCommon();
    let captured = 0;
    const denialSpy = spyOn(
      dailyBudgetGate,
      'resolveEntryBudgetDenial'
    ).mockImplementation((args: { estimatedTokens: number }) => {
      captured = args.estimatedTokens;
      return { message: 'budget exceeded' } as never;
    });
    restoreFns.push(() => denialSpy.mockRestore());
    const service = new TranslationService();
    const chunks: unknown[] = [];
    let threw = false;
    try {
      for await (const chunk of service.translateStream({
        text: 'hi',
        sourceLang: 'zh',
        targetLang: 'en',
        model: 'test-model',
      })) {
        chunks.push(chunk);
      }
    } catch {
      threw = true;
    }
    expect(threw).toBe(true);
    expect(chunks.some((c) => (c as { type?: string }).type === 'error')).toBe(
      true
    );
    expect(captured).toBeGreaterThan(100);
  });
});
