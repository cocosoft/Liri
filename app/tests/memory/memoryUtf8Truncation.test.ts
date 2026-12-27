/**
 * GitHub #97：MEMORY.md 截断必须按 UTF-8 字节而不是 UTF-16 字符下标。
 *
 * 旧实现用 `lastIndexOf('\n', maxBytes)` / `slice(0, maxBytes)`（字符下标）截断，
 * 对中文索引会留下远超 maxBytes 的内容，或切坏多字节字符。
 */
import { describe, expect, it } from 'bun:test';
import { truncateEntrypointContent } from '@openliri/infra/memory/services/MemoryPromptBuilder';
import { truncateMemoryContent } from '@openliri/infra/memory/utils/TruncationStrategy';

function mainContent(content: string, warningMarker: string): string {
  return content.split(warningMarker)[0];
}

function assertValidUtf8(text: string): void {
  expect(text).not.toContain('\uFFFD');
  expect(() =>
    new TextDecoder('utf-8', { fatal: true }).decode(
      Buffer.from(text, 'utf-8')
    )
  ).not.toThrow();
}

describe('truncateEntrypointContent：UTF-8 字节截断', () => {
  it('中文索引超过 maxBytes ⇒ 主内容不超过 maxBytes 字节且仍是合法 UTF-8', () => {
    const raw = `- [中文条目](topic.md) — ${'这是一段很长的中文索引钩子'.repeat(20)}`;
    const result = truncateEntrypointContent(raw, {
      maxLines: 200,
      maxBytes: 60,
    });

    expect(result.wasByteTruncated).toBe(true);
    // 原始统计口径不变
    expect(result.lineCount).toBe(raw.trim().split('\n').length);
    expect(result.byteCount).toBe(Buffer.byteLength(raw.trim(), 'utf-8'));

    const main = mainContent(result.content, '\n\n> 警告：');
    expect(Buffer.byteLength(main, 'utf-8')).toBeLessThanOrEqual(60);
    assertValidUtf8(main);
    expect(bufferStartsAsPrefix(main, raw.trim())).toBe(true);
  });

  it('多行中文索引：按字节上限截断而不是按字符上限', () => {
    const lines = Array.from(
      { length: 5 },
      (_, index) => `- [条目${index}](m${index}.md) — ${'钩子内容'.repeat(10)}`
    );
    const raw = lines.join('\n');
    const maxBytes = 80;
    const result = truncateEntrypointContent(raw, {
      maxLines: 200,
      maxBytes,
    });

    const main = mainContent(result.content, '\n\n> 警告：');
    expect(Buffer.byteLength(main, 'utf-8')).toBeLessThanOrEqual(maxBytes);
    assertValidUtf8(main);
    expect(bufferStartsAsPrefix(main, raw.trim())).toBe(true);
  });
});

describe('truncateMemoryContent：UTF-8 字节截断与 byteCount 口径', () => {
  it('byteCount 是 UTF-8 字节数（不是 UTF-16 length），超限时主内容不超 25000 字节', () => {
    const raw = `- [中文条目](topic.md) — ${'中文记忆内容'.repeat(2000)}`;
    const result = truncateMemoryContent(raw);

    expect(result.byteCount).toBe(Buffer.byteLength(raw.trim(), 'utf-8'));
    expect(result.wasByteTruncated).toBe(true);

    const main = mainContent(result.content, '\n\n> WARNING: ');
    expect(Buffer.byteLength(main, 'utf-8')).toBeLessThanOrEqual(25_000);
    assertValidUtf8(main);
    expect(bufferStartsAsPrefix(main, raw.trim())).toBe(true);
  });
});

/** 截断结果必须是原文按字节前缀（不重排、不拼造）；按 UTF-8 字节比较。 */
function bufferStartsAsPrefix(candidate: string, original: string): boolean {
  const originalBytes = Buffer.from(original, 'utf-8');
  const candidateBytes = Buffer.from(candidate, 'utf-8');
  return originalBytes.subarray(0, candidateBytes.length).equals(candidateBytes);
}
