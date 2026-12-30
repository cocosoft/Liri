/**
 * 录音探测缓存 TTL/重置回归（issue #2483）。
 */
import { afterEach, describe, expect, it, spyOn } from 'bun:test';
import {
  linuxHasAlsaCards,
  resetRecordingDetectorCache,
} from '@openliri/service/services/voice/services/recordingDetector';

afterEach(() => {
  resetRecordingDetectorCache();
});

describe('recordingDetector 探测缓存（issue #2483）', () => {
  it('TTL 内复用 Promise，过期后重新探测，reset 可清空', async () => {
    resetRecordingDetectorCache();
    const nowSpy = spyOn(Date, 'now');
    let now = 1_000_000;
    nowSpy.mockImplementation(() => now);
    try {
      const p1 = linuxHasAlsaCards();
      const p2 = linuxHasAlsaCards();
      expect(p1).toBe(p2);
      now += 31_000;
      const p3 = linuxHasAlsaCards();
      expect(p3).not.toBe(p1);
      resetRecordingDetectorCache();
      const p4 = linuxHasAlsaCards();
      expect(p4).not.toBe(p3);
      await Promise.all([p1, p3, p4]);
    } finally {
      nowSpy.mockRestore();
    }
  });
});
