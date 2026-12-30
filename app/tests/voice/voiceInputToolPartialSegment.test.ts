/**
 * VoiceInputTool 长音频分段部分失败标记回归（issue #2533）。
 */
import { afterEach, beforeEach, describe, expect, it, spyOn } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import voiceService, { STTRegistry } from '@openliri/service/services/voice';
import { VoiceInputTool } from '@openliri/tool-media/VoiceInputTool/VoiceInputTool';
import { pcm16ToWav } from '@openliri/tool-media/VoiceInputTool/audioSegmenter';
import { VoiceInputOutputSchema } from '@openliri/tool-media/VoiceInputTool/schemas';

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'voice-partial-seg-'));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
});

describe('VoiceInputTool 分段部分失败（issue #2533）', () => {
  it('部分段失败时标记 partial/failedSegments 而非静默成功', async () => {
    const wavPath = join(dir, 'long.wav');
    // 120s 静音 WAV 默认按 60s 切成 2 段，文件体积 > 256KB 进入分段路径
    writeFileSync(wavPath, pcm16ToWav(Buffer.alloc(120 * 16000 * 2)));

    let calls = 0;
    const recognizeSpy = spyOn(
      voiceService,
      'recognizeSpeech'
    ).mockImplementation(async () => {
      calls++;
      if (calls === 1) {
        return {
          text: '第一段',
          confidence: 0.9,
          isFinal: true,
          duration: 60,
          language: 'zh-CN',
          provider: 'local',
        };
      }
      return null;
    });
    const providersSpy = spyOn(STTRegistry, 'getAllProviders').mockReturnValue([
      { id: '__test__' },
    ] as never);
    const availableSpy = spyOn(
      STTRegistry,
      'hasAvailableProvider'
    ).mockResolvedValue(true);
    try {
      const tool = new VoiceInputTool();
      const r = await tool.execute({
        action: 'transcribeFile',
        inputPath: wavPath,
        language: 'zh-CN',
      });
      expect(r.status).toBe('success');
      const data = r.data as {
        text: string;
        partial?: boolean;
        failedSegments?: Array<{ start: number; end: number }>;
        segments?: Array<{ text: string }>;
      };
      expect(data.text).toBe('第一段');
      expect(data.partial).toBe(true);
      expect(data.failedSegments?.length).toBe(1);
      expect(data.segments?.length).toBe(1);
      expect(VoiceInputOutputSchema.safeParse(data).success).toBe(true);
    } finally {
      recognizeSpy.mockRestore();
      providersSpy.mockRestore();
      availableSpy.mockRestore();
    }
  });
});
