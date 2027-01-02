/**
 * 稀疏 config.json（只持久化非默认键）下，mutateConfigFile 的哈希预检必须按文件键集合
 * 裁剪内存配置；否则内存默认值键导致 hash 恒不匹配，写入冲突永远失败。
 */
import { afterAll, describe, expect, test } from 'bun:test';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { ConfigManager } from '@openliri/infra/config';

const workDir = mkdtempSync(join(tmpdir(), 'cfg-sparse-mutate-'));

afterAll(() => {
  rmSync(workDir, { recursive: true, force: true });
});

describe('ConfigManager.mutateConfigFile 稀疏配置哈希预检', () => {
  test('磁盘仅有部分顶层键时仍可连续写入（不抛 ConfigMutationConflictError）', () => {
    const configPath = join(workDir, 'nested', 'config.json');
    mkdirSync(dirname(configPath), { recursive: true });
    writeFileSync(configPath, JSON.stringify({ theme: 'system' }), 'utf-8');

    const manager = new ConfigManager(configPath);
    manager.enableConfigs();

    expect(() =>
      manager.mutateConfigFile((draft) => {
        draft.features = {
          ...(draft.features ?? {}),
          showExpandedTodos: true,
        };
      })
    ).not.toThrow();

    const afterFirst = JSON.parse(readFileSync(configPath, 'utf-8')) as Record<
      string,
      unknown
    >;
    expect(afterFirst.theme).toBe('system');
    expect(afterFirst.features).toMatchObject({ showExpandedTodos: true });

    // 第二次 mutate：configHash 是完整内存快照，预检仍必须按文件键子集比较
    expect(() =>
      manager.mutateConfigFile((draft) => {
        draft.theme = 'light';
      })
    ).not.toThrow();
    const afterSecond = JSON.parse(readFileSync(configPath, 'utf-8')) as Record<
      string,
      unknown
    >;
    expect(afterSecond.theme).toBe('light');
  });
});
