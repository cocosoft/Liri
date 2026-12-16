/**
 * 长音频 VAD 切段测试（G7，2026-12-16）
 *
 * 用小型合成 WAV（短于生产阈值）直接调用 segmentAudioFile / segmentPcm16，
 * 验证切段数量、时间戳单调与 WAV 头封装；不依赖真实录音硬件。
 */
import { describe, it, expect, beforeEach, afterEach } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import {
  pcm16ToWav,
  segmentAudioFile,
  segmentPcm16,
} from '@openliri/tool-media/VoiceInputTool/audioSegmenter';

function silentPcm16(durationSecs: number): Buffer {
  const samples = 16000 * durationSecs;
  return Buffer.alloc(samples * 2);
}

describe('audioSegmenter（G7）', () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'liri-audio-seg-'));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  });

  it('无语音长音频按 maxSegmentMs 等长切段，时间戳单调', () => {
    const pcm = silentPcm16(3);
    const pieces = segmentPcm16(pcm, { maxSegmentMs: 1000 });
    expect(pieces.length).toBeGreaterThan(1);
    for (let i = 1; i < pieces.length; i++) {
      expect(pieces[i]!.start).toBeGreaterThanOrEqual(pieces[i - 1]!.end);
      expect(pieces[i]!.end).toBeGreaterThan(pieces[i]!.start);
    }
    const total = pieces.reduce((sum, p) => sum + p.pcm.length, 0);
    expect(total).toBe(pcm.length);
  });

  it('segmentAudioFile 读取 WAV 并切段', async () => {
    const wavPath = join(dir, 'long.wav');
    writeFileSync(wavPath, pcm16ToWav(silentPcm16(2)));
    const pieces = await segmentAudioFile(wavPath, { maxSegmentMs: 800 });
    expect(pieces.length).toBeGreaterThan(1);
    expect(pieces[pieces.length - 1]!.end).toBeGreaterThan(1.5);
  });

  it('pcm16ToWav 生成标准 RIFF/WAVE 头', () => {
    const wav = pcm16ToWav(Buffer.alloc(320));
    expect(wav.toString('latin1', 0, 4)).toBe('RIFF');
    expect(wav.toString('latin1', 8, 12)).toBe('WAVE');
    expect(wav.length).toBe(44 + 320);
  });
});
