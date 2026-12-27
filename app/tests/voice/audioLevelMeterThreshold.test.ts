/**
 * AudioLevelMeter silenceThreshold 生效回归（Issue #1624）
 */
import { describe, it, expect } from 'bun:test';
import { AudioLevelMeter } from '@openliri/service/services/voice/services/audioLevelMeter';

describe('AudioLevelMeter silenceThreshold', () => {
  it('自定义静音阈值参与分类且 configure 可更新', () => {
    const meter = new AudioLevelMeter(16000, {
      windowSize: 1,
      silenceThreshold: -10,
    });
    const sample = new Float64Array([0.01]); // RMS ≈ -40dB
    const result = meter.processFloat64(sample);
    expect(result?.category).toBe('silent');

    const defaultMeter = new AudioLevelMeter(16000, { windowSize: 1 });
    const defaultResult = defaultMeter.processFloat64(sample);
    expect(defaultResult?.category).toBe('quiet');

    meter.configure({ silenceThreshold: -60 });
    const updated = meter.processFloat64(sample);
    expect(updated?.category).toBe('quiet');
  });
});
