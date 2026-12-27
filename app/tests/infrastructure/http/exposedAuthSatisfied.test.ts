/**
 * 暴露部署认证满足判定回归（issue #878）
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { isExposedAuthSatisfied } from '../../../src/infrastructure/http/LocalHTTPServiceHelpers.js';

const origHost = process.env['LIRI_HTTP_HOST'];
const origBearer = process.env['FEATURE_REQUIRE_BEARER'];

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

describe('暴露部署认证满足判定（issue #878）', () => {
  it('暴露部署下移动端设备 token 仅满足 mobile/messages 路径', () => {
    expect(
      isExposedAuthSatisfied('/v1/channels/mobile/messages', {
        hasSession: false,
        hasApiKey: false,
        hasMobileDeviceToken: true,
      })
    ).toBe(true);
    expect(
      isExposedAuthSatisfied('/v1/channels/mobile/messages', {
        hasSession: false,
        hasApiKey: false,
        hasMobileDeviceToken: false,
      })
    ).toBe(false);
    expect(
      isExposedAuthSatisfied('/v1/sessions', {
        hasSession: false,
        hasApiKey: false,
        hasMobileDeviceToken: true,
      })
    ).toBe(false);
    expect(
      isExposedAuthSatisfied('/v1/sessions', {
        hasSession: true,
        hasApiKey: false,
        hasMobileDeviceToken: false,
      })
    ).toBe(true);
    expect(
      isExposedAuthSatisfied('/v1/sessions', {
        hasSession: false,
        hasApiKey: true,
        hasMobileDeviceToken: false,
      })
    ).toBe(true);
  });

  it('回环部署不要求登录态（恒满足）', () => {
    process.env['LIRI_HTTP_HOST'] = '127.0.0.1';
    expect(
      isExposedAuthSatisfied('/v1/sessions', {
        hasSession: false,
        hasApiKey: false,
        hasMobileDeviceToken: false,
      })
    ).toBe(true);
  });
});
