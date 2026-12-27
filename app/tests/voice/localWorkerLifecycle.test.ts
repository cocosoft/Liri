/**
 * Local STT worker 启动错误生命周期回归（P1-03）
 */
import { describe, it, expect, afterEach } from 'bun:test';
import { EventEmitter } from 'events';
import { spawn as realSpawn } from 'child_process';
import { setSpawnImpl, type SpawnFn } from '@openliri/infra/utils/spawnPort';
import { LocalSTTProvider } from '@openliri/service/services/voice/services/localSTTProvider';
import { SenseVoiceSTTProvider } from '@openliri/service/services/voice/services/senseVoiceSTTProvider';

function makeWav16(samples = 100): Buffer {
  const pcm = Buffer.alloc(samples * 2);
  const header = Buffer.alloc(44);
  header.write('RIFF', 0, 'ascii');
  header.writeUInt32LE(36 + pcm.length, 4);
  header.write('WAVE', 8, 'ascii');
  header.write('fmt ', 12, 'ascii');
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(16000, 24);
  header.writeUInt32LE(32000, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write('data', 36, 'ascii');
  header.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([header, pcm]);
}

class FakeProcess extends EventEmitter {
  stdout = new EventEmitter();
  stderr = new EventEmitter();
  stdin = { write: () => true };
  exitCode: number | null = null;
  kill = () => true;
}

class RespondingProcess extends EventEmitter {
  stdout = new EventEmitter();
  stderr = new EventEmitter();
  exitCode: number | null = null;
  kill = () => true;
  stdin = {
    write: (chunk: Buffer | string): boolean => {
      const text = typeof chunk === 'string' ? chunk : chunk.toString('utf8');
      if (!text.startsWith('{')) return true;
      const firstLine = text.split('\n')[0] ?? '';
      try {
        const req = JSON.parse(firstLine) as { id?: string };
        if (req.id) {
          queueMicrotask(() => {
            this.stdout.emit(
              'data',
              Buffer.from(
                JSON.stringify({
                  id: req.id,
                  status: 'ok',
                  text: 'ok',
                  segments: [],
                  language: 'zh',
                  duration: 0,
                }) + '\n'
              )
            );
          });
        }
      } catch {
        // ignore non-request writes
      }
      return true;
    },
    end: () => {},
  };
}

function makeAutoReadySpawn(procs: RespondingProcess[]): {
  spawn: SpawnFn;
  count: () => number;
} {
  let count = 0;
  const spawn = (() => {
    const proc = new RespondingProcess();
    procs.push(proc);
    count++;
    const pid = count;
    queueMicrotask(() =>
      proc.stdout.emit(
        'data',
        Buffer.from(JSON.stringify({ status: 'ready', pid }) + '\n')
      )
    );
    return proc;
  }) as unknown as SpawnFn;
  return { spawn, count: () => count };
}

let provider: LocalSTTProvider | null = null;

afterEach(() => {
  provider?.dispose();
  provider = null;
  setSpawnImpl(realSpawn);
});

describe('LocalSTTProvider worker lifecycle', () => {
  it('spawn error 立即以原始错误结束等待，不空等 30s 超时', async () => {
    const proc = new FakeProcess();
    const fakeSpawn = (() => {
      queueMicrotask(() => {
        proc.emit('error', new Error('spawn python ENOENT'));
        proc.exitCode = 1;
      });
      return proc;
    }) as unknown as SpawnFn;
    setSpawnImpl(fakeSpawn);

    provider = new LocalSTTProvider();
    const result = await provider.transcribe(makeWav16(), {
      language: 'zh-CN',
    });

    expect(result.error?.message).toContain('spawn python ENOENT');
  });

  it('SenseVoice spawn error 立即以原始错误结束等待，不空等超时', async () => {
    const proc = new FakeProcess();
    const fakeSpawn = (() => {
      queueMicrotask(() => {
        proc.emit('error', new Error('spawn python ENOENT'));
        proc.exitCode = 1;
      });
      return proc;
    }) as unknown as SpawnFn;
    setSpawnImpl(fakeSpawn);

    const sv = new SenseVoiceSTTProvider();
    try {
      const result = await sv.transcribe(makeWav16(), { language: 'zh' });
      expect(result.error?.message).toContain('spawn python ENOENT');
    } finally {
      sv.dispose();
    }
  });

  it('Local worker 崩溃后 1s 内重试不重复 spawn', async () => {
    const procs: RespondingProcess[] = [];
    const fake = makeAutoReadySpawn(procs);
    setSpawnImpl(fake.spawn);
    const local = new LocalSTTProvider();
    try {
      await local.transcribe(makeWav16(), { language: 'zh-CN' });
      expect(fake.count()).toBe(1);

      const proc1 = procs[0]!;
      proc1.exitCode = 1;
      proc1.emit('exit', 1, null);

      await local.transcribe(makeWav16(), { language: 'zh-CN' });
      expect(fake.count()).toBe(2);

      await new Promise((resolve) => setTimeout(resolve, 1200));
      expect(fake.count()).toBe(2);
    } finally {
      local.dispose();
      procs[procs.length - 1]?.emit('exit', 0, null);
      setSpawnImpl(realSpawn);
    }
  });

  it('SenseVoice worker 崩溃后 1s 内重试不重复 spawn', async () => {
    const procs: RespondingProcess[] = [];
    const fake = makeAutoReadySpawn(procs);
    setSpawnImpl(fake.spawn);
    const sv = new SenseVoiceSTTProvider();
    try {
      await sv.transcribe(makeWav16(), { language: 'zh' });
      expect(fake.count()).toBe(1);

      const proc1 = procs[0]!;
      proc1.exitCode = 1;
      proc1.emit('exit', 1, null);

      await sv.transcribe(makeWav16(), { language: 'zh' });
      expect(fake.count()).toBe(2);

      await new Promise((resolve) => setTimeout(resolve, 1200));
      expect(fake.count()).toBe(2);
    } finally {
      sv.dispose();
      procs[procs.length - 1]?.emit('exit', 0, null);
      setSpawnImpl(realSpawn);
    }
  });
});
