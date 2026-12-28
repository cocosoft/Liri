/**
 * PiperTTSProvider stdin error 处理回归（Issue #1751）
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

describe('PiperTTSProvider stdin error', () => {
  it('stdin 发出 EPIPE 时仍按进程结果返回成功音频', async () => {
    tempDir = mkdtempSync(join(tmpdir(), 'liri-piper-stdin-'));
    writeFileSync(join(tempDir, 'testvoice.onnx'), 'model');

    const fakeSpawn = ((_cmd: string, args: string[]) => {
      const outputIndex = args.indexOf('-f');
      const outputFile = outputIndex >= 0 ? args[outputIndex + 1] : null;
      const stdin = new EventEmitter() as EventEmitter & {
        write: (s: string) => void;
        end: () => void;
      };
      stdin.write = () => {
        stdin.emit('error', new Error('EPIPE'));
      };
      stdin.end = () => {};
      const proc = new EventEmitter() as EventEmitter & {
        stdin: typeof stdin;
        stderr: EventEmitter;
        stdout: EventEmitter;
      };
      proc.stdin = stdin;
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
    });

    expect(result.success).toBe(true);
    expect(result.audioData?.toString()).toBe('RIFFpiper-wav');
  });
});
