/**
 * TTS Provider 配置持久化与回显契约回归（Issue #1732）
 */
import { describe, it, expect, afterEach } from 'bun:test';
import type http from 'http';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  ConfigManager,
  getConfigManager,
  setConfigManagerForTest,
} from '@openliri/infra/config';
import { TTSRegistry } from '@openliri/service/services/voice/services/ttsProvider';
import type { TTSProvider } from '@openliri/service/services/voice/services/ttsTypes';
import {
  handleListTTSProviders,
  handleSaveProviderConfig,
} from '../../src/infrastructure/http/handlers/voice-handlers';

const CONFIG_KEY = 'settings.tts.providerConfigs';
const originalProviders: TTSProvider[] = [];
let hasBackup = false;
let originalManager: ConfigManager | null = null;
let tempDir: string | null = null;

function backupProviders(): void {
  if (hasBackup) return;
  hasBackup = true;
  for (const name of TTSRegistry.getProviderNames()) {
    const provider = TTSRegistry.getProvider(name);
    if (provider) originalProviders.push(provider);
    TTSRegistry.unregister(name);
  }
}

function createJsonReq(raw: string): http.IncomingMessage {
  const handlers: Record<string, Array<(arg?: unknown) => void>> = {};
  return {
    method: 'POST',
    url: '/v1/tts/providers/edge/config',
    headers: { 'content-type': 'application/json' },
    on: (event: string, cb: (arg?: unknown) => void) => {
      (handlers[event] ??= []).push(cb);
      if (event === 'end') {
        queueMicrotask(() => {
          for (const h of handlers['data'] ?? []) h(Buffer.from(raw));
          for (const h of handlers['end'] ?? []) h();
        });
      }
    },
  } as unknown as http.IncomingMessage;
}

function createRes(): {
  res: http.ServerResponse;
  read: () => { status: number; body: string };
} {
  const out = { status: 0, raw: '' };
  const res = {
    writeHead: (code: number) => {
      out.status = code;
    },
    end: (chunk?: string) => {
      out.raw = chunk ?? '';
    },
  } as unknown as http.ServerResponse;
  return { res, read: () => ({ status: out.status, body: out.raw }) };
}

function makeFakeProvider(
  name: string,
  updateCalls: Array<Record<string, unknown>>
): TTSProvider & {
  updateConfig: (config: Record<string, unknown>) => void;
} {
  return {
    name,
    supportedFormats: ['mp3'],
    getVoices: () => [],
    speak: async () => ({ success: true }),
    updateConfig: (config) => updateCalls.push(config),
  };
}

afterEach(() => {
  if (originalManager) {
    setConfigManagerForTest(originalManager);
    originalManager = null;
  }
  if (tempDir) {
    rmSync(tempDir, { recursive: true, force: true });
    tempDir = null;
  }
  for (const name of TTSRegistry.getProviderNames()) {
    TTSRegistry.unregister(name);
  }
  for (const provider of originalProviders) {
    TTSRegistry.register(provider);
  }
  originalProviders.length = 0;
  hasBackup = false;
  TTSRegistry.configureQueue({ enabled: true, concurrency: 1 });
  TTSRegistry.clearQueue();
  TTSRegistry.clearCache();
});

describe('TTS Provider 配置持久化', () => {
  it('save 持久化合并配置，list 返回脱敏 config 并在重启后应用', async () => {
    backupProviders();
    originalManager = getConfigManager();
    tempDir = mkdtempSync(join(tmpdir(), 'tts-provider-config-'));
    const configPath = join(tempDir, 'config.json');
    writeFileSync(configPath, '{}', 'utf-8');
    const manager = new ConfigManager(configPath);
    manager.enableConfigs();
    setConfigManagerForTest(manager);

    const edgeUpdates: Array<Record<string, unknown>> = [];
    TTSRegistry.register(makeFakeProvider('edge', edgeUpdates), true);
    TTSRegistry.configureQueue({ enabled: false });
    TTSRegistry.clearCache();

    const saveRes = createRes();
    await handleSaveProviderConfig(
      createJsonReq('{"voice":"zh-CN-YunxiNeural","rate":"+10%"}'),
      saveRes.res,
      'edge'
    );
    expect(saveRes.read().status).toBe(200);
    expect(edgeUpdates).toEqual([{ voice: 'zh-CN-YunxiNeural', rate: '+10%' }]);
    expect(
      manager.getConfigValue<Record<string, Record<string, unknown>>>(
        CONFIG_KEY
      )?.edge
    ).toEqual({
      voice: 'zh-CN-YunxiNeural',
      rate: '+10%',
    });

    // 再次保存仅 rate，应保留已存 voice
    await handleSaveProviderConfig(
      createJsonReq('{"rate":"+20%"}'),
      createRes().res,
      'edge'
    );
    const persistedAfterSave =
      manager.getConfigValue<Record<string, Record<string, unknown>>>(
        CONFIG_KEY
      );
    expect(persistedAfterSave?.edge).toEqual({
      voice: 'zh-CN-YunxiNeural',
      rate: '+20%',
    });

    manager.setConfigValue(CONFIG_KEY, {
      ...(persistedAfterSave ?? {}),
      openai: { apiKey: 'sk-secret', model: 'tts-1' },
    });

    // 模拟重启：重建 Provider
    TTSRegistry.unregister('edge');
    const freshUpdates: Array<Record<string, unknown>> = [];
    TTSRegistry.register(makeFakeProvider('edge', freshUpdates), true);
    const openaiUpdates: Array<Record<string, unknown>> = [];
    TTSRegistry.register(makeFakeProvider('openai', openaiUpdates));

    const listRes = createRes();
    await handleListTTSProviders({} as http.IncomingMessage, listRes.res);
    expect(listRes.read().status).toBe(200);
    expect(freshUpdates).toEqual([
      { voice: 'zh-CN-YunxiNeural', rate: '+20%' },
    ]);
    expect(openaiUpdates).toContainEqual({
      apiKey: 'sk-secret',
      model: 'tts-1',
    });

    const providers = JSON.parse(listRes.read().body) as Array<{
      name: string;
      config?: Record<string, unknown>;
    }>;
    expect(providers.find((p) => p.name === 'edge')?.config).toEqual({
      voice: 'zh-CN-YunxiNeural',
      rate: '+20%',
    });
    const openaiInfo = providers.find((p) => p.name === 'openai');
    expect(openaiInfo?.config).toEqual({ model: 'tts-1' });
  });
});
