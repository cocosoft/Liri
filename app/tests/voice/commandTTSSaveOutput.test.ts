/**
 * CommandTTSProvider.save 输出文件校验回归（Issue #1608）
 */
import { describe, it, expect } from 'bun:test';
import { EventEmitter } from 'events';
import { spawn as realSpawn } from 'child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { setSpawnImpl, type SpawnFn } from '@openliri/infra/utils/spawnPort';
import {
  CommandTTSProvider,
  resetCommandBackendCache,
} from '@openliri/service/services/voice/services/commandTTSProvider';

describe('CommandTTSProvider.save 输出文件校验', () => {
  it('后端 exit 0 但未生成文件时返回失败；生成文件时返回成功', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cmd-tts-save-'));
    const originalPlatform = Object.getOwnPropertyDescriptor(
      process,
      'platform'
    )!;
    let writeOutput = false;
    const fakeSpawn = ((
      _command: string,
      _args?: readonly string[],
      options?: { env?: Record<string, string | undefined> }
    ) => {
      const child = new EventEmitter();
      queueMicrotask(() => {
        if (writeOutput && options?.env?.LIRI_TTS_OUTPUT_FILE) {
          writeFileSync(options.env.LIRI_TTS_OUTPUT_FILE, Buffer.from('RIFF'));
        }
        child.emit('close', 0);
      });
      return child as never;
    }) as unknown as SpawnFn;

    Object.defineProperty(process, 'platform', {
      value: 'win32',
      configurable: true,
    });
    setSpawnImpl(fakeSpawn);
    resetCommandBackendCache();
    try {
      const provider = new CommandTTSProvider();
      const missingFile = join(dir, 'missing.wav');
      const missingResult = await provider.save({
        text: 'hello',
        voice: 'default',
        filename: missingFile,
      });
      expect(missingResult.success).toBe(false);
      expect(missingResult.error).toContain('输出');
      expect(existsSync(missingFile)).toBe(false);

      writeOutput = true;
      const okFile = join(dir, 'ok.wav');
      const okResult = await provider.save({
        text: 'hello',
        voice: 'default',
        filename: okFile,
      });
      expect(okResult.success).toBe(true);
      expect(existsSync(okFile)).toBe(true);
    } finally {
      setSpawnImpl(realSpawn);
      Object.defineProperty(process, 'platform', originalPlatform);
      resetCommandBackendCache();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
