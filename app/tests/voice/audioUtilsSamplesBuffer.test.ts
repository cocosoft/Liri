/**
 * audioUtils.pcm16BufferToSamples 缓冲隔离回归（Issue #1655）
 */
import { describe, it, expect } from 'bun:test';
import { pcm16BufferToSamples } from '@openliri/service/services/voice/services/audioUtils';

describe('pcm16BufferToSamples 缓冲隔离', () => {
  it('连续等长调用返回独立数组，不覆盖先前结果', () => {
    const pcm1 = Buffer.alloc(2);
    pcm1.writeInt16LE(8192, 0);
    const first = pcm16BufferToSamples(pcm1);

    const pcm2 = Buffer.alloc(2);
    pcm2.writeInt16LE(-16384, 0);
    const second = pcm16BufferToSamples(pcm2);

    expect(second[0]).toBeCloseTo(-0.5, 2);
    expect(first[0]).toBeCloseTo(0.25, 2);
    expect(first).not.toBe(second);
  });

  it('奇数字节 Buffer 忽略尾字节不抛错', () => {
    const odd = Buffer.alloc(3);
    odd.writeInt16LE(16384, 0);
    expect(() => pcm16BufferToSamples(odd)).not.toThrow();
    const samples = pcm16BufferToSamples(odd);
    expect(samples.length).toBe(1);
    expect(samples[0]).toBeCloseTo(0.5, 2);
  });
});
