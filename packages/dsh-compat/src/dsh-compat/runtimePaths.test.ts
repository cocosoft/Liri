import { describe, expect, test } from 'bun:test';
import { join, resolve } from 'node:path';

import { DshCompatError } from './errors';
import { resolveDshRuntimePaths, validateProfileName } from './runtimePaths';

describe('runtimePaths', () => {
  test('rejects invalid and reserved profile names', () => {
    for (const name of ['desktop', 'web', 'Bad Name', '', '-leading']) {
      expect(() => validateProfileName(name)).toThrow(DshCompatError);
    }
    expect(validateProfileName('liri')).toBe('liri');
    expect(validateProfileName('liri-p0-web')).toBe('liri-p0-web');
  });

  test('resolves isolated runtime layout under dataRoot', () => {
    const dataRoot = join('C:', 'liri-data');
    const paths = resolveDshRuntimePaths({ dataRoot });
    expect(paths.dataRoot).toBe(resolve(dataRoot));
    expect(paths.runtimeRoot).toBe(join(resolve(dataRoot), 'dsh-runtime'));
    expect(paths.dshRoot).toBe(
      join(
        resolve(dataRoot),
        'dsh-runtime',
        'node_modules',
        '@deepseek-ai',
        'dsh'
      )
    );
    expect(paths.dshBin).toBe(join(paths.dshRoot, 'lib', 'bin.js'));
    expect(paths.dshHome).toBe(join(resolve(dataRoot), 'dsh-home'));
    expect(paths.profilesRoot).toBe(join(paths.dshHome, 'profiles'));
    expect(paths.profileName).toBe('liri');
    expect(paths.profileDir).toBe(join(paths.profilesRoot, 'liri'));
    expect(paths.nodeBin.startsWith(paths.nodeDir)).toBe(true);
  });

  test('rejects empty dataRoot', () => {
    expect(() => resolveDshRuntimePaths({ dataRoot: '   ' })).toThrow(
      DshCompatError
    );
  });
});
