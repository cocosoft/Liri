/**
 * isFFmpegAvailable customPath 缓存污染回归（Issue #1699）
 */
import { afterEach, describe, it, expect } from 'bun:test';
import {
  isFFmpegAvailable,
  resetFFmpegCache,
} from '@openliri/service/services/voice/services/audioFormatConverter';

afterEach(() => {
  resetFFmpegCache();
});

describe('isFFmpegAvailable 缓存隔离', () => {
  it('customPath 探测结果不污染默认 ffmpeg 缓存', async () => {
    resetFFmpegCache();
    const baseline = await isFFmpegAvailable();
    resetFFmpegCache();

    expect(await isFFmpegAvailable('/definitely/not/existing/ffmpeg')).toBe(
      false
    );
    expect(await isFFmpegAvailable()).toBe(baseline);
  });
});
