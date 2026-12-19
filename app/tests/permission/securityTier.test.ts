// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * 2026-12-19：默认安全三档 preset 的单一映射（P0 默认安全清单）。
 *
 * 口径：
 *  - `workspace`（仅工作区）⇒ auto-local + default + standard；
 *  - `ask`（需确认）⇒ ask + plan + standard；
 *  - `full`（全开）⇒ ask + bypass + full，但沙箱总开关仍开、硬 deny 不越界；
 *  - 非法档位必须被白名单拒绝（不静默回退）。
 */
import { afterAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  SECURITY_TIERS,
  isSecurityTier,
  resolveSecurityTier,
} from '@openliri/infra/permission';
import { PermissionMode } from '@openliri/infra/permission';
import { PermissionManager } from '@openliri/infra/permission/PermissionManager';
import {
  PermissionBehavior,
  createPermissionRule,
} from '@openliri/infra/permission/types/PermissionRule';
import { createPermissionContext } from '@openliri/infra/permission/types/PermissionContext';
import type { PermissionContext } from '@openliri/infra/permission/types/PermissionContext';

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

describe('resolveSecurityTier：三档唯一映射', () => {
  test('取值域固定为 workspace / ask / full', () => {
    expect([...SECURITY_TIERS]).toEqual(['workspace', 'ask', 'full']);
  });

  test('workspace（仅工作区）⇒ auto-local + default + standard', () => {
    expect(resolveSecurityTier('workspace')).toEqual({
      tier: 'workspace',
      approvalMode: 'auto-local',
      permissionMode: 'default',
      sandboxEnabled: true,
      permissionLevel: 'standard',
    });
  });

  test('ask（需确认）⇒ ask + plan + standard', () => {
    expect(resolveSecurityTier('ask')).toEqual({
      tier: 'ask',
      approvalMode: 'ask',
      permissionMode: 'plan',
      sandboxEnabled: true,
      permissionLevel: 'standard',
    });
  });

  test('full（全开）⇒ bypass + full，但沙箱总开关不关闭', () => {
    expect(resolveSecurityTier('full')).toEqual({
      tier: 'full',
      approvalMode: 'ask',
      permissionMode: 'bypass',
      sandboxEnabled: true,
      permissionLevel: 'full',
    });
  });

  test('非法值被白名单拒绝（不静默回退到某档）', () => {
    for (const raw of ['', 'default', 'auto-local', 'WORKSPACE', null, 1, {}]) {
      expect(isSecurityTier(raw)).toBe(false);
    }
    for (const tier of SECURITY_TIERS) {
      expect(isSecurityTier(tier)).toBe(true);
    }
  });
});

describe('full 档的 bypass 不越过硬 deny（复用现有判定链）', () => {
  test('deny 规则在 BYPASS 下仍为 deny', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'perm-tier-test-'));
    tmpDirs.push(dir);
    const ruleFile = join(dir, 'tool_rules.json');
    writeFileSync(ruleFile, '[]');
    const pm = new PermissionManager();
    pm.getRuleManager().setRuleSource(ruleFile);
    pm.resetRules();
    pm.getRuleManager().addRule(
      createPermissionRule({
        behavior: PermissionBehavior.DENY,
        toolName: 'bash',
      })
    );

    const preset = resolveSecurityTier('full');
    const input = { command: 'echo hello' };
    const decision = await pm.checkPermission(
      'bash',
      input,
      createPermissionContext({
        toolName: 'bash',
        input,
        permissionMode: PermissionMode.BYPASS,
        sessionId: 'security-tier-test',
      }) as PermissionContext
    );
    expect(preset.permissionMode).toBe('bypass');
    expect(decision.type).toBe('deny');
  });
});
