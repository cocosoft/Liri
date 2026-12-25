/**
 * 录音可用性检测回归（P0-01）
 *
 * 修复前 checkRecordingAvailability 的成功分支丢弃 method，导致
 * VoiceService.startRecording 在所有平台无法开始录音。
 */
import { describe, it, expect } from 'bun:test';
import {
  checkRecordingAvailability,
  checkVoiceDependencies,
} from '@openliri/service/services/voice/services/recordingDetector';

describe('recordingDetector · checkRecordingAvailability', () => {
  it('保留 checkVoiceDependencies 检测到的录音 method', async () => {
    const deps = await checkVoiceDependencies();
    if (!deps.available) {
      // 无录音依赖的环境（例如无 sox/arecord/ffmpeg 的 Linux CI）不构造假结论。
      return;
    }

    const availability = await checkRecordingAvailability();
    expect(availability.available).toBe(true);
    expect(availability.method).toBe(deps.method);
    expect(availability.method).not.toBeNull();
  });
});
