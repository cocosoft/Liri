/**
 * VadDetector silenceHoldMs 生效回归（Issue #1433）
 */
import { describe, it, expect } from 'bun:test';
import { VadDetector } from '@openliri/service/services/voice/services/vadDetector';

const FRAME_SIZE = 480; // 30ms @ 16kHz
const frame = (amplitude: number): Float64Array =>
  new Float64Array(FRAME_SIZE).fill(amplitude);

function feedSpeechAndSilence(
  vad: VadDetector,
  silenceFrames: number
): { isSpeech: boolean } {
  // 初始化噪声底噪
  vad.process(frame(0.0005));
  // 语音帧（约 240ms，满足 minSpeechDurationMs）
  for (let i = 0; i < 8; i++) vad.process(frame(0.1));
  expect(vad.isActive()).toBe(true);

  let last = vad.process(frame(0.0005));
  for (let i = 1; i < silenceFrames; i++) {
    last = vad.process(frame(0.0005));
  }
  return last;
}

describe('VadDetector silenceHoldMs', () => {
  it('配置 silenceHoldMs=600ms 时，300ms 静音仍保持语音，超过后才结束', () => {
    const vad = new VadDetector(16000, {
      frameSize: FRAME_SIZE,
      enableSpectralAnalysis: false,
      minSpeechDurationMs: 60,
      silenceHoldMs: 600,
      minHangoverMs: 100,
      maxHangoverMs: 200,
    });

    const after300ms = feedSpeechAndSilence(vad, 10);
    expect(after300ms.isSpeech).toBe(true);

    // 再补 14 帧（420ms），总静音约 720ms > 600ms
    let last = after300ms;
    for (let i = 0; i < 14; i++) last = vad.process(frame(0.0005));
    expect(last.isSpeech).toBe(false);
  });

  it('configure 更新 silenceHoldMs 立即生效', () => {
    const vad = new VadDetector(16000, {
      frameSize: FRAME_SIZE,
      enableSpectralAnalysis: false,
      minSpeechDurationMs: 60,
      silenceHoldMs: 100,
      minHangoverMs: 100,
      maxHangoverMs: 200,
    });
    vad.configure({ silenceHoldMs: 900 });

    const after300ms = feedSpeechAndSilence(vad, 10);
    expect(after300ms.isSpeech).toBe(true);
  });
});
