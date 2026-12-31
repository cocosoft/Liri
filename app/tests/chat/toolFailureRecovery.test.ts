// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * 失败归因与恢复动作（P2-3，2026-12-21）
 *
 * 契约：
 * - 既有失败分类映射到统一 ToolFailureClass；
 * - 每类失败给出结构化 nextStep 与可行动文案（不含“请调整后续方案”式空话）；
 * - 落盘 failureKind 只接受既有 ToolFailureKind 枚举，非法值降级/剔除。
 */

import { describe, expect, test } from 'bun:test';
import {
  buildRecoveryAction,
  classifyToolFailure,
  resolvePersistedFailureKind,
} from '../../src/chat/services/toolFailureText';

describe('classifyToolFailure', () => {
  test('既有 failureKind 映射到统一类别', () => {
    expect(classifyToolFailure({ failureKind: 'not_found' })).toBe('not_found');
    expect(classifyToolFailure({ failureKind: 'aborted' })).toBe('aborted');
    expect(classifyToolFailure({ failureKind: 'permission_denied' })).toBe(
      'permission_denied'
    );
    expect(
      classifyToolFailure({ failureKind: 'workspace_escape_pending_approval' })
    ).toBe('permission_denied');
    expect(classifyToolFailure({ failureKind: 'safety_blocked' })).toBe(
      'sandbox_denied'
    );
    expect(classifyToolFailure({ failureKind: 'env_unavailable' })).toBe(
      'env_unavailable'
    );
    expect(classifyToolFailure({ failureKind: 'unknown_kind' })).toBe(
      'tool_error'
    );
    expect(classifyToolFailure({ failureKind: 'workspace_escape' })).toBe(
      'permission_denied'
    );
    expect(
      classifyToolFailure({ failureKind: 'sandbox_integrity_blocked' })
    ).toBe('sandbox_denied');
    expect(classifyToolFailure({ failureKind: 'sandbox_write_denied' })).toBe(
      'sandbox_denied'
    );
  });

  test('无 failureKind 但带错误文本 ⇒ tool_error；无错误 ⇒ tool_error（保守）', () => {
    expect(classifyToolFailure({ error: 'boom' })).toBe('tool_error');
    expect(classifyToolFailure({ status: 'error' })).toBe('tool_error');
  });
});

describe('buildRecoveryAction', () => {
  test('每类失败都有结构化 nextStep 与可行动文案，且不出现空洞套话', () => {
    const cases = [
      ['not_found', 'change_tool'],
      ['aborted', 'converge'],
      ['permission_denied', 'request_approval'],
      ['sandbox_denied', 'change_tool'],
      ['env_unavailable', 'ask_user'],
      ['tool_error', 'retry'],
    ] as const;
    for (const [failureClass, expectedNextStep] of cases) {
      const action = buildRecoveryAction(failureClass, {
        toolName: 'powershell',
      });
      expect(action.nextStep).toBe(expectedNextStep);
      expect(action.message.length).toBeGreaterThan(0);
      expect(action.message).not.toContain('请调整后续方案');
    }
  });

  test('恢复文案包含工具名或可执行指引', () => {
    const permission = buildRecoveryAction('permission_denied', {
      toolName: 'powershell',
    });
    expect(permission.message).toContain('powershell');
    expect(permission.message).toContain('批准');

    const sandbox = buildRecoveryAction('sandbox_denied', {
      toolName: 'powershell',
    });
    expect(sandbox.message).toContain('沙箱');
  });
});

describe('resolvePersistedFailureKind', () => {
  test('合法枚举保留；非法值有错误降级 tool_error，无错误返回 undefined', () => {
    expect(resolvePersistedFailureKind('safety_blocked', true)).toBe(
      'safety_blocked'
    );
    expect(resolvePersistedFailureKind('bogus', true)).toBe('tool_error');
    expect(resolvePersistedFailureKind('bogus', false)).toBeUndefined();
    expect(resolvePersistedFailureKind(undefined, false)).toBeUndefined();
    expect(resolvePersistedFailureKind(undefined, true)).toBe('tool_error');
  });
});
