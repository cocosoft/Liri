/**
 * VoiceService.synthesizeSpeech 目标格式转换回归（Issue #1357）
 *
 * 请求 wav 但 Provider 实际输出 mp3 时必须走 ffmpeg 转码，
 * 不能因为 targetFormat === 'wav' 就直接返回原始 mp3 字节。
 */
import { describe, it, expect, afterEach, spyOn } from 'bun:test';
import { writeFileSync } from 'fs';
import {
  VoiceService,
  TTSRegistry,
  type TTSProvider,
} from '@openliri/service/services/voice';
import * as audioFormatConverter from '@openliri/service/services/voice/services/audioFormatConverter';
import {
  AudioFormatConverter,
  type AudioConvertOptions,
} from '@openliri/service/services/voice/services/audioFormatConverter';

const registered: string[] = [];
const restoreFns: Array<() => void> = [];
let textSeq = 0;
const uniqueText = (label: string): string =>
  `${label}-${Date.now()}-${++textSeq}`;

function registerProvider(
  name: string,
  audioFormat: string,
  audioBytes: string
): void {
  const provider: TTSProvider = {
    name,
    supportedFormats: ['mp3', 'wav'],
    getVoices: () => [],
    speak: async () => ({
      success: true,
      audioData: Buffer.from(audioBytes),
      audioFormat,
    }),
  };
  TTSRegistry.register(provider, true);
  registered.push(name);
}

afterEach(() => {
  while (restoreFns.length) restoreFns.pop()!();
  for (const name of registered.splice(0)) {
    TTSRegistry.unregister(name);
  }
});

describe('VoiceService.synthesizeSpeech 格式转换', () => {
  it('Provider 输出 mp3、请求 wav 时经 ffmpeg 转码后返回', async () => {
    const name = `synth-mp3-${Date.now()}`;
    registerProvider(name, 'mp3', 'mp3-original');

    const ffmpegSpy = spyOn(
      audioFormatConverter,
      'isFFmpegAvailable'
    ).mockResolvedValue(true);
    restoreFns.push(() => ffmpegSpy.mockRestore());

    const convertSpy = spyOn(
      AudioFormatConverter,
      'convert'
    ).mockImplementation(async (options: AudioConvertOptions) => {
      writeFileSync(options.outputPath!, Buffer.from('wav-converted'));
      return { success: true, outputPath: options.outputPath };
    });
    restoreFns.push(() => convertSpy.mockRestore());

    const service = new VoiceService();
    try {
      const out = await service.synthesizeSpeech(uniqueText('to-wav'), 'wav');

      expect(out).not.toBeNull();
      expect(out!.toString()).toBe('wav-converted');
      expect(convertSpy).toHaveBeenCalledTimes(1);
      expect(ffmpegSpy).toHaveBeenCalled();
    } finally {
      service.destroy();
    }
  });

  it('Provider 输出已是 wav、请求 wav 时直接返回原始数据不转码', async () => {
    const name = `synth-wav-${Date.now()}`;
    registerProvider(name, 'wav', 'wav-original');

    const convertSpy = spyOn(AudioFormatConverter, 'convert').mockResolvedValue(
      { success: false, error: 'should not be called' }
    );
    restoreFns.push(() => convertSpy.mockRestore());

    const service = new VoiceService();
    try {
      const out = await service.synthesizeSpeech(uniqueText('wav-same'), 'wav');

      expect(out).not.toBeNull();
      expect(out!.toString()).toBe('wav-original');
      expect(convertSpy).not.toHaveBeenCalled();
    } finally {
      service.destroy();
    }
  });

  it('未指定 targetFormat 时返回 Provider 原始数据', async () => {
    const name = `synth-raw-${Date.now()}`;
    registerProvider(name, 'mp3', 'mp3-raw');

    const convertSpy = spyOn(AudioFormatConverter, 'convert').mockResolvedValue(
      { success: false, error: 'should not be called' }
    );
    restoreFns.push(() => convertSpy.mockRestore());

    const service = new VoiceService();
    try {
      const out = await service.synthesizeSpeech(uniqueText('no-target'));

      expect(out).not.toBeNull();
      expect(out!.toString()).toBe('mp3-raw');
      expect(convertSpy).not.toHaveBeenCalled();
    } finally {
      service.destroy();
    }
  });
});
