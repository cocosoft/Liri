// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * S7-c（2026-11-29）：治理判定 → 权限层 `PermissionContext` 的投影守卫。
 *
 * 动机：`GovernanceManager.canExecute` / `executeGovernanceCheck` 原调用
 * `checkPermission(tool, input)` **不传上下文** ⇒ 权限层回落进程默认档
 * （`PERMISSION_MODE`），而不是会话档（`dontAsk` / `bypass` / `plan`），
 * 也丢失 `toolCallId` / `sessionId` 的审批与审计关联。
 */

import { describe, expect, it } from 'bun:test';
import { buildGovernancePermissionContext } from '@modules/governance/managers/GovernanceManager';

describe('S7-c：治理判定的权限上下文投影', () => {
  it('携带会话档位 / 会话 id / 调用 id 与工具输入', () => {
    const ctx = buildGovernancePermissionContext({
      toolUseId: 'toolu_1',
      toolName: 'BashTool',
      input: { command: 'ls' },
      permissionMode: 'dontAsk',
      sessionId: 'sess-1',
    });

    expect(ctx).toEqual({
      toolName: 'BashTool',
      input: { command: 'ls' },
      toolCallId: 'toolu_1',
      sessionId: 'sess-1',
      permissionMode: 'dontAsk',
    });
  });

  it('缺省 sessionId ⇒ 不写该键（权限层按缺省处理，不伪造默认会话）', () => {
    const ctx = buildGovernancePermissionContext({
      toolUseId: 'toolu_2',
      toolName: 'Read',
      input: {},
      permissionMode: 'default',
    });

    expect('sessionId' in ctx).toBe(true);
    expect(ctx.sessionId).toBeUndefined();
    expect(ctx.toolCallId).toBe('toolu_2');
  });
});
