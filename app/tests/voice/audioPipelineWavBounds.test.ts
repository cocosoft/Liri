/**
 * AudioPipeline WAV 畸形 fmt 块边界回归（Issue #1561）
 */
import { describe, it, expect } from 'bun:test';
import {
  AudioPipeline,
  decodeWav,
} from '@openliri/service/services/voice/services/audioPipeline';

function makeBaseWav(): Buffer {
  const buf = Buffer.alloc(44);
  buf.write('RIFF', 0, 'ascii');
  buf.writeUInt32LE(36, 4);
  buf.write('WAVE', 8, 'ascii');
  return buf;
}

describe('AudioPipeline WAV 边界解析', () => {
  it('decodeWav 对 fmt 块读取越界返回 null 而不是抛 RangeError', () => {
    const malformed = makeBaseWav();
    malformed.write('JUNK', 12, 'ascii');
    malformed.writeUInt32LE(4, 16);
    malformed.write('fmt ', 24, 'ascii');
    malformed.writeUInt32LE(16, 28);
    malformed.writeUInt16LE(1, 32);
    malformed.writeUInt16LE(1, 34);
    malformed.writeUInt32LE(16000, 36);

    expect(decodeWav(malformed)).toBeNull();
  });

  it('parseWavHeader/fromBuffer 对截断 fmt 块不抛错并回退默认 PCM', () => {
    const malformed = makeBaseWav();
    malformed.write('JUNK', 12, 'ascii');
    malformed.writeUInt32LE(16, 16);
    malformed.write('fmt ', 36, 'ascii');
    malformed.writeUInt32LE(16, 40);

    expect(() => AudioPipeline.fromBuffer(malformed)).not.toThrow();
    const pipeline = AudioPipeline.fromBuffer(malformed);
    expect(pipeline.input.format).toBe('pcm_s16le');
  });

  it('正常 PCM WAV 仍能解析', () => {
    const normal = Buffer.concat([makeBaseWav(), Buffer.alloc(4)]);
    normal.write('fmt ', 12, 'ascii');
    normal.writeUInt32LE(16, 16);
    normal.writeUInt16LE(1, 20);
    normal.writeUInt16LE(1, 22);
    normal.writeUInt32LE(16000, 24);
    normal.writeUInt32LE(32000, 28);
    normal.writeUInt16LE(2, 32);
    normal.writeUInt16LE(16, 34);
    normal.write('data', 36, 'ascii');
    normal.writeUInt32LE(4, 40);
    const decoded = decodeWav(normal);
    expect(decoded?.sampleRate).toBe(16000);
    expect(decoded?.channels).toBe(1);
    expect(decoded?.bitsPerSample).toBe(16);
  });
});
