/**
 * TTS 分片配置参数校验回归（Issue #1776）
 */
import { afterEach, describe, expect, it } from 'bun:test';
import { TTSRegistry } from '@openliri/service/services/voice/services/ttsProvider';

afterEach(() => {
  TTSRegistry.configureChunking({
    maxChunkSize: 1000,
    maxConcurrency: 3,
    crossFadeMs: 50,
  });
});

describe('TTSRegistry.configureChunking 参数校验', () => {
  it('拒绝非法 maxChunkSize/maxConcurrency/crossFadeMs', () => {
    for (const config of [
      { maxChunkSize: 0 },
      { maxChunkSize: -1 },
      { maxChunkSize: 1.5 },
      { maxChunkSize: Number.NaN },
      { maxConcurrency: 0 },
      { maxConcurrency: -1 },
      { maxConcurrency: 1.5 },
      { crossFadeMs: -1 },
      { crossFadeMs: Number.NaN },
    ]) {
      expect(() => TTSRegistry.configureChunking(config)).toThrow(RangeError);
    }
  });

  it('合法配置仍可设置', () => {
    expect(() =>
      TTSRegistry.configureChunking({
        maxChunkSize: 1000,
        maxConcurrency: 3,
        crossFadeMs: 50,
      })
    ).not.toThrow();
  });
});
