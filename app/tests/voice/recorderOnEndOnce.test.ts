/**
 * Recorder 流式 error+close 单次 onEnd 回归（Issue #1550）
 */
import { describe, it, expect, afterEach, spyOn } from 'bun:test';
import { EventEmitter } from 'events';
import * as childProcess from 'child_process';
import { Recorder } from '@openliri/service/services/voice/services/recorder';

class FakeChild extends EventEmitter {
  stdout = new EventEmitter();
  stderr = new EventEmitter();
  killed = false;
  pid = 4321;
  kill(): boolean {
    this.killed = true;
    return true;
  }
}

const restoreFns: Array<() => void> = [];

afterEach(() => {
  while (restoreFns.length) restoreFns.pop()!();
});

describe('Recorder 流式 onEnd 单次触发', () => {
  for (const method of ['sox', 'arecord'] as const) {
    it(`${method} 子进程 error 后 close 不重复调用 onEnd`, async () => {
      const child = new FakeChild();
      const spawnSpy = spyOn(childProcess, 'spawn').mockImplementation(
        (() => child) as unknown as typeof childProcess.spawn
      );
      restoreFns.push(() => spawnSpy.mockRestore());

      const recorder = new Recorder({
        sampleRate: 16000,
        channels: 1,
        bitDepth: 16,
      });
      let endCalls = 0;
      const started = await recorder.startStream(
        method,
        () => {},
        () => {
          endCalls++;
        },
        {}
      );
      expect(started).toBe(true);

      child.emit('error', new Error('spawn failed'));
      child.emit('close', 1);
      await new Promise((resolve) => setTimeout(resolve, 10));

      expect(endCalls).toBe(1);
    });
  }
});
