/**
 * TTS metrics hook 接入回归（P2-03）
 */
import { describe, it, expect, afterEach, spyOn } from 'bun:test';
import { VoiceService, TTSRegistry } from '@openliri/service/services/voice';
import { PlaybackManager } from '@openliri/service/services/voice/services/playbackManager';
import { MetricsHook } from '@openliri/service/services/voice/services/metrics';
import type { TTSProvider } from '@openliri/service/services/voice/services/ttsTypes';

const registered: string[] = [];
let playSpy: ReturnType<typeof spyOn> | null = null;

function registerProvider(name: string, success: boolean): void {
  const provider: TTSProvider = {
    name,
    supportedFormats: ['wav'],
    getVoices: () => [],
    speak: async () =>
      success
        ? {
            success: true,
            audioData: Buffer.alloc(3200),
            audioFormat: 'wav',
          }
        : { success: false, error: 'mock failed' },
  };
  TTSRegistry.register(provider, true);
  registered.push(name);
}

afterEach(() => {
  playSpy?.mockRestore();
  playSpy = null;
  for (const name of registered.splice(0)) TTSRegistry.unregister(name);
});

describe('VoiceService TTS metrics', () => {
  it('speak 成功/失败都记录合成耗时、播放耗时与 Provider 健康', async () => {
    const okName = `metrics-ok-${Date.now()}`;
    registerProvider(okName, true);
    playSpy = spyOn(PlaybackManager.prototype, 'play').mockImplementation(
      async () => {}
    );
    const service = new VoiceService();

    await service.speak({ text: '指标测试' });
    const snapshot = service.getMetricsSnapshot();
    expect(snapshot.avgLatencies[MetricsHook.TTS_SYNTHESIS]).toBeGreaterThanOrEqual(
      0
    );
    expect(snapshot.avgLatencies[MetricsHook.PCM_PLAYBACK]).toBeGreaterThanOrEqual(
      0
    );
    expect(snapshot.providerHealth[okName]).toBe(100);

    const failName = `metrics-fail-${Date.now()}`;
    registerProvider(failName, false);
    await expect(service.speak({ text: '失败指标' })).rejects.toThrow();
    const afterFail = service.getMetricsSnapshot();
    expect(afterFail.providerHealth[failName]).toBe(0);
    service.destroy();
  });
});
