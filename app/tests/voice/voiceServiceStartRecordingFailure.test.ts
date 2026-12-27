/**
 * VoiceService startRecording 启动异常状态复位回归（Issue #1682）
 */
import { describe, it, expect, afterEach, spyOn } from 'bun:test';
import { VoiceService } from '@openliri/service/services/voice/services/voiceService';
import { Recorder } from '@openliri/service/services/voice/services/recorder';
import type { VoiceDependencies } from '@openliri/service/services/voice/models/types';

const restoreFns: Array<() => void> = [];

afterEach(() => {
  while (restoreFns.length) restoreFns.pop()!();
});

function stubAvailable(): void {
  const availSpy = spyOn(
    VoiceService.prototype,
    'checkRecordingAvailability'
  ).mockResolvedValue({
    available: true,
    missing: [],
    installCommand: null,
    method: 'arecord',
    reason: null,
  } as VoiceDependencies);
  restoreFns.push(() => availSpy.mockRestore());
}

describe('VoiceService startRecording 启动异常', () => {
  it('Recorder.startStream reject 后复位 isRecording 且可重试', async () => {
    stubAvailable();
    let attempts = 0;
    const streamSpy = spyOn(
      Recorder.prototype,
      'startStream'
    ).mockImplementation(async () => {
      attempts++;
      if (attempts === 1) throw new Error('start failed');
      return true;
    });
    restoreFns.push(() => streamSpy.mockRestore());

    const service = new VoiceService();
    try {
      let rejected = false;
      try {
        await service.startRecording(
          () => {},
          () => {}
        );
      } catch {
        rejected = true;
      }
      expect(rejected).toBe(true);
      expect(service.isRecordingActive()).toBe(false);

      const started = await service.startRecording(
        () => {},
        () => {}
      );
      expect(started).toBe(true);
      expect(service.isRecordingActive()).toBe(true);
    } finally {
      service.destroy();
    }
  });

  it('startStream 返回 false 时 isRecording 复位', async () => {
    stubAvailable();
    const streamSpy = spyOn(
      Recorder.prototype,
      'startStream'
    ).mockImplementation(async () => false);
    restoreFns.push(() => streamSpy.mockRestore());

    const service = new VoiceService();
    try {
      const started = await service.startRecording(
        () => {},
        () => {}
      );
      expect(started).toBe(false);
      expect(service.isRecordingActive()).toBe(false);
    } finally {
      service.destroy();
    }
  });
});
