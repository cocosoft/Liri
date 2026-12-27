/**
 * Recorder.startFile 信号中断 settle 回归（Issue #1565）
 */
import { describe, it, expect, afterEach, spyOn } from 'bun:test';
import { EventEmitter } from 'events';
import * as childProcess from 'child_process';
import { Recorder } from '@openliri/service/services/voice/services/recorder';

class FakeChild extends EventEmitter {
  stdout = new EventEmitter();
  stderr = new EventEmitter();
  killed = false;
  pid = 7777;
  kill(): boolean {
    this.killed = true;
    return true;
  }
}

let currentChild: FakeChild | null = null;
const restoreFns: Array<() => void> = [];

afterEach(() => {
  while (restoreFns.length) restoreFns.pop()!();
  currentChild = null;
});

describe('Recorder.startFile 信号中断 settle', () => {
  for (const method of ['sox', 'arecord'] as const) {
    it(`${method} 子进程 close(null, SIGTERM) 时 Promise 结束并 reject`, async () => {
      const spawnSpy = spyOn(childProcess, 'spawn').mockImplementation((() => {
        currentChild = new FakeChild();
        return currentChild;
      }) as unknown as typeof childProcess.spawn);
      restoreFns.push(() => spawnSpy.mockRestore());

      const recorder = new Recorder({
        sampleRate: 16000,
        channels: 1,
        bitDepth: 16,
      });
      let settled = false;
      let caught: Error | null = null;
      const promise = recorder.startFile(method, { maxDurationSecs: 1 }).then(
        () => {
          settled = true;
        },
        (err: Error) => {
          settled = true;
          caught = err;
        }
      );

      expect(currentChild).not.toBeNull();
      currentChild!.emit('close', null, 'SIGTERM');
      await Promise.race([
        promise,
        new Promise<void>((resolve) => setTimeout(resolve, 30)),
      ]);

      expect(settled).toBe(true);
      expect(caught).not.toBeNull();
      expect(caught!.message).toContain('interrupted');
    });
  }
});
