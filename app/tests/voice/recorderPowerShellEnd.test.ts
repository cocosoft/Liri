/**
 * Recorder PowerShell SoundRecorder 成功路径 onEnd 回归（Issue #1543）
 */
import { describe, it, expect, spyOn } from 'bun:test';
import { EventEmitter } from 'events';
import { writeFileSync } from 'fs';
import * as childProcess from 'child_process';
import { Recorder } from '@openliri/service/services/voice/services/recorder';

class FakeChild extends EventEmitter {
  stdout = new EventEmitter();
  stderr = new EventEmitter();
  killed = false;
  pid = 1234;
  kill(): boolean {
    this.killed = true;
    return true;
  }
}

describe('Recorder PowerShell SoundRecorder onEnd', () => {
  it('SoundRecorder 成功读取文件后先 onData 再 onEnd 恰好一次', async () => {
    const spawnSpy = spyOn(childProcess, 'spawn').mockImplementation(((
      command: string,
      args?: readonly string[]
    ) => {
      const child = new FakeChild();
      if (command === 'SoundRecorder') {
        const outputFile = String(args?.[1] ?? '');
        writeFileSync(outputFile, Buffer.from('RIFF....WAVEfmt '));
        queueMicrotask(() => child.emit('close', 0));
      } else {
        queueMicrotask(() => child.emit('close', 0));
      }
      return child as unknown as childProcess.ChildProcess;
    }) as unknown as typeof childProcess.spawn);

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
      await new Promise((resolve) => setTimeout(resolve, 10));

      expect(started).toBe(true);
      expect(dataBytes).toBeGreaterThan(0);
      expect(endCalls).toBe(1);
    } finally {
      spawnSpy.mockRestore();
    }
  });
});
