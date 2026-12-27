/**
 * TTSRegistry.chunkedSpeak 缓存键回归（Issue #1394）
 *
 * 长文本分片缓存必须按解析后的真实 Provider 区分，
 * 默认 Provider 切换后不能命中旧 Provider 的音频。
 */
import { describe, it, expect, afterEach } from 'bun:test';
import { TTSRegistry } from '@openliri/service/services/voice/services/ttsProvider';
import type { TTSProvider } from '@openliri/service/services/voice/services/ttsTypes';

const registered: string[] = [];

function wavWithConstant(
  value: number,
  samples = 2400,
  sampleRate = 24000
): Buffer {
  const pcm = Buffer.alloc(samples * 2);
  for (let i = 0; i < samples; i++) pcm.writeInt16LE(value, i * 2);
  const header = Buffer.alloc(44);
  header.write('RIFF', 0, 'ascii');
  header.writeUInt32LE(36 + pcm.length, 4);
  header.write('WAVE', 8, 'ascii');
  header.write('fmt ', 12, 'ascii');
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(sampleRate * 2, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write('data', 36, 'ascii');
  header.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([header, pcm]);
}

function makeProvider(
  name: string,
  value: number,
  calls: { count: number }
): TTSProvider {
  return {
    name,
    supportedFormats: ['wav'],
    getVoices: () => [],
    speak: async () => {
      calls.count++;
      return {
        success: true,
        audioData: wavWithConstant(value),
        audioFormat: 'wav',
      };
    },
  };
}

afterEach(() => {
  TTSRegistry.clearCache();
  for (const name of registered.splice(0)) {
    TTSRegistry.unregister(name);
  }
});

describe('TTSRegistry.chunkedSpeak 缓存键包含真实 Provider', () => {
  it('默认 Provider 从 A 切到 B 后，同一长文本由 B 重新合成', async () => {
    const nameA = `chunk-cache-a-${Date.now()}`;
    const nameB = `chunk-cache-b-${Date.now()}`;
    const callsA = { count: 0 };
    const callsB = { count: 0 };

    TTSRegistry.register(makeProvider(nameA, 1000, callsA), true);
    registered.push(nameA);
    TTSRegistry.register(makeProvider(nameB, 2000, callsB));
    registered.push(nameB);

    const text = '第一句内容。'.repeat(200);

    const first = await TTSRegistry.chunkedSpeak({ text });
    expect(first.success).toBe(true);
    expect(first.audioData!.readInt16LE(44)).toBe(1000);
    expect(callsA.count).toBeGreaterThan(0);

    // 切换默认 Provider 为 B（同名重新注册并 setAsDefault）
    TTSRegistry.register(makeProvider(nameB, 2000, callsB), true);

    const second = await TTSRegistry.chunkedSpeak({ text });
    expect(second.success).toBe(true);
    expect(callsB.count).toBeGreaterThan(0);
    expect(second.audioData!.readInt16LE(44)).toBe(2000);
  });
});
