/**
 * 长音频 VAD 切段（G7，2026-12-16）
 *
 * 复用既有 `VadDetector`（不新建 VAD 实现）：
 * - WAV PCM16 16k mono 直接取 data chunk；其他格式走 ffmpeg 转 PCM16 16k mono；
 * - 按 VAD 语音帧聚合为段，静音容忍 minSilenceMs、单段上限 maxSegmentMs；
 * - 无可识别语音时退化为按 maxSegmentMs 等长切段；解码/切段失败由调用方回落整段识别。
 */
import { readFile } from 'fs/promises';
import { VadDetector } from '@openliri/service/services/voice';
import { transcodeToPcm16 } from '@openliri/service/services/voice';

export interface AudioSegmenterOptions {
  minSilenceMs?: number;
  maxSegmentMs?: number;
  minSegmentMs?: number;
}

export interface SegmentedAudio {
  start: number;
  end: number;
  pcm: Buffer;
}

const SAMPLE_RATE = 16000;
const CHANNELS = 1;
const FRAME_SAMPLES = 480; // 30ms @ 16k
const FRAME_BYTES = FRAME_SAMPLES * 2;

function parseWavPcm16(buffer: Buffer): {
  pcm: Buffer;
  sampleRate: number;
  channels: number;
  bitsPerSample: number;
} | null {
  if (
    buffer.length < 44 ||
    buffer.toString('latin1', 0, 4) !== 'RIFF' ||
    buffer.toString('latin1', 8, 12) !== 'WAVE'
  ) {
    return null;
  }
  let offset = 12;
  let sampleRate = 0;
  let channels = 0;
  let bitsPerSample = 0;
  let pcm: Buffer | null = null;
  while (offset + 8 <= buffer.length) {
    const id = buffer.toString('latin1', offset, offset + 4);
    const size = buffer.readUInt32LE(offset + 4);
    const dataStart = offset + 8;
    if (id === 'fmt ' && dataStart + 16 <= buffer.length) {
      channels = buffer.readUInt16LE(dataStart + 2);
      sampleRate = buffer.readUInt32LE(dataStart + 4);
      bitsPerSample = buffer.readUInt16LE(dataStart + 14);
    } else if (id === 'data') {
      const end = Math.min(buffer.length, dataStart + size);
      pcm = buffer.subarray(dataStart, end);
      break;
    }
    offset = dataStart + size + (size % 2);
  }
  if (!pcm || !sampleRate || !channels || !bitsPerSample) return null;
  return { pcm, sampleRate, channels, bitsPerSample };
}

async function decodeToPcm16Mono(buffer: Buffer): Promise<Buffer> {
  const wav = parseWavPcm16(buffer);
  if (wav) {
    if (
      wav.sampleRate === SAMPLE_RATE &&
      wav.channels === CHANNELS &&
      wav.bitsPerSample === 16
    ) {
      return wav.pcm;
    }
    return await transcodeToPcm16(buffer);
  }
  return await transcodeToPcm16(buffer);
}

export function pcm16ToWav(
  pcm: Buffer,
  sampleRate: number = SAMPLE_RATE,
  channels: number = CHANNELS
): Buffer {
  const header = Buffer.alloc(44);
  header.write('RIFF', 0, 'latin1');
  header.writeUInt32LE(36 + pcm.length, 4);
  header.write('WAVE', 8, 'latin1');
  header.write('fmt ', 12, 'latin1');
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(channels, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(sampleRate * channels * 2, 28);
  header.writeUInt16LE(channels * 2, 32);
  header.writeUInt16LE(16, 34);
  header.write('data', 36, 'latin1');
  header.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([header, pcm]);
}

export function segmentPcm16(
  pcm: Buffer,
  options: AudioSegmenterOptions = {}
): SegmentedAudio[] {
  const minSilenceMs = options.minSilenceMs ?? 500;
  const maxSegmentMs = options.maxSegmentMs ?? 60_000;
  const minSegmentMs = options.minSegmentMs ?? 300;
  if (pcm.length < 2) return [];

  const vad = new VadDetector(SAMPLE_RATE);
  const frameDurationMs = (FRAME_SAMPLES / SAMPLE_RATE) * 1000;
  const silenceFrames = Math.max(1, Math.round(minSilenceMs / frameDurationMs));
  const maxFrames = Math.max(1, Math.round(maxSegmentMs / frameDurationMs));
  const minFrames = Math.max(1, Math.round(minSegmentMs / frameDurationMs));

  const speechFrames: number[] = [];
  const totalFrames = Math.ceil(pcm.length / FRAME_BYTES);
  for (let i = 0; i < totalFrames; i++) {
    const startByte = i * FRAME_BYTES;
    const endByte = Math.min(pcm.length, startByte + FRAME_BYTES);
    const frame = pcm.subarray(startByte, endByte);
    if (frame.length < 2) continue;
    const samples = new Float64Array(Math.floor(frame.length / 2));
    for (let s = 0; s < samples.length; s++) {
      samples[s] = frame.readInt16LE(s * 2) / 32768;
    }
    const result = vad.process(samples);
    if (result.isSpeech) speechFrames.push(i);
  }

  const ranges: Array<{ start: number; end: number }> = [];
  let rangeStart = -1;
  let prev = -1;
  for (const frameIdx of speechFrames) {
    if (rangeStart < 0) {
      rangeStart = frameIdx;
      prev = frameIdx;
      continue;
    }
    if (frameIdx - prev > silenceFrames) {
      ranges.push({ start: rangeStart, end: prev + 1 });
      rangeStart = frameIdx;
    }
    prev = frameIdx;
  }
  if (rangeStart >= 0) ranges.push({ start: rangeStart, end: prev + 1 });

  const result: SegmentedAudio[] = [];
  const pushRange = (startFrame: number, endFrame: number): void => {
    const startByte = startFrame * FRAME_BYTES;
    const endByte = Math.min(pcm.length, endFrame * FRAME_BYTES);
    if (endByte <= startByte) return;
    result.push({
      start: (startFrame * FRAME_SAMPLES) / SAMPLE_RATE,
      end: (endFrame * FRAME_SAMPLES) / SAMPLE_RATE,
      pcm: pcm.subarray(startByte, endByte),
    });
  };

  for (const r of ranges) {
    const lengthFrames = r.end - r.start;
    if (lengthFrames < minFrames) continue;
    for (let f = r.start; f < r.end; f += maxFrames) {
      pushRange(f, Math.min(r.end, f + maxFrames));
    }
  }

  if (result.length > 0) return result;

  // 无语音/静音音频：退化为等长切段
  for (let f = 0; f < totalFrames; f += maxFrames) {
    pushRange(f, Math.min(totalFrames, f + maxFrames));
  }
  return result;
}

export async function segmentAudioFile(
  path: string,
  options: AudioSegmenterOptions = {}
): Promise<SegmentedAudio[]> {
  const input = await readFile(path);
  const pcm = await decodeToPcm16Mono(input);
  return segmentPcm16(pcm, options);
}
