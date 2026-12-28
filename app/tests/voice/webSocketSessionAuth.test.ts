/**
 * 流式 STT WebSocket 登录会话子协议鉴权回归（Issue #1727）
 */
import { describe, it, expect, afterEach } from 'bun:test';
import { extractWebSocketSessionToken } from '../../src/infrastructure/http/LocalHTTPServiceHelpers';
import { hasValidSessionToken } from '../../src/infrastructure/http/requestIdentity';
import { authTokens } from '../../src/infrastructure/http/handlers/auth-handlers';

const injectedTokens = ['ws-session-valid-token', 'ws-session-expired-token'];

afterEach(() => {
  for (const token of injectedTokens) {
    authTokens.delete(token);
  }
});

describe('WebSocket 登录会话子协议鉴权', () => {
  it('从子协议列表提取 liri-session- token', () => {
    expect(
      extractWebSocketSessionToken([
        'liri-auth-shared-secret',
        'liri-session-ws-session-valid-token',
      ])
    ).toBe('ws-session-valid-token');
    expect(extractWebSocketSessionToken(['liri-auth-secret'])).toBe('');
    expect(extractWebSocketSessionToken([])).toBe('');
  });

  it('校验有效/过期/未知 session token', async () => {
    authTokens.set('ws-session-valid-token', {
      username: 'tester',
      permissions: [],
      expiresAt: Date.now() + 60_000,
    });
    authTokens.set('ws-session-expired-token', {
      username: 'tester',
      permissions: [],
      expiresAt: Date.now() - 1,
    });

    expect(await hasValidSessionToken('ws-session-valid-token')).toBe(true);
    expect(await hasValidSessionToken('ws-session-expired-token')).toBe(false);
    expect(await hasValidSessionToken('unknown-token')).toBe(false);
    expect(await hasValidSessionToken('')).toBe(false);
  });
});
