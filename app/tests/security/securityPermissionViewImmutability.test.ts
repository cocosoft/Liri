/**
 * SecurityPermissionView 规则读取拷贝回归（issue #938）
 */
import { describe, expect, it } from 'bun:test';
import {
  PermissionType,
  SecurityPermissionView,
} from '@openliri/infra/security/SecurityPermissionView';

describe('SecurityPermissionView 规则读取拷贝（issue #938）', () => {
  it('getRule 返回拷贝，修改返回值不篡改 deny 规则', () => {
    const view = new SecurityPermissionView(true, 0);
    view.addRule({
      id: 'deny-bash',
      type: PermissionType.TOOL,
      name: 'bash',
      allowed: false,
      createdAt: new Date(),
    });
    expect(view.checkToolPermission('bash')).toBe(false);

    const rule = view.getRule('deny-bash');
    if (!rule) throw new Error('rule missing');
    rule.allowed = true;
    rule.name = 'other';
    rule.condition = () => true;

    expect(view.getRule('deny-bash')?.allowed).toBe(false);
    expect(view.checkToolPermission('bash')).toBe(false);
  });

  it('getRules/exportRules 返回数组与元素拷贝', () => {
    const view = new SecurityPermissionView(true, 0);
    view.addRule({
      id: 'deny-file',
      type: PermissionType.TOOL,
      name: 'file_read',
      allowed: false,
      createdAt: new Date(),
    });

    const list = view.getRules();
    const deny = list.find((rule) => rule.id === 'deny-file');
    if (!deny) throw new Error('rule missing');
    deny.allowed = true;
    deny.name = 'renamed';
    list.push({
      id: 'extra',
      type: PermissionType.TOOL,
      name: 'x',
      allowed: false,
      createdAt: new Date(),
    });

    expect(view.getRules()).toHaveLength(1);
    expect(
      view.getRules().find((rule) => rule.id === 'deny-file')?.allowed
    ).toBe(false);
    expect(view.checkToolPermission('file_read')).toBe(false);

    const exported = view.exportRules();
    const exportedDeny = exported.find((rule) => rule.id === 'deny-file');
    if (!exportedDeny) throw new Error('exported rule missing');
    exportedDeny.allowed = true;
    expect(view.checkToolPermission('file_read')).toBe(false);
  });
});
