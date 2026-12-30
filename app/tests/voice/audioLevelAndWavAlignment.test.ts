/**
 * 音频 RMS 对齐与 WAV 奇数 chunk 解析回归（issue #2200 / #2199）。
 */
import { describe, expect, it } from 'bun:test';
import { AudioLevelMeter } from '@openliri/service/services/voice/services/audioLevelMeter';
import { decodeWav } from '@openliri/service/services/voice/services/audioPipeline';

describe('AudioLevelMeter 非对齐 byteOffset（issue #2200）', () => {
  it('byteOffset 为奇数时不抛 RangeError 且计算保持一致', () => {
    const samples = Buffer.alloc(8);
    samples.writeInt16LE(1000, 0);
    samples.writeInt16LE(-1000, 2);
    samples.writeInt16LE(2000, 4);
    samples.writeInt16LE(-2000, 6);
    const backing = Buffer.concat([Buffer.from([0]), samples]);
    const view = backing.subarray(1);
    expect(view.byteOffset % 2).toBe(1);
    expect(() => AudioLevelMeter.rmsFromBuffer(view)).not.toThrow();
    expect(AudioLevelMeter.rmsFromBuffer(view)).toBeCloseTo(
      AudioLevelMeter.rmsFromBuffer(samples),
      5
    );
  });
});

describe('decodeWav 奇数 chunk 对齐（issue #2199）', () => {
  it('跳过奇数大小元数据 chunk 的 padding 后正确读取 fmt/data', () => {
    const pcm = Buffer.alloc(4);
    pcm.writeInt16LE(100, 0);
    pcm.writeInt16LE(-100, 2);
    const fmt = Buffer.alloc(16);
    fmt.writeUInt16LE(1, 0); // PCM
    fmt.writeUInt16LE(1, 2); // mono
    fmt.writeUInt32LE(16000, 4);
    fmt.writeUInt32LE(32000, 8);
    fmt.writeUInt16LE(2, 12);
    fmt.writeUInt16LE(16, 14);
    const oddChunk = Buffer.from('abcdX', 'ascii'); // size 5 + 1 padding byte
    const parts = [
      Buffer.from('RIFF', 'ascii'),
      Buffer.alloc(4),
      Buffer.from('WAVE', 'ascii'),
      Buffer.from('fmt ', 'ascii'),
      Buffer.alloc(4),
      fmt,
      Buffer.from('LIST', 'ascii'),
      Buffer.alloc(4),
      oddChunk,
      Buffer.alloc(1),
      Buffer.from('data', 'ascii'),
      Buffer.alloc(4),
      pcm,
    ];
    parts[1]!.writeUInt32LE(4 + (8 + 16) + (8 + 5 + 1) + (8 + 4), 0);
    parts[4]!.writeUInt32LE(16, 0);
    parts[7]!.writeUInt32LE(5, 0);
    parts[11]!.writeUInt32LE(4, 0);
    const wav = Buffer.concat(parts);
    const decoded = decodeWav(wav);
    expect(decoded).not.toBeNull();
    expect(decoded?.sampleRate).toBe(16000);
    expect(decoded?.channels).toBe(1);
    expect(decoded?.pcmData.equals(pcm)).toBe(true);
  });
});
