/**
 * SecurityPermissionView 条件异常 fail-closed 回归（issue #964）
 */
import { describe, expect, it } from 'bun:test';
import {
  PermissionType,
  SecurityPermissionView,
} from '@openliri/infra/security/SecurityPermissionView';

describe('SecurityPermissionView 条件异常 fail-closed（issue #964）', () => {
  it('condition 抛异常时返回 false 不抛出', () => {
    const view = new SecurityPermissionView(true, 0);
    view.addRule({
      id: 'bad-allow',
      type: PermissionType.TOOL,
      name: 'bash',
      allowed: true,
      condition: () => {
        throw new Error('boom');
      },
      createdAt: new Date(),
    });

    expect(() => view.checkToolPermission('bash')).not.toThrow();
    expect(view.checkToolPermission('bash')).toBe(false);
  });

  it('正常 condition true/false 语义保持', () => {
    const allowView = new SecurityPermissionView(false, 0);
    allowView.addRule({
      id: 'cond-allow',
      type: PermissionType.TOOL,
      name: 'bash',
      allowed: true,
      condition: () => true,
      createdAt: new Date(),
    });
    expect(allowView.checkToolPermission('bash')).toBe(true);

    const denyView = new SecurityPermissionView(true, 0);
    denyView.addRule({
      id: 'cond-false',
      type: PermissionType.TOOL,
      name: 'bash',
      allowed: false,
      condition: () => false,
      createdAt: new Date(),
    });
    expect(denyView.checkToolPermission('bash')).toBe(true);
  });
});
