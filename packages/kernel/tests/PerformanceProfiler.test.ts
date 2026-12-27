import { describe, expect, it } from 'bun:test';

import {
  PerformanceMetric,
  PerformanceProfiler,
} from '../src/core/utils/Performance';

describe('PerformanceProfiler maxEvents 边界', () => {
  it('maxEvents 为 NaN 时归一为 0 不无界累积，正常上限仍裁剪', () => {
    const nanProfiler = new PerformanceProfiler({
      enabled: true,
      maxEvents: Number.NaN,
      autoReport: false,
      slowThreshold: 999999,
      verySlowThreshold: 999999,
    });
    try {
      for (let i = 0; i < 1500; i++) {
        nanProfiler.recordEvent(PerformanceMetric.OTHER, 'op', 1);
      }
      expect(nanProfiler.getReport()).toBe('No performance events recorded');
    } finally {
      nanProfiler.destroy();
    }

    const bounded = new PerformanceProfiler({
      enabled: true,
      maxEvents: 2,
      autoReport: false,
      slowThreshold: 999999,
      verySlowThreshold: 999999,
    });
    try {
      for (let i = 0; i < 4; i++) {
        bounded.recordEvent(PerformanceMetric.OTHER, 'op', 1);
      }
      expect(bounded.getReport()).toContain('Events: 2');
    } finally {
      bounded.destroy();
    }
  });
});
