/**
 * P1-6（2026-12-05）：「本工作区永久信任」作用域根验收。
 *
 * 判据（报告 §11.9）：
 * 1. 写入的作用域根 = 会话实际 cwd（缺失才退化为会话工作区根 / 进程 cwd）；
 * 2. 规则按该根匹配：项目会话命中，换成应用根 / 其他目录不命中。
 */
import { describe, expect, it } from 'bun:test';

import {
  PermissionBehavior,
  createPermissionRule,
  isRuleMatch,
} from '@openliri/infra/permission/types/PermissionRule';
import { resolveWorkspaceTrustRoot } from '@openliri/service/runtime/inboxApproval';

describe('P1-6：永久信任作用域根', () => {
  it('优先级：执行 cwd > 会话工作区根 > 进程 cwd', () => {
    const effectiveCwd = 'E:/work/projectA/src';
    const workspaceRoots = ['E:/work/projectA'];

    expect(resolveWorkspaceTrustRoot({ effectiveCwd, workspaceRoots })).toBe(
      effectiveCwd
    );
    expect(resolveWorkspaceTrustRoot({ workspaceRoots })).toBe(
      'E:/work/projectA'
    );
    expect(resolveWorkspaceTrustRoot({})).toBe(process.cwd());
  });

  it('规则只在写入时的工作区根下命中（命令原文匹配）', () => {
    const projectRoot = 'E:/work/projectA';
    const appRoot = 'E:/work/PY_APP';
    const rule = createPermissionRule({
      behavior: PermissionBehavior.ALLOW,
      toolName: 'bash',
      contentPattern: '^git status$',
      workspaceRoot: projectRoot,
    });

    const call = { command: 'git status' };

    expect(
      isRuleMatch(rule, 'bash', call, { workspaceRoots: [projectRoot] })
    ).toBe(true);
    // 旧缺陷：写入的是应用根 ⇒ 项目会话根永远不相等 ⇒ 永不再命中
    expect(isRuleMatch(rule, 'bash', call, { workspaceRoots: [appRoot] })).toBe(
      false
    );
    // 调用方未给根 ⇒ fail-closed
    expect(isRuleMatch(rule, 'bash', call, {})).toBe(false);
  });

  it('作用域根比较归一化（分隔符 / Windows 大小写）', () => {
    const rule = createPermissionRule({
      behavior: PermissionBehavior.ALLOW,
      toolName: 'bash',
      contentPattern: '^git status$',
      workspaceRoot: 'E:\\Work\\ProjectA',
    });

    expect(
      isRuleMatch(
        rule,
        'bash',
        { command: 'git status' },
        {
          workspaceRoots: ['e:/work/projecta/'],
        }
      )
    ).toBe(true);
  });
});
