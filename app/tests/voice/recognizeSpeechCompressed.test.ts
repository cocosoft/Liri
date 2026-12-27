/**
 * recognizeSpeech 未转码压缩容器跳过 PCM 前处理回归（Issue #1446）
 */
import { describe, it, expect, afterEach, spyOn } from 'bun:test';
import * as audioFormatConverter from '@openliri/service/services/voice/services/audioFormatConverter';
import { STTRegistry } from '@openliri/service/services/voice/services/sttRegistry';
import { VoiceService } from '@openliri/service/services/voice/services/voiceService';
import type { STTProvider } from '@openliri/service/services/voice/services/sttProvider';

const restoreFns: Array<() => void> = [];

afterEach(() => {
  while (restoreFns.length) restoreFns.pop()!();
});

describe('VoiceService.recognizeSpeech 压缩容器透传', () => {
  it('ffmpeg 不可用时 MP3 不被当作 PCM 前处理，原样交给 STT Provider', async () => {
    const ffmpegSpy = spyOn(
      audioFormatConverter,
      'isFFmpegAvailable'
    ).mockResolvedValue(false);
    restoreFns.push(() => ffmpegSpy.mockRestore());

    const mp3 = Buffer.concat([
      Buffer.from([0xff, 0xfb, 0x90, 0x64]),
      Buffer.alloc(3196, 0x00),
    ]);
    let captured: Buffer | undefined;
    const providerId = `mock-mp3-passthrough-${Date.now()}`;
    const provider: STTProvider = {
      id: providerId,
      name: providerId,
      type: 'local',
      supportsStreaming: false,
      supportsKeyterms: false,
      isAvailable: () => true,
      transcribe: async (audio) => {
        captured = Buffer.from(audio);
        return {
          text: 'ok',
          confidence: 1,
          isFinal: true,
          provider: providerId,
        };
      },
    };
    STTRegistry.register(provider, true);
    restoreFns.push(() => STTRegistry.unregister(providerId));

    const service = new VoiceService();
    try {
      const result = await service.recognizeSpeech(mp3, {
        language: 'zh-CN',
        skipCache: true,
      });
      expect(result?.text).toBe('ok');
      expect(captured).toBeDefined();
      expect(captured!.equals(mp3)).toBe(true);
    } finally {
      service.destroy();
    }
  });
});
