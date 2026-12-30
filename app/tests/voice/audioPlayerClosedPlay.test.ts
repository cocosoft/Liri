/**
 * PCMAudioPlayer.close 后 play 不再 spawn 回归（issue #2229）。
 */
import { afterEach, afterAll, describe, expect, it } from 'bun:test';
import { EventEmitter } from 'events';
import { spawn as realSpawn } from 'child_process';
import { setSpawnImpl, type SpawnFn } from '@openliri/infra/utils/spawnPort';
import { PCMAudioPlayer } from '@openliri/service/services/voice/services/audioPlayer';

let spawnCount = 0;
const fakeSpawn = (() => {
  spawnCount += 1;
  const child = new EventEmitter() as EventEmitter & {
    pid: number;
    killed: boolean;
    kill: () => boolean;
  };
  child.pid = 1;
  child.killed = false;
  child.kill = () => {
    queueMicrotask(() => child.emit('close', null));
    return true;
  };
  return child;
}) as unknown as SpawnFn;

setSpawnImpl(fakeSpawn);

afterEach(() => {
  spawnCount = 0;
});
afterAll(() => {
  setSpawnImpl(realSpawn);
});

describe('PCMAudioPlayer closed（issue #2229）', () => {
  it('close 后 play 直接返回且不创建播放进程', async () => {
    const player = new PCMAudioPlayer();
    player.close();
    await player.play(Buffer.alloc(640));
    expect(spawnCount).toBe(0);
  });
});
