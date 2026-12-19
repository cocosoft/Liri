// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * 2026-12-19：`bun run setup` 准备脚本的纯逻辑守卫。
 */
import { afterAll, describe, expect, test } from 'bun:test';
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { ensureEnvFile, isSupportedBunVersion } from '../../scripts/setup';

const tempDirs: string[] = [];

afterAll(() => {
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

function makeAppDir(withExample: boolean): string {
  const dir = mkdtempSync(join(tmpdir(), 'liri-setup-test-'));
  tempDirs.push(dir);
  if (withExample) {
    writeFileSync(join(dir, '.env.example'), 'DEEPSEEK_API_KEY=\n', 'utf-8');
  }
  return dir;
}

describe('setup 脚本：版本与 .env 准备', () => {
  test('Bun 版本必须 >= 1.0', () => {
    expect(isSupportedBunVersion('1.0.0')).toBe(true);
    expect(isSupportedBunVersion('1.4.4')).toBe(true);
    expect(isSupportedBunVersion('2.0.0')).toBe(true);
    expect(isSupportedBunVersion('0.9.9')).toBe(false);
    expect(isSupportedBunVersion(undefined)).toBe(false);
    expect(isSupportedBunVersion('invalid')).toBe(false);
  });

  test('.env 缺失时从模板创建；已存在时不覆盖', () => {
    const dir = makeAppDir(true);
    expect(ensureEnvFile(dir)).toBe('created');
    const createdPath = join(dir, '.env');
    expect(existsSync(createdPath)).toBe(true);
    expect(readFileSync(createdPath, 'utf-8')).toBe('DEEPSEEK_API_KEY=\n');

    writeFileSync(createdPath, 'DEEPSEEK_API_KEY=sk-custom\n', 'utf-8');
    expect(ensureEnvFile(dir)).toBe('exists');
    expect(readFileSync(createdPath, 'utf-8')).toBe(
      'DEEPSEEK_API_KEY=sk-custom\n'
    );
  });

  test('缺少 .env.example 时抛出可读错误（不静默）', () => {
    const dir = makeAppDir(false);
    expect(() => ensureEnvFile(dir)).toThrow('缺少 .env.example');
  });
});
