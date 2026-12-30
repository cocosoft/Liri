/**
 * getAlternatives 对畸形 JSON 数组元素的容错回归（issue #2540）。
 */
import { afterEach, describe, expect, it, spyOn } from 'bun:test';
import { TranslationService } from '../../src/ai/translation/TranslationService';
import { ModelRouter } from '../../src/ai/modelRouter';
import { ProviderRegistry } from '../../src/ai/providers/ProviderRegistry';
import * as dailyBudgetGate from '@modules/query/dailyBudgetGate';
import * as dailyBudgetManager from '@modules/query/DailyBudgetManager';

const restoreFns: Array<() => void> = [];

afterEach(() => {
  while (restoreFns.length) restoreFns.pop()!();
});

describe('TranslationService.getAlternatives 畸形数组（issue #2540）', () => {
  it('[null]/原始值元素被过滤，合法备选保留且不抛 TypeError', async () => {
    const resolveSpy = spyOn(ModelRouter.prototype, 'resolve').mockReturnValue(
      'test-model'
    );
    restoreFns.push(() => resolveSpy.mockRestore());

    const registrySpy = spyOn(
      ProviderRegistry.prototype,
      'getByModel'
    ).mockReturnValue({
      id: 'fake-provider',
      chat: async () => ({
        content:
          '[null, 1, {"translation":"你好","pos":"noun","score":0.9}, {"translation":"哈喽","score":"bad"}]',
      }),
    } as never);
    restoreFns.push(() => registrySpy.mockRestore());

    const budgetSpy = spyOn(
      dailyBudgetManager,
      'recordDailyBudgetFromUsage'
    ).mockReturnValue(0);
    restoreFns.push(() => budgetSpy.mockRestore());

    const gateSpy = spyOn(
      dailyBudgetGate,
      'assertEntryBudget'
    ).mockImplementation(() => {});
    restoreFns.push(() => gateSpy.mockRestore());

    const service = new TranslationService();
    const result = await service.getAlternatives({
      word: 'hello',
      sourceLang: 'en',
      targetLang: 'zh',
    });

    expect(result.alternatives).toEqual([
      { translation: '你好', pos: 'noun', score: 0.9 },
      { translation: '哈喽', pos: undefined, score: 0.5 },
    ]);
  });
});
