/**
 * GitHub #349：MCP memory_search scope/sessionId/type 参数解析与兼容默认值。
 */
import { describe, expect, it } from 'bun:test';
import { parseMemorySearchArgs } from '../../src/entrypoints/mcp-memory';

describe('MCP memory_search 参数解析（#349）', () => {
  it('默认 scope 保持 global，向后兼容', () => {
    expect(parseMemorySearchArgs({ query: '发布流程' })).toEqual({
      query: '发布流程',
      scope: 'global',
    });
  });

  it('解析 scope/sessionId/type/limit', () => {
    expect(
      parseMemorySearchArgs({
        query: ' 部署 ',
        scope: 'SESSION',
        sessionId: ' sess-1 ',
        type: 'decision',
        limit: 7.9,
      })
    ).toEqual({
      query: '部署',
      scope: 'session',
      sessionId: 'sess-1',
      type: 'decision',
      limit: 7,
    });
  });

  it('非法 scope 与空 query 明确报错', () => {
    expect(() =>
      parseMemorySearchArgs({ query: 'x', scope: 'unknown' })
    ).toThrow(/scope 非法/);
    expect(() => parseMemorySearchArgs({ query: '   ' })).toThrow(
      /需要字符串参数 query/
    );
  });
});
