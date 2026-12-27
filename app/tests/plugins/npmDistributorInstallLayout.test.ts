import { afterEach, describe, expect, test } from 'bun:test';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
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

  test('只有残留元数据无包时 install 重新安装，remove 清理残留元数据', async () => {
    const root = makeRoot();
    const metaDir = join(root, 'demo-plugin');
    mkdirSync(metaDir, { recursive: true });
    writeFileSync(
      join(metaDir, '.plugin-install.json'),
      JSON.stringify({ name: 'demo-plugin', version: '0.9.0', installedAt: 1 }),
      'utf-8'
    );
    const commands: string[] = [];
    const execImpl: ExecImpl = async (command) => {
      commands.push(command);
      if (command.startsWith('npm install')) {
        writePkg(root, 'demo-plugin', '2.0.0');
      }
      return { stdout: '', stderr: '' };
    };
    const distributor = new NpmDistributor(
      root,
      'https://registry.example.test/',
      execImpl
    );

    const installed = await distributor.install('demo-plugin');
    expect(installed.success).toBe(true);
    expect(installed.version).toBe('2.0.0');
    expect(commands.some((c) => c.startsWith('npm install'))).toBe(true);

    rmSync(join(root, 'node_modules', 'demo-plugin'), {
      recursive: true,
      force: true,
    });
    expect(await distributor.remove('demo-plugin')).toBe(true);
    expect(existsSync(join(root, 'demo-plugin'))).toBe(false);
  });

  test('安装元数据损坏不影响有效包出现在 listInstalled', async () => {
    const root = makeRoot();
    writePkg(root, 'demo-plugin', '1.0.0');
    const metaDir = join(root, 'demo-plugin');
    mkdirSync(metaDir, { recursive: true });
    writeFileSync(
      join(metaDir, '.plugin-install.json'),
      '{broken-json',
      'utf-8'
    );
    const distributor = new NpmDistributor(
      root,
      'https://registry.example.test/',
      noopExec
    );
    const listed = await distributor.listInstalled();
    expect(listed.find((p) => p.name === 'demo-plugin')).toEqual(
      expect.objectContaining({
        name: 'demo-plugin',
        version: '1.0.0',
        installedAt: 0,
      })
    );
  });

  test('非法插件名或版本不执行 npm 命令', async () => {
    const root = makeRoot();
    const commands: string[] = [];
    const execImpl: ExecImpl = async (command) => {
      commands.push(command);
      return { stdout: '', stderr: '' };
    };
    const distributor = new NpmDistributor(
      root,
      'https://registry.example.test/',
      execImpl
    );

    expect((await distributor.install('demo; touch pwned')).success).toBe(
      false
    );
    expect((await distributor.install('@scope/pkg; rm -rf /')).success).toBe(
      false
    );
    expect(
      (await distributor.install('demo-plugin', '1.0.0; echo pwned')).success
    ).toBe(false);
    expect(await distributor.remove('demo; touch pwned')).toBe(false);
    const badUpdate = await distributor.update('demo; touch pwned');
    expect(badUpdate[0]?.success).toBe(false);
    expect(commands).toHaveLength(0);
  });

  test('listInstalled 忽略无安装元数据的传递依赖', async () => {
    const root = makeRoot();
    writePkg(root, 'demo-plugin', '1.0.0');
    writePkg(root, 'lodash', '4.17.21');
    const metaDir = join(root, 'demo-plugin');
    mkdirSync(metaDir, { recursive: true });
    writeFileSync(
      join(metaDir, '.plugin-install.json'),
      JSON.stringify({
        name: 'demo-plugin',
        version: '1.0.0',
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
    expect(listed.map((p) => p.name)).toEqual(['demo-plugin']);
  });

  test('update 未安装插件返回失败，更新成功同步元数据版本', async () => {
    const root = makeRoot();
    const commands: string[] = [];
    const execImpl: ExecImpl = async (command) => {
      commands.push(command);
      if (command.startsWith('npm update demo-plugin')) {
        writePkg(root, 'demo-plugin', '2.0.0');
      }
      return { stdout: '', stderr: '' };
    };
    const distributor = new NpmDistributor(
      root,
      'https://registry.example.test/',
      execImpl
    );

    const missing = await distributor.update('missing-plugin');
    expect(missing).toHaveLength(1);
    expect(missing[0]?.success).toBe(false);
    expect(missing[0]?.error).toContain('未安装');
    expect(commands).toHaveLength(0);

    writePkg(root, 'demo-plugin', '1.0.0');
    const metaDir = join(root, 'demo-plugin');
    mkdirSync(metaDir, { recursive: true });
    writeFileSync(
      join(metaDir, '.plugin-install.json'),
      JSON.stringify({
        name: 'demo-plugin',
        version: '1.0.0',
        installedAt: 123,
      }),
      'utf-8'
    );

    const updated = await distributor.update('demo-plugin');
    expect(updated).toEqual([
      { name: 'demo-plugin', success: true, version: '2.0.0' },
    ]);
    const meta = JSON.parse(
      readFileSync(join(metaDir, '.plugin-install.json'), 'utf-8')
    );
    expect(meta.version).toBe('2.0.0');
    expect(meta.installedAt).toBe(123);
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
