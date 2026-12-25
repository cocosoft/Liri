import { describe, expect, it } from 'bun:test';
import {
  decodeSessionReferenceUri,
  encodeSessionReferenceUri,
  formatSessionReferenceMention,
  parseSessionReferenceText,
  SESSION_REFERENCE_SCHEME,
} from '../../../packages/service/src/session/kernel/SessionReference';

describe('跨会话引用 URI 与 mention 解析', () => {
  it('编码/解码 canonical URI，并拒绝非 canonical / 非法 payload', () => {
    const uri = encodeSessionReferenceUri('session_abc-123');
    expect(uri.startsWith(SESSION_REFERENCE_SCHEME)).toBe(true);
    expect(decodeSessionReferenceUri(uri)).toBe('session_abc-123');
    expect(formatSessionReferenceMention({ sessionId: 'session_abc-123' })).toBe(
      `@[session_abc-123](${uri})`
    );
    expect(() => decodeSessionReferenceUri('https://example.com')).toThrow();
    expect(() => decodeSessionReferenceUri(`${SESSION_REFERENCE_SCHEME}bad!`)).toThrow();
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

  it('非法 mention URI 抛错', () => {
    expect(() =>
      parseSessionReferenceText(`@[bad](liri-session:not!valid)`)
    ).toThrow();
  });
});
