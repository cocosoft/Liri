/**
 * GitHub #932：MCP memory_write tags 校验与归一化。
 */
import { describe, expect, it } from 'bun:test';
import { buildMemoryWriteMetadata } from '../../src/entrypoints/mcp-memory';

describe('MCP memory_write metadata tags（#932）', () => {
  it('非数组 tags 抛明确错误；数组元素 trim/过滤非字符串/去空', () => {
    expect(() =>
      buildMemoryWriteMetadata({ content: 'x', tags: 'foo' } as never)
    ).toThrow(/tags 必须是字符串数组/);
    expect(() =>
      buildMemoryWriteMetadata({ content: 'x', tags: 123 } as never)
    ).toThrow(/tags 必须是字符串数组/);

    const meta = buildMemoryWriteMetadata({
      content: 'x',
      tags: [' a ', '', 1, 'b'],
    } as never);
    expect(meta.tags).toEqual(['a', 'b']);
    expect(
      buildMemoryWriteMetadata({ content: 'x' } as never).tags
    ).toBeUndefined();
  });
});
