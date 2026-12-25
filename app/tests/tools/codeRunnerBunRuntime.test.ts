/**
 * code_run 真实 Bun 运行时解析（Phase 0）
 *
 * 背景：编译产物下 `process.execPath` 是宿主应用 exe，不能当作 Bun 运行时
 * （`spawn(process.execPath, ['run', ...])` 等于再拉一份宿主应用）。
 * 便携包把真实运行时放在 `<exeDir>/runtime/bun[.exe]`，这里统一解析并 fail-closed。
 */
import { describe, expect, it } from 'bun:test';

import { resolveBunRuntime } from '@openliri/tool-code/CodeRunner/bunRuntime';

describe('resolveBunRuntime', () => {
  it('开发态（当前运行时是 bun）⇒ 直接使用 process.execPath', () => {
    const res = resolveBunRuntime({
      execPath: 'C:\\Users\\dev\\.bun\\bin\\bun.exe',
      platform: 'win32',
      env: {},
      isFile: (p) => p === 'C:\\Users\\dev\\.bun\\bin\\bun.exe',
    });
    expect(res.available).toBe(true);
    expect(res.path).toBe('C:\\Users\\dev\\.bun\\bin\\bun.exe');
    expect(res.source).toBe('current');
  });

  it('编译产物 ⇒ 优先使用 <exeDir>/runtime/bun[.exe] 便携运行时', () => {
    const res = resolveBunRuntime({
      execPath: 'C:\\Program Files\\Liri\\liri_terminal.exe',
      platform: 'win32',
      env: {},
      isFile: (p) =>
        p === 'C:\\Program Files\\Liri\\runtime\\bun.exe' ||
        p === 'C:\\Program Files\\Liri\\liri_terminal.exe',
    });
    expect(res.available).toBe(true);
    expect(res.path).toBe('C:\\Program Files\\Liri\\runtime\\bun.exe');
    expect(res.source).toBe('bundled');
  });

  it('编译产物且缺少便携运行时 ⇒ fail-closed（不回落宿主 exe）', () => {
    const res = resolveBunRuntime({
      execPath: 'C:\\Program Files\\Liri\\liri_terminal.exe',
      platform: 'win32',
      env: {},
      isFile: (p) => p === 'C:\\Program Files\\Liri\\liri_terminal.exe',
    });
    expect(res.available).toBe(false);
    expect(res.path).toBeUndefined();
    expect(res.reason).toContain('runtime');
  });

  it('显式环境变量覆盖优先；覆盖路径不存在 ⇒ fail-closed', () => {
    const ok = resolveBunRuntime({
      execPath: 'C:\\Program Files\\Liri\\liri_terminal.exe',
      platform: 'win32',
      env: { LIRI_BUN_RUNTIME: 'D:\\bun\\bun.exe' },
      isFile: (p) => p === 'D:\\bun\\bun.exe',
    });
    expect(ok.available).toBe(true);
    expect(ok.path).toBe('D:\\bun\\bun.exe');
    expect(ok.source).toBe('override');

    const bad = resolveBunRuntime({
      execPath: 'C:\\Program Files\\Liri\\liri_terminal.exe',
      platform: 'win32',
      env: { LIRI_BUN_RUNTIME: 'D:\\missing\\bun.exe' },
      isFile: () => false,
    });
    expect(bad.available).toBe(false);
    expect(bad.reason).toContain('LIRI_BUN_RUNTIME');
  });

  it('非 Windows 使用 runtime/bun', () => {
    const res = resolveBunRuntime({
      execPath: '/opt/liri/liri',
      platform: 'linux',
      env: {},
      isFile: (p) => p === '/opt/liri/runtime/bun' || p === '/opt/liri/liri',
    });
    expect(res.available).toBe(true);
    expect(res.path).toBe('/opt/liri/runtime/bun');
    expect(res.source).toBe('bundled');
  });
});
