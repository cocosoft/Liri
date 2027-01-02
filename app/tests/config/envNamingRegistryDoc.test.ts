/**
 * CFG-5：env 命名登记表文档与注册表一致性校验。
 *
 * 文档 `.trae/architecture/env-naming-registry.md` 由
 * `scripts/gen-env-naming-registry.ts` 从 `RUNTIME_CONFIG_DEFINITIONS` 生成；
 * 本测试执行 `--check`，注册表变更后未重新生成文档即失败。
 */
import { describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { join, resolve } from 'node:path';

const repoRoot = resolve(import.meta.dir, '../../..');

describe('env 命名登记表文档一致性', () => {
  test('env-naming-registry.md 与 RUNTIME_CONFIG_DEFINITIONS 一致', () => {
    const result = spawnSync(
      process.execPath,
      ['run', join(repoRoot, 'scripts/gen-env-naming-registry.ts'), '--check'],
      { cwd: repoRoot, encoding: 'utf-8' }
    );
    expect(result.status, result.stderr ?? '').toBe(0);
  });
});
