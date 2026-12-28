/**
 * AudioPipeline WAV 边界校验回归测试 (#1561)
 * 覆盖截断/畸形 fmt 块返回 null（不抛 RangeError）及正常 WAV 解析
 */

import { describe, it, expect } from 'bun:test';

import {
  AudioPipeline,
  decodeWav,
} from '../../../packages/service/src/services/voice/services/audioPipeline';

/** 构造标准 44 字节头部 + PCM 数据的 WAV Buffer */
function makePcmWav(
  pcmBytes = 4,
  sampleRate = 16000,
  channels = 1,
  bitsPerSample = 16
): Buffer {
  const buf = Buffer.alloc(44 + pcmBytes);
  const blockAlign = channels * (bitsPerSample / 8);
  const byteRate = sampleRate * blockAlign;

  buf.write('RIFF', 0);
  buf.writeUInt32LE(36 + pcmBytes, 4);
  buf.write('WAVE', 8);
  buf.write('fmt ', 12);
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20); // PCM
  buf.writeUInt16LE(channels, 22);
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(byteRate, 28);
  buf.writeUInt16LE(blockAlign, 32);
  buf.writeUInt16LE(bitsPerSample, 34);
  buf.write('data', 36);
  buf.writeUInt32LE(pcmBytes, 40);
  return buf;
}

/** 构造 issue #1561 的畸形 44 字节 WAV：JUNK 跳过 8 字节后 fmt 贴近末尾 */
function makeTruncatedFmtWav(audioFormat = 1, fmtChunkSize = 16): Buffer {
  const buf = Buffer.alloc(44);
  buf.write('RIFF', 0);
  buf.writeUInt32LE(36, 4);
  buf.write('WAVE', 8);
  buf.write('JUNK', 12);
  buf.writeUInt32LE(8, 16); // next chunk at offset 28
  buf.write('fmt ', 28);
  buf.writeUInt32LE(fmtChunkSize, 32);
  buf.writeUInt16LE(audioFormat, 36); // offset + 8
  return buf;
}

describe('AudioPipeline WAV fmt 边界校验 (#1561)', () => {
  it('decodeWav 对截断 fmt 块返回 null 而不是抛 RangeError', () => {
    const malformed = makeTruncatedFmtWav(1, 16);
    expect(decodeWav(malformed)).toBeNull();
  });

  it('AudioPipeline.fromBuffer 对截断 fmt 块不抛错并回退默认 PCM 格式', () => {
    const malformed = makeTruncatedFmtWav(1, 16);
    const pipeline = AudioPipeline.fromBuffer(malformed);
    expect(pipeline.input).toEqual({
      format: 'pcm_s16le',
      sampleRate: 16000,
      channels: 1,
    });
  });

  it('decodeWav 和 fromBuffer 对小于 16 或越界的 fmt chunkSize 返回 null / 回退', () => {
    const shortChunk = makePcmWav(4);
    shortChunk.writeUInt32LE(12, 16); // fmt chunkSize < 16
    expect(decodeWav(shortChunk)).toBeNull();
    expect(AudioPipeline.fromBuffer(shortChunk).input).toEqual({
      format: 'pcm_s16le',
      sampleRate: 16000,
      channels: 1,
    });

    const overflowChunk = makePcmWav(4);
    overflowChunk.writeUInt32LE(1024, 16); // offset + 8 + chunkSize > length
    expect(decodeWav(overflowChunk)).toBeNull();
    expect(AudioPipeline.fromBuffer(overflowChunk).input).toEqual({
      format: 'pcm_s16le',
      sampleRate: 16000,
      channels: 1,
    });
  });

  it('正常 44 字节头部 WAV 仍解析正确', () => {
    const wav = makePcmWav(4, 16000, 1, 16);
    wav.writeInt16LE(1234, 44);
    wav.writeInt16LE(-1234, 46);

    const decoded = decodeWav(wav);
    expect(decoded).not.toBeNull();
    expect(decoded?.sampleRate).toBe(16000);
    expect(decoded?.channels).toBe(1);
    expect(decoded?.bitsPerSample).toBe(16);
    expect(decoded?.pcmData.length).toBe(4);
    expect(decoded?.pcmData.readInt16LE(0)).toBe(1234);
    expect(decoded?.pcmData.readInt16LE(2)).toBe(-1234);

    const pipeline = AudioPipeline.fromBuffer(wav);
    expect(pipeline.input).toEqual({
      format: 'wav',
      sampleRate: 16000,
      channels: 1,
    });
  });
});
