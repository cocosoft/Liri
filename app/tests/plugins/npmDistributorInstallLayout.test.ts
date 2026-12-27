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
import { NpmDistributor } from '@openliri/plugins/distribution/NpmDistributor';

const temps: string[] = [];
type ExecImpl = (
  command: string,
  options?: { timeout: number }
) => Promise<unknown>;
const noopExec: ExecImpl = async () => ({ stdout: '', stderr: '' });

function makeRoot(): string {
  const dir = mkdtempSync(join(tmpdir(), 'liri-npm-install-'));
  temps.push(dir);
  return dir;
}

function writePkg(root: string, name: string, version: string): void {
  const dir = join(root, 'node_modules', ...name.split('/'));
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, 'package.json'),
    JSON.stringify({ name, version }),
    'utf-8'
  );
}

afterEach(() => {
  for (const dir of temps.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('NpmDistributor 安装目录与 scoped 包（#304）', () => {
  test('listInstalled 支持 scoped 包并读取安装元数据', async () => {
    const root = makeRoot();
    writePkg(root, '@scope/pkg', '2.0.0');
    const metaDir = join(root, '@scope-pkg');
    mkdirSync(metaDir, { recursive: true });
    writeFileSync(
      join(metaDir, '.plugin-install.json'),
      JSON.stringify({
        name: '@scope/pkg',
        version: '2.0.0',
        installedAt: 123,
      }),
      'utf-8'
    );

    const distributor = new NpmDistributor(
      root,
      'https://registry.example.test/',
      noopExec
    );
    const listed = await distributor.listInstalled();
    const scoped = listed.find((item) => item.name === '@scope/pkg');
    expect(scoped).toEqual(
      expect.objectContaining({
        name: '@scope/pkg',
        version: '2.0.0',
        installedAt: 123,
      })
    );
  });

  test('install 写元数据前创建目录并支持 scoped 包', async () => {
    const root = makeRoot();
    writePkg(root, 'demo-plugin', '1.0.0');
    writePkg(root, '@scope/pkg', '2.0.0');
    const distributor = new NpmDistributor(
      root,
      'https://registry.example.test/',
      noopExec
    );

    const plain = await distributor.install('demo-plugin');
    expect(plain.success).toBe(true);
    expect(plain.name).toBe('demo-plugin');
    expect(plain.version).toBe('1.0.0');
    expect(existsSync(join(root, 'node_modules', 'demo-plugin'))).toBe(true);
    expect(existsSync(join(root, 'demo-plugin', '.plugin-install.json'))).toBe(
      true
    );

    const scoped = await distributor.install('@scope/pkg');
    expect(scoped.success).toBe(true);
    expect(scoped.name).toBe('@scope/pkg');
    expect(existsSync(join(root, '@scope-pkg', '.plugin-install.json'))).toBe(
      true
    );

    const listed = await distributor.listInstalled();
    expect(listed.map((item) => item.name).sort()).toEqual([
      '@scope/pkg',
      'demo-plugin',
    ]);
  });

  test('存在无元数据的残留目标目录时仍可安装', async () => {
    const root = makeRoot();
    mkdirSync(join(root, 'demo-plugin'), { recursive: true });
    writePkg(root, 'demo-plugin', '1.0.0');
    const distributor = new NpmDistributor(
      root,
      'https://registry.example.test/',
      noopExec
    );

    const installed = await distributor.install('demo-plugin');
    expect(installed.success).toBe(true);
    expect(existsSync(join(root, 'demo-plugin', '.plugin-install.json'))).toBe(
      true
    );
  });

  test('remove 清理元数据目录后可重新安装同插件', async () => {
    const root = makeRoot();
    writePkg(root, 'demo-plugin', '1.0.0');
    const distributor = new NpmDistributor(
      root,
      'https://registry.example.test/',
      noopExec
    );

    expect((await distributor.install('demo-plugin')).success).toBe(true);
    expect(existsSync(join(root, 'demo-plugin'))).toBe(true);
    expect(await distributor.remove('demo-plugin')).toBe(true);
    expect(existsSync(join(root, 'demo-plugin'))).toBe(false);

    const again = await distributor.install('demo-plugin');
    expect(again.success).toBe(true);
  });
});
