import { afterEach, describe, expect, it } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const repoRoot = resolve(import.meta.dir, '../../..');
const scripts = {
  vendor: join(repoRoot, 'app/scripts/sync-mcp-vendor-bundle.ts'),
  bump: join(repoRoot, 'app/scripts/bump-mcp-versions.ts'),
  verifyMatrix: join(repoRoot, 'app/scripts/verify-mcp-release-matrix.ts'),
};
const tempDirs: string[] = [];

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function run(script: string, args: string[]): { code: number; out: string } {
  const result = spawnSync(process.execPath, [script, ...args], {
    cwd: repoRoot,
    encoding: 'utf8',
  });
  return {
    code: result.status ?? 1,
    out: `${result.stdout}\n${result.stderr}`,
  };
}

function sha256(content: string): string {
  return createHash('sha256').update(content).digest('hex');
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('MCP maintenance scripts (P1-1)', () => {
  it('sync-mcp-vendor-bundle check/write refreshes vendor and manifests', () => {
    const root = tempDir('liri-vendor-sync-');
    const bundleDir = join(root, 'bundle');
    const repoDir = join(root, 'repos', 'liri-demo-mcp');
    mkdirSync(bundleDir, { recursive: true });
    mkdirSync(join(repoDir, 'vendor'), { recursive: true });
    const newTgz = 'new-bundle-content';
    const oldTgz = 'old-vendor-content';
    const newHash = sha256(newTgz);
    writeFileSync(join(bundleDir, 'openliri-demo-0.1.0.tgz'), newTgz);
    writeFileSync(
      join(bundleDir, 'manifest.json'),
      JSON.stringify({
        packages: {
          '@openliri/demo': {
            file: 'openliri-demo-0.1.0.tgz',
            sha256: newHash,
          },
        },
      })
    );
    writeFileSync(join(repoDir, 'vendor', 'demo.tgz'), oldTgz);
    writeFileSync(
      join(repoDir, 'vendor', 'manifest.json'),
      JSON.stringify({
        version: '0.1.0',
        packages: {
          demo: { file: 'demo.tgz', sha256: sha256(oldTgz) },
        },
      })
    );

    const drift = run(scripts.vendor, [
      '--bundle',
      bundleDir,
      '--repos-root',
      join(root, 'repos'),
    ]);
    expect(drift.code).toBe(1);
    expect(drift.out).toContain('drift detected');

    const write = run(scripts.vendor, [
      '--bundle',
      bundleDir,
      '--repos-root',
      join(root, 'repos'),
      '--write',
    ]);
    expect(write.code).toBe(0);
    expect(readFileSync(join(repoDir, 'vendor', 'demo.tgz'), 'utf8')).toBe(
      newTgz
    );
    const manifest = JSON.parse(
      readFileSync(join(repoDir, 'vendor', 'manifest.json'), 'utf8')
    ) as { packages: Record<string, { sha256: string }> };
    expect(manifest.packages.demo.sha256).toBe(newHash);

    const recheck = run(scripts.vendor, [
      '--bundle',
      bundleDir,
      '--repos-root',
      join(root, 'repos'),
    ]);
    expect(recheck.code).toBe(0);
  });

  it('bump-mcp-versions dry-run/write and verify-mcp-release-matrix', () => {
    const root = tempDir('liri-release-matrix-');
    const contracts = join(root, 'contracts');
    const repos = join(root, 'repos');
    mkdirSync(join(contracts, 'contracts'), { recursive: true });
    mkdirSync(join(repos, 'liri-demo-mcp'), { recursive: true });
    writeFileSync(
      join(repos, 'liri-demo-mcp', 'package.json'),
      JSON.stringify({ name: '@openliri/demo', version: '0.1.0' }, null, 2)
    );
    const matrixPath = join(contracts, 'contracts', 'release-matrix.json');
    writeFileSync(
      matrixPath,
      JSON.stringify(
        {
          version: 1,
          repos: {
            'liri-demo-mcp': {
              packages: [
                {
                  name: '@openliri/demo',
                  path: 'package.json',
                  version: '0.1.0',
                },
              ],
            },
          },
        },
        null,
        2
      )
    );
    const initial = run(scripts.verifyMatrix, [
      '--contracts',
      contracts,
      '--repos',
      repos,
    ]);
    expect(initial.code).toBe(0);

    const dry = run(scripts.bump, [
      '--version',
      '0.2.0',
      '--contracts',
      contracts,
      '--repos-root',
      repos,
    ]);
    expect(dry.code).toBe(0);
    expect(dry.out).toContain('dry-run');
    expect(
      JSON.parse(
        readFileSync(join(repos, 'liri-demo-mcp', 'package.json'), 'utf8')
      ).version
    ).toBe('0.1.0');

    const write = run(scripts.bump, [
      '--version',
      '0.2.0',
      '--contracts',
      contracts,
      '--repos-root',
      repos,
      '--write',
    ]);
    expect(write.code).toBe(0);
    expect(
      JSON.parse(
        readFileSync(join(repos, 'liri-demo-mcp', 'package.json'), 'utf8')
      ).version
    ).toBe('0.2.0');
    expect(
      JSON.parse(readFileSync(matrixPath, 'utf8')).repos['liri-demo-mcp']
        .packages[0].version
    ).toBe('0.2.0');
    const after = run(scripts.verifyMatrix, [
      '--contracts',
      contracts,
      '--repos',
      repos,
    ]);
    expect(after.code).toBe(0);
  });
});
