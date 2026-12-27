/**
 * Piper TTS audioData 契约回归（P1-05）
 */
import { describe, it, expect, afterEach } from 'bun:test';
import { EventEmitter } from 'events';
import { spawn as realSpawn } from 'child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { setSpawnImpl, type SpawnFn } from '@openliri/infra/utils/spawnPort';
import { PiperTTSProvider } from '@openliri/service/services/voice/services/piperTTSProvider';

let tempDir: string | null = null;
let provider: PiperTTSProvider | null = null;

afterEach(() => {
  provider?.stop();
  provider = null;
  setSpawnImpl(realSpawn);
  if (tempDir) {
    rmSync(tempDir, { recursive: true, force: true });
    tempDir = null;
  }
});

describe('PiperTTSProvider.speak contract', () => {
  it('speak 返回合成 WAV 的 audioData，不直接播音', async () => {
    tempDir = mkdtempSync(join(tmpdir(), 'liri-piper-test-'));
    writeFileSync(join(tempDir, 'testvoice.onnx'), 'model');

    const spawnCalls: string[][] = [];
    const fakeSpawn = ((_cmd: string, args: string[]) => {
      spawnCalls.push(args);
      const outputIndex = args.indexOf('-f');
      const outputFile = outputIndex >= 0 ? args[outputIndex + 1] : null;
      const proc = new EventEmitter() as EventEmitter & {
        stdin: { write: (s: string) => void; end: () => void };
        stderr: EventEmitter;
        stdout: EventEmitter;
      };
      proc.stdin = { write: () => {}, end: () => {} };
      proc.stderr = new EventEmitter();
      proc.stdout = new EventEmitter();
      queueMicrotask(() => {
        if (outputFile) {
          writeFileSync(outputFile, Buffer.from('RIFFpiper-wav'));
          proc.emit('close', 0);
        } else {
          proc.emit('close', 1);
        }
      });
      return proc;
    }) as unknown as SpawnFn;
    setSpawnImpl(fakeSpawn);

    provider = new PiperTTSProvider({
      binaryPath: process.execPath,
      modelDir: tempDir,
      defaultVoice: 'testvoice',
    });
    const result = await provider.speak({
      text: 'hello piper',
      voice: 'testvoice',
      speed: 1.2,
    });

    expect(result.success).toBe(true);
    expect(result.audioFormat).toBe('wav');
    expect(result.audioData?.toString()).toBe('RIFFpiper-wav');
    expect(spawnCalls).toHaveLength(1);
    expect(spawnCalls[0]).toContain('-f');
    expect(spawnCalls[0]).not.toContain('--output');
  });

  it('已 abort 的 signal 直接返回取消且不启动 piper', async () => {
    tempDir = mkdtempSync(join(tmpdir(), 'liri-piper-cancel-'));
    writeFileSync(join(tempDir, 'testvoice.onnx'), 'model');
    let spawned = 0;
    const fakeSpawn = (() => {
      spawned++;
      return new EventEmitter();
    }) as unknown as SpawnFn;
    setSpawnImpl(fakeSpawn);
    provider = new PiperTTSProvider({
      binaryPath: process.execPath,
      modelDir: tempDir,
      defaultVoice: 'testvoice',
    });
    const controller = new AbortController();
    controller.abort();

    const result = await provider.speak({
      text: 'cancel me',
      voice: 'testvoice',
      signal: controller.signal,
    });

    expect(result.success).toBe(false);
    expect(result.error).toContain('取消');
    expect(spawned).toBe(0);
  });
});
