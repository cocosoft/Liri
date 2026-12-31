import { afterEach, describe, expect, test } from 'bun:test';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  DSH_BRIDGE_PACKAGE_NAME,
  DshBridgeSession,
  ensureBridgeBundle,
} from './bridgeSession';
import { DshCompatError } from './errors';
import type { ProcessRunRequest, ProcessRunResult } from './processRunner';
import { resolveDshRuntimePaths } from './runtimePaths';

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'liri-dsh-compat-bridge-'));
  tempDirs.push(dir);
  return dir;
}

function writeProfile(
  paths: ReturnType<typeof resolveDshRuntimePaths>,
  content: Record<string, unknown>
): void {
  mkdirSync(paths.profileDir, { recursive: true });
  writeFileSync(
    join(paths.profileDir, 'package.json'),
    `${JSON.stringify(content, null, 2)}\n`,
    'utf8'
  );
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe('ensureBridgeBundle', () => {
  test('installs bridge bundle once and enables it', async () => {
    const paths = resolveDshRuntimePaths({
      dataRoot: makeTempDir(),
      profileName: 'liri-test',
    });
    writeProfile(paths, {
      name: 'dsh-profile-liri-test',
      dependencies: {},
      dsh: { profile: { bundles: ['@deepseek-ai/dsh-base'] } },
    });
    const requests: ProcessRunRequest[] = [];
    const runner = async (
      request: ProcessRunRequest
    ): Promise<ProcessRunResult> => {
      requests.push(request);
      const raw = JSON.parse(
        readFileSync(join(paths.profileDir, 'package.json'), 'utf8')
      ) as {
        dependencies: Record<string, string>;
        dsh: { profile: { bundles: string[] } };
      };
      raw.dependencies[DSH_BRIDGE_PACKAGE_NAME] = 'link:./dsh-bridge';
      raw.dsh.profile.bundles.push(DSH_BRIDGE_PACKAGE_NAME);
      writeFileSync(
        join(paths.profileDir, 'package.json'),
        `${JSON.stringify(raw, null, 2)}\n`,
        'utf8'
      );
      return { exitCode: 0, signal: null, stdout: 'ok', stderr: '' };
    };
    const manifest = await ensureBridgeBundle(paths, {
      runner,
      specifier: './dsh-bridge',
    });
    expect(requests).toHaveLength(1);
    expect(requests[0]!.args).toEqual([
      paths.dshBin,
      'plugin',
      '--profile',
      'liri-test',
      'add',
      '-w',
      './dsh-bridge',
    ]);
    expect(manifest.dependencies[DSH_BRIDGE_PACKAGE_NAME]).toBe(
      'link:./dsh-bridge'
    );
    expect(manifest.bundles).toContain(DSH_BRIDGE_PACKAGE_NAME);

    // 已安装后再次调用不再运行 CLI
    const second = await ensureBridgeBundle(paths, {
      runner: async () => {
        throw new Error('should not spawn');
      },
    });
    expect(second.bundles).toContain(DSH_BRIDGE_PACKAGE_NAME);
  });

  test('selects installed bridge bundle when missing from bundles list', async () => {
    const paths = resolveDshRuntimePaths({
      dataRoot: makeTempDir(),
      profileName: 'liri-test',
    });
    writeProfile(paths, {
      name: 'dsh-profile-liri-test',
      dependencies: { [DSH_BRIDGE_PACKAGE_NAME]: 'link:./dsh-bridge' },
      dsh: { profile: { bundles: ['@deepseek-ai/dsh-base'] } },
    });
    const manifest = await ensureBridgeBundle(paths, {
      runner: async () => {
        throw new Error('should not spawn');
      },
    });
    expect(manifest.bundles).toContain(DSH_BRIDGE_PACKAGE_NAME);
  });
});

describe('DshBridgeSession', () => {
  test('fails cleanly when runtime is missing', async () => {
    const paths = resolveDshRuntimePaths({
      dataRoot: makeTempDir(),
      profileName: 'liri-test',
    });
    const session = new DshBridgeSession({
      paths,
      workspaceRoot: makeTempDir(),
      startupTimeoutMs: 1000,
    });
    let caught: unknown;
    try {
      await session.start();
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(DshCompatError);
    expect((caught as DshCompatError).code).toBe('RUNTIME_MISSING');
    expect(session.getClient()).toBeNull();
    expect(session.getSupervisor()).toBeNull();
  });
});
