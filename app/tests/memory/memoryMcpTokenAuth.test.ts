/**
 * GitHub #560：MCP 共享令牌鉴权（LIRI_MCP_MEMORY_AUTH_TOKEN）。
 */
import { describe, expect, it } from 'bun:test';
import {
  assertMcpMemoryAccess,
  resolveMcpMemoryAuthToken,
} from '../../src/entrypoints/mcp-memory';

describe('MCP 共享令牌鉴权（#560）', () => {
  it('未配置令牌时放行', () => {
    expect(resolveMcpMemoryAuthToken({})).toBeNull();
    expect(() => assertMcpMemoryAccess({}, {})).not.toThrow();
    expect(() =>
      assertMcpMemoryAccess(undefined, { LIRI_MCP_MEMORY_AUTH_TOKEN: '   ' })
    ).not.toThrow();
  });

  it('配置令牌后匹配放行，缺失/错误/长度不同/非字符串拒绝', () => {
    const env = { LIRI_MCP_MEMORY_AUTH_TOKEN: ' secret-token ' };
    expect(resolveMcpMemoryAuthToken(env)).toBe('secret-token');
    expect(() =>
      assertMcpMemoryAccess({ authToken: 'secret-token' }, env)
    ).not.toThrow();
    expect(() => assertMcpMemoryAccess({}, env)).toThrow(/authToken/);
    expect(() => assertMcpMemoryAccess({ authToken: 'wrong' }, env)).toThrow(
      /authToken/
    );
    expect(() => assertMcpMemoryAccess({ authToken: 123 }, env)).toThrow(
      /authToken/
    );
  });
});
