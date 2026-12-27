/**
 * STTRegistry 健康恢复真正解除降级回归（Issue #1467）
 */
import { describe, it, expect, spyOn } from 'bun:test';
import { STTRegistry } from '@openliri/service/services/voice/services/sttRegistry';
import type { STTProvider } from '@openliri/service/services/voice/services/sttProvider';

interface TestRegistryInternals {
  failoverConfig: {
    chain: string[];
    degradeDurationMs: number;
    failureThreshold: number;
  };
  performHealthCheck(): Promise<void>;
}

describe('STTRegistry 健康恢复', () => {
  it('健康探测恢复后清除降级时间戳/失败计数，下次转录可复用该 Provider', async () => {
    const originalProviders = STTRegistry.getAllProviders();
    const originalDefault = STTRegistry.getDefaultProvider()?.id;
    const internals =
      STTRegistry.getDefaultInstance() as unknown as TestRegistryInternals;
    const originalFailover = {
      chain: [...internals.failoverConfig.chain],
      degradeDurationMs: internals.failoverConfig.degradeDurationMs,
      failureThreshold: internals.failoverConfig.failureThreshold,
    };

    for (const id of STTRegistry.getProviderIds()) {
      STTRegistry.unregister(id);
    }

    const providerId = `recover-provider-${Date.now()}`;
    let shouldFail = true;
    const provider: STTProvider = {
      id: providerId,
      name: providerId,
      type: 'local',
      supportsStreaming: false,
      supportsKeyterms: false,
      isAvailable: () => true,
      transcribe: async () => {
        if (shouldFail) {
          throw new Error('boom');
        }
        return {
          text: 'recovered',
          confidence: 1,
          isFinal: true,
          provider: providerId,
        };
      },
    };
    STTRegistry.register(provider, true);
    internals.failoverConfig.chain = [providerId];
    internals.failoverConfig.degradeDurationMs = 60_000;
    internals.failoverConfig.failureThreshold = 1;

    const errorSpy = spyOn(console, 'error').mockImplementation(() => {});
    const audio = Buffer.alloc(320, 1);
    const options = { language: 'zh-CN', skipCache: true } as never;
    try {
      const first = await STTRegistry.transcribe(audio, options);
      expect(first.text).toBe('');

      // 恢复正常后执行一轮健康探测
      shouldFail = false;
      await internals.performHealthCheck();

      // 若降级时间戳/失败计数已正确清除，下一次应直接复用该 Provider
      const second = await STTRegistry.transcribe(audio, options);
      expect(second.text).toBe('recovered');
      expect(second.provider).toBe(providerId);
    } finally {
      errorSpy.mockRestore();
      STTRegistry.stopHealthCheck();
      STTRegistry.unregister(providerId);
      internals.failoverConfig.chain = originalFailover.chain;
      internals.failoverConfig.degradeDurationMs =
        originalFailover.degradeDurationMs;
      internals.failoverConfig.failureThreshold =
        originalFailover.failureThreshold;
      for (const p of originalProviders) {
        if (!STTRegistry.getProvider(p.id)) {
          STTRegistry.register(p, p.id === originalDefault);
        }
      }
      if (originalDefault) STTRegistry.setDefaultProvider(originalDefault);
    }
  });
});
