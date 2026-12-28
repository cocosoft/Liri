/**
 * getAlternatives Provider 失败透传回归（Issue #1753）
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

describe('TranslationService.getAlternatives 错误处理', () => {
  it('Provider 调用失败时抛出错误且包含原始原因，不返回空列表', async () => {
    const resolveSpy = spyOn(ModelRouter.prototype, 'resolve').mockReturnValue(
      'test-model'
    );
    restoreFns.push(() => resolveSpy.mockRestore());

    const registrySpy = spyOn(
      ProviderRegistry.prototype,
      'getByModel'
    ).mockReturnValue({
      id: 'fake-provider',
      chat: async () => {
        throw new Error('provider down');
      },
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
    let error: unknown;
    try {
      await service.getAlternatives({
        word: 'hello',
        sourceLang: 'en',
        targetLang: 'zh',
      });
    } catch (err) {
      error = err;
    }
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toContain('provider down');
  });
});
