// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * 权限闸门「发卡前可执行性预检」（Q1，2026-11-30）
 *
 * 契约：钩子返回非 `null` ⇒ **不进入权限判定**（不建卡、不建收件箱项），直接返回拦截结果；
 * 钩子返回 `null` / 未注入 ⇒ 行为与既有完全一致。
 */
import { afterEach, describe, expect, it, spyOn } from 'bun:test';

import * as permission from '@openliri/infra/permission';
import type { ToolPermissionPort } from '@openliri/infra/permission';
import {
  applyToolPermissionGate,
  type ToolPermissionGateDeps,
} from '../../src/chat/services/permissionGate.js';

const spies: Array<{ mockRestore: () => void }> = [];

function stubAuthorize(outcome: unknown) {
  const s = spyOn(permission, 'authorizeToolCall').mockResolvedValue(
    outcome as never
  );
  spies.push(s as unknown as { mockRestore: () => void });
  return s as unknown as { mock: { calls: unknown[][] } };
}

afterEach(() => {
  for (const s of spies.splice(0, spies.length)) s.mockRestore();
});

function makeDeps(
  overrides: Partial<ToolPermissionGateDeps> = {}
): ToolPermissionGateDeps {
  return {
    getPermissionManager: () =>
      ({
        checkPermissionForTool: async () => ({ allowed: true }),
      }) as unknown as ToolPermissionPort,
    resolveRegisteredTool: () => undefined,
    getSessionApprovalMode: () => 'ask',
    getSessionPermissionMode: () => undefined,
    getSessionWorkspacePath: () => '/ws',
    getSessionWorkspaceRoots: () => [],
    getSessionAutonomy: () => 'interactive',
    isCommandApproved: async () => false,
    workspaceRootsHint: () => '',
    resolveNonIdempotentRetryReason: () => undefined,
    resolveIntentText: () => undefined,
    awaitingApprovalStatus: 'awaiting_approval',
    ...overrides,
  };
}

const bashCall = { id: 'call-bash-1', name: 'bash', sessionId: 'sess-1' };

describe('applyToolPermissionGate：发卡前预检', () => {
  it('预检为硬拦截 ⇒ 不进权限判定、不发卡，直接回拦截结果', async () => {
    const authorize = stubAuthorize({ allowed: false, kind: 'ask' });

    const outcome = await applyToolPermissionGate({
      toolCall: bashCall,
      args: { command: 'for %d in (a) do @echo %d' },
      deps: makeDeps({
        previewApprovalBlock: () => ({
          message: '安全检查: 命令 "for" 不在允许列表中',
          failureKind: 'safety_blocked',
        }),
      }),
    });

    // 关键：根本没有进入权限判定 ⇒ 不会有审批卡/收件箱项
    expect(authorize.mock.calls.length).toBe(0);
    expect(outcome.result?.error).toContain('不在允许列表中');
    expect(outcome.result?.result).toContain('不在允许列表中');
    expect(outcome.result?.failureKind).toBe('safety_blocked');
    expect(outcome.result?.toolName).toBe('bash');
  });

  it('预检放行（null）⇒ 照旧进入权限判定', async () => {
    const authorize = stubAuthorize({ allowed: true });

    const outcome = await applyToolPermissionGate({
      toolCall: bashCall,
      args: { command: 'git status' },
      deps: makeDeps({ previewApprovalBlock: () => null }),
    });

    expect(authorize.mock.calls.length).toBe(1);
    expect(outcome.result).toBeNull();
  });

  it('未注入钩子 ⇒ 行为不变（照旧进入权限判定）', async () => {
    const authorize = stubAuthorize({ allowed: true });

    const outcome = await applyToolPermissionGate({
      toolCall: bashCall,
      args: { command: 'git status' },
      deps: makeDeps(),
    });

    expect(authorize.mock.calls.length).toBe(1);
    expect(outcome.result).toBeNull();
  });
});
