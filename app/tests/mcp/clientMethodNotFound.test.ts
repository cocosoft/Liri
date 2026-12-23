/**
 * MCP 可选能力探测：服务端未实现 prompts/list / resources/list（JSON-RPC -32601）
 * 属正常能力缺失，不应按错误上报。
 */
import { describe, expect, it } from 'bun:test';
import { isMcpMethodNotFoundError } from '@openliri/mcp/client';

describe('isMcpMethodNotFoundError', () => {
  it('结构化 code=-32601 视为方法不存在', () => {
    expect(
      isMcpMethodNotFoundError({ code: -32601, message: 'Method not found' })
    ).toBe(true);
  });

  it('消息中含 -32601 视为方法不存在', () => {
    expect(
      isMcpMethodNotFoundError(new Error('MCP error -32601: Method not found'))
    ).toBe(true);
  });

  it('其他错误不误判', () => {
    expect(isMcpMethodNotFoundError({ code: -32000 })).toBe(false);
    expect(isMcpMethodNotFoundError(new Error('connection closed'))).toBe(
      false
    );
    expect(isMcpMethodNotFoundError(null)).toBe(false);
  });
});
