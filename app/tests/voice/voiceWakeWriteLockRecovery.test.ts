/**
 * VoiceWakeManager writeLock 失败恢复回归（Issue #1606）
 */
import { describe, it, expect, afterAll } from 'bun:test';
import { existsSync, mkdirSync, rmSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import {
  setVoiceWakeTriggers,
  loadVoiceWakeConfig,
} from '@openliri/service/voice/VoiceWakeManager';
import { resolvePyappHome } from '@openliri/infra/environment';

const HOME_KEY = 'LIRI_HOME';
const originalHome = process.env[HOME_KEY];
const testHome = join(tmpdir(), `pyapp-voicewake-lock-${Date.now()}`);
process.env[HOME_KEY] = testHome;
mkdirSync(join(testHome, 'settings'), { recursive: true });
const configPath = join(resolvePyappHome(), 'settings', 'voicewake.json');

afterAll(() => {
  rmSync(testHome, { recursive: true, force: true });
  if (originalHome === undefined) delete process.env[HOME_KEY];
  else process.env[HOME_KEY] = originalHome;
});

describe('VoiceWakeManager writeLock 失败恢复', () => {
  it('写入失败后下一次保存仍能成功并持久化', async () => {
    if (existsSync(configPath)) {
      rmSync(configPath, { recursive: true, force: true });
    }
    // 用同名目录占据目标文件路径，制造 writeFile EISDIR 失败
    mkdirSync(configPath, { recursive: true });
    let firstFailed = false;
    try {
      await setVoiceWakeTriggers(['hello']);
    } catch {
      firstFailed = true;
    }
    expect(firstFailed).toBe(true);

    // 移除故障原因后，writeLock 链仍应可继续执行
    rmSync(configPath, { recursive: true, force: true });
    const saved = await setVoiceWakeTriggers(['hello']);
    expect(saved.triggers).toEqual(['hello']);

    const loaded = await loadVoiceWakeConfig();
    expect(loaded.triggers).toEqual(['hello']);
  });
});
