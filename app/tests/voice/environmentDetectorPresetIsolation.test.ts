/**
 * EnvironmentDetector VAD 预设引用隔离回归（Issue #1637）
 */
import { describe, it, expect } from 'bun:test';
import { EnvironmentDetector } from '@openliri/service/services/voice/services/environmentDetector';

describe('EnvironmentDetector VAD 预设隔离', () => {
  it('修改分类结果或 getAllPresets 不影响全局预设', () => {
    const detector = new EnvironmentDetector({
      windowSize: 1,
      requiredWindows: 1,
    });
    const result = detector.process(new Float64Array([0]));
    expect(result).not.toBeNull();

    result!.recommendedVadOptions.thresholdMultiplier = 99;
    expect(
      EnvironmentDetector.getVadPreset('quiet').thresholdMultiplier
    ).not.toBe(99);

    const all = EnvironmentDetector.getAllPresets();
    all.quiet.thresholdMultiplier = 88;
    expect(
      EnvironmentDetector.getVadPreset('quiet').thresholdMultiplier
    ).not.toBe(88);
    expect(
      EnvironmentDetector.getAllPresets().quiet.thresholdMultiplier
    ).not.toBe(88);
  });
});
