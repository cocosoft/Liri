/**
 * LanguageDetector 缓存容量上限回归（Issue #1704）
 */
import { describe, it, expect } from 'bun:test';
import { LanguageDetector } from '../../src/ai/translation/LanguageDetector';

describe('LanguageDetector 缓存容量上限', () => {
  it('5 分钟内大量不同文本缓存不超过 200 条', () => {
    const detector = new LanguageDetector();
    for (let i = 0; i < 250; i++) {
      const result = detector.detect(`hello world number ${i}`);
      expect(result.detectedLanguage).toBe('en');
    }

    const cache = (detector as unknown as { cache: Map<string, unknown> })
      .cache;
    expect(cache.size).toBeLessThanOrEqual(200);
    expect(cache.size).toBeGreaterThan(0);
  });
});
