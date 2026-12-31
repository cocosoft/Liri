import { afterEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import type { ProcessRunRequest, ProcessRunResult } from './processRunner';
import { inspectRuntime } from './runtimeInspector';
import { resolveDshRuntimePaths } from './runtimePaths';

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'liri-dsh-compat-inspect-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

function createFakeRuntime(
  dshVersion = '0.4.0-rc.2'
): ReturnType<typeof resolveDshRuntimePaths> {
  const paths = resolveDshRuntimePaths({
    dataRoot: makeTempDir(),
    profileName: 'liri-test',
  });
  mkdirSync(dirname(paths.nodeBin), { recursive: true });
  writeFileSync(paths.nodeBin, '', 'utf8');
  mkdirSync(dirname(paths.dshBin), { recursive: true });
  writeFileSync(paths.dshBin, '', 'utf8');
  writeFileSync(
    join(paths.dshRoot, 'package.json'),
    JSON.stringify({ version: dshVersion, license: 'MIT' }),
    'utf8'
  );
  return paths;
}

function makeRunner(
  nodeVersion: string,
  dshVersion: string
): (request: ProcessRunRequest) => Promise<ProcessRunResult> {
  return async (request) => {
    if (request.args[0] === '--version') {
      return {
        exitCode: 0,
        signal: null,
        stdout: `${nodeVersion}\n`,
        stderr: '',
      };
    }
    if (request.args[1] === '--version') {
      return {
        exitCode: 0,
        signal: null,
        stdout: `${dshVersion}\n`,
        stderr: '',
      };
    }
    return { exitCode: 1, signal: null, stdout: '', stderr: 'unexpected' };
  };
}

describe('runtimeInspector', () => {
  test('reports ok for matching runtime', async () => {
    const paths = createFakeRuntime();
    const result = await inspectRuntime(paths, {
      runner: makeRunner('v24.22.3', '0.4.0-rc.2'),
    });
    expect(result.ok).toBe(true);
    expect(result.issues).toEqual([]);
    expect(result.nodeVersion).toBe('v24.22.3');
    expect(result.dshVersion).toBe('0.4.0-rc.2');
    expect(result.dshLicense).toBe('MIT');
    expect(result.nodeVersionSupported).toBe(true);
    expect(result.dshVersionMatches).toBe(true);
  });

  test('accepts any verified DSH version from the compatibility matrix', async () => {
    const paths = createFakeRuntime('0.4.1-alpha.1');
    const result = await inspectRuntime(paths, {
      runner: makeRunner('v24.22.3', '0.4.1-alpha.1'),
    });
    expect(result.ok).toBe(true);
    expect(result.dshVersionMatches).toBe(true);
    expect(result.dshVersion).toBe('0.4.1-alpha.1');
  });

  test('flags unsupported node and version mismatch', async () => {
    const paths = createFakeRuntime('0.4.0-rc.1');
    const result = await inspectRuntime(paths, {
      runner: makeRunner('v24.18.0', '0.4.0-rc.1'),
    });
    expect(result.ok).toBe(false);
    expect(result.nodeVersionSupported).toBe(false);
    expect(result.dshVersionMatches).toBe(false);
    expect(result.issues.some((issue) => issue.includes('Node'))).toBe(true);
    expect(
      result.issues.some((issue) => issue.includes('DSH 版本不匹配'))
    ).toBe(true);
  });

  test('flags missing runtime files without spawning', async () => {
    const paths = resolveDshRuntimePaths({
      dataRoot: makeTempDir(),
      profileName: 'liri-test',
    });
    let called = false;
    const result = await inspectRuntime(paths, {
      runner: async () => {
        called = true;
        return { exitCode: 1, signal: null, stdout: '', stderr: '' };
      },
    });
    expect(result.ok).toBe(false);
    expect(called).toBe(false);
    expect(result.issues.some((issue) => issue.includes('托管 Node'))).toBe(
      true
    );
    expect(result.issues.some((issue) => issue.includes('托管 DSH'))).toBe(
      true
    );
  });
});
