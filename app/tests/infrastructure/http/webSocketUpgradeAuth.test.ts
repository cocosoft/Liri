/**
 * WebSocket 升级鉴权判定回归（issue #936）
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { isWebSocketUpgradeAuthorized } from '../../../src/infrastructure/http/LocalHTTPServiceHelpers.js';

const origHost = process.env['LIRI_HTTP_HOST'];
const origBearer = process.env['FEATURE_REQUIRE_BEARER'];
const WS_PATH = '/v1/voice/stt';

beforeEach(() => {
  process.env['LIRI_HTTP_HOST'] = '0.0.0.0';
  process.env['FEATURE_REQUIRE_BEARER'] = 'true';
});

afterEach(() => {
  if (origHost === undefined) delete process.env['LIRI_HTTP_HOST'];
  else process.env['LIRI_HTTP_HOST'] = origHost;
  if (origBearer === undefined) delete process.env['FEATURE_REQUIRE_BEARER'];
  else process.env['FEATURE_REQUIRE_BEARER'] = origBearer;
});

describe('WebSocket 升级鉴权判定（issue #936）', () => {
  it('暴露部署：无凭据拒绝，共享密钥/session/apiKey 任一允许', () => {
    expect(
      isWebSocketUpgradeAuthorized(WS_PATH, {
        apiSecretConfigured: false,
        viaSharedSecret: false,
        hasSession: false,
        hasApiKey: false,
      })
    ).toBe(false);
    for (const auth of [
      {
        apiSecretConfigured: true,
        viaSharedSecret: true,
        hasSession: false,
        hasApiKey: false,
      },
      {
        apiSecretConfigured: false,
        viaSharedSecret: false,
        hasSession: true,
        hasApiKey: false,
      },
      {
        apiSecretConfigured: false,
        viaSharedSecret: false,
        hasSession: false,
        hasApiKey: true,
      },
    ]) {
      expect(isWebSocketUpgradeAuthorized(WS_PATH, auth)).toBe(true);
    }
  });

  it('回环部署：未配置 apiSecret 放行；配置后需共享密钥/会话/API Key', () => {
    process.env['LIRI_HTTP_HOST'] = '127.0.0.1';
    expect(
      isWebSocketUpgradeAuthorized(WS_PATH, {
        apiSecretConfigured: false,
        viaSharedSecret: false,
        hasSession: false,
        hasApiKey: false,
      })
    ).toBe(true);
    expect(
      isWebSocketUpgradeAuthorized(WS_PATH, {
        apiSecretConfigured: true,
        viaSharedSecret: false,
        hasSession: false,
        hasApiKey: false,
      })
    ).toBe(false);
    expect(
      isWebSocketUpgradeAuthorized(WS_PATH, {
        apiSecretConfigured: true,
        viaSharedSecret: true,
        hasSession: false,
        hasApiKey: false,
      })
    ).toBe(true);
  });
});
