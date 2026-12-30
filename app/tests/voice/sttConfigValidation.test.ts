/**
 * STTRegistry 并发/队列配置参数校验回归（issue #2527）。
 */
import { describe, expect, it } from 'bun:test';
import { STTRegistry } from '@openliri/service/services/voice/services/sttRegistry';

describe('STTRegistry 并发/队列配置校验（issue #2527）', () => {
  it('非法并发/队列/超时抛 RangeError 且不部分修改', () => {
    STTRegistry.setConcurrencyLimit('local', 2);
    for (const bad of [0, -1, Number.NaN, Infinity, 1.5]) {
      expect(() => STTRegistry.setConcurrencyLimit('local', bad)).toThrow(
        RangeError
      );
    }
    expect(() => STTRegistry.setConcurrencyLimit('', 1)).toThrow(RangeError);

    STTRegistry.setQueueConfig('local', 5, 1000);
    expect(() => STTRegistry.setQueueConfig('local', -1, 1000)).toThrow(
      RangeError
    );
    expect(() => STTRegistry.setQueueConfig('local', 1.5, 1000)).toThrow(
      RangeError
    );
    expect(() => STTRegistry.setQueueConfig('local', 3, -1)).toThrow(
      RangeError
    );
    expect(() => STTRegistry.setQueueConfig('local', 3, Number.NaN)).toThrow(
      RangeError
    );
    expect(() => STTRegistry.setQueueConfig('', 1, 1000)).toThrow(RangeError);

    const internals = STTRegistry as unknown as {
      defaultInstance: {
        semaphoreConfigs: Record<
          string,
          { max: number; maxQueue: number; acquireTimeoutMs: number }
        >;
      };
    };
    expect(internals.defaultInstance.semaphoreConfigs.local).toEqual({
      max: 2,
      maxQueue: 5,
      acquireTimeoutMs: 1000,
    });
  });

  it('合法配置可设置', () => {
    expect(() => STTRegistry.setConcurrencyLimit('cloud', 4)).not.toThrow();
    expect(() => STTRegistry.setQueueConfig('cloud', 10, 0)).not.toThrow();
  });
});
