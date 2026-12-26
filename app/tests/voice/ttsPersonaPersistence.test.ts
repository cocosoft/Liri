/**
 * TTS 人设与绑定持久化回归（P1-06）
 */
import { describe, it, expect, afterAll, beforeEach } from 'bun:test';
import { existsSync, mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { TTSPersonaManager } from '@openliri/service/services/voice/services/ttsPersonaManager';

const HOME_KEY = 'LIRI_HOME';
const originalHome = process.env[HOME_KEY];
const testHome = mkdtempSync(join(tmpdir(), 'liri-tts-persona-'));
process.env[HOME_KEY] = testHome;
const configPath = join(testHome, 'settings', 'tts-personas.json');

beforeEach(() => {
  TTSPersonaManager.reset();
  if (existsSync(configPath)) rmSync(configPath, { force: true });
});

afterAll(() => {
  TTSPersonaManager.reset();
  rmSync(testHome, { recursive: true, force: true });
  if (originalHome === undefined) delete process.env[HOME_KEY];
  else process.env[HOME_KEY] = originalHome;
});

describe('TTSPersonaManager persistence', () => {
  it('人设/默认/绑定写入磁盘并在重置后可重新加载', () => {
    const created = TTSPersonaManager.create({
      name: 'Persisted',
      provider: 'edge',
      voice: 'zh-CN-XiaoxiaoNeural',
      speed: 1.2,
      language: 'zh-CN',
    });
    expect(TTSPersonaManager.setDefault(created.id)).toBe(true);
    expect(TTSPersonaManager.bindToAgent('agent-1', created.id)).toBe(true);
    expect(existsSync(configPath)).toBe(true);

    // 模拟重启：清空内存但保留磁盘文件
    TTSPersonaManager.reset();

    expect(TTSPersonaManager.list().map((p) => p.id)).toEqual([created.id]);
    expect(TTSPersonaManager.getDefaultId()).toBe(created.id);
    expect(TTSPersonaManager.getPersonaIdForAgent('agent-1')).toBe(created.id);

    const second = TTSPersonaManager.create({
      name: 'Second',
      provider: 'edge',
      voice: 'zh-CN-YunxiNeural',
      speed: 1.0,
      language: 'zh-CN',
    });
    expect(second.id).not.toBe(created.id);
  });
});
