// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * bash 发卡前可执行性预检（Q1，2026-11-30）
 *
 * 真机 `session_mx1oo7p87e3cdfc741`：`for` 命令被工具级审批发卡 → 用户批准 → 重放仍被
 * 白名单硬拦截。本用例锁两件事：
 * ① 注定被硬拦截的写法（`for` / `if` / 壳包裹 PowerShell）⇒ 预检返回拦截；
 * ② 正常命令 ⇒ 预检放行（`null`），不得误伤。
 */
import { describe, expect, it } from 'bun:test';

import {
  previewBashApproval,
  previewBashApprovalBlock,
} from '../../src/tools/bash/approvalPreview.js';

describe('previewBashApproval：注定被硬拦截的命令', () => {
  it('cmd 批处理 for（真机事故命令）⇒ 拦截并点名 for', () => {
    const block = previewBashApproval({
      command: 'for %d in (app packages) do @echo %d',
    });
    expect(block).not.toBeNull();
    expect(block?.message).toContain('不在允许列表中');
    expect(block?.message).toContain('for');
    expect(block?.failureKind).toBe('safety_blocked');
  });

  it('cmd if/else 复合语句 ⇒ 拦截', () => {
    const block = previewBashApproval({
      command: 'if exist "C:\\tmp" (echo YES) else (echo NO)',
    });
    expect(block).not.toBeNull();
    expect(block?.failureKind).toBe('safety_blocked');
  });

  it('壳包裹 PowerShell ⇒ 拦截并给出直写建议', () => {
    const block = previewBashApprovalBlock({
      command: 'cmd /c powershell -Command "Remove-Item -Recurse -Force C:\\x"',
    });
    expect(block).not.toBeNull();
    expect(String(block?.data ?? '')).toContain('禁止用壳包裹 PowerShell');
  });
});

describe('previewBashApproval：可执行命令不得误伤', () => {
  it('白名单命令（git status）⇒ null', () => {
    expect(previewBashApproval({ command: 'git status' })).toBeNull();
  });

  it('无 command / 空白 ⇒ null（不建卡也不拦截）', () => {
    expect(previewBashApproval({})).toBeNull();
    expect(previewBashApproval({ command: '   ' })).toBeNull();
  });
});

describe('注册表接线', () => {
  it('BashTool 模块加载即注册预检（执行层按工具名查表，不直连工具子目录）', async () => {
    const { getApprovalPreview } =
      await import('../../src/tools/approvalPreviewRegistry.js');
    await import('../../src/tools/bash/BashTool.js');

    const preview = getApprovalPreview('bash');
    expect(typeof preview).toBe('function');
    expect(preview?.({ command: 'for %d in (a) do @echo %d' })).not.toBeNull();
    expect(preview?.({ command: 'git status' })).toBeNull();
  });
});
