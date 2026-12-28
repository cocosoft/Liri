/**
 * ffmpegPipeConvert stdin error 处理回归（Issue #1775）
 */
import { describe, it, expect, afterEach } from 'bun:test';
import { EventEmitter } from 'events';
import { spawn as realSpawn } from 'child_process';
import { setSpawnImpl, type SpawnFn } from '@openliri/infra/utils/spawnPort';
import { ffmpegPipeConvert } from '@openliri/service/services/voice/services/audioNormalizer';

afterEach(() => {
  setSpawnImpl(realSpawn);
});

describe('ffmpegPipeConvert stdin error', () => {
  it('stdin 发出 EPIPE 时仍按 close/stdout 结果 resolve', async () => {
    const stdin = new EventEmitter() as EventEmitter & {
      write: () => boolean;
      end: () => void;
      once: () => void;
    };
    stdin.write = () => {
      stdin.emit('error', new Error('EPIPE'));
      return true;
    };
    stdin.end = () => {};
    stdin.once = () => stdin;
    const proc = new EventEmitter() as EventEmitter & {
      stdin: typeof stdin;
      stdout: EventEmitter;
      stderr: EventEmitter;
      kill: () => void;
    };
    proc.stdin = stdin;
    proc.stdout = new EventEmitter();
    proc.stderr = new EventEmitter();
    proc.kill = () => {};
    setSpawnImpl((() => proc) as unknown as SpawnFn);

    const promise = ffmpegPipeConvert(Buffer.from([1, 2, 3]), {
      outputFormat: 's16le',
      sampleRate: 16000,
      channels: 1,
    });
    proc.stdout.emit('data', Buffer.from([9, 8]));
    proc.emit('close', 0);

    await expect(promise).resolves.toEqual(Buffer.from([9, 8]));
  });
});
