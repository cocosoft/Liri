/**
 * TTSRegistry supportedFormats 副本隔离回归（Issue #1700）
 */
import { describe, it, expect } from 'bun:test';
import { TTSRegistry } from '@openliri/service/services/voice/services/ttsProvider';
import type { TTSProvider } from '@openliri/service/services/voice/services/ttsTypes';

describe('TTSRegistry supportedFormats 隔离', () => {
  it('getProvidersInfo/getSupportedFormats 修改不影响 Provider 内部格式', () => {
    const provider: TTSProvider = {
      name: 'fmt-test-isolation',
      supportedFormats: ['wav'],
      getVoices: () => [],
      speak: async () => ({ success: true }),
    };
    TTSRegistry.register(provider);
    try {
      const info = TTSRegistry.getProvidersInfo().find(
        (p) => p.name === 'fmt-test-isolation'
      )!;
      info.supportedFormats.push('hacked');
      expect(provider.supportedFormats).toEqual(['wav']);

      const formats = TTSRegistry.getSupportedFormats('fmt-test-isolation')!;
      formats.push('hacked2');
      expect(provider.supportedFormats).toEqual(['wav']);
    } finally {
      TTSRegistry.unregister('fmt-test-isolation');
    }
  });
});
