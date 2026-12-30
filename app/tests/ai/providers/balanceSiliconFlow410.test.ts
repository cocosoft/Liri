/**
 * SiliconFlow 余额接口 410 永久退役短路回归（issue #2618）。
 */
import { afterEach, beforeEach, describe, expect, it, spyOn } from 'bun:test';
import {
  checkBalance,
  resetRecurringWarnForTest,
} from '../../../src/ai/providers/BalanceChecker';

const originalFetch = globalThis.fetch;

beforeEach(async () => {
  await resetRecurringWarnForTest();
});

afterEach(() => {
  globalThis.fetch = originalFetch;
});

describe('SiliconFlow 余额接口退役（issue #2618）', () => {
  it('HTTP 410 返回明确退役错误并短路后续请求', async () => {
    let calls = 0;
    globalThis.fetch = (async () => {
      calls += 1;
      return {
        status: 410,
        text: async () => JSON.stringify({ code: 410, message: 'not found' }),
      } as unknown as Response;
    }) as unknown as typeof fetch;

    const first = await checkBalance(
      'https://api.siliconflow.cn/v1',
      'sk-test'
    );
    expect(first.success).toBe(false);
    expect(first.error).toContain('已下线余额查询接口');
    expect(calls).toBe(1);

    const second = await checkBalance(
      'https://api.siliconflow.cn/v1',
      'sk-test'
    );
    expect(second.success).toBe(false);
    expect(second.error).toContain('已下线余额查询接口');
    expect(calls).toBe(1);
  });
});
