/**
 * AudioLevelMeter rmsFromBuffer 边界回归（Issue #1607）
 */
import { describe, it, expect } from 'bun:test';
import { AudioLevelMeter } from '@openliri/service/services/voice/services/audioLevelMeter';

describe('AudioLevelMeter.rmsFromBuffer 边界', () => {
  it('空 Buffer 返回 0 而不是 NaN', () => {
    expect(AudioLevelMeter.rmsFromBuffer(Buffer.alloc(0))).toBe(0);
  });

  it('奇数字节 Buffer 忽略尾部残字节不抛 RangeError', () => {
    const odd = Buffer.alloc(3);
    odd.writeInt16LE(16384, 0);
    expect(() => AudioLevelMeter.rmsFromBuffer(odd)).not.toThrow();
    expect(AudioLevelMeter.rmsFromBuffer(odd)).toBeCloseTo(0.5, 2);
  });

  it('正常 PCM16 样本 RMS 计算正确', () => {
    const buf = Buffer.alloc(4);
    buf.writeInt16LE(16384, 0);
    buf.writeInt16LE(-16384, 2);
    expect(AudioLevelMeter.rmsFromBuffer(buf)).toBeCloseTo(0.5, 2);
  });
});
