import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  DSH_HARDENING_DISABLED_ROWS,
  ensureHardeningPatch,
  renderHardeningPatch,
} from './hardening';
import { resolveDshRuntimePaths } from './runtimePaths';

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe('hardening patch', () => {
  test('renders disable entries for telemetry/upload rows only', () => {
    const yaml = renderHardeningPatch();
    for (const row of DSH_HARDENING_DISABLED_ROWS) {
      expect(yaml).toContain(`- id: ${row}\n  disabled: true\n`);
    }
    expect(yaml).not.toContain('deepseek-account');
    expect(yaml).not.toContain('ui-settings-account');
    expect(yaml).not.toContain('ui-plugin-manager');
  });

  test('writes idempotent patch file under dataRoot', () => {
    const dir = mkdtempSync(join(tmpdir(), 'liri-dsh-compat-hardening-'));
    tempDirs.push(dir);
    const paths = resolveDshRuntimePaths({
      dataRoot: dir,
      profileName: 'liri-test',
    });
    const file = ensureHardeningPatch(paths);
    expect(file).toContain(join('dsh-compat', 'hardening.patch.yml'));
    expect(readFileSync(file, 'utf8')).toBe(renderHardeningPatch());
    expect(ensureHardeningPatch(paths)).toBe(file);
  });
});
