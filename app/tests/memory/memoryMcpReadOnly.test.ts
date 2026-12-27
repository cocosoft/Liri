/**
 * GitHub #465：MCP 只读模式（LIRI_MCP_MEMORY_READ_ONLY）阻断写/改/删。
 */
import { describe, expect, it } from 'bun:test';
import {
  assertMcpMemoryWriteAllowed,
  isMcpMemoryReadOnly,
} from '../../src/entrypoints/mcp-memory';

describe('MCP 只读模式（#465）', () => {
  it('真值集合视为只读并阻断写入', () => {
    for (const value of ['1', 'true', 'YES', ' on ']) {
      const env = { LIRI_MCP_MEMORY_READ_ONLY: value };
      expect(isMcpMemoryReadOnly(env)).toBe(true);
      expect(() => assertMcpMemoryWriteAllowed(env)).toThrow(/只读模式/);
    }
  });

  it('未配置/false/0/空允许写入', () => {
    for (const value of [undefined, '', '0', 'false', 'off']) {
      const env = { LIRI_MCP_MEMORY_READ_ONLY: value };
      expect(isMcpMemoryReadOnly(env)).toBe(false);
      expect(() => assertMcpMemoryWriteAllowed(env)).not.toThrow();
    }
  });
});
