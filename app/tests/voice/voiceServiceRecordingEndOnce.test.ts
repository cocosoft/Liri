/**
 * VoiceService 录音结束回调单次触发回归（Issue #1449）
 */
import { describe, it, expect, afterEach, spyOn } from 'bun:test';
import { VoiceService } from '@openliri/service/services/voice/services/voiceService';
import { Recorder } from '@openliri/service/services/voice/services/recorder';
import type { VoiceDependencies } from '@openliri/service/services/voice/models/types';

const restoreFns: Array<() => void> = [];

afterEach(() => {
  while (restoreFns.length) restoreFns.pop()!();
});

function setupFakeRecorder(): {
  getOnData: () => ((chunk: Buffer) => void) | undefined;
  callRecorderOnEnd: () => void;
} {
  let wrappedOnData: ((chunk: Buffer) => void) | undefined;
  let recorderOnEnd: (() => void) | undefined;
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

  const streamSpy = spyOn(Recorder.prototype, 'startStream').mockImplementation(
    async (_method, onData, onEnd) => {
      wrappedOnData = onData;
      recorderOnEnd = onEnd;
      return true;
    }
  );
  restoreFns.push(() => streamSpy.mockRestore());

  return {
    getOnData: () => wrappedOnData,
    callRecorderOnEnd: () => recorderOnEnd?.(),
  };
}

describe('VoiceService 录音 onEnd 单次触发', () => {
  it('VAD 初始静音自动停止后子进程 close 不会再次触发 onEnd', async () => {
    const fake = setupFakeRecorder();
    const service = new VoiceService();
    let endCalls = 0;
    try {
      await service.startRecording(
        () => {},
        () => {
          endCalls++;
        }
      );
      const onData = fake.getOnData();
      expect(onData).toBeDefined();

      // 40 块静音触发初始静音自动停止
      for (let i = 0; i < 40; i++) {
        onData!(Buffer.alloc(320, 0x00));
      }
      expect(endCalls).toBe(1);

      // 子进程后续 close 调 recorder onEnd，不得重复触发用户 onEnd
      fake.callRecorderOnEnd();
      expect(endCalls).toBe(1);
    } finally {
      service.destroy();
    }
  });

  it('正常 stopRecording 后 close 只触发一次 onEnd', async () => {
    const fake = setupFakeRecorder();
    const service = new VoiceService();
    let endCalls = 0;
    try {
      await service.startRecording(
        () => {},
        () => {
          endCalls++;
        }
      );
      service.stopRecording();
      fake.callRecorderOnEnd();
      fake.callRecorderOnEnd();
      expect(endCalls).toBe(1);
    } finally {
      service.destroy();
    }
  });
});
