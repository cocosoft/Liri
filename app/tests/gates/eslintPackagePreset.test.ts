/**
 * P1-3 切片 1（issue #1095）：ESLint 包配置共享预设守卫。
 *
 * 锁两件事：
 * - 46 份包/脚本配置均通过 `eslint.package-preset.js` 生成，不再内联复制规则字典；
 * - 共享预设文件仍是唯一规则定义点（prettier / TS 规则等只在此处出现）。
 */
import { describe, expect, it } from 'bun:test';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const APP_DIR = join(import.meta.dir, '..', '..');
const CONFIG_FILES = readdirSync(APP_DIR)
  .filter(
    (f) =>
      /^eslint\..*\.config\.js$/.test(f) &&
      f !== 'eslint.packages.config.js' &&
      f !== 'eslint.config.js'
  )
  .sort();

describe('ESLint 共享预设（P1-3）', () => {
  it('46 份包/脚本配置全部通过共享预设生成，不内联规则字典', () => {
    expect(CONFIG_FILES.length).toBe(46);
    for (const file of CONFIG_FILES) {
      const text = readFileSync(join(APP_DIR, file), 'utf-8');
      expect(text).toContain("from './eslint.package-preset.js'");
      expect(text).not.toContain("'prettier/prettier'");
      expect(text).not.toContain('@typescript-eslint/parser');
    }
  });

  it('共享预设仍是唯一规则定义点', () => {
    const preset = readFileSync(
      join(APP_DIR, 'eslint.package-preset.js'),
      'utf-8'
    );
    expect(preset).toContain("'prettier/prettier'");
    expect(preset).toContain("'@typescript-eslint/no-explicit-any'");
    expect(preset).toContain("'@typescript-eslint/no-unused-vars'");
    expect(preset).toContain('createPackageEslintConfig');
    expect(preset).toContain('createScriptsEslintConfig');
  });
});
