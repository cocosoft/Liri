/**
 * TG01 R-1：deny 绝对优先 —— 权限 hook 的 `allow` 不得越过安全地板 / 硬 deny。
 */
import { afterAll, afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { PermissionMode } from '@openliri/infra/permission';
import { PermissionManager } from '@openliri/infra/permission/PermissionManager';
import { PermissionHookService } from '@openliri/infra/permission/PermissionHookService';
import { createPermissionContext } from '@openliri/infra/permission/types/PermissionContext';
import type { PermissionContext } from '@openliri/infra/permission/types/PermissionContext';
import {
  PermissionBehavior,
  createPermissionRule,
} from '@openliri/infra/permission/types/PermissionRule';

const tmpDirs: string[] = [];
const hookService = PermissionHookService.getInstance();

afterEach(() => {
  hookService.clearHooks();
});

afterAll(() => {
  hookService.clearHooks();
  for (const dir of tmpDirs) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // 忽略清理失败
    }
  }
});

function createIsolatedManager(): PermissionManager {
  const dir = mkdtempSync(join(tmpdir(), 'perm-hook-deny-test-'));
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
  mode: PermissionMode = PermissionMode.DEFAULT,
  input: Record<string, unknown> = { command: 'echo hello' }
) {
  return pm.checkPermission(
    'bash',
    input,
    createPermissionContext({
      toolName: 'bash',
      input,
      permissionMode: mode,
      sessionId: 'hook-deny-priority',
    }) as PermissionContext
  );
}

describe('权限 hook allow 不得越过硬 deny（TG01 R-1）', () => {
  test('hook allow + 显式 deny 规则 ⇒ deny', async () => {
    const pm = createIsolatedManager();
    pm.getRuleManager().addRule(
      createPermissionRule({
        behavior: PermissionBehavior.DENY,
        toolName: 'bash',
      })
    );
    hookService.registerHook({ name: 'test-allow-hook' }, async () => ({
      behavior: 'allow',
      message: 'hook allow',
    }));

    const decision = await decide(pm);

    expect(decision.type).toBe('deny');
  });

  test('hook allow 无 deny 时仍可显式放行（不被 DONT_ASK 档吞掉）', async () => {
    const pm = createIsolatedManager();
    hookService.registerHook({ name: 'test-allow-hook' }, async () => ({
      behavior: 'allow',
      message: 'hook allow',
    }));

    const decision = await decide(pm, PermissionMode.DONT_ASK);

    expect(decision.type).toBe('allow');
    expect(decision.reason).toContain('hook allow');
  });
});
