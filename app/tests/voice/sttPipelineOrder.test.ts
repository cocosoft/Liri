/**
 * STT 管线顺序与默认语言回归（P1-01/P1-02）
 */
import { describe, it, expect, afterEach, afterAll, spyOn } from 'bun:test';
import { EventEmitter } from 'events';
import { spawn as realSpawn } from 'child_process';
import { setSpawnImpl, type SpawnFn } from '@openliri/infra/utils/spawnPort';
import { DEFAULT_LOCALE } from '@openliri/infra/constants';
import * as audioFormatConverter from '@openliri/service/services/voice/services/audioFormatConverter';
import { STTRegistry } from '@openliri/service/services/voice/services/sttRegistry';
import { VoiceService } from '@openliri/service/services/voice/services/voiceService';
import type { STTProvider } from '@openliri/service/services/voice/services/sttProvider';

interface CapturedCall {
  audio?: Buffer;
  options?: Record<string, unknown>;
}

const restoreFns: Array<() => void> = [];

const fakeFfmpegSpawn = ((_cmd: string, _args: string[]) => {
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
      queueMicrotask(() => {
        proc.stdout.emit('data', Buffer.alloc(3200, 0x11));
        proc.emit('close', 0);
      });
    },
  };
  return proc;
}) as unknown as SpawnFn;

function makeMockProvider(id: string, captured: CapturedCall): STTProvider {
  return {
    id,
    name: id,
    type: 'local',
    supportsStreaming: false,
    supportsKeyterms: true,
    isAvailable: () => true,
    transcribe: async (audio, options) => {
      captured.audio = audio;
      captured.options = options as Record<string, unknown> | undefined;
      return { text: 'ok', confidence: 1, isFinal: true, provider: id };
    },
  };
}

afterEach(() => {
  while (restoreFns.length) restoreFns.pop()!();
});

afterAll(() => {
  setSpawnImpl(realSpawn);
});

describe('STT pipeline order', () => {
  it('WebM 先归一化为 PCM 再预处理，不把容器字节当 PCM 预处理', async () => {
    const ffmpegSpy = spyOn(
      audioFormatConverter,
      'isFFmpegAvailable'
    ).mockResolvedValue(true);
    restoreFns.push(() => ffmpegSpy.mockRestore());
    setSpawnImpl(fakeFfmpegSpawn);

    const captured: CapturedCall = {};
    const id = 'mock-normalize';
    STTRegistry.register(makeMockProvider(id, captured), true);
    restoreFns.push(() => STTRegistry.unregister(id));

    const webm = Buffer.concat([
      Buffer.from([0x1a, 0x45, 0xdf, 0xa3]),
      Buffer.alloc(3200, 0),
    ]);
    const service = new VoiceService();
    const result = await service.recognizeSpeech(webm, {
      language: 'zh-CN',
      skipCache: true,
    });

    expect(result?.text).toBe('ok');
    expect(captured.audio).toBeDefined();
    expect(captured.audio!.length).toBe(3200);
    // 归一化后的 PCM 必须经过预处理（0x1111 → 归一化到 ~0.15 后 ≈ 4915），
    // 而不是容器字节被当 PCM 预处理后再由 Registry 转码。
    expect(captured.audio!.readInt16LE(0)).toBeGreaterThan(4500);
    service.destroy();
  });

  it('未传 language 时按 DEFAULT_LOCALE 传给 Provider，而不是 undefined', async () => {
    const captured: CapturedCall = {};
    const id = 'mock-default-lang';
    STTRegistry.register(makeMockProvider(id, captured), true);
    restoreFns.push(() => STTRegistry.unregister(id));

    await STTRegistry.transcribe(
      Buffer.alloc(301, 1),
      { skipCache: true } as never,
      id
    );

    expect(captured.options?.language).toBe(DEFAULT_LOCALE);
  });
});
