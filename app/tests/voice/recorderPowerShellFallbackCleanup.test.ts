/**
 * Recorder SoundRecorder 失败回退临时文件清理回归（Issue #1569）
 */
import { describe, it, expect, afterEach, spyOn } from 'bun:test';
import { EventEmitter } from 'events';
import { existsSync, unlinkSync, writeFileSync } from 'fs';
import * as childProcess from 'child_process';
import { Recorder } from '@openliri/service/services/voice/services/recorder';

class FakeChild extends EventEmitter {
  stdout = new EventEmitter();
  stderr = new EventEmitter();
  killed = false;
  pid = 9999;
  kill(): boolean {
    this.killed = true;
    return true;
  }
}

const restoreFns: Array<() => void> = [];

afterEach(() => {
  while (restoreFns.length) restoreFns.pop()!();
});

describe('Recorder PowerShell 回退临时文件清理', () => {
  it('SoundRecorder 失败回退时删除残留临时 wav 文件', async () => {
    let outputFile = '';
    const spawnSpy = spyOn(childProcess, 'spawn').mockImplementation(((
      command: string,
      args?: readonly string[]
    ) => {
      const child = new FakeChild();
      if (command === 'SoundRecorder') {
        outputFile = String(args?.[1] ?? '');
        writeFileSync(outputFile, Buffer.from('partial-audio'));
        queueMicrotask(() => child.emit('close', 1));
      } else if (command === 'powershell') {
        queueMicrotask(() => {
          child.stdout.emit('data', Buffer.from('RIFF....WAVE'));
          child.emit('close', 0);
        });
      } else {
        queueMicrotask(() => child.emit('close', 0));
      }
      return child as unknown as childProcess.ChildProcess;
    }) as unknown as typeof childProcess.spawn);
    restoreFns.push(() => spawnSpy.mockRestore());

    try {
      const recorder = new Recorder({
        sampleRate: 16000,
        channels: 1,
        bitDepth: 16,
      });
      let dataBytes = 0;
      let endCalls = 0;
      const started = await recorder.startStream(
        'powershell',
        (chunk) => {
          dataBytes += chunk.length;
        },
        () => {
          endCalls++;
        },
        { maxDurationSecs: 1 }
      );
      await new Promise((resolve) => setTimeout(resolve, 20));

      expect(started).toBe(true);
      expect(dataBytes).toBeGreaterThan(0);
      expect(endCalls).toBe(1);
      expect(outputFile).not.toBe('');
      expect(existsSync(outputFile)).toBe(false);
    } finally {
      if (outputFile && existsSync(outputFile)) unlinkSync(outputFile);
    }
  });
});
