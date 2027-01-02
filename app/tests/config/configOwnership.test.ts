/**
 * CFG-4：配置文件 / runtime key owner 登记 + RuntimeConfigSnapshot 单一来源守卫。
 *
 * 断言：
 * - 每类配置文件有唯一 kind、非空 owner/location/description；
 * - environmentProfile 登记为能力快照（非配置），workspace .liri 为 domain-local；
 * - 诊断可查询 runtime key 的 owner（未知 key 返回 undefined）；
 * - 生产代码中只有 ConfigManager 调用 setRuntimeConfigSnapshot（单一 config 来源）。
 */
import { describe, expect, test } from 'bun:test';
import { readFileSync, readdirSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import {
  CONFIG_FILE_OWNERS,
  getConfigFileOwner,
  getConfigOwnershipSnapshot,
  getRuntimeConfigKeyOwner,
  listConfigFileOwners,
} from '@openliri/infra/config';

function walkTs(dir: string): string[] {
  const out: string[] = [];
  const stack = [dir];
  while (stack.length > 0) {
    const current = stack.pop() as string;
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const abs = join(current, entry.name);
      if (entry.isDirectory()) {
        if (entry.name === 'node_modules' || entry.name === 'dist') continue;
        stack.push(abs);
      } else if (entry.name.endsWith('.ts') && !entry.name.endsWith('.d.ts')) {
        out.push(abs);
      }
    }
  }
  return out;
}

describe('Config ownership 登记（CFG-4）', () => {
  test('每类配置文件有唯一 kind 与完整 owner 元数据', () => {
    expect(CONFIG_FILE_OWNERS.length).toBeGreaterThanOrEqual(9);
    const kinds = new Set<string>();
    for (const entry of CONFIG_FILE_OWNERS) {
      expect(entry.kind.trim().length).toBeGreaterThan(0);
      expect(entry.owner.trim().length).toBeGreaterThan(0);
      expect(entry.location.trim().length).toBeGreaterThan(0);
      expect(entry.description.trim().length).toBeGreaterThan(0);
      expect([
        'config-source',
        'cli-diagnostic',
        'domain-local',
        'capability-snapshot',
      ]).toContain(entry.role);
      expect(kinds.has(entry.kind)).toBe(false);
      kinds.add(entry.kind);
      expect(getConfigFileOwner(entry.kind)).toBe(entry);
    }
    expect(listConfigFileOwners()).toEqual(CONFIG_FILE_OWNERS);
    expect(getConfigFileOwner('not-a-kind')).toBeUndefined();
  });

  test('environmentProfile 为能力快照（非配置）；workspace .liri 为 domain-local；全局配置为 config-source', () => {
    expect(getConfigFileOwner('environment-profile')?.role).toBe(
      'capability-snapshot'
    );
    expect(getConfigFileOwner('environment-profile')?.owner).toBe(
      'infra/environment'
    );
    expect(getConfigFileOwner('workspace-config')?.role).toBe('domain-local');
    expect(getConfigFileOwner('global-config')?.role).toBe('config-source');
    expect(getConfigFileOwner('config-layers')?.role).toBe('cli-diagnostic');
  });

  test('诊断可查询 runtime key 的 owner（已知 key / 未登记 key）', () => {
    expect(getRuntimeConfigKeyOwner('ai.anthropic.apiKey')).toEqual({
      key: 'ai.anthropic.apiKey',
      owner: 'ai',
      envVar: 'ANTHROPIC_API_KEY',
      secret: true,
    });
    expect(getRuntimeConfigKeyOwner('not.registered.key')).toBeUndefined();
    const snapshot = getConfigOwnershipSnapshot();
    expect(snapshot.files).toBe(CONFIG_FILE_OWNERS);
    expect(snapshot.runtimeKeys.length).toBeGreaterThanOrEqual(13);
    expect(
      snapshot.runtimeKeys.find((k) => k.key === 'ai.replicate.apiToken')
        ?.secret
    ).toBe(true);
    // 诊断快照不得含 secret 默认值/原始值
    expect(JSON.stringify(snapshot)).not.toContain('sk-');
  });

  test('RuntimeConfigSnapshot 只能由 ConfigManager 写入（单一 config 来源守卫）', () => {
    const repoRoot = resolve(import.meta.dir, '../../..');
    const configDir = join(repoRoot, 'packages/infra/src/config');
    const writers = walkTs(configDir)
      .filter(
        (file) =>
          !file.endsWith(
            join(
              'packages',
              'infra',
              'src',
              'config',
              'RuntimeConfigSnapshot.ts'
            )
          )
      )
      .filter((file) => {
        const rel = relative(repoRoot, file).replace(/\\/g, '/');
        if (rel === 'packages/infra/src/config/RuntimeConfigSnapshot.ts')
          return false;
        return /setRuntimeConfigSnapshot\s*\(/.test(
          readFileSync(file, 'utf-8')
        );
      })
      .map((file) => relative(repoRoot, file).replace(/\\/g, '/'));
    expect(writers).toEqual(['packages/infra/src/config/ConfigManager.ts']);

    const appWriters = walkTs(join(repoRoot, 'app/src'))
      .filter((file) =>
        /setRuntimeConfigSnapshot\s*\(/.test(readFileSync(file, 'utf-8'))
      )
      .map((file) => relative(repoRoot, file).replace(/\\/g, '/'));
    expect(appWriters).toEqual([]);
  });
});
