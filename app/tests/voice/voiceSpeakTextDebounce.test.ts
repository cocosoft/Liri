/**
 * speakText 焦点去抖真正取消前一次播报回归（Issue #1507）
 */
import { describe, it, expect, beforeEach, afterEach, spyOn } from 'bun:test';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import {
  VoiceService,
  TTSRegistry,
  TTSPersonaManager,
  resetDefaultConfigOverlay,
  type TTSProvider,
  type TTSSpeakResult,
} from '@openliri/service/services/voice';
import { PlaybackManager } from '@openliri/service/services/voice/services/playbackManager';

const HOME_KEY = 'LIRI_HOME';
const originalHome = process.env[HOME_KEY];
let testHome: string | null = null;
let providerName = '';
let playSpy: ReturnType<typeof spyOn> | null = null;
let pending: Array<{
  signal?: AbortSignal;
  resolve: (result: TTSSpeakResult) => void;
}> = [];

beforeEach(() => {
  testHome = mkdtempSync(join(tmpdir(), 'liri-voice-speaktext-'));
  process.env[HOME_KEY] = testHome;
  TTSPersonaManager.reset();
  resetDefaultConfigOverlay();
  TTSRegistry.clearCache();
  pending = [];
  providerName = `speaktext-provider-${Date.now()}`;
  const provider: TTSProvider = {
    name: providerName,
    supportedFormats: ['wav'],
    getVoices: () => [],
    speak: (options) =>
      new Promise<TTSSpeakResult>((resolve) => {
        pending.push({ signal: options.signal, resolve });
        options.signal?.addEventListener(
          'abort',
          () =>
            resolve({
              success: false,
              error: 'TTS 合成已被用户取消',
            }),
          { once: true }
        );
      }),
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
  TTSRegistry.clearCache();
  TTSPersonaManager.reset();
  resetDefaultConfigOverlay();
  if (testHome) {
    rmSync(testHome, { recursive: true, force: true });
    testHome = null;
  }
  if (originalHome === undefined) delete process.env[HOME_KEY];
  else process.env[HOME_KEY] = originalHome;
});

describe('VoiceService.speakText 焦点去抖', () => {
  it('相同文本再次播报时 abort 前一次请求并使其结束', async () => {
    const service = new VoiceService();
    let firstSettled = false;

    const first = service.speakText('same text');
    first.then(
      () => {
        firstSettled = true;
      },
      () => {
        firstSettled = true;
      }
    );
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(pending).toHaveLength(1);

    const second = service.speakText('same text');
    second.catch(() => {});
    await new Promise((resolve) => setTimeout(resolve, 20));

    try {
      expect(pending).toHaveLength(2);
      expect(pending[0]?.signal?.aborted).toBe(true);
      expect(firstSettled).toBe(true);
    } finally {
      for (const entry of pending) {
        entry.resolve({
          success: true,
          audioData: Buffer.alloc(3200),
          audioFormat: 'wav',
        });
      }
      await Promise.allSettled([first, second]);
      service.destroy();
    }
  });
});
