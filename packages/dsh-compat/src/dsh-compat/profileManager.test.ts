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

import { DshCompatError } from './errors';
import type { ProcessRunRequest, ProcessRunResult } from './processRunner';
import {
  addBundle,
  ensureProfile,
  readProfileManifest,
  removeBundle,
  setBundleSelected,
} from './profileManager';
import { resolveDshRuntimePaths } from './runtimePaths';

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'liri-dsh-compat-profile-'));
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

describe('profileManager', () => {
  test('reads and toggles bundle selection preserving other fields', () => {
    const paths = resolveDshRuntimePaths({
      dataRoot: makeTempDir(),
      profileName: 'liri-test',
    });
    writeProfile(paths, {
      name: 'dsh-profile-liri-test',
      dependencies: { '@liri-fixture/a': 'link:/tmp/a' },
      customField: true,
      dsh: { profile: { bundles: ['@deepseek-ai/dsh-base'] } },
    });
    expect(readProfileManifest(paths)).toEqual({
      name: 'dsh-profile-liri-test',
      dependencies: { '@liri-fixture/a': 'link:/tmp/a' },
      bundles: ['@deepseek-ai/dsh-base'],
    });

    const enabled = setBundleSelected(paths, '@liri-fixture/a', true);
    expect(enabled.bundles).toEqual([
      '@deepseek-ai/dsh-base',
      '@liri-fixture/a',
    ]);
    const disabled = setBundleSelected(paths, '@liri-fixture/a', false);
    expect(disabled.bundles).toEqual(['@deepseek-ai/dsh-base']);
    const raw = JSON.parse(
      readFileSync(join(paths.profileDir, 'package.json'), 'utf8')
    ) as Record<string, unknown>;
    expect(raw.customField).toBe(true);
  });

  test('readProfileManifest throws on missing or invalid profile', () => {
    const paths = resolveDshRuntimePaths({
      dataRoot: makeTempDir(),
      profileName: 'liri-test',
    });
    expect(() => readProfileManifest(paths)).toThrow(DshCompatError);
    mkdirSync(paths.profileDir, { recursive: true });
    writeFileSync(join(paths.profileDir, 'package.json'), '{bad json', 'utf8');
    expect(() => readProfileManifest(paths)).toThrow(DshCompatError);
  });

  test('ensureProfile initializes via official template call', async () => {
    const paths = resolveDshRuntimePaths({
      dataRoot: makeTempDir(),
      profileName: 'liri-test',
    });
    const requests: ProcessRunRequest[] = [];
    const manifest = await ensureProfile(paths, {
      runner: async (request): Promise<ProcessRunResult> => {
        requests.push(request);
        writeProfile(paths, {
          name: 'dsh-profile-liri-test',
          dependencies: {},
          dsh: {
            profile: {
              bundles: ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app'],
            },
          },
        });
        return { exitCode: 0, signal: null, stdout: '', stderr: '' };
      },
    });
    expect(requests).toHaveLength(1);
    expect(requests[0]!.command).toBe(paths.nodeBin);
    expect(requests[0]!.args).toEqual([
      paths.dshBin,
      '--profile',
      'liri-test',
      '--from-default-profile',
      'web',
      '--dump-config',
    ]);
    expect(requests[0]!.env?.DSH_HOME).toBe(paths.dshHome);
    expect(requests[0]!.env?.PATH?.startsWith(paths.nodeDir)).toBe(true);
    expect(manifest.bundles).toContain('@deepseek-ai/dsh-web-app');
  });

  test('addBundle and removeBundle call official plugin command with -w', async () => {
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
      const args = request.args;
      if (args.includes('add')) {
        raw.dependencies['@liri-fixture/a'] = 'file:./a.tgz';
        raw.dsh.profile.bundles.push('@liri-fixture/a');
      } else if (args.includes('remove')) {
        delete raw.dependencies['@liri-fixture/a'];
        raw.dsh.profile.bundles = raw.dsh.profile.bundles.filter(
          (item) => item !== '@liri-fixture/a'
        );
      }
      writeFileSync(
        join(paths.profileDir, 'package.json'),
        `${JSON.stringify(raw, null, 2)}\n`,
        'utf8'
      );
      return { exitCode: 0, signal: null, stdout: 'ok', stderr: '' };
    };

    const added = await addBundle(paths, './a.tgz', { runner });
    expect(requests[0]!.args).toEqual([
      paths.dshBin,
      'plugin',
      '--profile',
      'liri-test',
      'add',
      '-w',
      './a.tgz',
    ]);
    expect(added.manifest.bundles).toContain('@liri-fixture/a');

    const removed = await removeBundle(paths, '@liri-fixture/a', { runner });
    expect(requests[1]!.args).toEqual([
      paths.dshBin,
      'plugin',
      '--profile',
      'liri-test',
      'remove',
      '-w',
      '@liri-fixture/a',
    ]);
    expect(removed.manifest.bundles).not.toContain('@liri-fixture/a');
  });

  test('rejects option-like arguments and surfaces CLI failures', async () => {
    const paths = resolveDshRuntimePaths({
      dataRoot: makeTempDir(),
      profileName: 'liri-test',
    });
    writeProfile(paths, {
      name: 'dsh-profile-liri-test',
      dependencies: {},
      dsh: { profile: { bundles: [] } },
    });
    await expect(addBundle(paths, '-w', {})).rejects.toThrow(DshCompatError);
    await expect(
      addBundle(paths, './x.tgz', {
        runner: async () => ({
          exitCode: 1,
          signal: null,
          stdout: '',
          stderr: 'pnpm failed',
        }),
      })
    ).rejects.toThrow(DshCompatError);
  });
});
