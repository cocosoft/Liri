/**
 * 本地修复回归：#2009 #2014 #2026 #2037
 */
import { describe, expect, it } from 'bun:test';
import { LanguageDetector } from '../../src/ai/translation/LanguageDetector';
import { PostProcessor } from '../../src/ai/translation/PostProcessor';
import { ToolInputSelfCorrector } from '../../src/tools/ToolInputSelfCorrector';
import { extractJsonObjectText } from '@openliri/knowledge/llmJson';

describe('语言检测/后处理/自纠错/JSON 提取修复', () => {
  it('#2009 emoji 不稀释中文置信度', () => {
    const d = new LanguageDetector();
    expect(d.detect('你好😀😀😀').detectedLanguage).toBe('zh');
    expect(d.detect('你好😀😀😀').confidence).toBeGreaterThan(0.3);
    expect(d.detect('こんにちは😀😀😀').detectedLanguage).toBe('ja');
    expect(d.detect('Привет😀😀😀').detectedLanguage).toBe('ru');
  });

  it('#2014 removeSourceEcho 不截断合法前缀译文，只处理明确回显', () => {
    const pp = new PostProcessor();
    expect(pp.process('OK!', 'OK').cleaned).toBe('OK!');
    expect(pp.process('Hi there', 'Hi').cleaned).toBe('Hi there');
    expect(pp.process('Hello\n你好', 'Hello').cleaned).toBe('你好');
  });

  it('#2026 getStats 深拷贝 history，recordSuccess 精准命中 attempt', () => {
    const c = new ToolInputSelfCorrector();
    c.generateCorrectionMessage('t', '{}', 'missing field', ['a'], 1);
    const stats = c.getStats();
    stats.history.length = 0;
    expect(c.getStats().totalAttempts).toBe(1);

    const c2 = new ToolInputSelfCorrector();
    c2.generateCorrectionMessage('t', '{}', 'e1', ['a'], 1);
    c2.generateCorrectionMessage('t', '{}', 'e2', ['a'], 2);
    c2.recordSuccess(1, { a: 1 });
    const h = c2.getStats().history;
    expect(h.find((x) => x.attempt === 1)?.success).toBe(true);
    expect(h.find((x) => x.attempt === 2)?.success).toBeFalsy();
  });

  it('#2037 提取首个平衡 JSON 对象，支持嵌套/字符串花括号', () => {
    expect(extractJsonObjectText('prefix {"a":1} suffix {"b":2}')).toBe(
      '{"a":1}'
    );
    expect(extractJsonObjectText('x {"a":{"b":1},"s":"} \\"ok\\""} y')).toBe(
      '{"a":{"b":1},"s":"} \\"ok\\""}'
    );
    expect(extractJsonObjectText('no json here')).toBeNull();
  });
});
