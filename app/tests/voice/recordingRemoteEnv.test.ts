/**
 * 远程环境检测变量名回归（P2-04）
 */
import { describe, it, expect, afterEach, spyOn } from 'bun:test';
import { getConfigManager } from '@openliri/infra/config';
import { checkRecordingAvailability } from '@openliri/service/services/voice/services/recordingDetector';

let restore: (() => void) | null = null;

afterEach(() => {
  restore?.();
  restore = null;
});

describe('recording remote env', () => {
  it('使用 LIRI_REMOTE 统一前缀，并在远程环境拒绝麦克风录音', async () => {
    const envMock = spyOn(getConfigManager(), 'env').mockImplementation(
      (key: string) => (key === 'LIRI_REMOTE' ? '1' : '')
    );
    restore = () => envMock.mockRestore();

    const result = await checkRecordingAvailability();

    expect(envMock).toHaveBeenCalledWith('LIRI_REMOTE');
    expect(result.available).toBe(false);
    expect(result.reason).toContain('microphone access');
  });
});
