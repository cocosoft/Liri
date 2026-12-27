/**
 * Piper/Command TTS 空文本校验回归（Issue #1594）
 */
import { describe, it, expect, spyOn } from 'bun:test';
import { EventEmitter } from 'events';
import * as childProcess from 'child_process';
import { spawn as realSpawn } from 'child_process';
import { mkdtempSync, writeFileSync, rmSync, existsSync, unlinkSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { setSpawnImpl, type SpawnFn } from '@openliri/infra/utils/spawnPort';
import {
  PiperTTSProvider,
  resetPiperCache,
} from '@openliri/service/services/voice/services/piperTTSProvider';
import {
  CommandTTSProvider,
  resetCommandBackendCache,
} from '@openliri/service/services/voice/services/commandTTSProvider';

describe('Piper/Command TTS 空文本校验', () => {
  it('空/空白文本直接失败且不 spawn 合成进程', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'piper-empty-'));
    writeFileSync(join(dir, 'en_US-lessac-medium.onnx'), '');
    const outFile = join(dir, 'out.wav');
    let spawnCalls = 0;
    const execSpy = spyOn(childProcess, 'execSync').mockReturnValue(
      Buffer.alloc(0) as never
    );
    const fakeSpawn = ((command: string, args?: readonly string[]) => {
      spawnCalls++;
      const child = new EventEmitter() as EventEmitter & {
        stdout: EventEmitter;
        stderr: EventEmitter;
        stdin: { write: () => void; end: () => void };
      };
      child.stdout = new EventEmitter();
      child.stderr = new EventEmitter();
      child.stdin = { write: () => {}, end: () => {} };
      queueMicrotask(() => {
        if (command === 'piper') {
          const idx = args ? args.indexOf('-f') : -1;
          const target = idx >= 0 ? args?.[idx + 1] : undefined;
          if (target) writeFileSync(target, Buffer.from('RIFF....'));
        }
        child.emit('close', 0);
      });
      return child as unknown as childProcess.ChildProcess;
    }) as unknown as SpawnFn;

    setSpawnImpl(fakeSpawn);
    resetPiperCache();
    resetCommandBackendCache();
    try {
      const piper = new PiperTTSProvider({
        modelDir: dir,
        defaultVoice: 'en_US-lessac-medium',
        timeoutMs: 1000,
      });
      const piperSpeak = await piper.speak({ text: '   ' });
      expect(piperSpeak.success).toBe(false);
      expect(piperSpeak.error).toContain('文本');

      const piperSave = await piper.save({ text: '', filename: outFile });
      expect(piperSave.success).toBe(false);
      expect(piperSave.error).toContain('文本');

      const command = new CommandTTSProvider();
      const commandSpeak = await command.speak({ text: '   ' });
      expect(commandSpeak.success).toBe(false);
      expect(commandSpeak.error).toContain('文本');

      expect(spawnCalls).toBe(0);
    } finally {
      setSpawnImpl(realSpawn);
      execSpy.mockRestore();
      resetPiperCache();
      resetCommandBackendCache();
      if (existsSync(outFile)) unlinkSync(outFile);
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
