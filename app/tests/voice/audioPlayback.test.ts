/**
 * 播放器生命周期回归（P0-03 / P1-04）
 *
 * 覆盖：play 等待真实播放完成、不按 1.5s 截断、stop 终止进程、
 * PlaybackManager.stop/destroy 级联、播放错误向调用方传播。
 */
import { describe, it, expect, afterEach, afterAll, spyOn } from 'bun:test';
import { EventEmitter } from 'events';
import { spawn as realSpawn } from 'child_process';
import { setSpawnImpl, type SpawnFn } from '@openliri/infra/utils/spawnPort';
import { PCMAudioPlayer } from '@openliri/service/services/voice/services/audioPlayer';
import { PlaybackManager } from '@openliri/service/services/voice/services/playbackManager';

interface FakeChild extends EventEmitter {
  pid: number;
  killed: boolean;
  kill: (signal?: string) => boolean;
}

const spawnCalls: Array<{ cmd: string; args: string[] }> = [];
let children: FakeChild[] = [];

function makeFakeChild(): FakeChild {
  const child = new EventEmitter() as FakeChild;
  child.pid = 4242;
  child.killed = false;
  child.kill = () => {
    child.killed = true;
    queueMicrotask(() => child.emit('close', null));
    return true;
  };
  children.push(child);
  return child;
}

const fakeSpawn = ((cmd: string, args: string[]) => {
  spawnCalls.push({ cmd, args });
  return makeFakeChild();
}) as unknown as SpawnFn;

const delay = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

setSpawnImpl(fakeSpawn);

afterEach(() => {
  children = [];
  spawnCalls.length = 0;
});

afterAll(() => {
  setSpawnImpl(realSpawn);
});

function makePlayer(): PCMAudioPlayer {
  return new PCMAudioPlayer({
    sampleRate: 16000,
    channels: 1,
    bitsPerSample: 16,
  });
}

describe('PCMAudioPlayer', () => {
  it('play 等待播放进程结束，且超过旧 1.5s 硬超时仍不截断', async () => {
    const player = makePlayer();
    const pcm = Buffer.alloc(16000 * 2); // 1s @ 16k mono pcm16
    let settled = false;
    const playPromise = player.play(pcm).then(() => {
      settled = true;
    });

    await delay(100);
    expect(spawnCalls).toHaveLength(1);
    const child = children[0]!;
    await delay(1600);
    expect(settled).toBe(false);
    expect(child.killed).toBe(false);

    child.emit('close', 0);
    await playPromise;
    expect(settled).toBe(true);
    player.close();
  });

  it('stop 立即终止当前播放进程', async () => {
    const player = makePlayer();
    const playPromise = player.play(Buffer.alloc(16000 * 2));
    await delay(50);
    const child = children[0]!;

    player.stop();
    await playPromise;

    expect(child.killed).toBe(true);
    expect(player.state).toBe('stopped');
  });

  it('pause 后子进程非零退出保持 paused 且不报错', async () => {
    const errors: Error[] = [];
    const player = new PCMAudioPlayer(
      { sampleRate: 16000, channels: 1, bitsPerSample: 16 },
      { onError: (e) => errors.push(e) }
    );
    const playPromise = player.play(Buffer.alloc(3200)).catch(() => {});
    await delay(20);
    const child = children[0]!;
    child.kill = () => {
      child.killed = true;
      queueMicrotask(() => child.emit('close', 1));
      return true;
    };

    player.pause();
    await playPromise;
    await delay(20);

    expect(player.state).toBe('paused');
    expect(errors).toHaveLength(0);
    player.close();
  });

  it('paused 状态 interrupt 立即调度播放高优先级音频', async () => {
    const player = makePlayer();
    player.pause();
    expect(player.state).toBe('paused');

    player.interrupt(Buffer.alloc(3200));
    await delay(50);
    expect(spawnCalls).toHaveLength(1);
    expect(player.state).toBe('playing');

    children[0]!.emit('close', 0);
    await delay(20);
    expect(player.state).toBe('idle');
    player.close();
  });

  it('stop 后 enqueue 仍能重新调度播放，close 后不再调度', async () => {
    const player = makePlayer();
    player.stop();
    expect(player.state).toBe('stopped');

    player.enqueue(Buffer.alloc(3200, 1));
    await delay(50);
    expect(spawnCalls).toHaveLength(1);
    children[0]!.emit('close', 0);
    await delay(20);
    expect(player.state).toBe('idle');

    player.close();
    spawnCalls.length = 0;
    player.enqueue(Buffer.alloc(3200, 1));
    await delay(30);
    expect(spawnCalls).toHaveLength(0);
  });
});

