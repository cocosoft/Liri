/**
 * 远程环境检测变量名回归（P2-04）
 */
import { describe, it, expect, afterEach } from 'bun:test';
import { getRuntimeConfigDefinition } from '@openliri/infra/config';
import { checkRecordingAvailability } from '@openliri/service/services/voice/services/recordingDetector';

let restore: (() => void) | null = null;

afterEach(() => {
  restore?.();
  restore = null;
});

describe('recording remote env', () => {
  it('runtime.remote 映射 LIRI_REMOTE，并在远程环境拒绝麦克风录音', async () => {
    expect(getRuntimeConfigDefinition('runtime.remote')?.envVar).toBe(
      'LIRI_REMOTE'
    );
    const previous = process.env.LIRI_REMOTE;
    process.env.LIRI_REMOTE = '1';
    restore = () => {
      if (previous === undefined) delete process.env.LIRI_REMOTE;
      else process.env.LIRI_REMOTE = previous;
    };

    const result = await checkRecordingAvailability();

    expect(result.available).toBe(false);
    expect(result.reason).toContain('microphone access');
  });
});
