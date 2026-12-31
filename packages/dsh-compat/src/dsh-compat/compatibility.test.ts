import { describe, expect, test } from 'bun:test';

import {
  DSH_COMPAT_TESTED_VERSIONS,
  checkCompatibilityMatrix,
  getVerifiedDshVersions,
} from './compatibility';

describe('DSH compatibility matrix', () => {
  test('baseline constants are backed by a verified matrix entry', () => {
    const result = checkCompatibilityMatrix();
    expect(result.issues).toEqual([]);
    expect(result.ok).toBe(true);
    expect(getVerifiedDshVersions()).toContain('0.4.0-rc.2');
    expect(getVerifiedDshVersions()).toContain('0.4.1-alpha.1');
    expect(
      DSH_COMPAT_TESTED_VERSIONS.every(
        (entry) => entry.nodeEngineRange.length > 0
      )
    ).toBe(true);
  });

  test('flags unregistered baseline and inconsistent node engine range', () => {
    const unregistered = checkCompatibilityMatrix(
      '9.9.9',
      '24.22.3',
      '^24.22.3 || >=26.13.1'
    );
    expect(unregistered.ok).toBe(false);
    expect(unregistered.issues[0]).toContain('9.9.9');

    const badRange = checkCompatibilityMatrix(
      '0.4.0-rc.2',
      '24.22.3',
      '^24.22.3 || >=26.13.1',
      [
        {
          dshVersion: '0.4.0-rc.2',
          nodeVersion: '24.22.3',
          nodeEngineRange: '^22.0.0',
          status: 'verified',
        },
      ]
    );
    expect(badRange.ok).toBe(false);
    expect(
      badRange.issues.some((issue) => issue.includes('Node engines'))
    ).toBe(true);
  });
});
