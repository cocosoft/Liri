/**
 * LanguageDetector 长文本缓存键回归（Issue #1393）
 */
import { describe, it, expect } from 'bun:test';
import { LanguageDetector } from '../../src/ai/translation/LanguageDetector';

describe('LanguageDetector 长文本缓存键', () => {
  it('长度与前 100 字符相同但语言不同的长文本不互相污染', () => {
    const detector = new LanguageDetector();
    const chineseLong = 'a'.repeat(100) + '中'.repeat(200);
    const englishLong = 'a'.repeat(100) + 'x'.repeat(200);

    expect(chineseLong.length).toBe(300);
    expect(englishLong.length).toBe(300);

    expect(detector.detect(chineseLong).detectedLanguage).toBe('zh');
    expect(detector.detect(englishLong).detectedLanguage).toBe('en');
  });
});
