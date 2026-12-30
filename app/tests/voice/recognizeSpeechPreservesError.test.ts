/**
 * VoiceService.recognizeSpeech/recognize 保留 STT 错误与 provider 回归（issue #2242）。
 */
import { afterEach, describe, expect, it, spyOn } from 'bun:test';
import * as audioFormatConverter from '@openliri/service/services/voice/services/audioFormatConverter';
import { STTRegistry } from '@openliri/service/services/voice/services/sttRegistry';
import { VoiceService } from '@openliri/service/services/voice/services/voiceService';

const restores: Array<() => void> = [];
afterEach(() => {
  while (restores.length) restores.pop()!();
});

describe('VoiceService 识别失败信息（issue #2242）', () => {
  it('recognizeSpeech/recognize 保留 error 与 provider', async () => {
    const ffmpegSpy = spyOn(
      audioFormatConverter,
      'isFFmpegAvailable'
    ).mockResolvedValue(false);
    restores.push(() => ffmpegSpy.mockRestore());
    const transcribeSpy = spyOn(STTRegistry, 'transcribe').mockResolvedValue({
      text: '',
      confidence: 0,
      isFinal: true,
      provider: 'cloud',
      error: { code: 'TRANSCRIBE_FAILED', message: 'API key invalid' },
    });
    restores.push(() => transcribeSpy.mockRestore());
    const service = new VoiceService();
    try {
      const speech = await service.recognizeSpeech(Buffer.alloc(640), {
        skipCache: true,
      });
      expect(speech?.error?.message).toBe('API key invalid');
      expect(speech?.provider).toBe('cloud');

      const result = await service.recognize(Buffer.alloc(640), {
        skipCache: true,
      });
      expect(result.error?.code).toBe('TRANSCRIBE_FAILED');
      expect(result.provider).toBe('cloud');
    } finally {
      service.destroy();
    }
  });
});
