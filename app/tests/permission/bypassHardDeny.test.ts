/**
 * Q1（2026-11-28）：`bypass` 档**不得越过硬 deny**。
 *
 * 修复前：`handleBypassPermissions` 无条件 allow（只查受保护路径与 killswitch），
 * 用户显式 deny 规则 / 命令黑名单 / 内容指纹 deny 被整档绕过。
 *
 * 现口径（用户裁定"建议不允许"）：bypass 仍忽略 **ask**（不打断），
 * 但 deny 规则 / RBAC deny / 命令黑名单 / 内容指纹 deny 一律生效。
 */
import { afterAll, describe, expect, spyOn, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { PermissionMode } from '@openliri/infra/permission';
import { PermissionManager } from '@openliri/infra/permission/PermissionManager';
import * as checkerModule from '@openliri/infra/permission/PermissionChecker';
import {
  PermissionBehavior,
  createPermissionRule,
} from '@openliri/infra/permission/types/PermissionRule';
import { createPermissionContext } from '@openliri/infra/permission/types/PermissionContext';
import type { PermissionContext } from '@openliri/infra/permission/types/PermissionContext';
import { createDenyDecision } from '@openliri/infra/permission/types/PermissionDecision';

const tmpDirs: string[] = [];

afterAll(() => {
  for (const dir of tmpDirs) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // 忽略清理失败
    }
  }
});

function createIsolatedManager(): PermissionManager {
  const dir = mkdtempSync(join(tmpdir(), 'perm-bypass-test-'));
  tmpDirs.push(dir);
  const ruleFile = join(dir, 'tool_rules.json');
  writeFileSync(ruleFile, '[]');
  const pm = new PermissionManager();
  pm.getRuleManager().setRuleSource(ruleFile);
  pm.resetRules();
  return pm;
}

function decide(
  pm: PermissionManager,
  input: Record<string, unknown> = { command: 'echo hello' }
) {
  return pm.checkPermission(
    'bash',
    input,
    createPermissionContext({
      toolName: 'bash',
      input,
      permissionMode: PermissionMode.BYPASS,
      sessionId: 'q1',
    }) as PermissionContext
  );
}

describe('Q1：bypass 不再越过硬 deny', () => {
  test('工具级 deny 规则 ⇒ deny', async () => {
    const pm = createIsolatedManager();
    pm.getRuleManager().addRule(
      createPermissionRule({
        behavior: PermissionBehavior.DENY,
        toolName: 'bash',
      })
    );
    expect((await decide(pm)).type).toBe('deny');
  });

  test('命令黑名单 ⇒ deny（不再无条件放行）', async () => {
    const spy = spyOn(checkerModule, 'checkCommandCustomRules').mockReturnValue(
      createDenyDecision('命令命中自定义黑名单')
    );
    try {
      expect((await decide(createIsolatedManager())).type).toBe('deny');
    } finally {
      spy.mockRestore();
    }
  });

  test('内容 / 指纹级 deny 规则 ⇒ deny', async () => {
    const pm = createIsolatedManager();
    pm.getRuleManager().addRule(
      createPermissionRule({
        behavior: PermissionBehavior.DENY,
        toolName: 'bash',
        contentPattern: 'rm -rf',
      })
    );
    expect((await decide(pm, { command: 'rm -rf /tmp/probe' })).type).toBe(
      'deny'
    );
    // 不匹配的调用仍然放行（bypass 的"不打断"语义保留）
    expect((await decide(pm, { command: 'echo hello' })).type).toBe('allow');
  });

  test('ask 规则在 bypass 档仍被忽略（不打断）', async () => {
    const pm = createIsolatedManager();
    pm.getRuleManager().addRule(
      createPermissionRule({
        behavior: PermissionBehavior.ASK,
        toolName: 'bash',
      })
    );
    expect((await decide(pm)).type).toBe('allow');
  });

  test('allow 规则 / 无规则 ⇒ allow（既有语义不变）', async () => {
    const pm = createIsolatedManager();
    pm.getRuleManager().addRule(
      createPermissionRule({
        behavior: PermissionBehavior.ALLOW,
        toolName: 'bash',
      })
    );
    expect((await decide(pm)).type).toBe('allow');
    expect((await decide(createIsolatedManager())).type).toBe('allow');
  });
});
