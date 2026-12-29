/**
 * #1920：审批等待器回复解析必须 fail-closed，不能命中对象原型键。
 */
import { describe, expect, it } from 'bun:test';
import { resolveWorkflowApprovalReply } from '../../src/workspace/WorkflowTemplateProvider';

describe('#1920 workflow approval reply 解析', () => {
  it('已知批准词 ⇒ approved', () => {
    for (const reply of [
      'approve',
      'approve_session',
      'allowlist_tool_session',
      'allowlist_tool_session_all',
      'approve_task',
      'allowlist_call',
      'allowlist_tool',
      'allowlist_command',
      'allowlist_workspace_command',
    ]) {
      expect(resolveWorkflowApprovalReply(reply)).toBe('approved');
    }
  });

  it('原型链键 / 未知词 / 空值 ⇒ denied（fail-closed）', () => {
    for (const reply of [
      'toString',
      'constructor',
      '__proto__',
      'hasOwnProperty',
      'deny',
      'unknown',
      '',
      undefined,
      null,
    ]) {
      expect(resolveWorkflowApprovalReply(reply)).toBe('denied');
    }
  });
});
