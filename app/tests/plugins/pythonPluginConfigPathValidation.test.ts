/**
 * Python 插件 entry.python 路径边界回归（issue #2266）。
 */
import { afterEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { resolvePythonPluginConfig } from '@openliri/plugins/install/PythonPluginInstaller';

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // 清理失败不影响断言
    }
  }
});

describe('resolvePythonPluginConfig 路径校验（issue #2266）', () => {
  it('拒绝越出插件目录/不存在的 entry.python，合法脚本返回配置', () => {
    const dir = mkdtempSync(join(tmpdir(), 'py-plugin-path-'));
    dirs.push(dir);
    writeFileSync(join(dir, 'main.py'), 'print(1)\n');
    const writeManifest = (python: string) =>
      writeFileSync(
        join(dir, 'plugin.json'),
        JSON.stringify({
          id: 'p',
          name: 'P',
          type: 'python',
          entry: { python },
        })
      );

    writeManifest('../../evil.py');
    expect(resolvePythonPluginConfig(dir)).toBeNull();
    writeManifest('missing.py');
    expect(resolvePythonPluginConfig(dir)).toBeNull();
    writeManifest('main.py');
    const cfg = resolvePythonPluginConfig(dir);
    expect(cfg?.workerScript).toBe(join(dir, 'main.py'));
  });
});
