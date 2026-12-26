/**
 * STT 音频格式契约回归（P1-01）
 */
import { describe, it, expect } from 'bun:test';
import {
  ensureWavContainer,
  detectAudioContainer,
} from '@openliri/service/services/voice/services/audioNormalizer';
import { prepareCloudAudioPayload } from '@openliri/service/services/voice/services/cloudSTTProvider';
import {
  buildWorkerScript,
  parseWavHeader,
  LocalSTTProvider,
} from '@openliri/service/services/voice/services/localSTTProvider';

function makeWavHeader(
  sampleRate: number,
  channels: number,
  bits = 16
): Buffer {
  const header = Buffer.alloc(44);
  header.write('RIFF', 0, 'latin1');
  header.writeUInt32LE(36, 4);
  header.write('WAVE', 8, 'latin1');
  header.write('fmt ', 12, 'latin1');
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(channels, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(sampleRate * channels * (bits / 8), 28);
  header.writeUInt16LE(channels * (bits / 8), 32);
  header.writeUInt16LE(bits, 34);
  header.write('data', 36, 'latin1');
  header.writeUInt32LE(0, 40);
  return header;
}

describe('STT format contract', () => {
  it('裸 PCM 包装为 WAV，已 WAV 原样透传，未转码压缩容器显式拒绝', () => {
    const pcm = Buffer.alloc(320, 0x11);
    const wrapped = ensureWavContainer(pcm);
    expect(detectAudioContainer(wrapped)).toBe('wav');
    expect(wrapped.readUInt32LE(40)).toBe(pcm.length);

    const wav = Buffer.concat([makeWavHeader(16000, 1), Buffer.alloc(64, 1)]);
    expect(ensureWavContainer(wav)).toBe(wav);

    const webm = Buffer.concat([
      Buffer.from([0x1a, 0x45, 0xdf, 0xa3]),
      Buffer.alloc(32, 0),
    ]);
    expect(() => ensureWavContainer(webm)).toThrow();
  });

  it('Cloud STT 按容器选择文件名/Content-Type：裸 PCM 转 WAV，压缩容器透传', () => {
    const pcmPayload = prepareCloudAudioPayload(Buffer.alloc(320, 1));
    expect(detectAudioContainer(pcmPayload.data)).toBe('wav');
    expect(pcmPayload.fileName).toBe('audio.wav');
    expect(pcmPayload.contentType).toBe('audio/wav');

    const webm = Buffer.concat([
      Buffer.from([0x1a, 0x45, 0xdf, 0xa3]),
      Buffer.alloc(32, 0),
    ]);
    const webmPayload = prepareCloudAudioPayload(webm);
    expect(webmPayload.data).toBe(webm);
    expect(webmPayload.fileName).toBe('audio.webm');
    expect(webmPayload.contentType).toBe('audio/webm');
  });

  it('parseWavHeader 暴露 bitsPerSample，worker 按 channels 做下混', () => {
    const parsed = parseWavHeader(makeWavHeader(16000, 2, 16));
    expect(parsed?.bitsPerSample).toBe(16);

    const script = buildWorkerScript();
    expect(script).toContain('channels');
    expect(script).toContain('reshape');
    expect(script).toContain('mean(axis=1)');
  });

  it('LocalSTTProvider 在启动 Python worker 前拒绝非 16-bit WAV', async () => {
    const wav = Buffer.concat([
      makeWavHeader(16000, 1, 24),
      Buffer.alloc(48, 0),
    ]);
    const result = await new LocalSTTProvider().transcribe(wav, {
      language: 'zh-CN',
    });
    expect(result.text).toBe('');
    expect(result.error?.message).toContain('16-bit');
  });
});
