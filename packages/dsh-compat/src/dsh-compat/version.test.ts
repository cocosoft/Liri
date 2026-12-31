import { describe, expect, test } from 'bun:test';

import { DshCompatError } from './errors';
import {
  isSupportedNodeVersion,
  parseNodeVersion,
  satisfiesNodeEngine,
} from './version';

describe('version', () => {
  test('parses v-prefixed and plain versions', () => {
    expect(parseNodeVersion('v24.22.3')).toEqual([24, 22, 3]);
    expect(parseNodeVersion(' 26.13.1 ')).toEqual([26, 13, 1]);
    expect(() => parseNodeVersion('not-a-version')).toThrow(DshCompatError);
  });

  test('evaluates DSH node engine range', () => {
    expect(isSupportedNodeVersion('v24.18.0')).toBe(false);
    expect(isSupportedNodeVersion('v24.22.3')).toBe(true);
    expect(isSupportedNodeVersion('v24.99.0')).toBe(true);
    expect(isSupportedNodeVersion('v25.0.0')).toBe(false);
    expect(isSupportedNodeVersion('v26.13.0')).toBe(false);
    expect(isSupportedNodeVersion('v26.13.1')).toBe(true);
    expect(isSupportedNodeVersion('v27.0.0')).toBe(true);
  });

  test('empty or malformed range returns false', () => {
    expect(satisfiesNodeEngine('v24.22.3', '')).toBe(false);
    expect(satisfiesNodeEngine('v24.22.3', 'garbage')).toBe(false);
  });
});
