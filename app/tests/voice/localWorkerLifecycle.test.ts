/**
 * Local STT worker 启动错误生命周期回归（P1-03）
 */
import { describe, it, expect, afterEach } from 'bun:test';
import { EventEmitter } from 'events';
import { spawn as realSpawn } from 'child_process';
import { setSpawnImpl, type SpawnFn } from '@openliri/infra/utils/spawnPort';
import { LocalSTTProvider } from '@openliri/service/services/voice/services/localSTTProvider';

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
});
