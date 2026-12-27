/**
 * TTS 长文本分片代理对边界回归（Issue #1409）
 */
import { describe, it, expect, afterEach } from 'bun:test';
import { TTSRegistry } from '@openliri/service/services/voice/services/ttsProvider';
import type { TTSProvider } from '@openliri/service/services/voice/services/ttsTypes';

const registered: string[] = [];

function hasLoneSurrogate(text: string): boolean {
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = text.charCodeAt(i + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) return true;
      i++;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
}

function wavConstant(value: number): Buffer {
  const pcm = Buffer.alloc(2400 * 2, value);
  for (let i = 0; i < 2400; i++) pcm.writeInt16LE(value, i * 2);
  const header = Buffer.alloc(44);
  header.write('RIFF', 0, 'ascii');
  header.writeUInt32LE(36 + pcm.length, 4);
  header.write('WAVE', 8, 'ascii');
  header.write('fmt ', 12, 'ascii');
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(24000, 24);
  header.writeUInt32LE(48000, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write('data', 36, 'ascii');
  header.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([header, pcm]);
}

afterEach(() => {
  TTSRegistry.clearCache();
  for (const name of registered.splice(0)) TTSRegistry.unregister(name);
});

describe('ChunkedSynthesizer emoji 代理对边界', () => {
  it('硬切点落在 emoji 代理对中间时不产生孤立代理项', async () => {
    const name = `chunk-emoji-${Date.now()}`;
    const received: string[] = [];
    const provider: TTSProvider = {
      name,
      supportedFormats: ['wav'],
      getVoices: () => [],
      speak: async (options) => {
        received.push(options.text);
        return {
          success: true,
          audioData: wavConstant(1000),
          audioFormat: 'wav',
        };
      },
    };
    TTSRegistry.register(provider, true);
    registered.push(name);
    TTSRegistry.clearCache();

    const text = 'a' + '😀'.repeat(600);
    const result = await TTSRegistry.chunkedSpeak({ text });

    expect(result.success).toBe(true);
    expect(received.length).toBeGreaterThan(1);
    for (const chunk of received) {
      expect(hasLoneSurrogate(chunk)).toBe(false);
    }
    expect(received.join('')).toBe(text);
  });
});
