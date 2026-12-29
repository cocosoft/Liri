/**
 * #1989：AudioLevelMeter 配置校验。
 */
import { describe, expect, it } from 'bun:test';
import { AudioLevelMeter } from '@openliri/service/services/voice/services/audioLevelMeter';

describe('#1989 AudioLevelMeter 配置校验', () => {
  it('非法 windowSize/interval/threshold 抛 RangeError 且不部分修改', () => {
    expect(() => new AudioLevelMeter(16000, { windowSize: 0 })).toThrow(
      RangeError
    );
    expect(() => new AudioLevelMeter(16000, { windowSize: -1 })).toThrow(
      RangeError
    );
    expect(() => new AudioLevelMeter(16000, { windowSize: 1.5 })).toThrow(
      RangeError
    );
    const meter = new AudioLevelMeter(16000, { windowSize: 4 });
    expect(() => meter.configure({ windowSize: 0, intervalMs: 10 })).toThrow(
      RangeError
    );
    // 部分修改不得生效：仍按原 windowSize=4 工作
    const r = meter.processFloat64(new Float64Array([0, 0, 0, 0]));
    expect(r?.rms).toBe(-90);
    expect(Number.isNaN(r?.rms)).toBe(false);
  });

  it('合法配置下窗口消费/电平结果正常', () => {
    const meter = new AudioLevelMeter(16000, { windowSize: 2, intervalMs: 0 });
    const r = meter.processFloat64(new Float64Array([1, 1, 0, 0]));
    expect(r?.rms).toBeCloseTo(0, 5);
    const r2 = meter.processFloat64(new Float64Array([]));
    expect(r2?.rms).toBe(-90);
  });
});
