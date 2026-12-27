/**
 * VoiceService 默认人设 / TTSConfigOverlay 接线回归（P1-06）
 */
import { describe, it, expect, beforeEach, afterEach, spyOn } from 'bun:test';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import {
  VoiceService,
  TTSRegistry,
  TTSPersonaManager,
  getDefaultConfigOverlay,
  resetDefaultConfigOverlay,
  type TTSProvider,
  type TTSSpeakOptions,
} from '@openliri/service/services/voice';
import { PlaybackManager } from '@openliri/service/services/voice/services/playbackManager';

const HOME_KEY = 'LIRI_HOME';
const originalHome = process.env[HOME_KEY];
let testHome: string | null = null;
let providerName = '';
let lastOptions: TTSSpeakOptions | null = null;
let playSpy: ReturnType<typeof spyOn> | null = null;

beforeEach(() => {
  testHome = mkdtempSync(join(tmpdir(), 'liri-voice-persona-'));
  process.env[HOME_KEY] = testHome;
  TTSPersonaManager.reset();
  resetDefaultConfigOverlay();
  providerName = `persona-provider-${Date.now()}`;
  lastOptions = null;
  const provider: TTSProvider = {
    name: providerName,
    supportedFormats: ['wav'],
    getVoices: () => [],
    speak: async (options) => {
      lastOptions = options;
      return {
        success: true,
        audioData: Buffer.alloc(3200),
        audioFormat: 'wav',
      };
    },
  };
  TTSRegistry.register(provider, true);
  playSpy = spyOn(PlaybackManager.prototype, 'play').mockImplementation(
    async () => {}
  );
});

afterEach(() => {
  playSpy?.mockRestore();
  playSpy = null;
  TTSRegistry.unregister(providerName);
  TTSPersonaManager.reset();
  resetDefaultConfigOverlay();
  if (testHome) {
    rmSync(testHome, { recursive: true, force: true });
    testHome = null;
  }
  if (originalHome === undefined) delete process.env[HOME_KEY];
  else process.env[HOME_KEY] = originalHome;
});

describe('VoiceService persona & overlay wiring', () => {
  it('speak 应用默认人设的 voice/speed/provider', async () => {
    const persona = TTSPersonaManager.create({
      name: 'Default',
      provider: providerName,
      voice: 'persona-voice',
      speed: 1.5,
      language: 'zh-CN',
    });
    expect(TTSPersonaManager.setDefault(persona.id)).toBe(true);
    const service = new VoiceService();

    await service.speak({ text: 'hello' });
    expect(lastOptions?.voice).toBe('persona-voice');
    expect(lastOptions?.speed).toBe(1.5);
    service.destroy();
  });

  it('无默认人设时应用 TTSConfigOverlay 的 provider 默认配置', async () => {
    getDefaultConfigOverlay().setProviderDefaults(providerName, {
      voice: 'overlay-voice',
      speed: 0.8,
    });
    const service = new VoiceService();

    await service.speak({ text: 'hello overlay' });
    expect(lastOptions?.voice).toBe('overlay-voice');
    expect(lastOptions?.speed).toBe(0.8);
    service.destroy();
  });

  it('speak 传递默认人设与 overlay 的 language/format 到 Provider', async () => {
    const persona = TTSPersonaManager.create({
      name: 'English',
      provider: providerName,
      voice: 'persona-voice',
      speed: 1.2,
      language: 'en-US',
      format: 'wav',
    });
    expect(TTSPersonaManager.setDefault(persona.id)).toBe(true);
    const service = new VoiceService();

    await service.speak({ text: 'hello persona fields' });
    expect(lastOptions?.language).toBe('en-US');
    expect(lastOptions?.format).toBe('wav');
    service.destroy();

    TTSPersonaManager.delete(persona.id);
    resetDefaultConfigOverlay();
    getDefaultConfigOverlay().setProviderDefaults(providerName, {
      language: 'ja-JP',
      format: 'wav',
    });
    const overlayService = new VoiceService();
    await overlayService.speak({ text: 'hello overlay fields' });
    expect(lastOptions?.language).toBe('ja-JP');
    expect(lastOptions?.format).toBe('wav');

    await overlayService.synthesizeSpeech('hello synth fields');
    expect(lastOptions?.format).toBe('wav');
    overlayService.destroy();
  });
});
