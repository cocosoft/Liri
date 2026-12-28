/**
 * GitHub #404：MCP memory_update 参数解析与结果格式化。
 */
import { describe, expect, it } from 'bun:test';
import {
  formatMemoryUpdateResult,
  parseMemoryUpdateArgs,
} from '../../src/entrypoints/mcp-memory';

describe('MCP memory_update helpers（#404）', () => {
  it('parse 校验 content/tags 至少一个并 trim tags', () => {
    expect(
      parseMemoryUpdateArgs({
        id: ' m1 ',
        content: ' updated ',
        tags: [' a ', '', 1, 'b'],
      })
    ).toEqual({
      id: 'm1',
      content: ' updated ',
      tags: ['a', 'b'],
    });
    expect(parseMemoryUpdateArgs({ id: 'm1', tags: [] })).toEqual({
      id: 'm1',
      tags: [],
    });
    expect(() => parseMemoryUpdateArgs({ id: 'm1' })).toThrow(
      /至少需要 content 或 tags/
    );
    expect(() => parseMemoryUpdateArgs({ id: 'm1', content: '   ' })).toThrow(
      /content 不能为空/
    );
    expect(() => parseMemoryUpdateArgs({ id: 'm1', tags: 'x' })).toThrow(
      /tags 必须是字符串数组/
    );
  });

  it('formatMemoryUpdateResult 区分更新成功与未找到', () => {
    expect(formatMemoryUpdateResult('m1', true)).toBe('已更新记忆: m1');
    expect(formatMemoryUpdateResult('m1', false)).toBe('未找到记忆: m1');
  });
});
