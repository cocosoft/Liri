/**
 * TTS 熔断后故障转移回归（Issue #1380）
 *
 * 主 Provider 熔断打开后必须跳过它，选择健康备用 Provider，
 * 不能因 open 状态仍有正健康分而再次返回主 Provider。
 */
import { describe, it, expect, afterEach, spyOn } from 'bun:test';
import { VoiceService, TTSRegistry } from '@openliri/service/services/voice';
import { PlaybackManager } from '@openliri/service/services/voice/services/playbackManager';
import type { TTSProvider } from '@openliri/service/services/voice/services/ttsTypes';

const registered: string[] = [];
const restoreFns: Array<() => void> = [];
const originalPriority = TTSRegistry.getProviderPriority();

afterEach(() => {
  while (restoreFns.length) restoreFns.pop()!();
  for (const name of registered.splice(0)) {
    TTSRegistry.unregister(name);
  }
  TTSRegistry.setProviderPriority(originalPriority);
});

describe('VoiceService circuit-breaker failover', () => {
  it('主 Provider 熔断后，speak 由健康备用 Provider 接管', async () => {
    const primary = `breaker-primary-${Date.now()}`;
    const backup = `breaker-backup-${Date.now()}`;
    let primaryCalls = 0;
    let backupCalls = 0;

    const primaryProvider: TTSProvider = {
      name: primary,
      supportedFormats: ['wav'],
      getVoices: () => [],
      speak: async () => {
        primaryCalls++;
        return { success: false, error: 'primary 合成失败' };
      },
    };
    const backupProvider: TTSProvider = {
      name: backup,
      supportedFormats: ['wav'],
      getVoices: () => [],
      speak: async () => {
        backupCalls++;
        return {
          success: true,
          audioData: Buffer.alloc(3200),
          audioFormat: 'wav',
        };
      },
    };

    TTSRegistry.register(primaryProvider, true);
    registered.push(primary);
    TTSRegistry.register(backupProvider);
    registered.push(backup);
    TTSRegistry.setProviderPriority([primary, backup]);

    const playSpy = spyOn(PlaybackManager.prototype, 'play').mockImplementation(
      async () => {}
    );
    restoreFns.push(() => playSpy.mockRestore());

    const service = new VoiceService();
    try {
      // 连续失败 5 次，触发主 Provider 熔断器打开
      for (let i = 0; i < 5; i++) {
        await expect(
          service.speak({ text: `breaker-fail-${i}` })
        ).rejects.toThrow(/合成失败/);
      }
      expect(primaryCalls).toBe(5);

      // 熔断打开后：应跳过 primary，由健康 backup 完成
      await service.speak({ text: 'breaker-after-open' });

      expect(primaryCalls).toBe(5);
      expect(backupCalls).toBe(1);
    } finally {
      service.destroy();
    }
  });
});
