/**
 * 级联中止的触发口径（2026-12-03）
 *
 * 真机 `session_mx750bpp9ba2bf2918` 暴露：被安全门拒绝的 bash（`failureKind='safety_blocked'`）
 * 触发了级联中止，同批后续工具被跳过（`TAOR 工具因级联中止被跳过`）。被拒绝的命令没有改变
 * 任何状态，兄弟工具不受影响 ⇒ 只有**真正执行失败**才允许级联。
 *
 * 判定只看结构化 `failureKind`，不解析错误文案（CS02）。
 */
import { describe, expect, it } from 'bun:test';

import {
  CascadeAbortManager,
  classifyToolError,
} from '@modules/query/CascadeAbortManager.js';

describe('classifyToolError 的结构化失败分类', () => {
  it.each([
    'safety_blocked',
    'permission_denied',
    'env_unavailable',
    'workspace_escape',
    'workspace_escape_pending_approval',
    'expected_nonzero_exit',
    'not_found',
    'aborted',
  ] as const)('未执行/无副作用失败（%s）不级联', (kind) => {
    const result = classifyToolError('bash', '任意错误文案', kind);
    expect(result.shouldCascade).toBe(false);
    expect(result.trigger).toBe('never');
  });

  it('bash 的真实执行失败（tool_error）仍级联', () => {
    const result = classifyToolError('bash', '命令执行失败', 'tool_error');
    expect(result.shouldCascade).toBe(true);
    expect(result.trigger).toBe('bash_error');
  });

  it('未分类失败保持既有行为（bash 级联）', () => {
    expect(classifyToolError('bash', '未知错误').shouldCascade).toBe(true);
  });
});

describe('CascadeAbortManager.reportResult 透传 failureKind', () => {
  it('safety_blocked 不中止本轮兄弟工具', () => {
    const manager = new CascadeAbortManager();
    manager.startRound();

    const cascaded = manager.reportResult(
      'bash',
      false,
      '安全检查失败: 复合命令被拒绝',
      'safety_blocked'
    );

    expect(cascaded).toBe(false);
    expect(manager.isCascaded).toBe(false);
    expect(manager.isAborted()).toBe(false);
  });

  it('tool_error 触发级联中止', () => {
    const manager = new CascadeAbortManager();
    manager.startRound();

    const cascaded = manager.reportResult(
      'bash',
      false,
      '命令执行失败',
      'tool_error'
    );

    expect(cascaded).toBe(true);
    expect(manager.isCascaded).toBe(true);
    expect(manager.isAborted()).toBe(true);
  });

  it('写工具权限拒绝不级联，写工具真实失败级联', () => {
    const denied = new CascadeAbortManager();
    denied.startRound();
    expect(
      denied.reportResult('file_write', false, '拒绝', 'permission_denied')
    ).toBe(false);
    expect(denied.isCascaded).toBe(false);

    const failed = new CascadeAbortManager();
    failed.startRound();
    expect(
      failed.reportResult('file_write', false, '磁盘写入失败', 'tool_error')
    ).toBe(true);
    expect(failed.isCascaded).toBe(true);
  });
});
