/**
 * STT 健康恢复不按迭代顺序覆盖默认 Provider 回归（issue #2481）。
 */
import { describe, expect, it } from 'bun:test';
import { STTRegistry } from '@openliri/service/services/voice/services/sttRegistry';
import type { STTProvider } from '@openliri/service/services/voice/services/sttProvider';

interface RegistryInternals {
  failoverConfig: {
    chain: string[];
    degradeDurationMs: number;
    failureThreshold: number;
  };
  degradedProviderIds: Set<string>;
  degradedTimestamps: Map<string, number>;
  failureCounts: Map<string, number>;
  performHealthCheck(): Promise<void>;
}

function makeProvider(id: string): STTProvider {
  return {
    id,
    name: id,
    type: 'local',
    supportsStreaming: false,
    supportsKeyterms: false,
    isAvailable: () => true,
    transcribe: async () => ({
      text: id,
      confidence: 1,
      isFinal: true,
      provider: id,
    }),
  };
}

describe('STTRegistry 多 Provider 恢复默认优先级（issue #2481）', () => {
  it('默认 Provider 仍可用时保持默认，不被最后恢复者覆盖', async () => {
    const internals =
      STTRegistry.getDefaultInstance() as unknown as RegistryInternals;
    const originalProviders = STTRegistry.getAllProviders();
    const originalDefault = STTRegistry.getDefaultProvider()?.id;
    const originalFailover = { ...internals.failoverConfig };
    for (const id of STTRegistry.getProviderIds()) STTRegistry.unregister(id);
    try {
      const a = `a-recover-${Date.now()}`;
      const b = `b-recover-${Date.now() + 1}`;
      STTRegistry.register(makeProvider(a), true);
      STTRegistry.register(makeProvider(b), false);
      STTRegistry.setDefaultProvider(a);
      internals.failoverConfig.chain = [a, b];
      internals.degradedProviderIds = new Set([a, b]);
      internals.degradedTimestamps = new Map([
        [a, Date.now()],
        [b, Date.now()],
      ]);
      internals.failureCounts = new Map([
        [a, 1],
        [b, 1],
      ]);
      await internals.performHealthCheck();
      expect(STTRegistry.getDefaultProvider()?.id).toBe(a);
    } finally {
      STTRegistry.stopHealthCheck();
      for (const id of STTRegistry.getProviderIds()) STTRegistry.unregister(id);
      internals.failoverConfig = originalFailover;
      for (const p of originalProviders) {
        if (!STTRegistry.getProvider(p.id)) {
          STTRegistry.register(p, p.id === originalDefault);
        }
      }
      if (originalDefault) STTRegistry.setDefaultProvider(originalDefault);
    }
  });
});
