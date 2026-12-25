/**
 * TTS 云端隐私门回归（P1-10）
 */
import { describe, it, expect } from 'bun:test';
import { isCloudTtsExplicitlyEnabled } from '@openliri/service/services/voice/services/ttsPrivacy';

describe('TTS cloud privacy gate', () => {
  it('默认关闭，仅显式 LIRI_ALLOW_CLOUD_TTS=true/1 时开启', () => {
    expect(isCloudTtsExplicitlyEnabled({})).toBe(false);
    expect(isCloudTtsExplicitlyEnabled({ LIRI_ALLOW_CLOUD_TTS: '0' })).toBe(
      false
    );
    expect(isCloudTtsExplicitlyEnabled({ LIRI_ALLOW_CLOUD_TTS: 'false' })).toBe(
      false
    );
    expect(isCloudTtsExplicitlyEnabled({ LIRI_ALLOW_CLOUD_TTS: '1' })).toBe(
      true
    );
    expect(isCloudTtsExplicitlyEnabled({ LIRI_ALLOW_CLOUD_TTS: 'true' })).toBe(
      true
    );
  });
});
