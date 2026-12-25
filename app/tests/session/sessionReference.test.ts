import { describe, expect, it } from 'bun:test';
import {
  buildSessionReferenceContext,
  decodeSessionReferenceUri,
  encodeSessionReferenceUri,
  estimateReferenceTokens,
  formatSessionReferenceMention,
  parseSessionReferenceText,
  SESSION_REFERENCE_SCHEME,
} from '../../../packages/service/src/session/kernel/SessionReference';

describe('跨会话引用 URI 与 mention 解析', () => {
  it('编码/解码 canonical URI，并拒绝非 canonical / 非法 payload', () => {
    const uri = encodeSessionReferenceUri('session_abc-123');
    expect(uri.startsWith(SESSION_REFERENCE_SCHEME)).toBe(true);
    expect(decodeSessionReferenceUri(uri)).toBe('session_abc-123');
    expect(
      formatSessionReferenceMention({ sessionId: 'session_abc-123' })
    ).toBe(`@[session_abc-123](${uri})`);
    expect(() => decodeSessionReferenceUri('https://example.com')).toThrow();
    expect(() =>
      decodeSessionReferenceUri(`${SESSION_REFERENCE_SCHEME}bad!`)
    ).toThrow();
    // 非 canonical（多余 padding/重编码）拒绝
    const nonCanonical = `${SESSION_REFERENCE_SCHEME}${Buffer.from(
      '"session_abc-123"',
      'utf8'
    ).toString('base64')}`;
    expect(() => decodeSessionReferenceUri(nonCanonical)).toThrow();
  });

  it('解析 markdown/bare mention，保留标签转义与首次出现顺序', () => {
    const uriA = encodeSessionReferenceUri('s-a');
    const uriB = encodeSessionReferenceUri('s-b');
    const text = `参考 @[会话 \\]A](\\?)(${uriA}) 与裸引用 ${uriB} 以及重复 ${uriA}`;
    const parsed = parseSessionReferenceText(
      `参考 @[会话 \\] A](${uriA}) 与裸引用 ${uriB} 以及重复 ${uriA}`
    );
    expect(parsed.text).toBe('参考 @会话 ] A 与裸引用 @s-b 以及重复 @s-a');
    expect(parsed.references).toEqual([
      { sessionId: 's-a', label: '会话 ] A' },
      { sessionId: 's-b', label: 's-b' },
      { sessionId: 's-a', label: 's-a' },
    ]);
    expect(parseSessionReferenceText(text).references.length).toBe(3);
    expect(parseSessionReferenceText('无引用文本 @user')).toEqual({
      text: '无引用文本 @user',
      references: [],
    });
  });

  it('构建引用会话上下文：脱敏、缺失会话、消息预算与字符预算裁剪', () => {
    const context = buildSessionReferenceContext(
      [
        {
          sessionId: 's-a',
          label: '会话 A',
          exists: true,
          messages: [
            { role: 'system', content: 'internal' },
            { role: 'user', content: 'old question' },
            { role: 'assistant', content: 'answer' },
            { role: 'user', content: 'latest sk-secret123456789' },
          ],
        },
        { sessionId: 's-missing', exists: false, messages: [] },
      ],
      { maxMessagesPerSession: 2, maxMessageChars: 200, maxChars: 5000 }
    );
    expect(context.redactedCount).toBe(1);
    expect(context.text).toContain('会话 A');
    expect(context.text).not.toContain('sk-secret123456789');
    expect(context.text).not.toContain('internal');
    expect(context.text).toContain('[REDACTED]');
    expect(context.text).toContain('s-missing');
    expect(context.text).toContain('[not found]');
    expect(context.references[0].messages).toEqual([
      { role: 'assistant', content: 'answer' },
      { role: 'user', content: 'latest [REDACTED]' },
    ]);
    expect(context.references[0].truncated).toBe(true);
    expect(context.references[1].exists).toBe(false);
    expect(context.truncated).toBe(true);

    const tiny = buildSessionReferenceContext(
      [
        {
          sessionId: 's-a',
          exists: true,
          messages: [{ role: 'user', content: 'hello world' }],
        },
      ],
      { maxChars: 20 }
    );
    expect(tiny.text.length).toBeLessThanOrEqual(20);
    expect(tiny.truncated).toBe(true);

    const clippedEntry = buildSessionReferenceContext(
      [
        {
          sessionId: 's-long',
          exists: true,
          messages: [{ role: 'user', content: 'x'.repeat(50) }],
        },
      ],
      { maxMessageChars: 10 }
    );
    expect(clippedEntry.references[0].truncated).toBe(true);
    expect(clippedEntry.references[0].messages[0].content).toBe('xxxxxxxxxx…');
    expect(clippedEntry.truncated).toBe(true);
  });

  it('保守 token 估算与 maxTokens 预算裁剪（与 maxChars 取更严）', () => {
    expect(estimateReferenceTokens('')).toBe(0);
    expect(estimateReferenceTokens('abcd')).toBeGreaterThan(0);
    expect(estimateReferenceTokens('中文测试')).toBeGreaterThanOrEqual(4);
    const context = buildSessionReferenceContext(
      [
        {
          sessionId: 's-token',
          exists: true,
          messages: [
            { role: 'user', content: '你'.repeat(200) },
            { role: 'assistant', content: '好'.repeat(200) },
          ],
        },
      ],
      { maxChars: 100_000, maxTokens: 20 }
    );
    expect(context.tokenTruncated).toBe(true);
    expect(context.truncated).toBe(true);
    expect(context.estimatedTokens).toBeLessThanOrEqual(20);
    expect(context.text.length).toBeGreaterThan(0);
    const normal = buildSessionReferenceContext(
      [
        {
          sessionId: 's-ok',
          exists: true,
          messages: [{ role: 'user', content: 'short' }],
        },
      ],
      { maxChars: 5000, maxTokens: 1000 }
    );
    expect(normal.tokenTruncated).toBe(false);
    expect(normal.estimatedTokens).toBeLessThanOrEqual(1000);
  });

  it('非法 mention URI 抛错', () => {
    expect(() =>
      parseSessionReferenceText(`@[bad](liri-session:not!valid)`)
    ).toThrow();
  });
});