function wavWithSamples(
  sampleRate: number,
  samples: number,
  channels = 1
): Buffer {
  const pcm = Buffer.alloc(samples * channels * 2);
  for (let i = 0; i < samples * channels; i++) {
    pcm.writeInt16LE(1000, i * 2);
  }
  const header = Buffer.alloc(44);
  header.write('RIFF', 0, 'ascii');
  header.writeUInt32LE(36 + pcm.length, 4);
  header.write('WAVE', 8, 'ascii');
  header.write('fmt ', 12, 'ascii');
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(channels, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(sampleRate * channels * 2, 28);
  header.writeUInt16LE(channels * 2, 32);
  header.writeUInt16LE(16, 34);
  header.write('data', 36, 'ascii');
  header.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([header, pcm]);
}

describe('PlaybackManager', () => {
  it('24kHz WAV 播放时重采样到配置的 16kHz', async () => {
    const captured: Buffer[] = [];
    const playSpy = spyOn(PCMAudioPlayer.prototype, 'play').mockImplementation(
      async (pcm: Buffer) => {
        captured.push(pcm);
      }
    );
    const pm = new PlaybackManager({
      sampleRate: 16000,
      channels: 1,
      bitsPerSample: 16,
    });
    await pm.play(wavWithSamples(24000, 2400), 'wav');
    playSpy.mockRestore();

    expect(captured).toHaveLength(1);
    // 2400 samples @24k → 1600 samples @16k = 3200 bytes
    expect(captured[0]!.length).toBe(3200);
  });

  it('pcm 格式不误剥 44 字节头', async () => {
    const captured: Buffer[] = [];
    const playSpy = spyOn(PCMAudioPlayer.prototype, 'play').mockImplementation(
      async (pcm: Buffer) => {
        captured.push(pcm);
      }
    );
    const pm = new PlaybackManager({
      sampleRate: 16000,
      channels: 1,
      bitsPerSample: 16,
    });
    await pm.play(Buffer.alloc(100, 1), 'pcm');
    playSpy.mockRestore();

    expect(captured[0]!.length).toBe(100);
  });

  it('播放中 stop 只发一次 playback:end(stopped)，旧播放不追加 success', async () => {
    const pm = new PlaybackManager({
      sampleRate: 16000,
      channels: 1,
      bitsPerSample: 16,
    });
    const events: Array<{ event: string; data: Record<string, unknown> }> = [];
    pm.onEvent = (event, data) => events.push({ event, data });

    const playPromise = pm.play(Buffer.alloc(3200), 'pcm');
    await delay(50);
    expect(spawnCalls).toHaveLength(1);

    pm.stop();
    await playPromise;
    await delay(20);

    const ends = events.filter((e) => e.event === 'playback:end');
    expect(ends).toHaveLength(1);
    expect(ends[0]?.data).toMatchObject({
      success: false,
      reason: 'stopped',
    });
    pm.destroy();
  });

  it('stop 委托给 PCMAudioPlayer，destroy 关闭播放器', () => {
    const stopSpy = spyOn(PCMAudioPlayer.prototype, 'stop').mockImplementation(
      () => {}
    );
    const closeSpy = spyOn(
      PCMAudioPlayer.prototype,
      'close'
    ).mockImplementation(() => {});
    const pm = new PlaybackManager({
      sampleRate: 16000,
      channels: 1,
      bitsPerSample: 16,
    });

    pm.stop();
    pm.destroy();

    expect(stopSpy).toHaveBeenCalledTimes(1);
    expect(closeSpy).toHaveBeenCalledTimes(1);
    stopSpy.mockRestore();
    closeSpy.mockRestore();
  });

  it('播放失败时向调用方 reject 并发射 playback:error', async () => {
    const playSpy = spyOn(PCMAudioPlayer.prototype, 'play').mockRejectedValue(
      new Error('mock playback failure')
    );
    const pm = new PlaybackManager({
      sampleRate: 16000,
      channels: 1,
      bitsPerSample: 16,
    });
    const events: string[] = [];
    pm.onEvent = (event) => events.push(event);

    await expect(pm.play(Buffer.alloc(3200), 'wav')).rejects.toThrow(
      'mock playback failure'
    );
    expect(events).toContain('playback:error');
    playSpy.mockRestore();
  });
});
