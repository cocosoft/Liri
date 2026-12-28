/**
 * GitHub #97：MemorySanitizer 严格层 URL 预算。
 *
 * `replace` 回调的第二个参数是匹配偏移量而不是匹配序号；旧实现把偏移量当序号，
 * 结果几乎把所有 URL 都当"超出前 20 个"而误删。这里钉住"保留前 20 个，其余脱敏"。
 */
import { describe, expect, it } from 'bun:test';
import { MemorySanitizer } from '@openliri/infra/memory/MemorySanitizer';

describe('MemorySanitizer.sanitize(strict) URL 预算', () => {
  it('25 个 URL ⇒ 精确保留前 20 个，其余 5 个替换为 [URL 已移除]', () => {
    const urls = Array.from(
      { length: 25 },
      (_, index) => `https://example.com/resource/${index}`
    );
    const result = new MemorySanitizer().sanitize(urls.join(' '), 'strict');

    expect(result.output.match(/https?:\/\//g)?.length ?? 0).toBe(20);
    expect(result.output.match(/\[URL 已移除\]/g)?.length ?? 0).toBe(5);
    expect(result.output).toContain('https://example.com/resource/0');
    expect(result.output).toContain('https://example.com/resource/19');
    expect(result.output).not.toContain('https://example.com/resource/20');
    expect(
      result.warnings.some((warning) => warning.includes('5 个 URL'))
    ).toBe(true);
  });
});
