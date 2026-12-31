import { afterEach, describe, expect, test } from 'bun:test';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { DshCompatError } from './errors';
import type { ProcessRunRequest, ProcessRunResult } from './processRunner';
import { resolveDshRuntimePaths } from './runtimePaths';
import {
  ensureProvisionedRuntime,
  nodePackageForPlatform,
  provisionRuntime,
} from './runtimeProvisioner';

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'liri-dsh-compat-provision-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

function ok(stdout = ''): ProcessRunResult {
  return { exitCode: 0, signal: null, stdout, stderr: '' };
}

function makeFakeRunner(options: {
  requests: ProcessRunRequest[];
  failNpm?: boolean;
}): (request: ProcessRunRequest) => Promise<ProcessRunResult> {
  return async (request) => {
    options.requests.push(request);
    if (request.command === 'npm') {
      if (options.failNpm) {
        return {
          exitCode: 1,
          signal: null,
          stdout: '',
          stderr: 'npm install failed: network down',
        };
      }
      if (request.args.includes('node-win-x64@24.22.3')) {
        const binDir = join(
          request.cwd ?? '',
          'node_modules',
          'node-win-x64',
          'bin'
        );
        mkdirSync(binDir, { recursive: true });
        writeFileSync(join(binDir, 'node.exe'), '', 'utf8');
        return ok('added 1 package');
      }
      if (request.args.includes('@deepseek-ai/dsh@0.4.0-rc.2')) {
        const dshDir = join(
          request.cwd ?? '',
          'node_modules',
          '@deepseek-ai',
          'dsh'
        );
        mkdirSync(join(dshDir, 'lib'), { recursive: true });
        writeFileSync(
          join(dshDir, 'package.json'),
          JSON.stringify({
            name: '@deepseek-ai/dsh',
            version: '0.4.0-rc.2',
            license: 'MIT',
          }),
          'utf8'
        );
        writeFileSync(join(dshDir, 'lib', 'bin.js'), '', 'utf8');
        return ok('added 666 packages');
      }
      return {
        exitCode: 1,
        signal: null,
        stdout: '',
        stderr: 'unexpected npm args',
      };
    }
    if (request.args[0] === '--version') {
      return ok('v24.22.3\n');
    }
    if (request.args[1] === '--version') {
      return ok('0.4.0-rc.2\n');
    }
    return {
      exitCode: 1,
      signal: null,
      stdout: '',
      stderr: 'unexpected command',
    };
  };
}

describe('nodePackageForPlatform', () => {
  test('maps supported platform/arch pairs and rejects unsupported', () => {
    expect(nodePackageForPlatform('win32', 'x64')).toBe('node-win-x64');
    expect(nodePackageForPlatform('linux', 'arm64')).toBe('node-linux-arm64');
    expect(nodePackageForPlatform('darwin', 'arm64')).toBe('node-darwin-arm64');
    expect(() => nodePackageForPlatform('freebsd', 'x64')).toThrow(
      DshCompatError
    );
  });
});

describe('ensureProvisionedRuntime', () => {
  test('fails closed with actionable hint when autoProvision is off', async () => {
    const paths = resolveDshRuntimePaths({
      dataRoot: makeTempDir(),
      profileName: 'liri-test',
    });
    let called = false;
    let caught: unknown;
    try {
      await ensureProvisionedRuntime(paths, {
        runner: async () => {
          called = true;
          return ok();
        },
      });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(DshCompatError);
    const err = caught as DshCompatError;
    expect(err.code).toBe('RUNTIME_MISSING');
    expect(err.message).toContain('LIRI_DSH_COMPAT_AUTO_PROVISION');
    expect(called).toBe(false);
  });
});

describe('provisionRuntime', () => {
  test('installs node and dsh into the managed layout and verifies', async () => {
    const paths = resolveDshRuntimePaths({
      dataRoot: makeTempDir(),
      profileName: 'liri-test',
    });
    const requests: ProcessRunRequest[] = [];
    const result = await provisionRuntime(paths, {
      runner: makeFakeRunner({ requests }),
      platform: 'win32',
      arch: 'x64',
    });
    expect(result.provisioned).toBe(true);
    expect(result.inspection.ok).toBe(true);
    expect(result.inspection.nodeVersion).toBe('v24.22.3');
    expect(result.inspection.dshVersion).toBe('0.4.0-rc.2');
    expect(existsSync(paths.nodeBin)).toBe(true);
    expect(existsSync(paths.dshBin)).toBe(true);
    expect(existsSync(join(paths.runtimeRoot, '.provision'))).toBe(false);
    const npmRequests = requests.filter((request) => request.command === 'npm');
    expect(npmRequests).toHaveLength(2);
    for (const request of npmRequests) {
      expect(request.args).toContain('--ignore-scripts');
      expect(request.args).toContain('--no-audit');
      expect(request.args).toContain('--no-fund');
    }
    expect(npmRequests[0]!.args).toContain('node-win-x64@24.22.3');
    expect(npmRequests[1]!.args).toContain('@deepseek-ai/dsh@0.4.0-rc.2');
    expect(npmRequests[1]!.cwd).toBe(paths.runtimeRoot);
  });

  test('is idempotent when runtime already valid', async () => {
    const paths = resolveDshRuntimePaths({
      dataRoot: makeTempDir(),
      profileName: 'liri-test',
    });
    const requests: ProcessRunRequest[] = [];
    const runner = makeFakeRunner({ requests });
    await provisionRuntime(paths, {
      runner,
      platform: 'win32',
      arch: 'x64',
    });
    const before = requests.filter((r) => r.command === 'npm').length;
    const second = await provisionRuntime(paths, {
      runner,
      platform: 'win32',
      arch: 'x64',
    });
    expect(second.provisioned).toBe(false);
    expect(second.inspection.ok).toBe(true);
    expect(requests.filter((r) => r.command === 'npm')).toHaveLength(before);
  });

  test('surfaces npm failures as PROVISION_FAILED', async () => {
    const paths = resolveDshRuntimePaths({
      dataRoot: makeTempDir(),
      profileName: 'liri-test',
    });
    let caught: unknown;
    try {
      await provisionRuntime(paths, {
        runner: makeFakeRunner({ requests: [], failNpm: true }),
        platform: 'win32',
        arch: 'x64',
      });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(DshCompatError);
    const err = caught as DshCompatError;
    expect(err.code).toBe('PROVISION_FAILED');
    expect(err.message).toContain('network down');
  });

  test('autoProvision path provisions missing runtime', async () => {
    const paths = resolveDshRuntimePaths({
      dataRoot: makeTempDir(),
      profileName: 'liri-test',
    });
    const requests: ProcessRunRequest[] = [];
    const result = await ensureProvisionedRuntime(paths, {
      runner: makeFakeRunner({ requests }),
      autoProvision: true,
      platform: 'win32',
      arch: 'x64',
    });
    expect(result.provisioned).toBe(true);
    expect(result.inspection.ok).toBe(true);
  });
});
