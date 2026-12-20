// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * #41：`security:demo` 回归测试（退出码 / 四节输出 / 7+1 语料计数）。
 */
import { describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';

const SCRIPT = join(import.meta.dir, '../../scripts/security-demo.ts');
const APP_DIR = join(import.meta.dir, '../..');

describe('security:demo 回归', () => {
  test('退出码 0，输出四节标题与 7 攻击 + 8 条语料汇总', () => {
    const res = spawnSync(process.execPath, [SCRIPT], {
      cwd: APP_DIR,
      encoding: 'utf-8',
      timeout: 120_000,
    });
    const out = String(res.stdout ?? '');
    expect(res.status).toBe(0);
    expect(out).toContain('一、三档 preset 映射');
    expect(out).toContain('二、同一组操作 × 三档 权限层决策');
    expect(out).toContain('三、执行层 bash 硬门');
    expect(out).toContain('四、间接提示注入评测语料');
    expect(out).toContain('7 攻击变体 + 1 良性对照');
    expect(out).toContain('8 条安全评测语料');
    expect(out).toContain('结果：全部符合预期');
  });
});
