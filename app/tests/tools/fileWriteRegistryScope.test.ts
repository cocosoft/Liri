// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * 2026-12-13：`file_write` 的 **FileRegistry 登记范围**（产物区）回归锁。
 *
 * 背景（真机排查）：此前所有写入（含仓库源码、`%TEMP%`、校验探针）都会被登记到
 * `FileRegistry` ⇒ 落到 `knowledge/raw/inbound/tool_write/...`，知识暂存区被垃圾淹没。
 * 新口径：只有**产物区**内的写入才登记 —— `~/.pyapp/output` 与 `<data>/workspace/**`
 * （会话 / 任务工作区里的文件是用户交付物）。
 */
import { describe, expect, it } from 'bun:test';
import { isAbsolute, join } from 'node:path';
import { isArtifactOutputPath } from '@openliri/tool-workspace';

const IS_WIN = process.platform === 'win32';
const OUTPUT = IS_WIN
  ? 'C:\\Users\\csdnc\\.pyapp\\output'
  : '/home/csdnc/.pyapp/output';
const WORKSPACE = IS_WIN
  ? 'C:\\Users\\csdnc\\.pyapp\\data\\workspace'
  : '/home/csdnc/.pyapp/data/workspace';
const ROOTS = [OUTPUT, WORKSPACE];

describe('isArtifactOutputPath：只登记产物区', () => {
  it('输出目录内的文件 ⇒ 登记', () => {
    expect(isArtifactOutputPath(join(OUTPUT, 'report.html'), ROOTS)).toBe(true);
  });

  it('会话 / 任务工作区内的文件 ⇒ 登记', () => {
    expect(
      isArtifactOutputPath(
        join(WORKSPACE, 'sessions', 'session_abc', 'output', 'brief.md'),
        ROOTS
      )
    ).toBe(true);
    expect(
      isArtifactOutputPath(
        join(WORKSPACE, 'pdca_x', 'output', '_probe.txt'),
        ROOTS
      )
    ).toBe(true);
  });

  it('仓库源码 / 用户目录 / 临时目录 ⇒ 不登记', () => {
    const outside = IS_WIN
      ? [
          'E:\\PY\\Documents\\CODES\\PY_APP\\packages\\x.ts',
          'C:\\Users\\csdnc\\Desktop\\a.html',
          'C:\\Users\\csdnc\\AppData\\Local\\Temp\\_http_probe.txt',
        ]
      : [
          '/work/repo/packages/x.ts',
          '/home/csdnc/Desktop/a.html',
          '/tmp/_http_probe.txt',
        ];
    for (const p of outside) {
      expect(isArtifactOutputPath(p, ROOTS)).toBe(false);
    }
  });

  it('前缀碰撞不误判（output2 不属于 output）', () => {
    expect(isArtifactOutputPath(`${OUTPUT}2`, ROOTS)).toBe(false);
  });

  it('空路径 / 空根 ⇒ 不登记（不猜）', () => {
    expect(isArtifactOutputPath('', ROOTS)).toBe(false);
    expect(isArtifactOutputPath(join(OUTPUT, 'a.txt'), [])).toBe(false);
  });

  it('夹具自检：路径均为绝对路径（避免平台相关误判）', () => {
    expect(isAbsolute(OUTPUT)).toBe(true);
    expect(isAbsolute(WORKSPACE)).toBe(true);
  });
});
