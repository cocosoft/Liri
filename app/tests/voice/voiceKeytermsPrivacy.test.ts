/**
 * 语音 keyterms 路径隐私门回归（P1-12）
 */
import { describe, it, expect, afterEach } from 'bun:test';
import { getVoiceKeyterms } from '@openliri/service/services/voice/voiceKeyterms';

const original = process.env.LIRI_VOICE_KEYTERMS_INCLUDE_PATHS;

afterEach(() => {
  if (original === undefined)
    delete process.env.LIRI_VOICE_KEYTERMS_INCLUDE_PATHS;
  else process.env.LIRI_VOICE_KEYTERMS_INCLUDE_PATHS = original;
});

describe('voice keyterms privacy', () => {
  it('默认不把 cwd/最近文件名中的词送入 keyterms', async () => {
    delete process.env.LIRI_VOICE_KEYTERMS_INCLUDE_PATHS;
    const terms = await getVoiceKeyterms(
      new Set(['/secret/customer-super-secret-project.ts'])
    );
    expect(terms).not.toContain('secret');
    expect(terms).not.toContain('customer');
  });

  it('显式开启后才附加路径派生 keyterms', async () => {
    process.env.LIRI_VOICE_KEYTERMS_INCLUDE_PATHS = 'true';
    const terms = await getVoiceKeyterms(
      new Set(['/secret/customer-super-secret-project.ts'])
    );
    expect(terms).toContain('customer');
  });
});
