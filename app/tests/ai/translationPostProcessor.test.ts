/**
 * 翻译后处理：拒绝翻译检测回归（Issue #1356）
 *
 * detectNonTranslation 是判定型策略（命中时文本不变），
 * process() 不得因 result === current 而丢弃其命中标记。
 */
import { describe, it, expect } from 'bun:test';
import { PostProcessor } from '../../src/ai/translation/PostProcessor';

describe('PostProcessor refusal detection', () => {
  it('模型拒绝翻译时标记 isNonTranslation=true 并记录 detectNonTranslation', () => {
    const processor = new PostProcessor();

    const english = processor.process('I cannot translate this text.', '你好');

    expect(english.isNonTranslation).toBe(true);
    expect(english.appliedStrategies).toContain('detectNonTranslation');
    expect(english.cleaned).toBe('I cannot translate this text.');

    const chinese = processor.process('我无法翻译这段内容。', 'Hello');

    expect(chinese.isNonTranslation).toBe(true);
    expect(chinese.appliedStrategies).toContain('detectNonTranslation');
  });

  it('正常译文仍清理前缀且不误判为非翻译', () => {
    const processor = new PostProcessor();

    const result = processor.process(
      'Translation: Hello, world!',
      '你好，世界！'
    );

    expect(result.cleaned).toBe('Hello, world!');
    expect(result.appliedStrategies).toContain('removeCommonPrefix');
    expect(result.isNonTranslation).toBe(false);
  });

  it('带引号的正常译文仍提取引号内容且不误判为非翻译', () => {
    const processor = new PostProcessor();

    const result = processor.process('"你好，世界"', 'Hello, world');

    expect(result.cleaned).toBe('你好，世界');
    expect(result.isNonTranslation).toBe(false);
  });
});
