/**
 * EnvironmentDetector 样本窗口累计回归（Issue #1636）
 */
import { describe, it, expect } from 'bun:test';
import { EnvironmentDetector } from '@openliri/service/services/voice/services/environmentDetector';

describe('EnvironmentDetector 按样本累计窗口', () => {
  it('整窗两次调用后按 requiredWindows 完成分类', () => {
    const detector = new EnvironmentDetector({
      windowSize: 4,
      requiredWindows: 2,
    });
    expect(detector.process(new Float64Array(4))).toBeNull();
    expect(detector.isComplete()).toBe(false);
    const result = detector.process(new Float64Array(4));
    expect(result).not.toBeNull();
    expect(detector.isComplete()).toBe(true);
    expect(Number.isFinite(result!.confidence)).toBe(true);
  });

  it('半窗跨调用累积到满窗后完成窗口计数', () => {
    const detector = new EnvironmentDetector({
      windowSize: 4,
      requiredWindows: 1,
    });
    expect(detector.process(new Float64Array([0, 0]))).toBeNull();
    const result = detector.process(new Float64Array([0, 0]));
    expect(result).not.toBeNull();
    expect(detector.isComplete()).toBe(true);
  });
});
