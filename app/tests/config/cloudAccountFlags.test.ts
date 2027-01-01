import { afterEach, describe, expect, it } from 'bun:test';
import { FEATURE_FLAGS, feature } from '@openliri/kernel';

const CLOUD_FLAGS = ['CLOUD_ACCOUNT', 'CLOUD_SYNC'] as const;

afterEach(() => {
  for (const name of CLOUD_FLAGS) {
    delete process.env[`FEATURE_${name}`];
  }
});

describe('Cloud Account feature flags', () => {
  it('default both CLOUD_ACCOUNT and CLOUD_SYNC to false', () => {
    for (const name of CLOUD_FLAGS) {
      delete process.env[`FEATURE_${name}`];
      expect(FEATURE_FLAGS[name]).toBe(false);
      expect(feature(name)).toBe(false);
    }
  });

  it('honors FEATURE_* env overrides with true-only semantics', () => {
    for (const name of CLOUD_FLAGS) {
      process.env[`FEATURE_${name}`] = 'true';
      expect(feature(name)).toBe(true);
      process.env[`FEATURE_${name}`] = '1';
      expect(feature(name)).toBe(false);
      process.env[`FEATURE_${name}`] = 'false';
      expect(feature(name)).toBe(false);
    }
  });
});
