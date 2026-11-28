// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * `CommandRegistry` 的 Windows 内建覆盖（S8-c-1，2026-11-28）。
 *
 * 背景（11-26 盘点 §7.4）：登记表只覆盖 POSIX 风格命令 ⇒ `dir` / `copy` / `cmd` 等
 * 一律落 `unknown`，导致「已登记」无法作为"沙箱可覆盖 ⇒ 免审批"的前置判据
 * （直接套用会让 Windows 写命令每次弹卡）。
 *
 * 本案只钉**语义分类**（零行为变更）：
 * - 只读/会话内命令 ⇒ `safe`；
 * - 删除 / 解释器 / 权限 / 服务 / 下载类 ⇒ `needs-confirmation`（保守）；
 * - 真正未登记的名字仍 `unknown`（后续 S8-c-2 据此要求弹卡）。
 */

import { describe, expect, it } from 'bun:test';
import { classifyCommand } from '../../../packages/infra/src/security/bash/CommandRegistry';

describe('CommandRegistry：Windows 内建覆盖（S8-c-1）', () => {
  it('只读/会话内命令 ⇒ safe（不再落 unknown）', () => {
    for (const name of [
      'dir',
      'cls',
      'where',
      'findstr',
      'tasklist',
      'copy',
      'move',
      'ren',
      'md',
      'pushd',
      'popd',
      'set',
    ]) {
      expect(classifyCommand(name)).toBe('safe');
    }
  });

  it('删除 / 解释器 / 权限 / 服务 / 下载类 ⇒ needs-confirmation（保守）', () => {
    for (const name of [
      'del',
      'erase',
      'rd',
      'cmd',
      'powershell',
      'pwsh',
      'reg',
      'sc',
      'net',
      'wmic',
      'schtasks',
      'icacls',
      'takeown',
      'taskkill',
      'robocopy',
      'certutil',
      'bitsadmin',
      'mshta',
    ]) {
      expect(classifyCommand(name)).toBe('needs-confirmation');
    }
  });

  it('负向：真正未登记的名字仍 unknown（S8-c-2 的判据基础）', () => {
    expect(classifyCommand('liri-brand-new-tool')).toBe('unknown');
    // 相对路径脚本取 basename 后仍未登记 ⇒ unknown（缺省即"不视为已登记"）
    expect(classifyCommand('./deploy.sh')).toBe('unknown');
  });

  it('危险表优先：磁盘破坏类仍 dangerous', () => {
    expect(classifyCommand('mkfs')).toBe('dangerous');
    expect(classifyCommand('dd')).toBe('dangerous');
  });
});
