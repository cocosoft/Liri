/**
 * GitHub #393：MCP memory_delete 参数解析与结果格式化。
 */
import { describe, expect, it } from 'bun:test';
import {
  formatMemoryDeleteResult,
  parseMemoryIdArg,
} from '../../src/entrypoints/mcp-memory';

describe('MCP memory_delete helpers（#393）', () => {
  it('parseMemoryIdArg 校验必填并 trim', () => {
    expect(parseMemoryIdArg({ id: '  mem-1 ' }, 'memory_delete')).toBe('mem-1');
    expect(() => parseMemoryIdArg({}, 'memory_delete')).toThrow(
      /需要参数 id/
    );
    expect(() => parseMemoryIdArg({ id: '   ' }, 'memory_delete')).toThrow(
      /需要参数 id/
    );
  });

  it('formatMemoryDeleteResult 区分删除成功与未找到', () => {
    expect(formatMemoryDeleteResult('m1', true)).toBe('已删除记忆: m1');
    expect(formatMemoryDeleteResult('m1', false)).toBe('未找到记忆: m1');
  });
});
