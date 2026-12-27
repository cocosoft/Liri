/**
 * 压缩音频容器识别与 STT 处理回归（Issue #1377）
 *
 * MP3/FLAC/AAC/WMA 已在上传/字幕接口声明支持，必须按真实容器处理：
 * ffmpeg 可用时转码；Local/ensureWavContainer 不得把压缩字节当 PCM/WAV；
 * Cloud 需按真实容器文件名与 Content-Type 透传。
 */
import { describe, it, expect, afterEach, spyOn } from 'bun:test';
import { EventEmitter } from 'events';
import { spawn as realSpawn } from 'child_process';
import { setSpawnImpl, type SpawnFn } from '@openliri/infra/utils/spawnPort';
import * as audioFormatConverter from '@openliri/service/services/voice/services/audioFormatConverter';
import {
  detectAudioContainer,
  normalizeAudioForSTT,
  ensureWavContainer,
} from '@openliri/service/services/voice/services/audioNormalizer';
import { prepareCloudAudioPayload } from '@openliri/service/services/voice/services/cloudSTTProvider';
import { LocalSTTProvider } from '@openliri/service/services/voice/services/localSTTProvider';

const restoreFns: Array<() => void> = [];

afterEach(() => {
  while (restoreFns.length) restoreFns.pop()!();
  setSpawnImpl(realSpawn);
});

const padded = (...bytes: number[]): Buffer =>
  Buffer.concat([Buffer.from(bytes), Buffer.alloc(32)]);

const MP3_ID3 = Buffer.concat([Buffer.from('ID3'), Buffer.alloc(32, 0)]);
const MP3_FRAME = padded(0xff, 0xfb, 0x90, 0x64);
const FLAC = Buffer.concat([Buffer.from('fLaC'), Buffer.alloc(32)]);
const AAC_ADTS = padded(0xff, 0xf1, 0x50, 0x80);
const WMA_ASF = padded(0x30, 0x26, 0xb2, 0x75, 0x8e, 0x66, 0xcf, 0x11);

function fakePipeSpawn(
  output: Buffer,
  onArgs?: (args: string[]) => void
): SpawnFn {
  return ((_cmd: string, args: string[]) => {
    onArgs?.(args);
    const proc = new EventEmitter() as EventEmitter & {
      stdout: EventEmitter;
      stderr: EventEmitter;
      stdin: { write: (chunk: Buffer) => void; end: () => void };
    };
    proc.stdout = new EventEmitter();
    proc.stderr = new EventEmitter();
    proc.stdin = {
      write: () => {},
      end: () => {
        queueMicrotask(() => {
          proc.stdout.emit('data', output);
          proc.emit('close', 0);
        });
      },
    };
    return proc;
  }) as unknown as SpawnFn;
}

describe('压缩音频容器识别（Issue #1377）', () => {
  it('detectAudioContainer 识别 MP3(含 ID3/frame sync)/FLAC/AAC/WMA', () => {
    expect(detectAudioContainer(MP3_ID3)).toBe('mp3');
    expect(detectAudioContainer(MP3_FRAME)).toBe('mp3');
    expect(detectAudioContainer(FLAC)).toBe('flac');
    expect(detectAudioContainer(AAC_ADTS)).toBe('aac');
    expect(detectAudioContainer(WMA_ASF)).toBe('wma');
  });

  it('MP3 在 ffmpeg 可用时被归一化转码为 PCM16 16kHz mono', async () => {
    const ffmpegAvail = spyOn(
      audioFormatConverter,
      'isFFmpegAvailable'
    ).mockResolvedValue(true);
    restoreFns.push(() => ffmpegAvail.mockRestore());

    const pcm = Buffer.from([0x01, 0x02, 0x03, 0x04]);
    let spawned = 0;
    setSpawnImpl(
      fakePipeSpawn(pcm, (args) => {
        spawned++;
        expect(args).toContain('s16le');
      })
    );

    const result = await normalizeAudioForSTT(MP3_FRAME);

    expect(result.container).toBe('mp3');
    expect(result.converted).toBe(true);
    expect(spawned).toBe(1);
    expect(result.buffer.equals(pcm)).toBe(true);
  });

  it('ensureWavContainer 拒绝未转码的压缩容器，不伪造 WAV', () => {
    expect(() => ensureWavContainer(MP3_FRAME)).toThrow(/音频容器/);
    expect(() => ensureWavContainer(FLAC)).toThrow(/音频容器/);
    expect(() => ensureWavContainer(AAC_ADTS)).toThrow(/音频容器/);
    expect(() => ensureWavContainer(WMA_ASF)).toThrow(/音频容器/);
  });

  it('Cloud STT 按真实压缩容器透传文件名与 Content-Type', () => {
    expect(prepareCloudAudioPayload(MP3_FRAME)).toMatchObject({
      fileName: 'audio.mp3',
      contentType: 'audio/mpeg',
    });
    expect(prepareCloudAudioPayload(FLAC)).toMatchObject({
      fileName: 'audio.flac',
      contentType: 'audio/flac',
    });
    expect(prepareCloudAudioPayload(AAC_ADTS)).toMatchObject({
      fileName: 'audio.aac',
      contentType: 'audio/aac',
    });
    expect(prepareCloudAudioPayload(WMA_ASF)).toMatchObject({
      fileName: 'audio.wma',
      contentType: 'audio/x-ms-wma',
    });
  });

  it('LocalSTTProvider 对未转码 MP3 显式失败，不按裸 PCM 启动 Python worker', async () => {
    let spawned = 0;
    const failingSpawn = (() => {
      spawned++;
      const proc = new EventEmitter() as EventEmitter & {
        stdout: EventEmitter;
        stderr: EventEmitter;
        stdin: { write: () => void; end: () => void };
      };
      proc.stdout = new EventEmitter();
      proc.stderr = new EventEmitter();
      proc.stdin = { write: () => {}, end: () => {} };
      queueMicrotask(() =>
        proc.emit('error', new Error('fake spawn should not run'))
      );
      return proc;
    }) as unknown as SpawnFn;
    setSpawnImpl(failingSpawn);

    const provider = new LocalSTTProvider();
    try {
      const result = await provider.transcribe(MP3_FRAME);
      expect(result.provider).toBe('local');
      expect(result.error?.message ?? '').toMatch(/mp3|格式|不支持/i);
      expect(spawned).toBe(0);
    } finally {
      provider.dispose();
    }
  });
});
