// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * dev-watch 文件变更判定（2026-12-03）。
 *
 * 锁定：只重启运行时会加载的源码/配置；依赖、构建产物、测试、文档与隐藏目录不触发。
 */
import { describe, expect, it } from 'bun:test';

import { shouldRestartForWatchPath } from '../../scripts/dev-watch-policy';

describe('shouldRestartForWatchPath', () => {
  it('app / packages 源码与配置 ⇒ 重启', () => {
    expect(shouldRestartForWatchPath('E:/repo/app/src/main.ts')).toBe(true);
    expect(
      shouldRestartForWatchPath('E:/repo/packages/dream/src/dream/a.ts')
    ).toBe(true);
    expect(shouldRestartForWatchPath('app/src/a.tsx')).toBe(true);
    expect(shouldRestartForWatchPath('app/src/config.json')).toBe(true);
    expect(shouldRestartForWatchPath('app/src/a.yaml')).toBe(true);
  });

  it('Windows 反斜杠同样生效', () => {
    expect(
      shouldRestartForWatchPath('E:\\repo\\app\\src\\bootstrap\\x.ts')
    ).toBe(true);
  });

  it('依赖 / 构建产物 / 测试 / 隐藏目录 ⇒ 不重启', () => {
    expect(shouldRestartForWatchPath('app/node_modules/a/index.js')).toBe(
      false
    );
    expect(shouldRestartForWatchPath('packages/a/dist/x.js')).toBe(false);
    expect(shouldRestartForWatchPath('app/tests/x.ts')).toBe(false);
    expect(shouldRestartForWatchPath('.trae/rules/x.ts')).toBe(false);
    expect(shouldRestartForWatchPath('app/src/a.log')).toBe(false);
    expect(shouldRestartForWatchPath('app/src/a.tmp')).toBe(false);
  });

  it('非受支持扩展名 / 无扩展名 / 空路径 ⇒ 不重启', () => {
    expect(shouldRestartForWatchPath('README.md')).toBe(false);
    expect(shouldRestartForWatchPath('app/src/Makefile')).toBe(false);
    expect(shouldRestartForWatchPath('')).toBe(false);
  });
});
