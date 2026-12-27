/**
 * EnvironmentDetector 空样本回归（Issue #1627）
 */
import { describe, it, expect } from 'bun:test';
import { EnvironmentDetector } from '@openliri/service/services/voice/services/environmentDetector';

describe('EnvironmentDetector 空样本处理', () => {
  it('空样本被忽略，不推进窗口也不产生 NaN', () => {
    const detector = new EnvironmentDetector({
      windowSize: 1,
      requiredWindows: 1,
    });

    expect(detector.process(new Float64Array(0))).toBeNull();
    expect(detector.isComplete()).toBe(false);

    const valid = detector.process(new Float64Array([0]));
    expect(valid).not.toBeNull();
    expect(Number.isFinite(valid!.confidence)).toBe(true);
    expect(Number.isFinite(valid!.avgNoiseEnergy)).toBe(true);
    expect(Number.isFinite(valid!.energyStdDev)).toBe(true);
  });
});
