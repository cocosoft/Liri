/**
 * TTSTool list-voices 从 TTSRegistry 动态读取回归（P1-07）
 */
import { describe, it, expect } from 'bun:test';
import { TTSRegistry } from '@openliri/service/services/voice';
import type {
  TTSProvider,
  TTSVoice,
} from '@openliri/service/services/voice';
import { TTSTool } from '@openliri/tool-media/TTSTool';

describe('TTSTool dynamic voices', () => {
  it('list-voices 返回已注册 Provider 的动态音色', async () => {
    const providerName = `dynamic-${Date.now()}`;
    const voice: TTSVoice = {
      id: 'dynamic-voice-1',
      name: 'Dynamic Voice',
      language: 'zh-CN',
      gender: 'female',
    };
    const provider: TTSProvider = {
      name: providerName,
      supportedFormats: ['wav'],
      getVoices: () => [voice],
      speak: async () => ({ success: false, error: 'not used' }),
    };
    TTSRegistry.register(provider, false);
    try {
      const result = await new TTSTool().execute(
        { action: 'list-voices' },
        {} as never
      );
      expect(result.success).toBe(true);
      const data = result.data as {
        voices: Array<{ id: string }>;
        count: number;
      };
      expect(data.voices.map((v) => v.id)).toContain('dynamic-voice-1');
      expect(data.count).toBeGreaterThanOrEqual(1);
    } finally {
      TTSRegistry.unregister(providerName);
    }
  });
});
