/**
 * STTRegistry 指定 providerId 后仍按故障转移链回退回归（Issue #1535）
 */
import { describe, it, expect, spyOn } from 'bun:test';
import { STTRegistry } from '@openliri/service/services/voice/services/sttRegistry';
import type { STTProvider } from '@openliri/service/services/voice/services/sttProvider';

interface FailoverInternals {
  failoverConfig: {
    chain: string[];
    degradeDurationMs: number;
    failureThreshold: number;
  };
}

describe('STTRegistry 指定 providerId 故障转移', () => {
  it('指定预览 Provider 失败后继续尝试 failover 链中的备用 Provider', async () => {
    const originalProviders = STTRegistry.getAllProviders();
    const originalDefault = STTRegistry.getDefaultProvider()?.id;
    const internals =
      STTRegistry.getDefaultInstance() as unknown as FailoverInternals;
    const originalChain = [...internals.failoverConfig.chain];

    for (const id of STTRegistry.getProviderIds()) {
      STTRegistry.unregister(id);
    }

    const preferredId = `preferred-${Date.now()}`;
    const fallbackId = `fallback-${Date.now()}`;
    let fallbackCalled = false;
    const preferred: STTProvider = {
      id: preferredId,
      name: preferredId,
      type: 'local',
      supportsStreaming: false,
      supportsKeyterms: false,
      isAvailable: () => true,
      transcribe: async () => ({
        text: '',
        confidence: 0,
        isFinal: true,
        provider: preferredId,
        error: { code: 'TRANSCRIBE_FAILED', message: 'preferred failed' },
      }),
    };
    const fallback: STTProvider = {
      id: fallbackId,
      name: fallbackId,
      type: 'local',
      supportsStreaming: false,
      supportsKeyterms: false,
      isAvailable: () => true,
      transcribe: async () => {
        fallbackCalled = true;
        return {
          text: 'ok fallback',
          confidence: 1,
          isFinal: true,
          provider: fallbackId,
        };
      },
    };
    STTRegistry.register(preferred);
    STTRegistry.register(fallback, true);
    internals.failoverConfig.chain = [preferredId, fallbackId];

    const errorSpy = spyOn(console, 'error').mockImplementation(() => {});
    try {
      const result = await STTRegistry.transcribe(
        Buffer.alloc(512, 1),
        { skipCache: true } as never,
        preferredId
      );
      expect(fallbackCalled).toBe(true);
      expect(result.text).toBe('ok fallback');
      expect(result.provider).toBe(fallbackId);
    } finally {
      errorSpy.mockRestore();
      STTRegistry.stopHealthCheck();
      STTRegistry.unregister(preferredId);
      STTRegistry.unregister(fallbackId);
      internals.failoverConfig.chain = originalChain;
      for (const p of originalProviders) {
        if (!STTRegistry.getProvider(p.id)) {
          STTRegistry.register(p, p.id === originalDefault);
        }
      }
      if (originalDefault) STTRegistry.setDefaultProvider(originalDefault);
    }
  });
});
