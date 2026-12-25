/**
 * TTS 长文本分片回归（P0-05）
 *
 * 覆盖：并发分片结果顺序、边界修补不丢字、非 WAV 分片不得按 PCM 伪造 WAV。
 */
import { describe, it, expect, afterEach } from 'bun:test';
import { EventEmitter } from 'events';
import { spawn as realSpawn } from 'child_process';
import { setSpawnImpl, type SpawnFn } from '@openliri/infra/utils/spawnPort';
import { TTSRegistry } from '@openliri/service/services/voice/services/ttsProvider';
import type {
  TTSProvider,
  TTSSpeakOptions,
  TTSSpeakResult,
} from '@openliri/service/services/voice/services/ttsTypes';

const delay = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

const registered: string[] = [];
const receivedTexts: string[] = [];

afterEach(() => {
  for (const name of registered.splice(0)) {
    TTSRegistry.unregister(name);
  }
  receivedTexts.length = 0;
});

function wavWithConstant(value: number, samples = 4800, sampleRate = 24000): Buffer {
  const pcm = Buffer.alloc(samples * 2);
  for (let i = 0; i < samples; i++) {
    pcm.writeInt16LE(value, i * 2);
  }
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
  speak: (options: TTSSpeakOptions, callIndex: number) => Promise<TTSSpeakResult>
): TTSProvider {
  let callIndex = 0;
  return {
    name,
    supportedFormats: ['wav', 'mp3'],
    getVoices: () => [],
    speak: async (options) => {
      receivedTexts.push(options.text);
      return speak(options, callIndex++);
    },
  };
}

function longText(): string {
  return Array.from({ length: 400 }, (_, i) => `第${i + 1}句内容。`).join('');
}

describe('TTSRegistry.chunkedSpeak · 分片正确性', () => {
  it('并发分片按文本顺序拼接，不按完成顺序', async () => {
    const name = `mock-order-${Date.now()}`;
    const provider = makeProvider(name, async (_options, callIndex) => {
      // 第一片最慢、最后一片最快，强制完成顺序与文本顺序相反
      await delay(Math.max(0, 60 - callIndex * 20));
      return {
        success: true,
        audioData: wavWithConstant(callIndex + 1),
        audioFormat: 'wav',
      };
    });
    TTSRegistry.register(provider, true);
    registered.push(name);

    const result = await TTSRegistry.chunkedSpeak(
      { text: longText() },
      name
    );

    expect(result.success).toBe(true);
    expect(result.audioData).toBeDefined();
    const output = result.audioData!;
    expect(output.readInt16LE(44)).toBe(1);
    expect(output.readInt16LE(output.length - 2)).toBe(receivedTexts.length);
  });

  it('边界修补回退英文词时，下一片重新接上且不丢字', async () => {
    const name = `mock-boundary-${Date.now()}`;
    const provider = makeProvider(name, async () => ({
      success: true,
      audioData: wavWithConstant(1),
      audioFormat: 'wav',
    }));
    TTSRegistry.register(provider, true);
    registered.push(name);

    const text = '1'.repeat(995) + 'hello world';
    const result = await TTSRegistry.chunkedSpeak({ text }, name);

    expect(result.success).toBe(true);
    expect(receivedTexts.length).toBeGreaterThan(1);
    expect(receivedTexts.join('')).toBe(text);
  });

  it('非 WAV 分片解码失败时明确失败，不把压缩字节伪造成 WAV', async () => {
    const name = `mock-mp3-${Date.now()}`;
    const provider = makeProvider(name, async () => ({
      success: true,
      audioData: Buffer.from('ID3-not-really-wav'),
      audioFormat: 'mp3',
    }));
    TTSRegistry.register(provider, true);
    registered.push(name);

    const fakeSpawn = ((_cmd: string, _args: string[]) => {
      const proc = new EventEmitter() as EventEmitter & {
        stdout: EventEmitter;
        stderr: EventEmitter;
        stdin: { write: () => void; end: () => void };
      };
      proc.stdout = new EventEmitter();
      proc.stderr = new EventEmitter();
      proc.stdin = {
        write: () => {},
        end: () => {
          queueMicrotask(() => proc.emit('close', 1));
        },
      };
      return proc;
    }) as unknown as SpawnFn;

    setSpawnImpl(fakeSpawn);
    try {
      const result = await TTSRegistry.chunkedSpeak(
        { text: longText() },
        name
      );
      expect(result.success).toBe(false);
      expect(result.error).toMatch(/解码|转码|ffmpeg|音频/i);
    } finally {
      setSpawnImpl(realSpawn);
    }
  });
});
