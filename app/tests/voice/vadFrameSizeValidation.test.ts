/**
 * VadDetector frameSize 参数校验回归（Issue #1765）
 */
import { describe, it, expect } from 'bun:test';
import { VadDetector } from '@openliri/service/services/voice/services/vadDetector';

describe('VadDetector frameSize 校验', () => {
  it('configure 拒绝非正/非整数/非有限 frameSize', () => {
    const vad = new VadDetector(16000);
    for (const frameSize of [0, -1, 1.5, Number.NaN, Infinity]) {
      expect(() => vad.configure({ frameSize })).toThrow(RangeError);
    }
  });

  it('构造函数拒绝非法 frameSize，合法帧大小正常处理', () => {
    for (const frameSize of [0, -1, 1.5, Number.NaN]) {
      expect(() => new VadDetector(16000, { frameSize })).toThrow(RangeError);
    }
    const vad = new VadDetector(16000, { frameSize: 4 });
    const result = vad.process(new Float64Array(8));
    expect(typeof result.isSpeech).toBe('boolean');
    expect(Number.isFinite(result.energy)).toBe(true);
  });
});
