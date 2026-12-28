/**
 * PCMAudioBuffer/AudioProcessor 分片参数校验回归（Issue #1757）
 */
import { describe, it, expect } from 'bun:test';
import {
  AudioProcessor,
  PCMAudioBuffer,
} from '../../../packages/service/src/voice/AudioPipeline';

describe('AudioPipeline 分片参数校验', () => {
  it('estimateChunkCount 拒绝 0/负数/NaN 分片时长', () => {
    expect(() => AudioProcessor.estimateChunkCount(100, 0)).toThrow(RangeError);
    expect(() => AudioProcessor.estimateChunkCount(100, -5)).toThrow(
      RangeError
    );
    expect(() => AudioProcessor.estimateChunkCount(100, Number.NaN)).toThrow(
      RangeError
    );
    expect(() => AudioProcessor.estimateChunkCount(100, Infinity)).toThrow(
      RangeError
    );
    expect(AudioProcessor.estimateChunkCount(100, 20)).toBe(5);
    expect(AudioProcessor.estimateChunkCount(0)).toBe(0);
  });

  it('toChunks 拒绝非正/非法 chunkSize 而不挂起', () => {
    const buffer = new PCMAudioBuffer();
    buffer.appendBuffer(Buffer.alloc(100));
    expect(() => buffer.toChunks(0)).toThrow(RangeError);
    expect(() => buffer.toChunks(-1)).toThrow(RangeError);
    expect(() => buffer.toChunks(Number.NaN)).toThrow(RangeError);
    expect(buffer.toChunks(20)).toHaveLength(5);
  });
});
