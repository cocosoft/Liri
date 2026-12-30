import { describe, expect, test } from 'bun:test';
import {
  isArtifactRetentionEnoent,
} from '@modules/session/ArtifactRetention';

describe('artifact retention ENOENT classification (#2735)', () => {
  test('ENOENT is treated as already-cleaned; other errors remain failures', () => {
    expect(
      isArtifactRetentionEnoent(
        Object.assign(new Error('missing'), { code: 'ENOENT' })
      )
    ).toBe(true);
    expect(
      isArtifactRetentionEnoent(
        Object.assign(new Error('denied'), { code: 'EPERM' })
      )
    ).toBe(false);
    expect(isArtifactRetentionEnoent(undefined)).toBe(false);
  });
});
