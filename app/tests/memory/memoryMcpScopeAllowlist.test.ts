/**
 * GitHub #420：MCP memory_search scope allowlist（环境变量解析与越权拒绝）。
 */
import { describe, expect, it } from 'bun:test';
import {
  ALL_MCP_MEMORY_SCOPES,
  parseMemorySearchArgs,
  resolveAllowedMcpScopes,
} from '../../src/entrypoints/mcp-memory';

describe('MCP scope allowlist（#420）', () => {
  it('未配置默认全部允许；解析逗号/忽略非法项/去重', () => {
    expect(resolveAllowedMcpScopes({})).toEqual(ALL_MCP_MEMORY_SCOPES);
    expect(
      resolveAllowedMcpScopes({
        LIRI_MCP_MEMORY_ALLOWED_SCOPES: 'global, SESSION, bogus, global',
      })
    ).toEqual(['global', 'session']);
  });

  it('配置了但全部非法时 fail-closed 为 global', () => {
    expect(
      resolveAllowedMcpScopes({ LIRI_MCP_MEMORY_ALLOWED_SCOPES: 'bogus, nope' })
    ).toEqual(['global']);
  });

  it('parse 拒绝越权 scope，允许范围内正常通过', () => {
    expect(
      parseMemorySearchArgs({ query: 'x', scope: 'global' }, ['global']).scope
    ).toBe('global');
    expect(() =>
      parseMemorySearchArgs({ query: 'x', scope: 'session' }, ['global'])
    ).toThrow(/不在允许范围/);
    expect(() =>
      parseMemorySearchArgs({ query: 'x', scope: 'unknown' }, ['global'])
    ).toThrow(/scope 非法/);
  });
});
