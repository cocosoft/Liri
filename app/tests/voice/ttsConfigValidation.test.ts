/** #1944/#1946：TTS 队列/缓存配置非法值 fail-loud。 */
import { describe, expect, it } from 'bun:test';
import { TTSRegistry } from '@openliri/service/services/voice/services/ttsProvider';

describe('TTS 配置校验（#1944/#1946）', () => {
  it('非法 cache 配置抛 RangeError 且不生效', () => {
    expect(() =>
      TTSRegistry.configureCache({ maxEntries: Number.NaN })
    ).toThrow(RangeError);
    expect(() => TTSRegistry.configureCache({ maxBytes: -1 })).toThrow(
      RangeError
    );
    expect(() => TTSRegistry.configureCache({ ttlMs: Number.NaN })).toThrow(
      RangeError
    );
    expect(() => TTSRegistry.configureCache({ maxEntries: 1.5 })).toThrow(
      RangeError
    );
  });

  it('非法 queue 配置抛 RangeError', () => {
    expect(() => TTSRegistry.configureQueue({ concurrency: 0 })).toThrow(
      RangeError
    );
    expect(() =>
      TTSRegistry.configureQueue({ concurrency: Number.NaN })
    ).toThrow(RangeError);
    expect(() => TTSRegistry.configureQueue({ concurrency: 1.5 })).toThrow(
      RangeError
    );
    expect(() =>
      TTSRegistry.configureQueue({ enabled: 'yes' as never })
    ).toThrow(RangeError);
  });
});
