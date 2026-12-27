import { describe, expect, it } from 'bun:test';

import { ErrorHandler } from '../src/core/utils/ErrorHandler';

describe('ErrorHandler retry 与 rethrow 顺序', () => {
  it('handleSync：retry+rethrow 按 maxRetries 重试并在成功时返回结果', () => {
    let calls = 0;
    const result = ErrorHandler.handleSync(
      () => {
        calls++;
        if (calls < 3) throw new Error(`e${calls}`);
        return 'ok';
      },
      { recoveryStrategy: 'retry', maxRetries: 2, rethrow: true }
    );

    expect(calls).toBe(3);
    expect(result).toEqual({ success: true, result: 'ok', retries: 2 });
  });

  it('handleSync：retry+rethrow 耗尽后抛出最后一次错误', () => {
    let calls = 0;
    let caught: unknown;
    try {
      ErrorHandler.handleSync(
        () => {
          calls++;
          throw new Error(`e${calls}`);
        },
        { recoveryStrategy: 'retry', maxRetries: 2, rethrow: true }
      );
    } catch (error) {
      caught = error;
    }

    expect(calls).toBe(3);
    expect((caught as Error).message).toBe('e3');
  });

  it('handleAsync：retry+rethrow 耗尽后抛出最后一次错误', async () => {
    let calls = 0;
    await expect(
      ErrorHandler.handleAsync(
        async () => {
          calls++;
          throw new Error(`e${calls}`);
        },
        {
          recoveryStrategy: 'retry',
          maxRetries: 2,
          retryInterval: 0,
          rethrow: true,
        }
      )
    ).rejects.toThrow('e3');
    expect(calls).toBe(3);
  });

  it('handleSync：fallback（无 rethrow）仍返回回退值', () => {
    const result = ErrorHandler.handleSync<number>(
      () => {
        throw new Error('boom');
      },
      { recoveryStrategy: 'fallback', fallbackValue: 7 }
    );

    expect(result).toEqual({ success: true, result: 7, retries: 0 });
  });
});
