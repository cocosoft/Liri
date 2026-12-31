import { describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { DshCompatError } from './errors';
import { resolveExtraPatchPaths } from './extraPatches';

describe('resolveExtraPatchPaths', () => {
  test('parses, trims, deduplicates and skips empty entries', () => {
    const dir = mkdtempSync(join(tmpdir(), 'liri-dsh-compat-patches-'));
    try {
      const a = join(dir, 'a.yml');
      const b = join(dir, 'b.yml');
      writeFileSync(a, '# a\n', 'utf8');
      writeFileSync(b, '# b\n', 'utf8');
      const result = resolveExtraPatchPaths(` ${a} ;; ${b};${a} `, {
        delimiter: ';',
      });
      expect(result).toEqual([a, b]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('returns empty for unset/blank and fails fast on missing file', () => {
    expect(resolveExtraPatchPaths(undefined)).toEqual([]);
    expect(resolveExtraPatchPaths('   ', { delimiter: ';' })).toEqual([]);
    expect(() =>
      resolveExtraPatchPaths('C:/missing/liri.patch.yml', {
        delimiter: ';',
        exists: () => false,
      })
    ).toThrow(DshCompatError);
  });
});
