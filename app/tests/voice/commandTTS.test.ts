/**
 * CommandTTSProvider PowerShell 注入回归（P0-08）
 */
import { describe, it, expect, afterAll } from 'bun:test';
import { EventEmitter } from 'events';
import { spawn as realSpawn } from 'child_process';
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { setSpawnImpl, type SpawnFn } from '@openliri/infra/utils/spawnPort';
import { CommandTTSProvider } from '@openliri/service/services/voice/services/commandTTSProvider';

interface SpawnCall {
  cmd: string;
  args: string[];
  env: NodeJS.ProcessEnv;
  textFileContent?: string;
}

const calls: SpawnCall[] = [];

const fakeSpawn = ((
  cmd: string,
  args: string[],
  options?: { env?: NodeJS.ProcessEnv }
) => {
  const env = options?.env ?? {};
  let textFileContent: string | undefined;
  if (env.LIRI_TTS_TEXT_FILE) {
    try {
      textFileContent = readFileSync(env.LIRI_TTS_TEXT_FILE, 'utf8');
    } catch {
      textFileContent = undefined;
    }
  }
  calls.push({ cmd, args, env, textFileContent });
  const proc = new EventEmitter();
  queueMicrotask(() => {
    if (env.LIRI_TTS_OUTPUT_FILE) {
      writeFileSync(env.LIRI_TTS_OUTPUT_FILE, Buffer.from('RIFFfake-wav'));
    }
    proc.emit('close', 0);
  });
  return proc;
}) as unknown as SpawnFn;

afterAll(() => {
  setSpawnImpl(realSpawn);
});

describe('CommandTTSProvider · 取消信号', () => {
  it('已 abort 的 signal 立即返回取消且不启动子进程', async () => {
    let spawned = 0;
    setSpawnImpl((() => {
      spawned++;
      return new EventEmitter();
    }) as unknown as SpawnFn);
    const controller = new AbortController();
    controller.abort();
    const provider = new CommandTTSProvider();
    const result = await provider.speak({
      text: 'cancel me',
      signal: controller.signal,
    });
    expect(result.success).toBe(false);
    expect(result.error).toContain('取消');
    expect(spawned).toBe(0);
  });
});

if (process.platform === 'win32') {
  describe('CommandTTSProvider · PowerShell 安全传参', () => {
    it('用户文本/voice/输出路径不进入脚本，只经环境变量/临时文件传递', async () => {
      const tmpDir = mkdtempSync(join(tmpdir(), 'liri-tts-test-'));
      const outputFile = join(tmpDir, 'out.wav');
      const payload = 'hello $(Write-Output PWNED) `whoami` "quote"';
      const voice = '$(bad-voice)';
      calls.length = 0;
      setSpawnImpl(fakeSpawn);

      const provider = new CommandTTSProvider();
      try {
        const saveResult = await provider.save({
          text: payload,
          voice,
          speed: 1.5,
          filename: outputFile,
        });
        expect(saveResult.success).toBe(true);
        expect(calls).toHaveLength(1);

        const saveCall = calls[0]!;
        const saveScript = saveCall.args.join('\n');
        expect(saveCall.cmd).toBe('powershell');
        expect(saveScript).not.toContain('PWNED');
        expect(saveScript).not.toContain('whoami');
        expect(saveScript).not.toContain('$(bad-voice)');
        expect(saveScript).not.toContain(outputFile);
        expect(saveCall.textFileContent).toBe(payload);
        expect(saveCall.env.LIRI_TTS_OUTPUT_FILE).toBe(outputFile);
        expect(
          Buffer.from(saveCall.env.LIRI_TTS_VOICE_B64 ?? '', 'base64').toString(
            'utf8'
          )
        ).toBe(voice);
        expect(saveCall.env.LIRI_TTS_RATE).toBe('5');

        const speakResult = await provider.speak({
          text: payload,
          voice: 'default',
          speed: 2,
        });
        expect(speakResult.success).toBe(true);
        expect(speakResult.audioFormat).toBe('wav');
        expect(speakResult.audioData?.toString()).toBe('RIFFfake-wav');
        expect(calls).toHaveLength(2);
        const speakCall = calls[1]!;
        expect(speakCall.env.LIRI_TTS_OUTPUT_FILE).toBeDefined();
        const speakScript = speakCall.args.join('\n');
        expect(speakScript).not.toContain('PWNED');
        expect(speakScript).not.toContain('whoami');
        expect(speakCall.textFileContent).toBe(payload);
        expect(speakCall.env.LIRI_TTS_VOICE_B64).toBe('');
        expect(speakCall.env.LIRI_TTS_RATE).toBe('10');
      } finally {
        setSpawnImpl(realSpawn);
        try {
          if (existsSync(outputFile)) unlinkSync(outputFile);
        } catch {
          // ignore cleanup
        }
        try {
          rmSync(tmpDir, { recursive: true, force: true });
        } catch {
          // ignore cleanup
        }
      }
    });
  });
}
