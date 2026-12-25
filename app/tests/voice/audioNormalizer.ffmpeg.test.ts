/**
 * ffmpeg 管道转换单元测试（P3 合并 ffmpeg 管道后回归保护）
 * mock child_process.spawn，不依赖真实 ffmpeg 安装。
 * 覆盖 ffmpegPipeConvert 参数组装 + transcodeToPcm16 固定参数委托。
 */

import { describe, it, expect, mock, afterAll } from 'bun:test';
import { EventEmitter } from 'events';
import { spawn as realSpawn } from 'child_process';
import { setSpawnImpl, type SpawnFn } from '@openliri/infra/utils/spawnPort';

type FakeProc = {
  stdin: {
    write: ReturnType<typeof mock>;
    end: ReturnType<typeof mock>;
    once: ReturnType<typeof mock>;
  };
  stdout: EventEmitter;
  stderr: EventEmitter;
  on: ReturnType<typeof mock>;
  kill: ReturnType<typeof mock>;
  _emit: (evt: string, ...payload: unknown[]) => void;
};

const spawnCalls: Array<{ cmd: string; args: string[] }> = [];
const procs: FakeProc[] = [];
let fakeWriteBackpressure = false;
let drainCallbacks: Array<() => void> = [];

/**
 * 假 spawn（P0-8，2026-10-04）：经 DI 端口注入，替代此前的 `mock.module('child_process')`
 * —— bun 的模块 mock 进程级不可撤销、会跨文件泄漏；DI 只改本进程内 `getSpawnImpl()` 的读取。
 */
const fakeSpawn = ((cmd: string, args: string[]) => {
  spawnCalls.push({ cmd, args });
  const stdout = new EventEmitter();
  const stderr = new EventEmitter();
  const stdin: FakeProc['stdin'] = {
    write: mock((): boolean => {
      if (fakeWriteBackpressure) {
        fakeWriteBackpressure = false;
        return false;
      }
      return true;
    }),
    end: mock(),
    once: mock((evt: string, cb: () => void) => {
      if (evt === 'drain') drainCallbacks.push(cb);
      return stdin;
    }),
  };
  const handlers: Record<string, (payload: unknown) => void> = {};
  const proc = {
    stdin,
    stdout,
    stderr,
    on: (evt: string, cb: (payload: unknown) => void) => {
      handlers[evt] = cb;
      return proc;
    },
    kill: mock(),
    _emit: (evt: string, ...payload: unknown[]) => {
      handlers[evt]?.(payload[0]);
    },
  } as FakeProc;
  procs.push(proc);
  return proc;
}) as unknown as SpawnFn;

setSpawnImpl(fakeSpawn);

// 文件结束后还原真实 spawn（DI 端口，非模块替换）
afterAll(() => {
  setSpawnImpl(realSpawn);
});

import {
  transcodeToPcm16,
  ffmpegPipeConvert,
} from '@openliri/service/services/voice/services/audioNormalizer';

describe('ffmpegPipeConvert（参数化管道转码）', () => {
  it('组装 ffmpeg 管道参数并写入 stdin', async () => {
    const input = Buffer.from([1, 2, 3]);
    const promise = ffmpegPipeConvert(input, {
      outputFormat: 'wav',
      sampleRate: 44100,
      channels: 2,
    });

    expect(spawnCalls[spawnCalls.length - 1]).toEqual({
      cmd: 'ffmpeg',
      args: ['-i', 'pipe:0', '-f', 'wav', '-ar', '44100', '-ac', '2', 'pipe:1'],
    });

    const proc = procs[procs.length - 1];
    expect(proc.stdin.write).toHaveBeenCalledWith(input);
    expect(proc.stdin.end).toHaveBeenCalled();

    proc.stdout.emit('data', Buffer.from([10, 20]));
    proc._emit('close', 0);
    await expect(promise).resolves.toEqual(Buffer.from([10, 20]));
  });

  it('close 非 0 退出码时 reject', async () => {
    const promise = ffmpegPipeConvert(Buffer.alloc(4), {
      outputFormat: 's16le',
      sampleRate: 16000,
      channels: 1,
    });

    const proc = procs[procs.length - 1];
    proc._emit('close', 1);
    await expect(promise).rejects.toThrow(/退出码 1/);
  });

  it('spawn error 时 reject', async () => {
    const promise = ffmpegPipeConvert(Buffer.alloc(4), {
      outputFormat: 's16le',
      sampleRate: 16000,
      channels: 1,
    });

    const proc = procs[procs.length - 1];
    proc._emit('error', new Error('ENOENT'));
    await expect(promise).rejects.toThrow('ENOENT');
  });

  it('超时后 kill 进程并 reject', async () => {
    const promise = ffmpegPipeConvert(Buffer.alloc(4), {
      outputFormat: 's16le',
      sampleRate: 16000,
      channels: 1,
      timeoutMs: 20,
    });
    const proc = procs[procs.length - 1];
    const result = await Promise.race([
      promise.then(
        () => 'resolved',
        (err: unknown) => (err instanceof Error ? err.message : String(err))
      ),
      new Promise<string>((r) => setTimeout(() => r('timeout'), 400)),
    ]);

    expect(result).toContain('超时');
    expect(proc.kill).toHaveBeenCalled();
  });

  it('大输入按 64KB 分块，遇背压等待 drain 后再写完并 end', async () => {
    fakeWriteBackpressure = true;
    drainCallbacks = [];
    const input = Buffer.alloc(70 * 1024, 7);
    const promise = ffmpegPipeConvert(input, {
      outputFormat: 's16le',
      sampleRate: 16000,
      channels: 1,
    });
    const proc = procs[procs.length - 1];
    expect(proc.stdin.write).toHaveBeenCalledTimes(1);
    expect(proc.stdin.end).not.toHaveBeenCalled();
    expect(drainCallbacks).toHaveLength(1);

    drainCallbacks.shift()!();
    expect(proc.stdin.write).toHaveBeenCalledTimes(2);
    const secondCall = proc.stdin.write.mock.calls[1]?.[0] as Buffer;
    expect(secondCall.length).toBe(6 * 1024);
    expect(proc.stdin.end).toHaveBeenCalled();

    proc._emit('close', 0);
    await expect(promise).resolves.toEqual(Buffer.alloc(0));
  });
});

describe('transcodeToPcm16（固定参数委托）', () => {
  it('委托 ffmpegPipeConvert 传 16kHz mono s16le 固定参数', async () => {
    const promise = transcodeToPcm16(Buffer.from([5, 6]));

    expect(spawnCalls[spawnCalls.length - 1]).toEqual({
      cmd: 'ffmpeg',
      args: [
        '-i',
        'pipe:0',
        '-f',
        's16le',
        '-ar',
        '16000',
        '-ac',
        '1',
        'pipe:1',
      ],
    });

    const proc = procs[procs.length - 1];
    proc.stdout.emit('data', Buffer.from([7, 8]));
    proc._emit('close', 0);
    await expect(promise).resolves.toEqual(Buffer.from([7, 8]));
  });
});
